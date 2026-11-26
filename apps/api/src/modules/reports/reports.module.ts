import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { ReportsController } from './reports.controller.js';
import { ReportsService } from './reports.service.js';

@Module({ imports: [DatabaseModule], controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
