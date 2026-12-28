import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { UsageStore } from './usage.store';

/** Usage counts for the operator (usage.json). AdminModule tells whose phone is an admin's. */
@Module({ imports: [AdminModule], providers: [UsageStore], exports: [UsageStore] })
export class UsageModule {}
