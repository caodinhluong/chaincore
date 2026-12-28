import { Inject, type MiddlewareConsumer, Module, type NestModule, type OnModuleDestroy } from '@nestjs/common';
import { APP_FILTER, HttpAdapterHost } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { AppController } from './app.controller';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { CatalogController } from './catalog.controller';
import { RlsDbService } from './db/rls.service';
import { RoyaltyController } from './royalty.controller';
import { SseEventService } from './events/sse.service';
import { KafkaStreamService } from './kafka/kafka.service';
import { PgErrorFilter } from './pg-error.filter';

@Module({
  controllers: [AuthController, AppController, RoyaltyController, CatalogController, AdminController],
  providers: [RlsDbService, AuthService, AdminService, SseEventService, KafkaStreamService, { provide: APP_FILTER, useClass: PgErrorFilter }],
})
export class AppModule implements NestModule, OnModuleDestroy {
  private stopping = false;

  constructor(@Inject(HttpAdapterHost) private readonly http: HttpAdapterHost) {}

  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply((_req: Request, res: Response, next: NextFunction) => {
        if (this.stopping) res.setHeader('Connection', 'close');
        next();
      })
      .forRoutes('{*path}');
  }

  /** The server stops once all connections are closed. A proxy that keeps using one would hold it up forever. */
  onModuleDestroy() {
    this.stopping = true;
    setTimeout(() => this.http.httpAdapter.getHttpServer().closeAllConnections(), 4_000).unref();
  }
}
