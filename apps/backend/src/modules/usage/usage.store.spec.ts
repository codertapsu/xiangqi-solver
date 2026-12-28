import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminService } from '../admin/admin.service';
import { AnsweredRead, UsageDay, UsageStore } from './usage.store';

const PHONE = 'JsGq+sH8DLHzw86iMf20eJsmmH3dLezoeAlhNPJl60w=';
const ADMIN = 'AdminsOwnPhone+sH8DLHzw86iMf20eJsmmH3dLezo=';

describe('UsageStore', () => {
  let dir: string;
  let store: UsageStore;
  let warn: jest.SpyInstance;

  const file = (): string => join(dir, 'usage.json');
  const read = (more: Partial<AnsweredRead> = {}): AnsweredRead => ({
    ms: 2_340,
    board: true,
    notes: 0,
    misplaced: 0,
    cloud: false,
    ...more,
  });
  const days = async (): Promise<Record<string, UsageDay>> => {
    await store.onModuleDestroy();
    return JSON.parse(await readFile(file(), 'utf8')) as Record<string, UsageDay>;
  };

  beforeEach(async () => {
    // Only the date is faked: the store writes real files.
    jest.useFakeTimers({
      now: new Date('2026-12-28T16:59:00Z'), // 23:59 in Vietnam
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'queueMicrotask'],
    });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    dir = await mkdtemp(join(tmpdir(), 'xiangqi-usage-'));
    await writeFile(join(dir, 'admins.json'), JSON.stringify({ _comment: 'x', [ADMIN]: 'me' }));
    const config = { get: () => ({ dataDir: dir }) } as unknown as ConfigService;
    store = new UsageStore(config, new AdminService(config));
  });

  afterEach(async () => {
    await store.onModuleDestroy();
    jest.useRealTimers();
    warn.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  it('counts the pictures of a day, per phone and in order', async () => {
    store.answered(PHONE, read({ board: false, ms: 1_230 }));
    store.answered(PHONE, read());
    store.answered('another-phone', read({ notes: 2, misplaced: 1 }));
    store.answered(undefined, read({ cloud: true, ms: 8_000 }));
    store.failed(PHONE);

    const { users, admin } = (await days())['2026-12-28'];
    expect(users).toMatchObject({ reads: 4, notes: 1, misplaced: 1, cloud: 1, failed: 1 });
    expect(users.seconds).toEqual([1.2, 2.3, 2.3, 8]);
    expect(Object.values(users.phones).sort()).toEqual(['B', 'B', 'xB']);
    expect(admin).toEqual({ reads: 0, tokens: {} });
  });

  it('starts a new day at midnight in Vietnam, a line per day', async () => {
    store.answered(PHONE, read());
    jest.setSystemTime(new Date('2026-12-28T17:00:00Z'));
    store.answered(PHONE, read());

    expect(Object.keys(await days())).toEqual(['_about', '2026-12-28', '2026-12-29']);
    expect((await readFile(file(), 'utf8')).trim().split('\n')).toHaveLength(5); // with { and }
  });

  it("adds up tokens by speed, and counts a prepared conversation as nobody's wait", async () => {
    const tokens = { input: 2, cacheWrite: 100, cacheRead: 50, output: 30 };
    store.used(PHONE, { tokens, speed: 'fast', firstTokenMs: 1_480 });
    store.used(PHONE, { tokens, speed: 'fast', firstTokenMs: 900, prepared: true });
    store.used(PHONE, { tokens: { output: 5 } });

    const { users } = (await days())['2026-12-28'];
    expect(users.tokens).toEqual({
      fast: { input: 4, cacheWrite: 200, cacheRead: 100, output: 60 },
      standard: { input: 0, cacheWrite: 0, cacheRead: 0, output: 5 },
    });
    expect(users).toMatchObject({ reads: 0, prepared: 1, firstToken: [1.5] });
  });

  it("counts an admin's own phone apart, and test devices not at all", async () => {
    store.answered(ADMIN, read());
    store.used(ADMIN, { tokens: { output: 7 }, speed: 'fast', firstTokenMs: 800 });
    store.failed(ADMIN);
    store.answered('probe-local-vision-2026-12-28', read());
    store.answered(PHONE, read());

    const { users, admin } = (await days())['2026-12-28'];
    expect(admin).toMatchObject({ reads: 1, tokens: { fast: { output: 7 } } });
    expect(users).toMatchObject({ reads: 1, failed: 0, firstToken: [], tokens: {} });
    expect(Object.keys(users.phones)).toHaveLength(1);
  });

  it('stores no device ID', async () => {
    store.answered(PHONE, read());
    await store.onModuleDestroy();
    const text = await readFile(file(), 'utf8');
    expect(text.toLowerCase()).not.toContain(PHONE.slice(0, 6).toLowerCase());
    expect(text).toMatch(/"[0-9a-f]{8}":"B"/);
  });

  it('loses none of many reads at once', async () => {
    for (let i = 0; i < 50; i++) store.answered(`phone-number-${i % 5}`, read());
    const { users } = (await days())['2026-12-28'];
    expect(users.reads).toBe(50);
    expect(Object.values(users.phones).map((marks) => marks.length)).toEqual([10, 10, 10, 10, 10]);
  });

  it('keeps what was edited by hand, and leaves a broken file alone', async () => {
    await writeFile(file(), '{"_note": "mine", "2026-12-01": {"users": {}, "admin": {}}}');
    store.answered(PHONE, read());
    expect(Object.keys(await days())).toEqual(['_note', '2026-12-01', '2026-12-28']);

    await writeFile(file(), '{"2026-12-01": oops');
    store.answered(PHONE, read());
    await store.onModuleDestroy();
    expect(await readFile(file(), 'utf8')).toBe('{"2026-12-01": oops');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Usage was not recorded'));
  });
});
