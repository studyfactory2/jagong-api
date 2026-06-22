import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { AuthService } from '../auth.service';

@Injectable()
export class MembershipGuard implements CanActivate {
  constructor(
    private readonly authService: AuthService,
    private readonly prisma: PrismaService,
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    console.info('--- @guard() Authentication [MembershipGuard] ---');

    const request = context.switchToHttp().getRequest();
    const bearerToken = request.headers.authorization;

    if (!bearerToken) {
      throw new BadRequestException('Token does not exist');
    }

    const token = bearerToken.split(' ')[1];

    let authUser;
    try {
      authUser = await this.authService.verifyToken(token);
    } catch {
      throw new UnauthorizedException('Not Authenticated');
    }

    if (!authUser) {
      throw new UnauthorizedException('Not Authenticated');
    }

    if (authUser.role === Role.ADMIN || authUser.role === Role.STAFF) {
      if (!request.body) request.body = {};
      request.body.authUser = authUser;
      return true;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: authUser.userId },
      select: { isActive: true, startDate: true, membershipEnd: true },
    });

    if (!user?.isActive) {
      throw new ForbiddenException('활성화된 회원만 이용할 수 있습니다.');
    }

    const now = Date.now();
    if (!user.startDate || user.startDate.getTime() > now) {
      throw new ForbiddenException('이용 시작일부터 이용할 수 있습니다.');
    }

    if (!user.membershipEnd || user.membershipEnd.getTime() <= now) {
      throw new ForbiddenException('이용권 결제 후 이용할 수 있습니다.');
    }

    if (!request.body) request.body = {};
    request.body.authUser = authUser;
    return true;
  }
}
