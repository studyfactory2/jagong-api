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
        request.body.authUser = authUser;
      } catch {
        request.body.authUser = null;
      }
    } else {
      request.body.authUser = null;
    }

    console.log('userName[without] =>', request.body.authUser?.name ?? 'none');
    return true;
  }
}
