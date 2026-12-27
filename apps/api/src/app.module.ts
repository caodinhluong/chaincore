import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AppController } from './app.controller';
import { RlsDbService } from './db/rls.service';
import { SseEventService } from './events/sse.service';
import { KafkaStreamService } from './kafka/kafka.service';
import { PgErrorFilter } from './pg-error.filter';

@Module({
  controllers: [AppController],
  providers: [RlsDbService, SseEventService, KafkaStreamService, { provide: APP_FILTER, useClass: PgErrorFilter }],
})
export class AppModule {}
