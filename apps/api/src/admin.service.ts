import { ConflictException, ForbiddenException, Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { AuthService, toTenant } from './auth.service';
import { RlsDbService } from './db/rls.service';
import { type AuthClaims, isHqRole } from './engines/auth.engine';

/** Raised by the trigger keep_ended_months. */
const ENDED_MONTH = 'CC001';

/** What every change by HQ to the master data has in common. */
@Injectable()
export class AdminService {
  private readonly logger = new Logger('Administration');

  constructor(
    @Inject(RlsDbService) private readonly db: RlsDbService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  async requireHq(headers: Record<string, string | undefined>): Promise<AuthClaims> {
    const claims = await this.auth.require(headers);
    if (!isHqRole(claims.role)) {
      throw new ForbiddenException('Only Franchisor HQ manages partners, stores, accounts and the catalog');
    }
    return claims;
  }

  async change<T>(claims: AuthClaims, what: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    try {
      const result = await this.db.withTenant(toTenant(claims), async (c) => {
        // One change at a time, and only while the session is still open: whoever was disabled a moment ago must not
        // finish a request, and two HQ accounts must not shut each other out.
        await c.query(`SELECT pg_advisory_xact_lock(76998)`);
        const self = await c.query(`SELECT 1 FROM auth_session($1) WHERE role = 'HQ'`, [claims.sid]);
        if (self.rows.length === 0) throw new UnauthorizedException('The session has ended, please sign in again');
        return work(c);
      });
      this.logger.log(`${claims.email} ${what}`);
      return result;
    } catch (err) {
      const { code: sqlState, constraint } = err as { code?: string; constraint?: string };
      if (constraint === 'users_scope_check') {
        throw new ConflictException('Give this account a role with its partner or store before enabling it');
      }
      if (sqlState === ENDED_MONTH) throw new ConflictException((err as Error).message);
      if (sqlState !== '23505') throw err;
      throw new ConflictException(
        constraint?.includes('email') ? 'An account with this email already exists' : 'This code is already in use',
      );
    }
  }
}
