import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { User } from '@prisma/client';
import { JwtPayload } from '../../libs/dto/user/user';

@Injectable()
export class AuthService {
  constructor(private jwtService: JwtService) {}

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
    return await this.jwtService.verify(token);
  }
}
