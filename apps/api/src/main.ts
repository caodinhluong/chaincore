import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { getJwtSecret } from './engines/auth.engine';

async function bootstrap() {
  getJwtSecret(); // refuse to start without one
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // How many reverse proxies stand in front. Only their X-Forwarded-For entries tell the client address.
  app.set('trust proxy', Number(process.env.TRUSTED_PROXY_HOPS || 0));
  app.disable('x-powered-by');
  app.enableCors({
    origin: (process.env.WEB_ORIGINS || 'http://localhost:3003,http://127.0.0.1:3003')
      .split(',')
      .map((origin) => origin.trim()),
  });
  app.enableShutdownHooks();
  const port = Number(process.env.API_PORT || 8087);
  await app.listen(port, '0.0.0.0');
  console.log(`ChainCore NestJS RLS + Redpanda API listening on :${port}`);
}

bootstrap().catch((err) => {
  console.error(`ChainCore API could not start: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
