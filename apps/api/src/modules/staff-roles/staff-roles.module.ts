import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { StaffRolesController, StaffRolesService } from './staff-roles.js';

@Module({ imports: [DatabaseModule], controllers: [StaffRolesController], providers: [StaffRolesService] })
export class StaffRolesModule {}
