import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { AuditService } from './audit.service.js';

@Global()
@Module({ imports: [DatabaseModule], providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
