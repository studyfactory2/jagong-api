import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { MemberStatus, Role, User } from '@prisma/client';
import { JwtPayload } from '../../libs/dto/user/user';
import { PrismaService } from '../../database/prisma.service';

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
    const payload: JwtPayload = {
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
    const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
    const user = await this.prisma.user.findUnique({
      where: { id: payload.userId },
      select: {
        id: true,
        name: true,
        role: true,
        branchId: true,
        isActive: true,
        memberStatus: true,
      },
    });

    if (
      !user?.isActive ||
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
