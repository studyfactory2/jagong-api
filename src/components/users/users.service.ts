import {
  Injectable,
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AuthService } from '../auth/auth.service';
import { PolicyService } from '../policy/policy.service';
import {
  LoginInput,
  RegisterInput,
  PreRegisterInput,
  CreateStaffInput,
  GetUsersInput,
} from '../../libs/dto/user/user.input';
import {
  UpdateMyProfileInput,
  UpdateUserInput,
} from '../../libs/dto/user/user.update';
import { UpdatePrefsInput } from '../../libs/dto/user/prefs.input';
import { UserDto } from '../../libs/dto/user/user';
import { Prisma, Role } from '@prisma/client';
import { ConsentContext } from '../../libs/dto/policy/policy';
import {
  paginated,
  PaginatedResult,
  pagination,
} from '../../libs/dto/common/pagination';

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
    private readonly policyService: PolicyService,
  ) {}

  // One place to strip the password hash before returning a user.
  private excludePassword<T extends { password: string }>(
    user: T,
  ): Omit<T, 'password'> {
    const { password: _password, ...rest } = user;
    return rest;
  }

  private normalizePhone(phone?: string | null): string {
    return (phone ?? '').replace(/\D/g, '');
  }

  private cleanPhone(phone?: string | null): string | null {
    const trimmed = phone?.trim();
    return trimmed ? trimmed : null;
  }

  private async assertPhoneAvailable(
    phone?: string | null,
    exceptUserId?: string,
  ): Promise<void> {
    const normalized = this.normalizePhone(phone);
    if (!normalized) return;

    const users = await this.prisma.user.findMany({
      where: {
        id: exceptUserId ? { not: exceptUserId } : undefined,
        phone: { not: null },
        OR: [{ isActive: true }, { password: '' }],
      },
      select: { id: true, name: true, phone: true },
    });

    const duplicate = users.find(
      (user) => this.normalizePhone(user.phone) === normalized,
    );

    if (duplicate) {
      throw new BadRequestException(
        `이미 등록된 연락처입니다. (${duplicate.name})`,
      );
    }
  }

  private buildUserSearchWhere(input: {
    branchId?: string;
    role?: Role;
    text?: string;
  }): Prisma.UserWhereInput {
    const where: Prisma.UserWhereInput = {};

    if (input.branchId) where.branchId = input.branchId;
    if (input.role) where.role = input.role;
    if (input.text) {
      where.OR = [
        { name: { contains: input.text, mode: 'insensitive' } },
        { phone: { contains: input.text, mode: 'insensitive' } },
        { examType: { contains: input.text, mode: 'insensitive' } },
        { residenceArea: { contains: input.text, mode: 'insensitive' } },
      ];
    }

    return where;
  }

  public async login(
    input: LoginInput,
  ): Promise<{ token: string; user: UserDto }> {
    const { name, branchId, password, autoLogin } = input;

    const response = await this.prisma.user.findFirst({
      where: { name, branchId, isActive: true },
      include: { branch: true },
    });

    if (!response) {
      throw new NotFoundException('사용자를 찾을 수 없습니다');
    }

    if (!response.password) {
      throw new BadRequestException('먼저 회원가입을 완료해주세요');
    }

    const isMatch = await this.authService.comparePasswords(
      password,
      response.password,
    );

    if (!isMatch) {
      throw new UnauthorizedException('비밀번호가 올바르지 않습니다');
    }

    const token = await this.authService.createToken(response, autoLogin);
    return { token, user: this.excludePassword(response) };
  }

  public async register(
    input: RegisterInput,
    consentContext?: ConsentContext,
  ): Promise<{ token: string; user: UserDto }> {
    const { name, branchId, password } = input;
    this.policyService.assertRegistrationConsent(input);

    const response = await this.prisma.user.findFirst({
      where: { name, branchId, isActive: false, password: '' },
    });

    if (!response) {
      throw new NotFoundException(
        '사전 등록된 사용자를 찾을 수 없습니다. 관리자에게 문의해주세요',
      );
    }

    const hashedPassword = await this.authService.hashPassword(password);

    const user = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: response.id },
        data: { password: hashedPassword, isActive: true },
        include: { branch: true },
      });

      await this.policyService.recordRegistrationConsent(
        tx,
        updated.id,
        input,
        consentContext,
      );

      return updated;
    });

    const token = await this.authService.createToken(user);
    return { token, user: this.excludePassword(user) };
  }

  public async getOnlineCount(): Promise<{ count: number }> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const sessions = await this.prisma.camSession.findMany({
      where: { date: { gte: today }, leftAt: null },
      select: { userId: true },
      distinct: ['userId'],
    });

    return { count: sessions.length };
  }

  public async getUser(userId: string): Promise<UserDto> {
    const response = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { branch: true },
    });

    if (!response) {
      throw new NotFoundException('사용자를 찾을 수 없습니다');
    }

    return this.excludePassword(response);
  }

  public async updateMyProfile(
    userId: string,
    input: UpdateMyProfileInput,
  ): Promise<UserDto> {
    const data: Omit<UpdateMyProfileInput, 'phone'> & {
      phone?: string | null;
    } = { ...input };

    if (input.phone !== undefined) {
      await this.assertPhoneAvailable(input.phone, userId);
      data.phone = this.cleanPhone(input.phone);
    }

    if (input.password) {
      data.password = await this.authService.hashPassword(input.password);
    }

    const response = await this.prisma.user.update({
      where: { id: userId },
      data,
      include: { branch: true },
    });

    return this.excludePassword(response);
  }

  /** PREFS **/

  public async getPrefs(userId: string) {
    console.log('get prefs');
    const pref = await this.prisma.userPref.findUnique({ where: { userId } });
    return pref ?? this.defaultPrefs(userId);
  }

  public async updatePrefs(userId: string, input: UpdatePrefsInput) {
    console.log('update prefs');

    const existing = await this.prisma.userPref.findUnique({
      where: { userId },
    });

    // 교시별 설정은 기존 값과 병합 (보낸 교시만 덮어씀)
    const perSlot = {
      ...((existing?.perSlot as Record<string, string> | null) ?? {}),
      ...(input.perSlot ?? {}),
    };

    const fields = {
      bellMode: input.bellMode,
      volume: input.volume,
      darkMode: input.darkMode,
      popup: input.popup,
      perSlot,
    };

    return await this.prisma.userPref.upsert({
      where: { userId },
      update: fields,
      create: { userId, ...fields },
    });
  }

  private defaultPrefs(userId: string) {
    return {
      userId,
      bellMode: 'SOUND',
      volume: 70,
      darkMode: false,
      popup: true,
      perSlot: {},
    };
  }

  /** ADMIN **/
  public async preRegister(input: PreRegisterInput): Promise<UserDto> {
    const {
      consultationId,
      name,
      branchId,
      phone,
      residenceArea,
      age,
      examType,
      prepDuration,
      notes,
    } = input;
    const finalPhone = this.cleanPhone(phone);

    const exists = await this.prisma.user.findFirst({
      where: { name, branchId },
    });

    if (exists) {
      throw new BadRequestException('이미 등록된 이름입니다');
    }

    const consultation = consultationId
      ? await this.prisma.consultation.findUnique({
          where: { id: consultationId },
        })
      : null;

    if (consultationId && !consultation) {
      throw new NotFoundException('상담 예약을 찾을 수 없습니다');
    }

    const phoneForUser = finalPhone ?? this.cleanPhone(consultation?.phone);
    await this.assertPhoneAvailable(phoneForUser);

    const response = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name,
          branchId,
          phone: phoneForUser,
          residenceArea: residenceArea ?? consultation?.residenceArea ?? null,
          age: age ?? consultation?.age ?? null,
          examType: examType ?? consultation?.examType ?? null,
          prepDuration: prepDuration ?? consultation?.prepDuration ?? null,
          notes,
          password: '',
          role: Role.MEMBER,
          isActive: false,
        },
      });

      if (consultationId) {
        await tx.consultation.update({
          where: { id: consultationId },
          data: { userId: user.id },
        });

        const paidPayment = await tx.payment.findFirst({
          where: { consultationId, status: 'PAID', userId: null },
          orderBy: { paidAt: 'desc' },
        });

        if (paidPayment) {
          await tx.payment.update({
            where: { id: paidPayment.id },
            data: { userId: user.id },
          });
          await tx.user.update({
            where: { id: user.id },
            data: {
              startDate: paidPayment.periodStart,
              membershipEnd: paidPayment.periodEnd,
            },
          });
        }
      }

      return user;
    });

    return this.excludePassword(response);
  }

  public async createStaff(input: CreateStaffInput): Promise<UserDto> {
    const { name, password, role, branchId, phone } = input;
    const finalPhone = this.cleanPhone(phone);

    const exists = await this.prisma.user.findFirst({
      where: { name, branchId },
    });

    if (exists) {
      throw new BadRequestException('이미 존재하는 이름입니다');
    }

    await this.assertPhoneAvailable(finalPhone);

    const hashedPassword = await this.authService.hashPassword(password);

    const response = await this.prisma.user.create({
      data: {
        name,
        password: hashedPassword,
        role,
        branchId,
        phone: finalPhone,
        isActive: true,
      },
    });

    return this.excludePassword(response);
  }

  public async getUsers(
    input: GetUsersInput,
  ): Promise<PaginatedResult<UserDto>> {
    const { page, limit, skip } = pagination(input);
    const where = this.buildUserSearchWhere(input);

    const [list, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where,
        include: { branch: true },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    const cleanList = list.map((user) => this.excludePassword(user));
    return paginated(cleanList, total, page, limit);
  }

  public async getAllMembers(input: GetUsersInput): Promise<UserDto[]> {
    const where = this.buildUserSearchWhere({
      ...input,
      role: Role.MEMBER,
    });

    const list = await this.prisma.user.findMany({
      where,
      include: { branch: true },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      take: 1000,
    });

    return list.map((user) => this.excludePassword(user));
  }

  public async getAdminStats(): Promise<{
    activeMembers: number;
    totalMembers: number;
    pendingConsultations: number;
    paid: number;
    pendingLeaves: number;
    unanswered: number;
    working: number;
  }> {
    const [
      activeMembers,
      totalMembers,
      pendingConsultations,
      paid,
      pendingLeaves,
      unanswered,
      workingRows,
    ] = await this.prisma.$transaction([
      this.prisma.user.count({
        where: { role: Role.MEMBER, isActive: true },
      }),
      this.prisma.user.count({
        where: { role: Role.MEMBER },
      }),
      this.prisma.consultation.count({
        where: { status: 'PENDING' },
      }),
      this.prisma.payment.count({
        where: { status: 'PAID' },
      }),
      this.prisma.leaveRequest.count({
        where: { status: 'PENDING' },
      }),
      this.prisma.chatRoomMessage.count({
        where: {
          isRead: false,
          sender: { role: Role.MEMBER },
        },
      }),
      this.prisma.camSession.findMany({
        where: { leftAt: null },
        select: { userId: true },
        distinct: ['userId'],
      }),
    ]);

    return {
      activeMembers,
      totalMembers,
      pendingConsultations,
      paid,
      pendingLeaves,
      unanswered,
      working: workingRows.length,
    };
  }

  public async updateUser(
    userId: string,
    input: UpdateUserInput,
  ): Promise<UserDto> {
    const data: Omit<UpdateUserInput, 'phone'> & { phone?: string | null } = {
      ...input,
    };

    if (input.phone !== undefined) {
      await this.assertPhoneAvailable(input.phone, userId);
      data.phone = this.cleanPhone(input.phone);
    }

    const response = await this.prisma.user.update({
      where: { id: userId },
      data,
      include: { branch: true },
    });

    return this.excludePassword(response);
  }

  public async deleteUser(userId: string): Promise<UserDto> {
    const response = await this.prisma.user.update({
      where: { id: userId },
      data: { isActive: false },
    });

    return this.excludePassword(response);
  }
}
