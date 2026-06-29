import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { ConsentContext } from '../../../libs/dto/policy/policy';

export const PolicyConsentContext = createParamDecorator(
  (_data: unknown, context: ExecutionContext): ConsentContext => {
    const request = context.switchToHttp().getRequest<Request>();
    const forwardedFor = request.headers['x-forwarded-for'];
    const ipAddress = Array.isArray(forwardedFor)
      ? forwardedFor[0]
      : forwardedFor?.split(',')[0];

    return {
      ipAddress: ipAddress?.trim() || request.ip || null,
      userAgent: request.headers['user-agent'] ?? null,
    };
  },
);
