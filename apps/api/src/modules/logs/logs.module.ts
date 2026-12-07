import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { LogsController } from './logs.controller.js';
import { LogsService } from './logs.service.js';

@Module({ imports: [DatabaseModule], controllers: [LogsController], providers: [LogsService] })
export class LogsModule {}
