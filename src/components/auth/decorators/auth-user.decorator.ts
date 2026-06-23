import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export const AuthUser = createParamDecorator(
  (data: string, context: ExecutionContext) => {
    const request = context.switchToHttp().getRequest();
    const user = request.user ?? request.body?.authUser;

    if (user) {
      user.authorization = request.headers?.authorization;
    }

    if (user) return data ? user?.[data] : user;
    else return null;
  },
);
