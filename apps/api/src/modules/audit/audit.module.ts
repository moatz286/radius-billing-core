import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { AuditController, AuditQueryService } from './audit.controller.js';
import { AuditService } from './audit.service.js';

@Global()
@Module({ imports: [DatabaseModule], controllers: [AuditController], providers: [AuditService, AuditQueryService], exports: [AuditService] })
export class AuditModule {}
