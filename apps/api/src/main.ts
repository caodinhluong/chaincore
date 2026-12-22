import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors({ origin: '*' });
  const port = Number(process.env.API_PORT || 8087);
  await app.listen(port, '0.0.0.0');
  console.log(`ChainCore NestJS RLS + Redpanda API listening on :${port}`);
}

bootstrap();
