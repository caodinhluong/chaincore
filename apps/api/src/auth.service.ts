import { ForbiddenException, HttpException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { RlsDbService, type TenantContext } from './db/rls.service';
import {
  type AuthClaims,
  extractBearerToken,
  hashPassword,
  needsRehash,
  NO_USER_HASH,
  signJwt,
  verifyJwt,
  verifyPassword,
} from './engines/auth.engine';
import { LoginThrottle } from './engines/login-throttle.engine';

const SESSION_SECONDS = 12 * 60 * 60;

type RequestHeaders = Record<string, string | undefined>;

export const toTenant = ({ role, partnerId, storeId }: AuthClaims): TenantContext => ({ role, partnerId, storeId });

@Injectable()
export class AuthService {
  private readonly throttle = new LoginThrottle();

  constructor(@Inject(RlsDbService) private readonly db: RlsDbService) {}

  /**
   * Who sends the request. The token only names a session: role and scope are read on every request, so that a
   * change by HQ, a sign-out or a new password counts at once.
   */
  async require(headers: RequestHeaders, opts: { beforePasswordChange?: boolean } = {}): Promise<AuthClaims> {
    const token = extractBearerToken(headers['authorization']);
    if (!token) throw new UnauthorizedException('Missing Bearer JWT token');
    const session = verifyJwt(token);
    const claims = session && (await this.load(session.sid));
    if (!claims) throw new UnauthorizedException('The session has ended, please sign in again');
    if (claims.mustChangePassword && !opts.beforePasswordChange) {
      throw new ForbiddenException('Please choose a new password first');
    }
    return claims;
  }

  private async load(sid: string): Promise<AuthClaims | null> {
    const res = await this.db.appPool.query(`SELECT * FROM auth_session($1)`, [sid]);
    const u = res.rows[0];
    if (!u) return null;
    return {
      sid,
      sub: u.id,
      email: u.email,
      displayName: u.display_name,
      role: u.role,
      partnerId: u.partner_id,
      storeId: u.store_id,
      mustChangePassword: u.must_change_password,
    };
  }

  async login(req: Request, email: string, password: string): Promise<{ token: string; claims: AuthClaims }> {
    // Per address against trying many accounts; then per account and address, so a stranger cannot lock somebody out.
    const accountKey = `${req.ip} ${email}`;
    this.limit(req, this.throttle.take(`${req.ip}`, 30) || this.throttle.take(accountKey, 5));

    // Twice, because another sign-in may replace an old hash after this one has read it.
    for (let attempt = 0; attempt < 2; attempt++) {
      const found = await this.db.appPool.query(`SELECT * FROM auth_find_user($1)`, [email]);
      const u = found.rows[0];
      const valid = await verifyPassword(password, u?.password_hash ?? NO_USER_HASH);
      if (!u || !valid) break;
      const opened = await this.db.appPool.query(`SELECT auth_open_session($1, $2, $3) AS sid`, [
        u.id,
        u.password_hash,
        SESSION_SECONDS,
      ]);
      const sid = opened.rows[0].sid;
      const claims = sid && (await this.load(sid));
      if (!claims) continue;

      this.throttle.clear(accountKey);
      if (needsRehash(u.password_hash)) {
        await this.db.appPool.query(`SELECT auth_upgrade_hash($1, $2, $3)`, [
          u.id,
          u.password_hash,
          await hashPassword(password),
        ]);
      }
      return { token: signJwt({ sub: claims.sub, sid }, SESSION_SECONDS), claims };
    }
    throw new UnauthorizedException('Invalid email or password');
  }

  async logout(claims: AuthClaims): Promise<void> {
    await this.db.appPool.query(`SELECT auth_close_session($1)`, [claims.sid]);
  }

  async changePassword(req: Request, claims: AuthClaims, current: string, next: string): Promise<void> {
    const key = `password ${claims.sub}`;
    this.limit(req, this.throttle.take(key, 5));
    const found = await this.db.appPool.query(`SELECT * FROM auth_find_user($1)`, [claims.email]);
    const hash = found.rows[0]?.password_hash;
    // 403: the session itself is fine.
    if (!hash || !(await verifyPassword(current, hash))) {
      throw new ForbiddenException('The current password is wrong');
    }
    const changed = await this.db.appPool.query(`SELECT auth_change_password($1, $2, $3) AS done`, [
      claims.sid,
      hash,
      await hashPassword(next),
    ]);
    if (!changed.rows[0].done) throw new UnauthorizedException('The session has ended, please sign in again');
    this.throttle.clear(key);
  }

  private limit(req: Request, wait: number): void {
    if (wait === 0) return;
    req.res?.setHeader('Retry-After', String(wait));
    throw new HttpException(`Too many attempts, please wait ${wait} seconds`, 429);
  }
}
