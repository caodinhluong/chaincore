import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { RlsDbService } from './db/rls.service';
import { KafkaStreamService } from './kafka/kafka.service';

@Module({
  controllers: [AppController],
  providers: [RlsDbService, KafkaStreamService],
})
export class AppModule {}
