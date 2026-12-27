import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';

/** Answers PostgreSQL errors that a request can cause with the matching 4xx or 503. Everything else stays a 500. */
@Catch()
export class PgErrorFilter extends BaseExceptionFilter {
  constructor(@Inject(HttpAdapterHost) adapterHost: HttpAdapterHost) {
    super(adapterHost.httpAdapter);
  }

  catch(err: unknown, host: ArgumentsHost): void {
    super.catch(toHttpException(err), host);
  }
}

export function toHttpException(err: unknown): unknown {
  if (err instanceof HttpException) return err;
  // pg-pool gives this one no code: every connection stayed in use for too long.
  if (err instanceof Error && err.message === 'timeout exceeded when trying to connect') {
    return new ServiceUnavailableException('The database is busy, please try again');
  }
  switch ((err as { code?: string } | null)?.code) {
    case '42501':
      return new ForbiddenException(
        'Cross-tenant access blocked by PostgreSQL FORCE Row-Level Security (SQLSTATE 42501)',
      );
    case '23505':
      return new ConflictException('Duplicate record violates uniqueness constraint');
    case '23503':
      return new NotFoundException('A referenced record does not exist');
    case '22003': // out of range
    case '22P02': // invalid text for the type
    case '23514': // CHECK constraint
      return new BadRequestException('A value is not valid for its field');
    case '40P01': // deadlock
    case '55P03': // lock timeout
    case '57014': // statement timeout
      return new ServiceUnavailableException('The database is busy, please try again');
    default:
      return err;
  }
}
