import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { ConfigOverrideStore } from '../admin/config-override.store';
import { Features } from '../admin/features.schema';
import { HintGrantStore } from './hint-grant.store';
import { HintGrantService } from './hint-grant.service';

function fakeConfig(dir: string, freeOnInstall = 10): ConfigService {
  return {
    get: (key: string) => {
      if (key === 'app.hints') return { dataDir: dir };
      if (key === 'app.features') return { hints: { freeOnInstall } };
      return undefined;
    },
  } as unknown as ConfigService;
}

async function makeService(dir: string, freeOnInstall = 10) {
  const config = fakeConfig(dir, freeOnInstall);
  const store = new HintGrantStore(config);
  await store.onModuleInit();
  const overrides = new ConfigOverrideStore(config);
  return { store, overrides, service: new HintGrantService(store, config, overrides) };
}

describe('HintGrantService', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hint-grants-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('grants the free starter hints on first install, then 0 on reinstall', async () => {
    const { service } = await makeService(dir, 10);
    expect(await service.claim('device-AAAAAAAA')).toEqual({
      hints: 10,
      source: 'first_install',
    });
    expect(await service.claim('device-AAAAAAAA')).toEqual({
      hints: 0,
      source: 'returning',
    });
  });

  it('records installs durably (a fresh store sees a returning device)', async () => {
    const a = await makeService(dir);
    await a.service.claim('device-PERSIST'); // claim awaits the atomic write
    const b = await makeService(dir);
    expect(await b.service.claim('device-PERSIST')).toEqual({
      hints: 0,
      source: 'returning',
    });
  });

  it('a manual grant overrides the ledger and applies on every reinstall', async () => {
    const { service } = await makeService(dir, 10);
    // Already seen → would be 0...
    await service.claim('device-VIP');
    expect((await service.claim('device-VIP')).source).toBe('returning');
    // ...until we add it to grants.json (re-read live, no restart):
    await fs.writeFile(
      path.join(dir, 'grants.json'),
      JSON.stringify({ 'device-VIP': 1000 }),
      'utf8',
    );
    expect(await service.claim('device-VIP')).toEqual({ hints: 1000, source: 'grant' });
    // and it keeps granting while it stays listed:
    expect(await service.claim('device-VIP')).toEqual({ hints: 1000, source: 'grant' });
  });

  it('ignores comment keys and malformed grant values', async () => {
    const { service } = await makeService(dir, 10);
    await fs.writeFile(
      path.join(dir, 'grants.json'),
      JSON.stringify({ _comment: 'note', 'device-BAD': 'notanumber', 'device-OK': 50 }),
      'utf8',
    );
    expect((await service.claim('device-OK')).hints).toBe(50);
    // device-BAD has a non-numeric value → not listed → falls through to first install.
    expect(await service.claim('device-BAD')).toEqual({ hints: 10, source: 'first_install' });
  });

  it('honors the configured free-on-install count', async () => {
    const { service } = await makeService(dir, 25);
    expect((await service.claim('device-NEW1234')).hints).toBe(25);
  });

  it("gives new installs the admin screen's number at once, and the env's after a reset", async () => {
    const { service, overrides } = await makeService(dir, 10);
    const features: Features = {
      ads: { banner: true, appOpen: false, rewarded: false, useReal: true },
      hints: { freeOnInstall: 5, ownKeyDivisor: 3 },
      onDevice: { enabled: true, visionModel: 'gpt-5.4', netUrl: '', netBytes: 0 },
      history: { storedScreenshotsMax: 20 },
      ui: {
        backend: false,
        providers: false,
        engineTuning: false,
        visionModel: false,
        licenses: true,
        deviceId: true,
      },
      appIcon: { variant: 'auto' },
    };

    expect((await service.claim('device-ENV00001')).hints).toBe(10);
    await overrides.set(features);
    expect((await service.claim('device-ADMIN001')).hints).toBe(5);
    await overrides.clear();
    expect((await service.claim('device-ENV00002')).hints).toBe(10);
  });

  it('fails closed when the install can not be persisted (rolls back in memory)', async () => {
    const { store, service } = await makeService(dir);
    // The data dir vanishes after init → the atomic write can't land.
    await fs.rm(dir, { recursive: true, force: true });
    await expect(service.claim('device-ZZZZZZZZ')).rejects.toBeDefined();
    // Rolled back, so it isn't wrongly treated as already-seen.
    expect(store.hasSeen('device-ZZZZZZZZ')).toBe(false);
  });

  it('refuses to boot on a corrupt installs.json (never silently re-grants)', async () => {
    await fs.writeFile(path.join(dir, 'installs.json'), '{ not valid json', 'utf8');
    const store = new HintGrantStore(fakeConfig(dir));
    await expect(store.onModuleInit()).rejects.toThrow(/corrupt/i);
  });

  describe('a grant saved for the installed app', () => {
    const grantsPath = () => path.join(dir, 'grants.json');
    const readGrantsFile = async () =>
      JSON.parse(await fs.readFile(grantsPath(), 'utf8')) as Record<string, unknown>;
    /** Saves made in the same millisecond would share a setAt. */
    const nextMillisecond = () => new Promise((resolve) => setTimeout(resolve, 2));

    it('waits for the app until the app acknowledges that save', async () => {
      const { store, service } = await makeService(dir);
      const saved = await store.setGrant('device-SAVED01', 40);

      expect(await service.pendingGrant('device-SAVED01')).toEqual({
        hints: 40,
        setAt: saved.setAt,
      });
      expect(await service.acknowledge('device-SAVED01', saved.setAt!)).toEqual({
        acknowledged: true,
      });
      expect(await service.pendingGrant('device-SAVED01')).toBeNull();
      // A repeated acknowledgement (the first answer was lost) is still yes.
      expect(await service.acknowledge('device-SAVED01', saved.setAt!)).toEqual({
        acknowledged: true,
      });
      // The delivery is on disk, so a restart doesn't offer the save again.
      const restarted = await makeService(dir);
      expect(await restarted.service.pendingGrant('device-SAVED01')).toBeNull();
    });

    it('offers each new save, and an acknowledgement of an older save does not count', async () => {
      const { store, service } = await makeService(dir);
      const first = await store.setGrant('device-RESAVE1', 40);
      await nextMillisecond();
      const second = await store.setGrant('device-RESAVE1', 60);

      expect(await service.acknowledge('device-RESAVE1', first.setAt!)).toEqual({
        acknowledged: false,
      });
      expect(await service.pendingGrant('device-RESAVE1')).toEqual({
        hints: 60,
        setAt: second.setAt,
      });
      await service.acknowledge('device-RESAVE1', second.setAt!);
      // Saving the same amount again sends it again (a top-up back to 60).
      await nextMillisecond();
      const third = await store.setGrant('device-RESAVE1', 60);
      expect(await service.pendingGrant('device-RESAVE1')).toEqual({
        hints: 60,
        setAt: third.setAt,
      });
    });

    it('is delivered by an install claim, so an app updated later does not apply it again', async () => {
      const { store, service } = await makeService(dir);
      await store.setGrant('device-REINST1', 25);

      expect(await service.claim('device-REINST1')).toEqual({ hints: 25, source: 'grant' });
      expect(await service.pendingGrant('device-REINST1')).toBeNull();
      expect(await service.claim('device-REINST1')).toEqual({ hints: 25, source: 'grant' });
    });

    it('is never offered for a hand-written number, which stays reinstall-only', async () => {
      await fs.writeFile(grantsPath(), JSON.stringify({ 'device-NUMBER1': 30 }), 'utf8');
      const { store, service } = await makeService(dir);

      expect(await service.pendingGrant('device-NUMBER1')).toBeNull();
      expect(await service.acknowledge('device-NUMBER1', '2026-12-13T00:00:00.000Z')).toEqual({
        acknowledged: false,
      });
      expect(await service.claim('device-NUMBER1')).toEqual({ hints: 30, source: 'grant' });
      // The claim didn't turn it into a save either.
      expect((await readGrantsFile())['device-NUMBER1']).toBe(30);
      expect(await store.allGrants()).toEqual({ 'device-NUMBER1': 30 });
    });

    it('reads hand-written saves: waiting, already delivered, or with an unreadable setAt', async () => {
      await fs.writeFile(
        grantsPath(),
        JSON.stringify({
          'device-HANDSET': { hints: 5, setAt: '2026-12-01T00:00:00Z' },
          'device-HANDGOT': {
            hints: 6,
            setAt: '2026-12-01T00:00:00Z',
            deliveredAt: '2026-12-02T00:00:00Z',
          },
          'device-HANDNEW': {
            hints: 7,
            setAt: '2026-12-03T00:00:00Z',
            deliveredAt: '2026-12-02T00:00:00Z',
          },
          'device-HANDBAD': { hints: 8, setAt: 'tomorrow-ish' },
          'device-NOHINTS': { setAt: '2026-12-01T00:00:00Z' },
        }),
        'utf8',
      );
      const { service } = await makeService(dir);

      expect(await service.pendingGrant('device-HANDSET')).toEqual({
        hints: 5,
        setAt: '2026-12-01T00:00:00Z',
      });
      expect(await service.pendingGrant('device-HANDGOT')).toBeNull();
      // Delivered before it was saved again: the newer save waits.
      expect(await service.pendingGrant('device-HANDNEW')).toEqual({
        hints: 7,
        setAt: '2026-12-03T00:00:00Z',
      });
      // An unreadable setAt leaves a reinstall-only grant.
      expect(await service.pendingGrant('device-HANDBAD')).toBeNull();
      expect(await service.claim('device-HANDBAD')).toEqual({ hints: 8, source: 'grant' });
      // No hints: not a grant at all.
      expect(await service.claim('device-NOHINTS')).toEqual({
        hints: 10,
        source: 'first_install',
      });
    });

    it('records a delivery no earlier than a hand-written setAt ahead of the clock', async () => {
      const future = new Date(Date.now() + 86_400_000).toISOString();
      await fs.writeFile(
        grantsPath(),
        JSON.stringify({ 'device-FUTURE1': { hints: 9, setAt: future } }),
        'utf8',
      );
      const { service } = await makeService(dir);

      expect(await service.acknowledge('device-FUTURE1', future)).toEqual({ acknowledged: true });
      expect(await service.pendingGrant('device-FUTURE1')).toBeNull();
    });

    it('keeps the file in the form each grant came in, comments included', async () => {
      await fs.writeFile(
        grantsPath(),
        JSON.stringify({ _note: 'comped after a phone change', 'device-NUMBER2': 12 }),
        'utf8',
      );
      const { store } = await makeService(dir);
      const saved = await store.setGrant('device-SAVED02', 3.9);

      expect(await readGrantsFile()).toEqual({
        _note: 'comped after a phone change',
        'device-NUMBER2': 12,
        'device-SAVED02': { hints: 3, setAt: saved.setAt },
      });
      // App versions up to 1.1 read the list as bare numbers.
      expect(await store.allGrants()).toEqual({ 'device-NUMBER2': 12, 'device-SAVED02': 3 });
      expect(await store.grantDetails()).toEqual({
        'device-NUMBER2': { hints: 12 },
        'device-SAVED02': { hints: 3, setAt: saved.setAt },
      });
    });

    it('keeps offering the save when its delivery can not be written', async () => {
      const { store, service } = await makeService(dir);
      const saved = await store.setGrant('device-NOWRITE', 15);
      // The next grants.json write can't land: its temp path is a directory.
      await fs.mkdir(path.join(dir, 'grants.json.tmp'));

      await expect(service.acknowledge('device-NOWRITE', saved.setAt!)).rejects.toBeDefined();
      expect(await service.pendingGrant('device-NOWRITE')).toEqual({
        hints: 15,
        setAt: saved.setAt,
      });
    });

    it('is no longer offered once the grant is removed', async () => {
      const { store, service } = await makeService(dir);
      const saved = await store.setGrant('device-REMOVED', 20);
      await store.removeGrant('device-REMOVED');

      expect(await service.pendingGrant('device-REMOVED')).toBeNull();
      expect(await service.acknowledge('device-REMOVED', saved.setAt!)).toEqual({
        acknowledged: false,
      });
    });
  });
});
