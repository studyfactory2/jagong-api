import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService } from '../auth.service';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private authService: AuthService,
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const roles = this.reflector.get<string[]>('roles', context.getHandler());
    if (!roles) return true;

    console.info(`--- @guard() Authentication [RolesGuard]: ${roles} ---`);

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

    const hasPermission = !!authUser && roles.indexOf(authUser.role) > -1;
    if (!hasPermission) {
      throw new ForbiddenException('You do not have permission');
    }

    console.log('userName[roles] =>', authUser.name);
    if (!request.body) request.body = {};
    request.body.authUser = authUser;
    return true;
  }
}
