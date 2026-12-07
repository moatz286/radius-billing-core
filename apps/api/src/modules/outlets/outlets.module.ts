import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { BatchOutletController, OutletsController, OutletsService } from './outlets.js';

@Module({ imports: [DatabaseModule], controllers: [OutletsController, BatchOutletController], providers: [OutletsService] })
export class OutletsModule {}
