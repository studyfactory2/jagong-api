import {
  Injectable,
  Logger,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { RestoreMemberInput } from '../../libs/dto/user/member-access-closure.input';
import { PrismaService } from '../../database/prisma.service';
import { AuthService } from '../auth/auth.service';
import { PolicyService } from '../policy/policy.service';
import {
  LoginInput,
  RegisterInput,
  PreRegisterInput,
  CreateStaffInput,
  GetPreRegistrationsInput,
  GetUsersInput,
  GetUsersPageInput,
} from '../../libs/dto/user/user.input';
import {
  UpdateMyProfileInput,
  UpdateUserInput,
} from '../../libs/dto/user/user.update';
import { UpdatePrefsInput } from '../../libs/dto/user/prefs.input';
import { JwtPayload, UserDto } from '../../libs/dto/user/user';
import { MemberStatus, Prisma, Role } from '@prisma/client';
import { ConsentContext } from '../../libs/dto/policy/policy';
import {
  paginated,
  PaginatedResult,
  pagination,
} from '../../libs/dto/common/pagination';
import { managerBranchScope } from '../auth/branch-scope';
import { startOfSeoulDay } from '../../libs/seoul-time';
import { EventsGateway } from '../realtime/events.gateway';
import { CamSessionService } from '../cam-session/cam-session.service';
import { runSerializableTransaction } from '../../database/serializable-transaction';
import { UpdateMemberMemoInput } from '../../libs/dto/user/member-memo.input';
import { lockUserAccessRow } from './member-access-lock';
import { memberRosterOrder } from './member-roster-order';
import type {
  MemberMemoResponse,
  UpdateMemberMemoResponse,
} from '../../libs/dto/user/member-memo.response';

const memberMemoSelect = {
  id: true,
  notes: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

type LoginThrottleEntry = {
  attempts: number;
  resetAt: number;
  lockedUntil: number | null;
};

@Injectable()
export class UsersService {
  private readonly accountLoginAttempts = new Map<string, LoginThrottleEntry>();
  private readonly ipLoginAttempts = new Map<string, LoginThrottleEntry>();
  private readonly loginWindowMs = 10 * 60 * 1000;
  private readonly loginLockMs = 15 * 60 * 1000;
  private readonly maxAccountLoginAttempts = 5;
  private readonly maxIpLoginAttempts = 50;

  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
    private readonly policyService: PolicyService,
    private readonly eventsGateway: EventsGateway,
    private readonly camSessions: CamSessionService,
  ) {}

  // One place to strip the password hash before returning a user.
  private excludePassword<
    T extends {
      password: string;
      startDate?: Date | null;
      membershipEnd?: Date | null;
    },
  >(user: T): Omit<T, 'password'> {
    const { password: _password, ...rest } = user;
    return {
      ...rest,
      ...(user.startDate ? { startDate: startOfSeoulDay(user.startDate) } : {}),
      ...(user.membershipEnd
        ? { membershipEnd: startOfSeoulDay(user.membershipEnd) }
        : {}),
    };
  }

  private normalizePhone(phone?: string | null): string {
    return (phone ?? '').replace(/\D/g, '');
  }

  private excludeAccountNotes(user: UserDto): UserDto {
    const { notes: _notes, ...account } = user;
    return account;
  }

  private cleanPhone(phone?: string | null): string | null {
    const trimmed = phone?.trim();
    return trimmed ? trimmed : null;
  }

  private async assertPhoneAvailable(
    phone?: string | null,
    exceptUserId?: string,
    db: Pick<Prisma.TransactionClient, 'user'> = this.prisma,
  ): Promise<void> {
    const normalized = this.normalizePhone(phone);
    if (!normalized) return;

    const users = await db.user.findMany({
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
    memberStatus?: MemberStatus;
    text?: string;
  }): Prisma.UserWhereInput {
    const where: Prisma.UserWhereInput = { accessClosure: null };

    if (input.branchId) where.branchId = input.branchId;
    if (input.role) where.role = input.role;
    if (input.memberStatus) where.memberStatus = input.memberStatus;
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
    clientKey = 'unknown',
  ): Promise<{ token: string; user: UserDto }> {
    const { name, branchId, password, autoLogin } = input;
    const accountKey = this.loginAccountKey(name, branchId);
    const ipKey = this.loginIpKey(clientKey);

    this.assertLoginAllowed(this.accountLoginAttempts, accountKey);
    this.assertLoginAllowed(this.ipLoginAttempts, ipKey);

    const eligible: Prisma.UserWhereInput = {
      name,
      branchId,
      isActive: true,
      accessClosure: null,
      OR: [
        { role: { not: Role.MEMBER } },
        { memberStatus: MemberStatus.ACTIVE },
      ],
    };
    const candidate = await this.prisma.user.findFirst({
      where: eligible,
      select: { id: true, password: true },
    });
    if (!candidate?.password) return this.rejectLogin(accountKey, ipKey);

    const isMatch = await this.authService.comparePasswords(
      password,
      candidate.password,
    );

    if (!isMatch) return this.rejectLogin(accountKey, ipKey);

    const result = await this.prisma.$transaction(async (tx) => {
      await lockUserAccessRow(tx, candidate.id);
      const account = await tx.user.findFirst({
        where: { ...eligible, id: candidate.id },
        include: { branch: true },
      });
      if (!account || account.password !== candidate.password) {
        return this.rejectLogin(accountKey, ipKey);
      }
      return {
        token: await this.authService.createToken(account, autoLogin),
        user: this.excludeAccountNotes(this.excludePassword(account)),
      };
    });
    this.clearLoginAttempts(accountKey, ipKey);
    return result;
  }

  public async register(
    input: RegisterInput,
    consentContext?: ConsentContext,
  ): Promise<{ token: string; user: UserDto }> {
    const { name, branchId, password } = input;
    this.policyService.assertRegistrationConsent(input);

    const eligible: Prisma.UserWhereInput = {
      name,
      branchId,
      role: Role.MEMBER,
      isActive: false,
      memberStatus: MemberStatus.ACTIVE,
      password: '',
      accessClosure: null,
    };
    const response = await this.prisma.user.findFirst({
      where: eligible,
      select: { id: true },
    });

    if (!response) {
      throw new NotFoundException(
        '사전 등록된 사용자를 찾을 수 없습니다. 관리자에게 문의해주세요',
      );
    }

    const hashedPassword = await this.authService.hashPassword(password);

    return this.prisma.$transaction(async (tx) => {
      await lockUserAccessRow(tx, response.id);
      const updatedRows = await tx.user.updateMany({
        where: { ...eligible, id: response.id },
        data: { password: hashedPassword, isActive: true },
      });
      if (!updatedRows.count) {
        throw new NotFoundException(
          '사전 등록된 사용자를 찾을 수 없습니다. 관리자에게 문의해주세요',
        );
      }
      const updated = await tx.user.findUniqueOrThrow({
        where: { id: response.id },
        include: { branch: true },
      });

      await this.policyService.recordRegistrationConsent(
        tx,
        updated.id,
        input,
        consentContext,
      );

      return {
        token: await this.authService.createToken(updated),
        user: this.excludeAccountNotes(this.excludePassword(updated)),
      };
    });
  }

  public async getOnlineCount(): Promise<{ count: number }> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const sessions = await this.prisma.camSession.findMany({
      where: {
        date: { gte: today },
        leftAt: null,
        user: {
          isActive: true,
          OR: [
            { role: { not: Role.MEMBER } },
            { memberStatus: MemberStatus.ACTIVE },
          ],
        },
      },
      select: { userId: true },
      distinct: ['userId'],
    });

    return { count: sessions.length };
  }

  private loginAccountKey(name: string, branchId: string): string {
    return `account:${branchId}:${name.trim().toLowerCase()}`;
  }

  private loginIpKey(clientKey: string): string {
    return `ip:${clientKey}`;
  }

  private assertLoginAllowed(
    attempts: Map<string, LoginThrottleEntry>,
    key: string,
  ): void {
    const entry = attempts.get(key);
    if (!entry) return;

    const now = Date.now();
    if (entry.lockedUntil && entry.lockedUntil > now) {
      throw new UnauthorizedException(
        '로그인 시도가 너무 많습니다. 잠시 후 다시 시도해주세요.',
      );
    }

    if (entry.resetAt <= now) attempts.delete(key);
  }

  private rejectLogin(accountKey: string, ipKey: string): never {
    this.recordLoginFailure(
      this.accountLoginAttempts,
      accountKey,
      this.maxAccountLoginAttempts,
    );
    this.recordLoginFailure(
      this.ipLoginAttempts,
      ipKey,
      this.maxIpLoginAttempts,
    );

    throw new UnauthorizedException('이름 또는 비밀번호를 확인해 주세요.');
  }

  private recordLoginFailure(
    attempts: Map<string, LoginThrottleEntry>,
    key: string,
    maxAttempts: number,
  ): void {
    const now = Date.now();
    const current = attempts.get(key);
    const entry =
      current && current.resetAt > now
        ? current
        : { attempts: 0, resetAt: now + this.loginWindowMs, lockedUntil: null };

    entry.attempts += 1;
    if (entry.attempts >= maxAttempts) {
      entry.lockedUntil = now + this.loginLockMs;
    }

    attempts.set(key, entry);
  }

  private clearLoginAttempts(accountKey: string, ipKey: string): void {
    this.accountLoginAttempts.delete(accountKey);
    this.ipLoginAttempts.delete(ipKey);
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

  public async getMyProfile(userId: string): Promise<UserDto> {
    return this.excludeAccountNotes(await this.getUser(userId));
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

    return this.excludeAccountNotes(this.excludePassword(response));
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
  public async closedMembers(name: string) {
    const members = await this.prisma.user.findMany({
      where: { role: Role.MEMBER, name, accessClosure: { isNot: null } },
      select: {
        id: true,
        name: true,
        phone: true,
        branch: { select: { name: true } },
        accessClosure: { select: { closedAt: true } },
      },
      orderBy: { id: 'asc' },
    });
    return members
      .filter((m) => m.accessClosure)
      .map((m) => ({
        id: m.id,
        name: m.name,
        branch: m.branch?.name ?? null,
        phoneEnding: this.normalizePhone(m.phone).slice(-4),
        closedAt: m.accessClosure.closedAt,
      }));
  }

  public async restoreMember(
    actor: JwtPayload,
    id: string,
    input: RestoreMemberInput,
  ) {
    if (actor.role !== Role.ADMIN) throw new ForbiddenException();
    if (
      input.confirmedMemberId !== id ||
      input.confirmation !== 'RESTORE_ACCESS'
    )
      throw new BadRequestException('복원할 회원을 확인해 주세요.');
    const conflict = '종료 정보가 변경되었습니다. 회원을 다시 검색해 주세요.';
    const result = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await lockUserAccessRow(tx, id);
        const m = await tx.user.findUnique({
          where: { id },
          include: { accessClosure: true, branch: true },
        });
        if (
          m?.role !== Role.MEMBER ||
          !m.accessClosure ||
          m.accessClosure.closedAt.toISOString() !== input.closedAt ||
          m.isActive ||
          m.memberStatus !== MemberStatus.BLOCKED
        )
          throw new ConflictException(conflict);
        if (!m.branch?.isActive)
          throw new ConflictException('지점 운영 상태를 확인해 주세요.');
        if (
          await tx.user.findFirst({
            where: {
              id: { not: id },
              name: m.name,
              branchId: m.branchId,
              accessClosure: null,
            },
          })
        )
          throw new ConflictException(
            '같은 지점에 동명이인이 있습니다. 회원 정보를 확인해 주세요.',
          );
        await this.assertPhoneAvailable(m.phone, id, tx);
        await tx.memberAccessClosure.delete({ where: { memberId: id } });
        const member = await tx.user.update({
          where: { id },
          data: {
            isActive: Boolean(m.password),
            memberStatus: MemberStatus.ACTIVE,
            accessVersion: { increment: 1 },
          },
          select: { id: true, name: true, isActive: true },
        });
        return { member, closedById: m.accessClosure.closedById };
      },
      conflict,
    );
    Logger.log(
      {
        event: 'member_access_restored',
        memberId: id,
        actorId: actor.userId,
        closedAt: input.closedAt,
        closedById: result.closedById,
      },
      'UsersService',
    );
    return result.member;
  }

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
      select: { role: true, accessClosure: { select: { memberId: true } } },
    });

    if (exists?.role === Role.MEMBER && exists.accessClosure) {
      throw new ConflictException(
        '이용 종료된 회원입니다. 결제 > 회원 선택에서 이름 전체를 검색하고 지점과 본인을 확인한 뒤 복원해 주세요.',
      );
    }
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
          where: {
            consultationId,
            kind: 'MEMBERSHIP',
            status: 'PAID',
            userId: null,
          },
          orderBy: { paidAt: 'desc' },
        });

        if (paidPayment) {
          await tx.payment.update({
            where: {
              id: paidPayment.id,
              consultationId,
              kind: 'MEMBERSHIP',
              status: 'PAID',
              userId: null,
            },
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

  public async getPreRegistrations(
    input: GetPreRegistrationsInput,
  ): Promise<PaginatedResult<UserDto>> {
    const { page, limit, skip } = pagination(input);
    const where: Prisma.UserWhereInput = {
      ...this.buildUserSearchWhere(input),
      role: Role.MEMBER,
      isActive: false,
      memberStatus: MemberStatus.ACTIVE,
      accessClosure: null,
      password: '',
    };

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

    return paginated(
      list.map((user) => this.excludePassword(user)),
      total,
      page,
      limit,
    );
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
    input: GetUsersPageInput,
    authUser?: JwtPayload,
  ): Promise<PaginatedResult<UserDto>> {
    const { page, limit, skip } = pagination(input);
    const branchId = authUser
      ? managerBranchScope(authUser, input.branchId)
      : input.branchId;
    const where = this.buildUserSearchWhere({ ...input, branchId });

    let orderBy: Prisma.UserOrderByWithRelationInput[] = [
      { createdAt: 'desc' },
    ];
    if (input.order === 'directory') {
      if (input.role === Role.MEMBER) orderBy = memberRosterOrder;
      else if (input.role === Role.STAFF)
        orderBy = [{ createdAt: 'desc' }, { id: 'asc' }];
      else
        throw new BadRequestException(
          '사원현황 정렬은 회원 또는 직원 목록에서만 사용할 수 있습니다.',
        );
    }

    const [list, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where,
        include: { branch: true },
        orderBy,
        skip,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    const cleanList = list.map((user) => this.excludePassword(user));
    return paginated(cleanList, total, page, limit);
  }

  public async getAllMembers(
    input: GetUsersInput,
    authUser?: JwtPayload,
  ): Promise<UserDto[]> {
    const branchId = authUser
      ? managerBranchScope(authUser, input.branchId)
      : input.branchId;
    const where = this.buildUserSearchWhere({
      ...input,
      branchId,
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

  public async getAdminStats(authUser?: JwtPayload): Promise<{
    activeMembers: number;
    totalMembers: number;
    pendingConsultations: number;
    paid: number;
    pendingLeaves: number;
    unanswered: number;
    unreadChatRooms: number;
    unreadConsultations?: number;
    working: number;
  }> {
    const branchId = authUser ? managerBranchScope(authUser) : undefined;
    const memberWhere: Prisma.UserWhereInput = {
      role: Role.MEMBER,
      accessClosure: null,
      ...(branchId ? { branchId } : {}),
    };
    const memberRelationWhere: Prisma.UserWhereInput = {
      ...(branchId ? { branchId } : {}),
    };
    const pendingConsultationWhere: Prisma.ConsultationWhereInput = {
      status: 'PENDING',
      ...(branchId ? { user: { branchId } } : {}),
    };
    const paidWhere: Prisma.PaymentWhereInput = {
      status: 'PAID',
      ...(branchId ? { user: { branchId } } : {}),
    };
    const pendingLeavesWhere: Prisma.LeaveRequestWhereInput = {
      status: 'PENDING',
      ...(branchId ? { user: { branchId } } : {}),
    };
    const unreadWhere: Prisma.ChatRoomMessageWhereInput = {
      isRead: false,
      sender: {
        role: Role.MEMBER,
        ...memberRelationWhere,
      },
    };
    const workingWhere: Prisma.CamSessionWhereInput = {
      leftAt: null,
      ...(branchId ? { user: { branchId } } : {}),
    };

    const [
      activeMembers,
      totalMembers,
      pendingConsultations,
      paid,
      pendingLeaves,
      unanswered,
      unreadChatRooms,
      workingRows,
    ] = await this.prisma.$transaction([
      this.prisma.user.count({
        where: {
          ...memberWhere,
          isActive: true,
          memberStatus: MemberStatus.ACTIVE,
        },
      }),
      this.prisma.user.count({
        where: memberWhere,
      }),
      this.prisma.consultation.count({
        where: pendingConsultationWhere,
      }),
      this.prisma.payment.count({
        where: paidWhere,
      }),
      this.prisma.leaveRequest.count({
        where: pendingLeavesWhere,
      }),
      this.prisma.chatRoomMessage.count({
        where: unreadWhere,
      }),
      this.prisma.chatRoom.count({
        where: {
          ...(branchId ? { user: { branchId } } : {}),
          messages: { some: { isRead: false, sender: { role: Role.MEMBER } } },
        },
      }),
      this.prisma.camSession.findMany({
        where: {
          ...workingWhere,
          user: {
            role: Role.MEMBER,
            isActive: true,
            memberStatus: MemberStatus.ACTIVE,
            ...memberRelationWhere,
          },
        },
        select: { userId: true },
        distinct: ['userId'],
      }),
    ]);

    const unreadConsultations =
      authUser?.role === Role.ADMIN
        ? await this.prisma.consultation.count({ where: { needsReview: true } })
        : undefined;

    return {
      activeMembers,
      totalMembers,
      pendingConsultations,
      paid,
      pendingLeaves,
      unanswered,
      unreadChatRooms,
      ...(unreadConsultations !== undefined ? { unreadConsultations } : {}),
      working: workingRows.length,
    };
  }

  public async getMemberMemo(userId: string): Promise<MemberMemoResponse> {
    const member = await this.prisma.user.findFirst({
      where: { id: userId, role: Role.MEMBER },
      select: memberMemoSelect,
    });
    if (!member) throw new NotFoundException('회원을 찾을 수 없습니다.');
    return this.toMemberMemoResponse(member);
  }

  public async updateMemberMemo(
    userId: string,
    input: UpdateMemberMemoInput,
  ): Promise<UpdateMemberMemoResponse> {
    if (typeof input.notes !== 'string' || [...input.notes].length > 500) {
      throw new BadRequestException(
        '메모는 500자 이하의 문자열로 입력해주세요.',
      );
    }
    const expectedUpdatedAt = new Date(input.expectedUpdatedAt);
    if (
      typeof input.expectedUpdatedAt !== 'string' ||
      !Number.isFinite(expectedUpdatedAt.getTime()) ||
      expectedUpdatedAt.toISOString() !== input.expectedUpdatedAt
    ) {
      throw new BadRequestException(
        '조회한 회원 정보의 수정 시각을 그대로 보내주세요.',
      );
    }
    const notes = input.notes.trim() || null;
    const conflictMessage =
      '회원 정보가 변경되었습니다. 최신 메모를 다시 확인한 후 저장해주세요.';

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const member = await tx.user.findFirst({
          where: { id: userId, role: Role.MEMBER },
          select: memberMemoSelect,
        });
        if (!member) throw new NotFoundException('회원을 찾을 수 없습니다.');

        // Safe current-state no-op, including a repeated save after a lost response.
        // No request history is stored and a newer different memo is never replayed over.
        if (member.notes === notes) {
          return { ...this.toMemberMemoResponse(member), changed: false };
        }
        if (member.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
          throw new ConflictException(conflictMessage);
        }

        // Even two saves in the same millisecond must have distinct versions.
        const updatedAt = new Date(
          Math.max(Date.now(), member.updatedAt.getTime() + 1),
        );
        const updated = await tx.user.updateMany({
          where: {
            id: userId,
            role: Role.MEMBER,
            updatedAt: expectedUpdatedAt,
            notes: member.notes,
          },
          data: { notes, updatedAt },
        });
        if (updated.count !== 1) throw new ConflictException(conflictMessage);

        return {
          userId,
          notes,
          updatedAt: updatedAt.toISOString(),
          changed: true,
        };
      },
      conflictMessage,
    );
  }

  private toMemberMemoResponse(member: {
    id: string;
    notes: string | null;
    updatedAt: Date;
  }): MemberMemoResponse {
    return {
      userId: member.id,
      notes: member.notes,
      updatedAt: member.updatedAt.toISOString(),
    };
  }

  public async updateUser(
    userId: string,
    input: UpdateUserInput,
  ): Promise<UserDto> {
    if (input.displayOrder !== undefined) {
      const member = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { role: true },
      });

      if (!member) {
        throw new NotFoundException('회원을 찾을 수 없습니다.');
      }
      if (member.role !== Role.MEMBER) {
        throw new BadRequestException('회원의 순번만 변경할 수 있습니다.');
      }
    }

    const data: Omit<UpdateUserInput, 'phone'> & { phone?: string | null } = {
      ...input,
    };

    if (input.phone !== undefined) {
      await this.assertPhoneAvailable(input.phone, userId);
      data.phone = this.cleanPhone(input.phone);
    }

    const response = await this.prisma
      .$transaction(async (tx) => {
        if (input.isActive === true) {
          await lockUserAccessRow(tx, userId);
          if (
            await tx.memberAccessClosure.findUnique({
              where: { memberId: userId },
            })
          ) {
            throw new ConflictException(
              '접근이 종료된 회원은 재활성화할 수 없습니다.',
            );
          }
        }
        return tx.user.update({
          where: { id: userId },
          data,
          include: { branch: true },
        });
      })
      .catch((error: unknown) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          Array.isArray(error.meta?.target) &&
          error.meta.target.includes('displayOrder')
        ) {
          throw new BadRequestException(
            '이미 사용 중인 순번입니다. 다른 순번을 입력해주세요.',
          );
        }
        throw error;
      });

    if (input.isActive !== undefined || input.branchId !== undefined) {
      await Promise.all([
        this.eventsGateway.refreshUserSockets(userId),
        ...(input.isActive === false || input.branchId !== undefined
          ? [this.camSessions.reconcileUserPreviewAccess(userId)]
          : []),
      ]);
    }

    return this.excludePassword(response);
  }

  public async deleteUser(userId: string): Promise<UserDto> {
    const response = await this.prisma.user.update({
      where: { id: userId },
      data: { isActive: false },
    });

    await Promise.all([
      this.eventsGateway.refreshUserSockets(userId),
      this.camSessions.reconcileUserPreviewAccess(userId),
    ]);

    return this.excludePassword(response);
  }
}
