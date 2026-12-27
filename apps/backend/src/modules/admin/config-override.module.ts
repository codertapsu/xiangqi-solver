import { Module } from '@nestjs/common';
import { ConfigOverrideStore } from './config-override.store';

/**
 * The admin's remote-config override, on its own so that both AdminModule and
 * HintsModule (which AdminModule imports) can use the one instance: it caches
 * the file and queues its writes.
 */
@Module({ providers: [ConfigOverrideStore], exports: [ConfigOverrideStore] })
export class ConfigOverrideModule {}
