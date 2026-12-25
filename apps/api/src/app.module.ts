import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { RlsDbService } from './db/rls.service';
import { SseEventService } from './events/sse.service';
import { KafkaStreamService } from './kafka/kafka.service';

@Module({
  controllers: [AppController],
  providers: [RlsDbService, SseEventService, KafkaStreamService],
})
export class AppModule {}
