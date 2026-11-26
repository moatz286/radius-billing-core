import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { SessionsController } from './sessions.controller.js';
import { SessionsService } from './sessions.service.js';

@Module({ imports: [DatabaseModule], controllers: [SessionsController], providers: [SessionsService] })
export class SessionsModule {}
