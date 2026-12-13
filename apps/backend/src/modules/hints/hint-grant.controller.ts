import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { DeviceRateLimitGuard } from '../../common/guards/device-rate-limit.guard';
import { ClaimResult, HintGrantService } from './hint-grant.service';
import { PendingGrant } from './hint-grant.store';

/**
 * Hint endpoints, keyed by the stable `x-device-id` header (the same id the
 * per-device rate limit uses). Returned under the standard `{ success, data }`
 * envelope.
 *
 * - `POST claim` — the install grant. The app calls it ONCE on first launch
 *   (before seeding its device-local wallet) to learn how many hints this
 *   install starts with, so a reinstall on the same device doesn't re-grant the
 *   free hints — unless the device is in the manual "Hint Grants" allowlist.
 *   Guarded by [DeviceRateLimitGuard] (per-device cap) on top of the global
 *   per-IP throttler, so one device/IP can't hammer it to bloat the ledger.
 * - `GET grant` / `POST grant/ack` — a grant an admin saved for the device,
 *   which the installed app (1.2 and later) applies to its balance once per save
 *   and then acknowledges. Read-only or a no-op unless a save is waiting, so
 *   only the global per-IP throttler applies.
 */
@ApiTags('hints')
@Controller('hints')
export class HintGrantController {
  constructor(private readonly grants: HintGrantService) {}

  @Post('claim')
  @UseGuards(DeviceRateLimitGuard)
  claim(@Headers('x-device-id') deviceId?: string): Promise<ClaimResult> {
    return this.grants.claim(this.deviceIdOf(deviceId));
  }

  /** The grant save waiting for this device's installed app, or `null`. */
  @Get('grant')
  async grant(@Headers('x-device-id') deviceId?: string): Promise<{ grant: PendingGrant | null }> {
    return { grant: await this.grants.pendingGrant(this.deviceIdOf(deviceId)) };
  }

  /** The app applied the grant saved at `setAt`: stop offering it. */
  @Post('grant/ack')
  acknowledge(
    @Headers('x-device-id') deviceId: string | undefined,
    @Body() body: { setAt?: unknown } | undefined,
  ): Promise<{ acknowledged: boolean }> {
    const id = this.deviceIdOf(deviceId);
    const setAt = typeof body?.setAt === 'string' ? body.setAt.trim() : '';
    if (!setAt || setAt.length > 64) {
      throw new BadRequestException({
        message: 'setAt (the grant save the app applied) is required.',
        code: 'INVALID_GRANT_ACK',
      });
    }
    return this.grants.acknowledge(id, setAt);
  }

  private deviceIdOf(deviceId: string | undefined): string {
    const id = (deviceId ?? '').trim();
    if (id.length < 8 || id.length > 256) {
      throw new BadRequestException({
        message: 'A valid x-device-id header (8–256 chars) is required.',
        code: 'INVALID_DEVICE_ID',
      });
    }
    return id;
  }
}
