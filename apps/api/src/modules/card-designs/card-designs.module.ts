import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { BatchPrintController, CardDesignsController, CardDesignsService } from './card-designs.js';

@Module({ imports: [DatabaseModule], controllers: [CardDesignsController, BatchPrintController], providers: [CardDesignsService] })
export class CardDesignsModule {}
