import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthService } from '../auth.service';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private authService: AuthService) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    console.info('--- @guard() Authentication [AuthGuard] ---');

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

    console.log('userName[auth] =>', authUser.name);
    if (!request.body) request.body = {};
    request.body.authUser = authUser;
    return true;
  }
}
