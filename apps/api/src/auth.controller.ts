import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from './auth.service';
import type { AuthClaims } from './engines/auth.engine';
import { newPassword, readBody, secret, text } from './engines/input.engine';

type RequestHeaders = Record<string, string | undefined>;

const publicUser = ({ sub, email, displayName, role, partnerId, storeId, mustChangePassword }: AuthClaims) => ({
  id: sub,
  email,
  displayName,
  role,
  partnerId,
  storeId,
  mustChangePassword,
});

@Controller('/v1/auth')
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Post('login')
  @HttpCode(200)
  async login(@Body() rawBody: unknown, @Req() req: Request) {
    const body = readBody(rawBody, ['email', 'password']);
    const { token, claims } = await this.auth.login(req, text(body, 'email', 1, 254).toLowerCase(), secret(body, 'password'));
    return { token, user: publicUser(claims) };
  }

  @Get('me')
  async me(@Headers() headers: RequestHeaders) {
    return { user: publicUser(await this.auth.require(headers, { beforePasswordChange: true })) };
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Headers() headers: RequestHeaders) {
    await this.auth.logout(await this.auth.require(headers, { beforePasswordChange: true }));
  }

  @Post('password')
  @HttpCode(204)
  async changePassword(@Body() rawBody: unknown, @Headers() headers: RequestHeaders, @Req() req: Request) {
    const claims = await this.auth.require(headers, { beforePasswordChange: true });
    const body = readBody(rawBody, ['currentPassword', 'newPassword']);
    const current = secret(body, 'currentPassword');
    const next = newPassword(body, 'newPassword', claims.email);
    if (next === current) throw new BadRequestException('The new password must differ from the current one');
    await this.auth.changePassword(req, claims, current, next);
  }
}
