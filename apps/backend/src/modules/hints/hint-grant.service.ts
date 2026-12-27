import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../config/configuration';
import { ConfigOverrideStore } from '../admin/config-override.store';
import { Features } from '../admin/features.schema';
import { HintGrantStore, PendingGrant } from './hint-grant.store';

/** Why a device received the balance it did (useful for support/logging). */
export type GrantSource = 'grant' | 'first_install' | 'returning';

export interface ClaimResult {
  /** Starting hint balance for this device on (re)install. */
  hints: number;
  source: GrantSource;
}

/**
 * Decides the starting hint balance for a device on (re)install, so the
 * device-local wallet can't be reset to the free 10 by uninstalling, and hands
 * a grant saved for a device to its installed app.
 *
 * Claim priority (highest first):
 *   1. `grant`         — device is in the manual Hint Grants allowlist → its
 *                        configured amount, on EVERY (re)install while listed.
 *   2. `returning`     — device already in the install ledger → 0 (no re-grant).
 *   3. `first_install` — brand-new device → the free-on-install count: the one set
 *                        in the admin screen, else the env's. The same number
 *                        GET /api/config shows.
 */
@Injectable()
export class HintGrantService {
  constructor(
    private readonly store: HintGrantStore,
    private readonly config: ConfigService,
    private readonly overrides: ConfigOverrideStore,
  ) {}

  async claim(deviceId: string): Promise<ClaimResult> {
    const granted = await this.store.grantFor(deviceId);
    if (granted !== undefined) {
      // Whitelist wins, even for a returning device — record it so removing the
      // grant later falls through to `returning` (0), not another free grant.
      await this.store.markSeen(deviceId);
      // This install starts with the grant, so a save still waiting for the
      // installed app has arrived: an app updated later must not apply it again.
      await this.store.markGrantDelivered(deviceId);
      return { hints: granted, source: 'grant' };
    }
    if (this.store.hasSeen(deviceId)) {
      return { hints: 0, source: 'returning' };
    }
    await this.store.markSeen(deviceId);
    return { hints: await this.freeOnInstall(), source: 'first_install' };
  }

  /**
   * The grant saved for this device that its installed app hasn't taken yet, or
   * `null`. The app sets its balance to `hints` once per `setAt`, then calls
   * {@link acknowledge}.
   */
  async pendingGrant(deviceId: string): Promise<PendingGrant | null> {
    return (await this.store.pendingGrant(deviceId)) ?? null;
  }

  /**
   * The app applied the grant saved at `setAt`. `acknowledged` is false when
   * that isn't the device's current save (it changed or was removed meanwhile);
   * the current one is then still offered.
   */
  async acknowledge(deviceId: string, setAt: string): Promise<{ acknowledged: boolean }> {
    return { acknowledged: await this.store.markGrantDelivered(deviceId, setAt) };
  }

  private async freeOnInstall(): Promise<number> {
    const env = this.config.get<AppConfig['features']>('app.features')! as Features;
    return (await this.overrides.effective(env)).hints.freeOnInstall;
  }
}
