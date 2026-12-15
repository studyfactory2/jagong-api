import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { MemberStatus, Prisma, Role, User } from '@prisma/client';
import { JwtPayload } from '../../libs/dto/user/user';
import { PrismaService } from '../../database/prisma.service';
import { lockUserAccessRow } from '../users/member-access-lock';

@Injectable()
export class AuthService {
  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  public async hashPassword(password: string): Promise<string> {
    const salt = await bcrypt.genSalt();
    return await bcrypt.hash(password, salt);
  }

  public async comparePasswords(
    password: string,
    hashedPassword: string,
  ): Promise<boolean> {
    return await bcrypt.compare(password, hashedPassword);
  }

  public async createToken(
    user: Partial<User>,
    autoLogin?: boolean,
  ): Promise<string> {
    const payload = {
      accessVersion: user.accessVersion ?? 0,
      userId: user.id,
      name: user.name,
      role: user.role,
      branchId: user.branchId,
    };
    return this.jwtService.signAsync(payload, {
      expiresIn: autoLogin ? '30d' : '7d',
    });
  }

  public async verifyToken(token: string): Promise<JwtPayload> {
    const payload = await this.jwtService.verifyAsync<
      JwtPayload & { accessVersion?: number }
    >(token);
    return this.currentPrincipal(
      this.prisma,
      payload.userId,
      payload.accessVersion,
    );
  }

  public async admitSocket(
    token: string,
    joinPrivateRoom: (user: JwtPayload) => Promise<void>,
  ): Promise<JwtPayload> {
    const payload = await this.jwtService.verifyAsync<
      JwtPayload & { accessVersion?: number }
    >(token);
    return this.prisma.$transaction(async (tx) => {
      await lockUserAccessRow(tx, payload.userId);
      const user = await this.currentPrincipal(
        tx,
        payload.userId,
        payload.accessVersion,
      );
      await joinPrivateRoom(user);
      return user;
    });
  }

  private async currentPrincipal(
    db: Pick<Prisma.TransactionClient, 'user'>,
    userId: string,
    accessVersion = 0,
  ): Promise<JwtPayload> {
    const user = await db.user.findUnique({
      where: { id: userId, accessClosure: null },
      select: {
        id: true,
        name: true,
        role: true,
        branchId: true,
        isActive: true,
        memberStatus: true,
        accessVersion: true,
      },
    });

    if (
      !user?.isActive ||
      user.accessVersion !== accessVersion ||
      (user.role === Role.MEMBER && user.memberStatus !== MemberStatus.ACTIVE)
    ) {
      throw new UnauthorizedException('Not Authenticated');
    }

    return {
      userId: user.id,
      name: user.name,
      role: user.role,
      branchId: user.branchId,
    };
  }
}
