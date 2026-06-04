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

  async canActivate(context: ExecutionContext): Promise<boolean> {
    console.info('--- @guard() Authentication [AuthGuard] ---');

    const request = context.switchToHttp().getRequest();
    const bearerToken = request.headers.authorization;

    if (!bearerToken) {
      throw new BadRequestException('Token does not exist');
    }

    const token = bearerToken.split(' ')[1];
    const authUser = await this.authService.verifyToken(token);

    if (!authUser) {
      throw new UnauthorizedException('Not Authenticated');
    }

    console.log('userName[auth] =>', authUser.name);
    request.body.authUser = authUser;
    return true;
  }
}
