import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Observable, throwError } from 'rxjs';
import { tap, catchError } from 'rxjs/operators';

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    // Only log HTTP requests — skip websocket / rpc contexts.
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest();
    const method = req.method;
    const url = req.originalUrl || req.url;
    const startedAt = Date.now();

    // The guards attach the logged-in user to req.body.authUser — show it if present.
    const who = req.body?.authUser?.name ?? '-';

    this.logger.log(`→ ${method} ${url}  (${who})`);

    return next.handle().pipe(
      // runs when the handler SUCCEEDS
      tap(() => {
        const res = context.switchToHttp().getResponse();
        const ms = Date.now() - startedAt;
        this.logger.log(`← ${method} ${url}  ${res.statusCode}  ${ms}ms`);
      }),
      // runs when the handler THROWS — logs the failure cleanly
      catchError((err) => {
        const ms = Date.now() - startedAt;
        const status = err?.status ?? 500;
        this.logger.error(
          `✗ ${method} ${url}  ${status}  ${ms}ms  ${err?.message ?? ''}`,
        );
        return throwError(() => err);
      }),
    );
  }
}
