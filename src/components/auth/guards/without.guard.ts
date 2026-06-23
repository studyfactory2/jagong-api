import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { AuthService } from '../auth.service';

@Injectable()
export class WithoutGuard implements CanActivate {
  constructor(private authService: AuthService) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    console.info('--- @guard() Authentication [WithoutGuard] ---');

    const request = context.switchToHttp().getRequest();
    const bearerToken = request.headers.authorization;

    if (bearerToken) {
      try {
        const token = bearerToken.split(' ')[1];
        const authUser = await this.authService.verifyToken(token);
        request.user = authUser;
      } catch {
        request.user = null;
      }
    } else {
      request.user = null;
    }

    console.log('userName[without] =>', request.user?.name ?? 'none');
    return true;
  }
}
