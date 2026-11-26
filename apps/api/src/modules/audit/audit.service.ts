import { Injectable } from '@nestjs/common';
import { DatabaseService, type Prisma } from '@app/database';

export interface AuditEntry {
  tenantId: string | null;
  /** A user id, or 'system'. */
  actor: string;
  action: string;
  entity: string;
  entityId: string;
  meta?: Prisma.InputJsonValue;
}

/** Who did what. Write it in the same transaction as the change when it must not be lost: pass `tx`. */
@Injectable()
export class AuditService {
  constructor(private readonly db: DatabaseService) {}

  record(entry: AuditEntry, tx: Pick<DatabaseService, 'auditLog'> = this.db) {
    return tx.auditLog.create({ data: { ...entry, meta: entry.meta ?? undefined } });
  }
}
