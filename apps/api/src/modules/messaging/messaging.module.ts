import { Module } from '@nestjs/common';
import { CryptoModule } from '@app/crypto';
import { DatabaseModule } from '@app/database';
import { MessagingController, MessagingService } from './messaging.js';

@Module({ imports: [DatabaseModule, CryptoModule], controllers: [MessagingController], providers: [MessagingService] })
export class MessagingModule {}
