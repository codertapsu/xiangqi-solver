import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GROUPING_CHECK_CLIENT_ID,
  GROUPING_RECHECK_MS,
  LocalClaudeGroupingCheck,
} from './local-claude-grouping.check';

const BASE = 'http://127.0.0.1:5612';

function configWith(ai: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string) =>
      key === 'app.ai'
        ? {
            localVisionProvider: 'claude',
            localClaudeUrl: `${BASE}/`,
            localClaudeToken: 'secret-key',
            ...ai,
          }
        : undefined,
  } as unknown as ConfigService;
}

/** Mother Claude's answer to `GET /v1/conversations`: the folder's, newest first. */
function listed(...ids: string[]): Response {
  return new Response(
    JSON.stringify({
      data: ids.map((id) => ({ id, type: 'conversation', status: 'idle' })),
      has_more: false,
      first_id: ids[0] ?? null,
      last_id: ids[ids.length - 1] ?? null,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function apiError(status: number, type: string, text: string, code?: string): Response {
  return new Response(
    JSON.stringify({ type: 'error', error: { type, message: text, ...(code ? { code } : {}) } }),
    { status, headers: { 'content-type': 'application/json' } },
  );
}

interface Call {
  url: string;
  options: RequestInit;
}

/** Answers each request with the next scripted response (the last one repeats). */
function scriptFetch(responses: (Response | Error | Promise<Response>)[]): Call[] {
  const calls: Call[] = [];
  let index = 0;
  global.fetch = jest.fn().mockImplementation((url: string, options: RequestInit) => {
    calls.push({ url, options });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (next instanceof Error) return Promise.reject(next);
    if (next instanceof Response) return Promise.resolve(next.clone());
    return next;
  }) as unknown as typeof fetch;
  return calls;
}

describe('LocalClaudeGroupingCheck', () => {
  const realFetch = global.fetch;
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date('2026-12-14T19:00:00Z'),
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'setTimeout', 'clearTimeout'],
    });
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  const logged = (spy: jest.SpyInstance): string =>
    spy.mock.calls.map((args: unknown[]) => String(args[0])).join('\n');

  it('does nothing unless Local Claude is the local bridge', async () => {
    const calls = scriptFetch([listed()]);
    const check = new LocalClaudeGroupingCheck(configWith({ localVisionProvider: 'codex' }));

    check.onApplicationBootstrap();
    await check.afterAnsweredRead();

    expect(calls).toHaveLength(0);
  });

  it('lists the conversations of a folder no read goes to, with the key, at startup', async () => {
    const calls = scriptFetch([listed()]);
    const check = new LocalClaudeGroupingCheck(configWith());

    check.onApplicationBootstrap();
    await check.settled();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/v1/conversations?limit=1`);
    expect(calls[0].options.method).toBe('GET');
    expect(calls[0].options.body).toBeUndefined();
    expect(calls[0].options.headers).toEqual({
      'anthropic-version': '2023-06-01',
      'X-Client-Id': GROUPING_CHECK_CLIENT_ID,
      Authorization: 'Bearer secret-key',
    });
    // An empty folder only fits reads kept apart; the first answered read proves it.
    expect(logged(logSpy)).toContain('Checked again after the first answered read');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('sends no key when none is configured', async () => {
    const calls = scriptFetch([listed()]);
    const check = new LocalClaudeGroupingCheck(configWith({ localClaudeToken: '' }));

    check.onApplicationBootstrap();
    await check.settled();

    expect(calls[0].options.headers).not.toHaveProperty('Authorization');
  });

  it('warns when that folder lists a conversation: every device would share one', async () => {
    scriptFetch([listed('0b0c5c1e-1f4a-4c55-9a3e-6a2f1c0d9e11')]);
    const check = new LocalClaudeGroupingCheck(configWith());

    await check.afterAnsweredRead();

    expect(logged(warnSpy)).toContain('does NOT keep reads apart by device');
    expect(logged(warnSpy)).toContain('"Tell clients apart by" to the X-Client-Id header');
  });

  it("warns with Mother Claude's reason when the check is refused", async () => {
    scriptFetch([
      apiError(401, 'authentication_error', 'This server needs an API key.', 'api_key_required'),
    ]);
    const check = new LocalClaudeGroupingCheck(configWith());

    check.onApplicationBootstrap();
    await check.settled();

    expect(logged(warnSpy)).toContain('could not check');
    expect(logged(warnSpy)).toContain('HTTP 401, api_key_required');
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('warns, and never throws, when Mother Claude cannot be reached', async () => {
    scriptFetch([new TypeError('fetch failed')]);
    const check = new LocalClaudeGroupingCheck(configWith());

    await expect(check.afterAnsweredRead()).resolves.toBeUndefined();

    expect(logged(warnSpy)).toContain('could not check');
    expect(logged(warnSpy)).toContain('fetch failed');
  });

  it('checks again after the first answered read, then at most once an hour', async () => {
    const calls = scriptFetch([listed()]);
    const check = new LocalClaudeGroupingCheck(configWith());

    check.onApplicationBootstrap();
    await check.settled();
    await check.afterAnsweredRead();
    expect(calls).toHaveLength(2);
    expect(logged(logSpy)).toContain('keeps reads apart by device');

    await check.afterAnsweredRead();
    jest.setSystemTime(Date.now() + GROUPING_RECHECK_MS - 1);
    await check.afterAnsweredRead();
    expect(calls).toHaveLength(2);

    jest.setSystemTime(Date.now() + 1);
    logSpy.mockClear();
    await check.afterAnsweredRead();
    expect(calls).toHaveLength(3);
    // A later check that finds nothing wrong says nothing.
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('never runs two checks at once', async () => {
    let answer!: (response: Response) => void;
    const slow = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const calls = scriptFetch([slow, listed()]);
    const check = new LocalClaudeGroupingCheck(configWith());

    check.onApplicationBootstrap();
    const during = check.afterAnsweredRead();
    expect(calls).toHaveLength(1);

    answer(listed());
    await during;
    // The read answered during the startup check did not count as the first.
    await check.afterAnsweredRead();
    expect(calls).toHaveLength(2);
    expect(logged(logSpy)).toContain('keeps reads apart by device');
  });
});
