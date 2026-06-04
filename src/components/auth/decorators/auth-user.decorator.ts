import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export const AuthUser = createParamDecorator(
  (data: string, context: ExecutionContext) => {
    const request = context.switchToHttp().getRequest();

    if (request.body.authUser) {
      request.body.authUser.authorization = request.headers?.authorization;
    }

    const user = request.body.authUser;
    if (user) return data ? user?.[data] : user;
    else return null;
  },
);
