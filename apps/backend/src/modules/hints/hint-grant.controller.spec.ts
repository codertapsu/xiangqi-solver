import { BadRequestException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { DeviceRateLimitGuard } from '../../common/guards/device-rate-limit.guard';
import { HintGrantController } from './hint-grant.controller';
import { HintGrantService } from './hint-grant.service';

const DEVICE = 'device-CTRL0001';

function makeController() {
  const service = {
    claim: jest.fn().mockResolvedValue({ hints: 10, source: 'first_install' }),
    pendingGrant: jest.fn().mockResolvedValue(null),
    acknowledge: jest.fn().mockResolvedValue({ acknowledged: true }),
  };
  return {
    service,
    controller: new HintGrantController(service as unknown as HintGrantService),
  };
}

async function errorCode(run: () => unknown): Promise<string | undefined> {
  try {
    await run();
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    return ((e as BadRequestException).getResponse() as { code?: string }).code;
  }
  throw new Error('expected a 400');
}

describe('HintGrantController', () => {
  it.each([
    ['claim', (c: HintGrantController, id?: string) => c.claim(id)],
    ['grant', (c: HintGrantController, id?: string) => c.grant(id)],
    [
      'grant/ack',
      (c: HintGrantController, id?: string) => c.acknowledge(id, { setAt: '2026-12-13T00:00:00Z' }),
    ],
  ])('%s needs a valid x-device-id', async (_route, call) => {
    const { controller, service } = makeController();
    for (const id of [undefined, '', 'short', 'x'.repeat(257)]) {
      expect(await errorCode(() => call(controller, id))).toBe('INVALID_DEVICE_ID');
    }
    expect(service.claim).not.toHaveBeenCalled();
    expect(service.pendingGrant).not.toHaveBeenCalled();
    expect(service.acknowledge).not.toHaveBeenCalled();
  });

  it('wraps the waiting grant (or null) for the app', async () => {
    const { controller, service } = makeController();
    expect(await controller.grant(` ${DEVICE} `)).toEqual({ grant: null });
    service.pendingGrant.mockResolvedValueOnce({ hints: 40, setAt: '2026-12-13T08:00:00.000Z' });
    expect(await controller.grant(DEVICE)).toEqual({
      grant: { hints: 40, setAt: '2026-12-13T08:00:00.000Z' },
    });
    expect(service.pendingGrant).toHaveBeenCalledWith(DEVICE);
  });

  it.each([[undefined], [{}], [{ setAt: '' }], [{ setAt: 42 }], [{ setAt: 'x'.repeat(65) }]])(
    'refuses an acknowledgement without the save it is for (%j)',
    async (body) => {
      const { controller, service } = makeController();
      expect(await errorCode(() => controller.acknowledge(DEVICE, body))).toBe('INVALID_GRANT_ACK');
      expect(service.acknowledge).not.toHaveBeenCalled();
    },
  );

  it('passes the acknowledged save on', async () => {
    const { controller, service } = makeController();
    expect(await controller.acknowledge(DEVICE, { setAt: ' 2026-12-13T08:00:00.000Z ' })).toEqual({
      acknowledged: true,
    });
    expect(service.acknowledge).toHaveBeenCalledWith(DEVICE, '2026-12-13T08:00:00.000Z');
  });

  it('keeps the per-device cap on the install claim only', () => {
    const guardsOf = (handler: unknown) =>
      (Reflect.getMetadata(GUARDS_METADATA, handler as object) as unknown[] | undefined) ?? [];
    const proto = HintGrantController.prototype;
    expect(guardsOf(proto.claim)).toEqual([DeviceRateLimitGuard]);
    expect(guardsOf(proto.grant)).toEqual([]);
    expect(guardsOf(proto.acknowledge)).toEqual([]);
    expect(Reflect.getMetadata(GUARDS_METADATA, HintGrantController)).toBeUndefined();
  });
});
