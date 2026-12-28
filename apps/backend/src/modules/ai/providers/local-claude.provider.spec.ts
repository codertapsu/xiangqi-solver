import { HttpException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ErrorLogService } from '../../logging/error-log.service';
import { ExtractBoardStateInput } from '../ai-provider.interface';
import { BOARD_EXTRACTION_PROMPT } from '../prompts/board-extraction.prompt';
import { UsageStore } from '../../usage/usage.store';
import { isReadFailure } from '../local-vision.gate';
import { LocalClaudeGroupingCheck } from './local-claude-grouping.check';
import { LOCAL_CLAUDE_SYSTEM_PROMPT, LocalClaudeVisionProvider } from './local-claude.provider';

const VALID_BOARD = JSON.stringify({
  boardDetected: true,
  grid: [
    '....k....',
    '.........',
    '.........',
    '.........',
    '.........',
    '.........',
    '.........',
    '.........',
    '.........',
    '....K....',
  ],
  redHomeAtTop: false,
  sideToMove: 'red',
  confidence: 0.95,
  warnings: [],
});

/** Shaped like the app's device IDs: base64, mixed case, `+` and `=`. */
const DEVICE = 'JsGq+sH8DLHzw86iMf20eJsmmH3dLezoeAlhNPJl60w=';
/** Its folder, named the way Mother Claude names folders. */
const DEVICE_FOLDER = 'jsgq-sh8dlhzw86imf20ejsmmh3dlezoealhnpjl60w-';
const OTHER_DEVICE = 'device-two-0001';

/** Noon on 2026-11-18 in Asia/Ho_Chi_Minh (UTC+7), the configured time zone. */
const NOW = '2026-11-18T05:00:00Z';
/** The device's folder for that day, with the default template. */
const TODAY_FOLDER = `xiangqi-solver/${DEVICE_FOLDER}/2026-11-18`;

const input: ExtractBoardStateInput = {
  imageBuffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  mimeType: 'image/png',
  sideToMoveHint: 'red',
  deviceId: DEVICE,
};

const BASE = 'http://127.0.0.1:5612';
const ENDPOINT = `${BASE}/v1/messages`;
const CONV_A = '0b0c5c1e-1f4a-4c55-9a3e-6a2f1c0d9e11';
const CONV_B = '7d3f2a90-52c4-4e1b-8f6d-0c9a1b2e3f44';
const CONV_C = 'e1a6c0d2-9b47-4f3e-8a15-2c7d4b9f6e08';

function configWith(ai: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string) =>
      key === 'app.ai'
        ? {
            localClaudeUrl: BASE,
            localClaudeToken: '',
            localClaudeModel: 'opus',
            localClaudeEffort: '',
            localClaudeMaxTokens: 16_384,
            localClaudeClientId: 'xiangqi-solver/{deviceId}/{date}',
            localClaudeTimeZone: 'Asia/Ho_Chi_Minh',
            localClaudeReadsPerConversation: 20,
            localClaudeFreshAfterIdleMinutes: 30,
            localClaudeTimeoutMs: 180_000,
            ...ai,
          }
        : undefined,
  } as unknown as ConfigService;
}

/** A Claude API message, as Mother Claude answers a request that does not stream. */
function message(
  options: {
    text?: string;
    conversationId?: string | null;
    stopReason?: string;
    content?: unknown[];
    serverTiming?: string;
    usage?: Record<string, unknown>;
  } = {},
): Response {
  const conversationId = options.conversationId === undefined ? CONV_A : options.conversationId;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'request-id': 'req_ok',
  };
  if (conversationId) headers['x-conversation-id'] = conversationId;
  if (options.serverTiming) headers['server-timing'] = options.serverTiming;
  return new Response(
    JSON.stringify({
      id: 'msg_mc0123456789abcdef0123',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: options.content ?? [{ type: 'text', text: options.text ?? VALID_BOARD }],
      stop_reason: options.stopReason ?? 'end_turn',
      stop_sequence: null,
      usage: options.usage ?? { input_tokens: 1200, output_tokens: 300 },
    }),
    { status: 200, headers },
  );
}

/** Mother Claude's answer to `DELETE /v1/conversations/{id}`. */
function deleted(id: string): Response {
  return new Response(JSON.stringify({ id, type: 'conversation_deleted' }), {
    status: 200,
    headers: { 'content-type': 'application/json', 'request-id': 'req_deleted' },
  });
}

/** The Claude API's error envelope, with Mother Claude's own `code` when given. */
function apiError(status: number, type: string, text: string, code?: string): Response {
  return new Response(
    JSON.stringify({
      type: 'error',
      error: { type, message: text, ...(code ? { code } : {}) },
      request_id: 'req_err',
    }),
    { status, headers: { 'content-type': 'application/json', 'request-id': 'req_err' } },
  );
}

interface Call {
  url: string;
  options: RequestInit;
}

/** Answers each request with the next scripted response (the last one repeats). */
function scriptFetch(responses: (Response | Error)[]): Call[] {
  const calls: Call[] = [];
  let index = 0;
  global.fetch = jest.fn().mockImplementation((url: string, options: RequestInit) => {
    calls.push({ url, options });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    // A clone, so the same scripted answer can be read more than once.
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next.clone());
  }) as unknown as typeof fetch;
  return calls;
}

/** A request's headers, by lower-case name. */
function headersOf(call: Call): Record<string, string> {
  return Object.fromEntries(
    Object.entries((call.options.headers ?? {}) as Record<string, string>).map(([k, v]) => [
      k.toLowerCase(),
      v,
    ]),
  );
}

interface SentBody {
  model?: string;
  max_tokens: number;
  system: string;
  messages: {
    role: string;
    content: {
      type: string;
      text?: string;
      source?: { type: string; media_type: string; data: string };
    }[];
  }[];
  output_config?: { effort: string };
  speed?: string;
}

/** The requests that read a board, in order (forgetting a conversation is a DELETE). */
function reads(calls: Call[]): Call[] {
  return calls.filter((c) => c.options.method === 'POST');
}

/** The conversation each read named: undefined when it began a new one. */
function named(calls: Call[]): (string | undefined)[] {
  return reads(calls).map((c) => headersOf(c)['x-conversation-id']);
}

/** The conversations forgotten, in order. */
function forgotten(calls: Call[]): string[] {
  return calls
    .filter((c) => c.options.method === 'DELETE')
    .map((c) => c.url.slice(`${BASE}/v1/conversations/`.length));
}

/** Lets background work (a warm-up, a DELETE) run as far as its answers allow. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function bodyOf(call: Call): SentBody {
  return JSON.parse(String(call.options.body)) as SentBody;
}

function codeOf(err: unknown): string | undefined {
  if (!(err instanceof HttpException)) return undefined;
  const body = err.getResponse();
  return body && typeof body === 'object'
    ? ((body as Record<string, unknown>).code as string)
    : undefined;
}

/** Fakes the clock only: timers, promises and streams keep running for real. */
function setClock(iso: string): void {
  jest.useFakeTimers({
    now: new Date(iso),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
}

describe('LocalClaudeVisionProvider', () => {
  const realFetch = global.fetch;
  let logMock: jest.Mock;
  let errorLog: ErrorLogService;
  let loggerErrorSpy: jest.SpyInstance;
  let loggerLogSpy: jest.SpyInstance;
  let loggerWarnSpy: jest.SpyInstance;

  beforeEach(() => {
    setClock(NOW);
    logMock = jest.fn();
    errorLog = { log: logMock } as unknown as ErrorLogService;
    loggerErrorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    loggerLogSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    loggerWarnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
    loggerErrorSpy.mockRestore();
    loggerLogSpy.mockRestore();
    loggerWarnSpy.mockRestore();
  });

  it('implements the shared vision-provider contract', () => {
    const provider = new LocalClaudeVisionProvider(configWith(), errorLog);
    expect(provider.name).toBe('local-claude');
    expect(typeof provider.extractBoardState).toBe('function');
  });

  describe('the request', () => {
    it("sends the board as one Claude API message, in the device's folder for the day", async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const result = await provider.extractBoardState(input);

      expect(result.boardDetected).toBe(true);
      expect(result.sideToMove).toBe('red');
      expect(result.warnings).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(ENDPOINT);
      expect(calls[0].options.method).toBe('POST');

      const headers = headersOf(calls[0]);
      expect(headers['content-type']).toBe('application/json');
      expect(headers['anthropic-version']).toBe('2023-06-01');
      expect(headers['x-client-id']).toBe(TODAY_FOLDER);
      // Its first read of the day: the answer names the conversation it began.
      expect(headers['x-conversation-id']).toBeUndefined();
      expect(headers.authorization).toBeUndefined();

      const body = bodyOf(calls[0]);
      expect(body.model).toBe('opus');
      expect(body.max_tokens).toBe(16_384);
      expect(body.system).toBe(LOCAL_CLAUDE_SYSTEM_PROMPT);
      expect(body.system.startsWith(BOARD_EXTRACTION_PROMPT)).toBe(true);
      expect(body.system).toContain('HOW MUCH TO THINK');
      expect(body.system).toContain('IF A ROW WENT WRONG');
      expect(body.system).toContain('WHAT TO LEAVE OUT');
      expect(body.system).toContain('Read ONLY the image in the latest user message');
      expect(body).not.toHaveProperty('output_config');
      expect(body).not.toHaveProperty('speed');
      expect(body).not.toHaveProperty('stream');
      expect(body).not.toHaveProperty('tools');

      expect(body.messages).toHaveLength(1);
      expect(body.messages[0].role).toBe('user');
      const [image, text] = body.messages[0].content;
      expect(image).toEqual({
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: input.imageBuffer.toString('base64'),
        },
      });
      expect(text.type).toBe('text');
      expect(text.text).toContain('only that board');
      expect(text.text).toContain("it is red's turn to move");
    });

    it("asks for warnings in the user's language, in the message and not the system prompt", async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState({ ...input, language: 'vi' });

      const body = bodyOf(calls[0]);
      expect(body.messages[0].content[1].text).toContain('in Vietnamese');
      // Identical for every language: a running Claude Code process serves only its own prompt.
      expect(body.system).toBe(LOCAL_CLAUDE_SYSTEM_PROMPT);
    });

    it('leaves the side hint out when there is none', async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState({ ...input, sideToMoveHint: undefined });

      const text = bodyOf(calls[0]).messages[0].content[1].text;
      expect(text).not.toContain('HINT');
    });

    it('sends effort in output_config, leaves a blank model to the server, and caps max_tokens', async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(
        configWith({ localClaudeModel: '', localClaudeEffort: 'high', localClaudeMaxTokens: 4096 }),
        errorLog,
      );

      await provider.extractBoardState(input);

      const body = bodyOf(calls[0]);
      expect(body).not.toHaveProperty('model');
      expect(body.output_config).toEqual({ effort: 'high' });
      expect(body.max_tokens).toBe(4096);
    });

    it('asks for fast output when LOCAL_CLAUDE_SPEED is fast', async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(
        configWith({ localClaudeEffort: 'medium', localClaudeSpeed: 'fast' }),
        errorLog,
      );

      await provider.extractBoardState(input);

      const body = bodyOf(calls[0]);
      expect(body.speed).toBe('fast');
      expect(body.output_config).toEqual({ effort: 'medium' });
    });

    it("logs where an answer's time went when Mother Claude says (Server-Timing)", async () => {
      const timing =
        'mc;dur=31, queue;dur=0, open;dur=2;desc="a ready Claude Code", ttft;dur=2410, total;dur=3302';
      scriptFetch([message({ serverTiming: timing }), message()]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);
      const completed = (): Record<string, unknown>[] =>
        loggerLogSpy.mock.calls
          .map((args: unknown[]) => String(args[0]))
          .filter((line) => line.startsWith('Local Claude request completed: '))
          .map((line) => JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>);

      await provider.extractBoardState(input);
      await provider.extractBoardState(input);

      expect(completed()[0].serverTiming).toBe(timing);
      // Versions that send none leave the field out.
      expect(completed()[1]).not.toHaveProperty('serverTiming');
    });

    it('logs how many pieces stand where they never can, and nothing else about them', async () => {
      const slipped = VALID_BOARD.replace('....K....', '..EAKE...'); // the right elephant slipped
      scriptFetch([message(), message({ text: slipped })]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState(input);
      await provider.extractBoardState(input);

      const [good, bad] = loggerLogSpy.mock.calls
        .map((args: unknown[]) => String(args[0]))
        .filter((line) => line.startsWith('Local Claude request completed: '))
        .map((line) => JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>);
      expect(good).not.toHaveProperty('misplaced');
      expect(bad.misplaced).toBe(1);
    });

    it("logs the answer's token counts and the speed it ran at", async () => {
      scriptFetch([
        message({
          usage: {
            input_tokens: 3,
            cache_creation_input_tokens: 4601,
            cache_read_input_tokens: 0,
            output_tokens: 684,
            output_tokens_details: { thinking_tokens: 560 },
            speed: 'standard',
          },
        }),
        message({ usage: {} }),
      ]);
      const provider = new LocalClaudeVisionProvider(
        configWith({ localClaudeSpeed: 'fast' }),
        errorLog,
      );
      const completed = (): Record<string, unknown>[] =>
        loggerLogSpy.mock.calls
          .map((args: unknown[]) => String(args[0]))
          .filter((line) => line.startsWith('Local Claude request completed: '))
          .map((line) => JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>);

      await provider.extractBoardState(input);
      await provider.extractBoardState(input);

      // Asked for fast, but the answer says it ran at standard speed (fast was refused).
      expect(completed()[0].usage).toEqual({
        input: 3,
        cacheWrite: 4601,
        cacheRead: 0,
        output: 684,
        thinking: 560,
        speed: 'standard',
      });
      expect(completed()[1]).not.toHaveProperty('usage');
    });

    it('sends the bearer token only when one is configured', async () => {
      let calls = scriptFetch([message()]);
      await new LocalClaudeVisionProvider(configWith(), errorLog).extractBoardState(input);
      expect(headersOf(calls[0]).authorization).toBeUndefined();

      calls = scriptFetch([message()]);
      await new LocalClaudeVisionProvider(
        configWith({ localClaudeToken: 'secret-token' }),
        errorLog,
      ).extractBoardState(input);
      expect(headersOf(calls[0]).authorization).toBe('Bearer secret-token');
    });
  });

  describe('grouping', () => {
    it('tells the grouping check about every answered read, and only those', async () => {
      scriptFetch([message(), apiError(500, 'api_error', 'Internal error.')]);
      const groupingCheck = {
        afterAnsweredRead: jest.fn().mockResolvedValue(undefined),
      } as unknown as LocalClaudeGroupingCheck;
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog, groupingCheck);

      await provider.extractBoardState(input);
      expect(groupingCheck.afterAnsweredRead).toHaveBeenCalledTimes(1);

      await expect(provider.extractBoardState(input)).rejects.toBeInstanceOf(HttpException);
      expect(groupingCheck.afterAnsweredRead).toHaveBeenCalledTimes(1);
    });

    it("files every read of a device's day in its folder, with the same settings and only the new image", async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      for (let read = 0; read < 3; read += 1) await provider.extractBoardState(input);

      expect(calls).toHaveLength(3);
      for (const call of calls) {
        expect(headersOf(call)['x-client-id']).toBe(TODAY_FOLDER);
        expect(bodyOf(call).messages).toHaveLength(1);
        // A ready Claude Code process serves only the settings it started with.
        expect(bodyOf(call).system).toBe(LOCAL_CLAUDE_SYSTEM_PROMPT);
      }
    });

    it("moves to the next day's folder at midnight in the configured time zone", async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      setClock('2026-11-18T16:59:00Z'); // 23:59 on the 18th in Asia/Ho_Chi_Minh
      await provider.extractBoardState(input);
      setClock('2026-11-18T17:01:00Z'); // 00:01 on the 19th
      await provider.extractBoardState(input);

      expect(calls.map((c) => headersOf(c)['x-client-id'])).toEqual([
        `xiangqi-solver/${DEVICE_FOLDER}/2026-11-18`,
        `xiangqi-solver/${DEVICE_FOLDER}/2026-11-19`,
      ]);
      // A conversation belongs to its folder, so the new day begins its own.
      expect(named(calls)).toEqual([undefined, undefined]);
    });

    it("takes the day from the configured time zone, not the host's", async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(
        configWith({ localClaudeTimeZone: 'UTC' }),
        errorLog,
      );

      setClock('2026-11-18T17:01:00Z'); // the 19th in Asia/Ho_Chi_Minh, still the 18th in UTC
      await provider.extractBoardState(input);

      expect(headersOf(calls[0])['x-client-id']).toBe(`xiangqi-solver/${DEVICE_FOLDER}/2026-11-18`);
    });

    it('keeps a device ID to one folder, whatever characters it holds', async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      // Base64 can hold `/`, which would otherwise add a folder.
      await provider.extractBoardState({ ...input, deviceId: 'Kq/9+zZ=X..' });

      expect(headersOf(calls[0])['x-client-id']).toBe('xiangqi-solver/kq-9-zz-x../2026-11-18');
    });

    it.each([
      ['an IPv4 address', '203.0.113.7', 'xiangqi-solver/203.0.113.7/2026-11-18'],
      [
        'an IPv4 address on a dual-stack socket',
        '::ffff:203.0.113.7',
        'xiangqi-solver/203.0.113.7/2026-11-18',
      ],
      ['an IPv6 address', '2001:DB8::1', 'xiangqi-solver/2001-db8--1/2026-11-18'],
      ['no address', undefined, 'xiangqi-solver/unknown/2026-11-18'],
    ])('fills in a template of its own: grouped by %s', async (_case, clientIp, expected) => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(
        configWith({ localClaudeClientId: 'xiangqi-solver/{ip}/{date}' }),
        errorLog,
      );

      await provider.extractBoardState({ ...input, clientIp });

      expect(headersOf(calls[0])['x-client-id']).toBe(expected);
    });

    it('uses the default template when none is configured', async () => {
      const calls = scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(
        configWith({ localClaudeClientId: '  ' }),
        errorLog,
      );

      await provider.extractBoardState(input);

      expect(headersOf(calls[0])['x-client-id']).toBe(TODAY_FOLDER);
    });

    it.each([
      ['no device ID', undefined],
      ['a device ID with nothing usable in it', '........'],
    ])('reads with %s in one-off conversations, never merged', async (_case, deviceId) => {
      const calls = scriptFetch([
        message({ conversationId: CONV_A }),
        deleted(CONV_A),
        message({ conversationId: CONV_B }),
        deleted(CONV_B),
      ]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState({ ...input, deviceId });
      await provider.extractBoardState({ ...input, deviceId });

      expect(reads(calls)).toHaveLength(2);
      for (const call of reads(calls)) {
        expect(headersOf(call)['x-client-id']).toBe('xiangqi-solver/anonymous/2026-11-18');
        expect(headersOf(call)['x-conversation-id']).toBeUndefined();
      }
      // Nobody goes on in them: their processes close now rather than when idle.
      expect(forgotten(calls)).toEqual([CONV_A, CONV_B]);
    });

    it("reads on an override model in a one-off conversation in the device's folder", async () => {
      const calls = scriptFetch([
        message({ conversationId: CONV_A }),
        message({ conversationId: CONV_B }),
        deleted(CONV_B),
        message({ conversationId: CONV_A }),
      ]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState(input);
      await provider.extractBoardState({ ...input, modelOverride: 'sonnet' });
      await provider.extractBoardState(input);

      // A second opinion on the same image: the device's conversation would show
      // it the first read's answer. The device's own reads go on as before.
      const [, second] = reads(calls);
      expect(headersOf(second)['x-client-id']).toBe(TODAY_FOLDER);
      expect(bodyOf(second).model).toBe('sonnet');
      expect(named(calls)).toEqual([undefined, undefined, CONV_A]);
      expect(forgotten(calls)).toEqual([CONV_B]);
    });

    it('never sends a one-off read twice, even on a 409', async () => {
      const calls = scriptFetch([apiError(409, 'conflict_error', 'Busy.')]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider
        .extractBoardState({ ...input, deviceId: undefined })
        .catch((e: unknown) => e);

      expect(codeOf(err)).toBe('VISION_API_ERROR');
      expect(calls).toHaveLength(1);
    });

    it("never sends a new conversation's read again on a 404", async () => {
      const calls = scriptFetch([apiError(404, 'not_found_error', 'Not found.')]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);

      expect(codeOf(err)).toBe('VISION_API_ERROR');
      expect(calls).toHaveLength(1);
    });

    it("runs a folder's reads one at a time, and other reads alongside", async () => {
      const calls: Call[] = [];
      let answerFirst: (r: Response) => void = () => undefined;
      global.fetch = jest.fn().mockImplementation((url: string, options: RequestInit) => {
        calls.push({ url, options });
        if (calls.length === 1) {
          return new Promise<Response>((resolve) => {
            answerFirst = resolve;
          });
        }
        return Promise.resolve(message({ conversationId: CONV_B }));
      }) as unknown as typeof fetch;
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const first = provider.extractBoardState(input);
      const second = provider.extractBoardState(input);
      // Another device's folder, and a one-off read in this one, do not wait.
      await provider.extractBoardState({ ...input, deviceId: OTHER_DEVICE });
      await provider.extractBoardState({ ...input, modelOverride: 'sonnet' });

      expect(reads(calls)).toHaveLength(3);
      expect(headersOf(reads(calls)[1])['x-client-id']).toBe(
        'xiangqi-solver/device-two-0001/2026-11-18',
      );

      answerFirst(message({ conversationId: CONV_A }));
      await first;
      await second;

      const last = reads(calls)[3];
      expect(headersOf(last)['x-client-id']).toBe(TODAY_FOLDER);
      expect(headersOf(last)['x-conversation-id']).toBe(CONV_A);
    });

    it('gives up waiting behind a slow read at its own deadline', async () => {
      let answerFirst: (r: Response) => void = () => undefined;
      const calls: Call[] = [];
      global.fetch = jest.fn().mockImplementation((url: string, options: RequestInit) => {
        calls.push({ url, options });
        return new Promise<Response>((resolve) => {
          answerFirst = resolve;
        });
      }) as unknown as typeof fetch;
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const first = provider.extractBoardState(input);
      const err = await provider
        .extractBoardState({ ...input, timeoutMs: 30 })
        .catch((e: unknown) => e);

      expect(codeOf(err)).toBe('VISION_TIMEOUT');
      // About this device's queue, not the server: it must not pause the bridge.
      expect(isReadFailure(err)).toBe(true);
      expect(calls).toHaveLength(1);
      expect(logMock).toHaveBeenCalledWith(
        'local-claude',
        expect.objectContaining({ queued: true, timedOut: true }),
      );

      answerFirst(message());
      await first;
    });
  });

  describe("a device's conversation", () => {
    /** Another board than VALID_BOARD: the Red king one step to the right. */
    const OTHER_BOARD = VALID_BOARD.replace('....K....', '.....K...');

    it('goes on by id, apart from every other device', async () => {
      const calls = scriptFetch([
        message({ conversationId: CONV_A }),
        message({ conversationId: CONV_B }),
        message({ conversationId: CONV_A }),
        message({ conversationId: CONV_B }),
      ]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState(input);
      await provider.extractBoardState({ ...input, deviceId: OTHER_DEVICE });
      await provider.extractBoardState(input);
      await provider.extractBoardState({ ...input, deviceId: OTHER_DEVICE });

      expect(named(calls)).toEqual([undefined, undefined, CONV_A, CONV_B]);
      expect(forgotten(calls)).toEqual([]);
    });

    it('starts fresh after a restart: nothing about it is kept', async () => {
      const calls = scriptFetch([message({ conversationId: CONV_A })]);
      await new LocalClaudeVisionProvider(configWith(), errorLog).extractBoardState(input);
      await new LocalClaudeVisionProvider(configWith(), errorLog).extractBoardState(input);

      expect(named(calls)).toEqual([undefined, undefined]);
    });

    describe('once it is full', () => {
      const fullAt2 = { localClaudeReadsPerConversation: 2, localClaudeToken: 'secret-token' };

      it('prepares the next one with the last board in the background, and goes on there', async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_B }), // The warm-up.
          deleted(CONV_A),
          message({ conversationId: CONV_B }),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(fullAt2), errorLog);

        await provider.extractBoardState(input);
        await provider.extractBoardState({ ...input, imageBuffer: Buffer.from('second board') });
        await settle();
        await provider.extractBoardState({ ...input, imageBuffer: Buffer.from('third board') });

        expect(named(calls)).toEqual([undefined, CONV_A, undefined, CONV_B]);
        const [, second, warmUp, third] = reads(calls);
        expect(headersOf(warmUp)['x-client-id']).toBe(TODAY_FOLDER);
        expect(bodyOf(warmUp).messages[0].content[0]).toEqual(
          bodyOf(second).messages[0].content[0],
        );
        expect(bodyOf(third).messages[0].content[0].source?.data).toBe(
          Buffer.from('third board').toString('base64'),
        );
        // Mother Claude forgets only the caller's own: same folder, same key.
        expect(forgotten(calls)).toEqual([CONV_A]);
        const forget = calls.find((c) => c.options.method === 'DELETE') as Call;
        expect(headersOf(forget)['x-client-id']).toBe(TODAY_FOLDER);
        expect(headersOf(forget).authorization).toBe('Bearer secret-token');
        const logged = loggerLogSpy.mock.calls.map(([text]) => String(text));
        expect(logged.some((l) => l.includes(`${CONV_A} holds 2 reads`))).toBe(true);
        const warmedUp = logged.find((l) => l.startsWith('Local Claude warm-up completed: '));
        expect(warmedUp).toContain(`"conversationId":"${CONV_B}"`);
        expect(warmedUp).toContain('"differingSquares":0');
      });

      it('counts what each reading used, and which one prepared a conversation', async () => {
        const usage = { input_tokens: 2, output_tokens: 120, speed: 'fast' };
        const serverTiming = 'mc;dur=2, ttft;dur=812;desc="first token", total;dur=1300';
        scriptFetch([
          message({ conversationId: CONV_A, usage, serverTiming }),
          message({ conversationId: CONV_A, usage, text: 'not a board' }),
          message({ conversationId: CONV_A, usage, serverTiming }),
          message({ conversationId: CONV_B, usage, serverTiming }), // The warm-up.
          deleted(CONV_A),
        ]);
        const used = jest.fn();
        const provider = new LocalClaudeVisionProvider(configWith(fullAt2), errorLog, undefined, {
          used,
        } as unknown as UsageStore);

        await provider.extractBoardState(input);
        await expect(provider.extractBoardState(input)).rejects.toThrow();
        await provider.extractBoardState(input);
        await settle();

        const tokens = expect.objectContaining({ input: 2, output: 120 }) as unknown;
        const reading = { tokens, speed: 'fast', firstTokenMs: 812, prepared: false };
        expect(used.mock.calls).toEqual([
          [DEVICE, reading],
          [DEVICE, { ...reading, firstTokenMs: undefined }], // Paid for, although it held no board.
          [DEVICE, reading],
          [DEVICE, { ...reading, prepared: true }],
        ]);
      });

      it('goes on in the full one, without waiting, until the next one is ready', async () => {
        const calls: Call[] = [];
        let answerWarmUp: (r: Response) => void = () => undefined;
        global.fetch = jest.fn().mockImplementation((url: string, options: RequestInit) => {
          calls.push({ url, options });
          if (options.method === 'DELETE') return Promise.resolve(deleted(CONV_A));
          if (reads(calls).length === 3) {
            return new Promise<Response>((resolve) => {
              answerWarmUp = resolve;
            });
          }
          const id = headersOf({ url, options })['x-conversation-id'] ?? CONV_A;
          return Promise.resolve(message({ conversationId: id }));
        }) as unknown as typeof fetch;
        const provider = new LocalClaudeVisionProvider(configWith(fullAt2), errorLog);

        for (let read = 0; read < 3; read += 1) await provider.extractBoardState(input);
        // One warm-up at a time, however many reads the full one takes meanwhile.
        expect(named(calls)).toEqual([undefined, CONV_A, undefined, CONV_A]);
        expect(forgotten(calls)).toEqual([]);

        answerWarmUp(message({ conversationId: CONV_B }));
        await settle();
        await provider.extractBoardState(input);

        expect(named(calls)).toEqual([undefined, CONV_A, undefined, CONV_A, CONV_B]);
        expect(forgotten(calls)).toEqual([CONV_A]);
      });

      it('stays in the full one when a warm-up fails, and tries again after the next read', async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_A }),
          apiError(500, 'api_error', 'The turn failed.'), // The first warm-up.
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_B }), // The second.
          deleted(CONV_A),
          message({ conversationId: CONV_B }),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(fullAt2), errorLog);

        for (let read = 0; read < 4; read += 1) {
          expect((await provider.extractBoardState(input)).boardDetected).toBe(true);
          await settle();
        }

        expect(named(calls)).toEqual([undefined, CONV_A, undefined, CONV_A, undefined, CONV_B]);
        const warned = loggerWarnSpy.mock.calls.map(([text]) => String(text)).join('\n');
        expect(warned).toContain('Local Claude warm-up failed: {"status":500,"error":"api_error"');
        // Nobody waited for it: it is no vision failure.
        expect(logMock).not.toHaveBeenCalled();
      });

      it('does not hand over to a warm-up without a board', async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_B, text: 'I cannot see a board here.' }),
          deleted(CONV_B),
          message({ conversationId: CONV_A }),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(fullAt2), errorLog);

        await provider.extractBoardState(input);
        await provider.extractBoardState(input);
        await settle();
        await provider.extractBoardState(input);

        expect(named(calls).slice(0, 4)).toEqual([undefined, CONV_A, undefined, CONV_A]);
        expect(forgotten(calls)).toEqual([CONV_B]);
        expect(logMock).not.toHaveBeenCalled();
      });

      it('says when the warm-up reads the board another way', async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_B, text: OTHER_BOARD }),
          message({ conversationId: CONV_B }),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(fullAt2), errorLog);

        for (let read = 0; read < 3; read += 1) {
          await provider.extractBoardState(input);
          await settle();
        }

        const warned = loggerWarnSpy.mock.calls.map(([text]) => String(text)).join('\n');
        expect(warned).toContain('2 square(s) differ');
        // Still the better place to go on: one of the two reads is right.
        expect(named(calls)[3]).toBe(CONV_B);
      });

      it('takes a prepared one over when a read in the full one ends without an answer', async () => {
        const calls: Call[] = [];
        let failRead: (r: Response) => void = () => undefined;
        let answerWarmUp: (r: Response) => void = () => undefined;
        global.fetch = jest.fn().mockImplementation((url: string, options: RequestInit) => {
          calls.push({ url, options });
          if (options.method === 'DELETE') return Promise.resolve(deleted(CONV_A));
          const n = reads(calls).length;
          if (n === 3) return new Promise<Response>((resolve) => (answerWarmUp = resolve));
          if (n === 4) return new Promise<Response>((resolve) => (failRead = resolve));
          const id = headersOf({ url, options })['x-conversation-id'] ?? CONV_A;
          return Promise.resolve(message({ conversationId: id }));
        }) as unknown as typeof fetch;
        const provider = new LocalClaudeVisionProvider(configWith(fullAt2), errorLog);

        await provider.extractBoardState(input);
        await provider.extractBoardState(input);
        const failing = provider.extractBoardState(input).catch((e: unknown) => e);
        await settle();
        answerWarmUp(message({ conversationId: CONV_B }));
        await settle();
        failRead(apiError(500, 'api_error', 'The turn failed.'));
        expect(codeOf(await failing)).toBe('VISION_API_ERROR');
        await provider.extractBoardState(input);

        expect(named(calls)).toEqual([undefined, CONV_A, undefined, CONV_A, CONV_B]);
        expect(forgotten(calls)).toEqual([CONV_A]);
      });

      it('never prepares one when the limit is 0', async () => {
        const calls = scriptFetch([message({ conversationId: CONV_A })]);
        const provider = new LocalClaudeVisionProvider(
          configWith({ localClaudeReadsPerConversation: 0 }),
          errorLog,
        );

        for (let read = 0; read < 5; read += 1) await provider.extractBoardState(input);
        await settle();

        expect(named(calls)).toEqual([undefined, CONV_A, CONV_A, CONV_A, CONV_A]);
      });
    });

    describe('after a pause', () => {
      it('starts fresh, and forgets the old one', async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_A }),
          deleted(CONV_A),
          message({ conversationId: CONV_B }),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState(input);
        jest.setSystemTime(Date.now() + 30 * 60_000); // Not more than the limit.
        await provider.extractBoardState(input);
        jest.setSystemTime(Date.now() + 31 * 60_000);
        await provider.extractBoardState(input);

        expect(named(calls)).toEqual([undefined, CONV_A, undefined]);
        expect(forgotten(calls)).toEqual([CONV_A]);
        expect(loggerLogSpy).toHaveBeenCalledWith(expect.stringContaining('no read for 31 min'));
      });

      it('goes on whatever the pause when the limit is 0', async () => {
        const calls = scriptFetch([message({ conversationId: CONV_A })]);
        const provider = new LocalClaudeVisionProvider(
          configWith({ localClaudeFreshAfterIdleMinutes: 0 }),
          errorLog,
        );

        await provider.extractBoardState(input);
        jest.setSystemTime(Date.now() + 5 * 60 * 60_000);
        await provider.extractBoardState(input);

        expect(named(calls)).toEqual([undefined, CONV_A]);
      });
    });

    describe('once no read can go on in it', () => {
      const MINUTE = 60_000;
      beforeEach(() => {
        jest.useFakeTimers({ now: new Date(NOW) }); // Timers too: it waits for its time.
      });

      it("deletes it, and the user's screenshots with it, without another read", async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_A }),
          deleted(CONV_A),
          message({ conversationId: CONV_B }),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState(input);
        await jest.advanceTimersByTimeAsync(20 * MINUTE);
        await provider.extractBoardState(input); // The time starts again.
        await jest.advanceTimersByTimeAsync(29 * MINUTE);
        expect(forgotten(calls)).toEqual([]);

        await jest.advanceTimersByTimeAsync(MINUTE);
        expect(forgotten(calls)).toEqual([CONV_A]);
        await provider.extractBoardState(input);
        expect(named(calls)).toEqual([undefined, CONV_A, undefined]);
      });

      it('deletes the one prepared to follow it too', async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_B }), // The warm-up.
          deleted(CONV_A),
        ]);
        const provider = new LocalClaudeVisionProvider(
          configWith({ localClaudeReadsPerConversation: 1 }),
          errorLog,
        );

        await provider.extractBoardState(input);
        await jest.advanceTimersByTimeAsync(31 * MINUTE);

        expect(forgotten(calls)).toEqual([CONV_A, CONV_B]);
      });

      it('keeps the time going after a refusal that left it as it was', async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          apiError(503, 'api_error', 'The HTTP API has not been started.', 'bridge_not_started'),
          deleted(CONV_A),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState(input);
        await provider.extractBoardState(input).catch(() => undefined);
        await jest.advanceTimersByTimeAsync(31 * MINUTE);

        expect(forgotten(calls)).toEqual([CONV_A]);
      });

      it('deletes every one left when the backend stops, once', async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          message({ conversationId: CONV_B }),
          deleted(CONV_A),
        ]);
        const provider = new LocalClaudeVisionProvider(
          configWith({ localClaudeFreshAfterIdleMinutes: 0 }), // Whatever the idle time.
          errorLog,
        );

        await provider.extractBoardState(input);
        await provider.extractBoardState({ ...input, deviceId: OTHER_DEVICE });
        await provider.onModuleDestroy();
        await jest.advanceTimersByTimeAsync(60 * MINUTE);

        expect(forgotten(calls)).toEqual([CONV_A, CONV_B]);
      });

      it('does not hold up the shutdown when the server does not answer', async () => {
        const calls: Call[] = [];
        global.fetch = jest.fn().mockImplementation((url: string, options: RequestInit) => {
          calls.push({ url, options });
          return options.method === 'DELETE'
            ? new Promise(() => undefined)
            : Promise.resolve(message({ conversationId: CONV_A }));
        }) as unknown as typeof fetch;
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);
        await provider.extractBoardState(input);

        let stopped = false;
        void provider.onModuleDestroy().then(() => (stopped = true));
        await jest.advanceTimersByTimeAsync(1_000);

        expect(stopped).toBe(true);
        expect(forgotten(calls)).toEqual([CONV_A]);
      });
    });

    describe('after a read that ended without an answer', () => {
      const timedOut = (): Error =>
        Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });

      // A turn's own errors carry no error.code, whatever their status.
      it.each([
        ['a timeout', timedOut(), 'VISION_TIMEOUT'],
        [
          'an image the API cannot process (400)',
          apiError(400, 'invalid_request_error', 'Could not process image.'),
          'VISION_API_ERROR',
        ],
        [
          'Claude Code signed out mid-turn (401)',
          apiError(401, 'authentication_error', 'Claude Code on this computer is not signed in.'),
          'VISION_UNAVAILABLE',
        ],
        [
          'the plan limit (429)',
          apiError(429, 'rate_limit_error', "You've hit your limit."),
          'VISION_API_ERROR',
        ],
        [
          'a server error (500)',
          apiError(500, 'api_error', 'The turn failed.'),
          'VISION_API_ERROR',
        ],
        [
          "Mother Claude's own deadline (504)",
          apiError(504, 'timeout_error', 'Claude Code did not finish the answer in time.'),
          'VISION_TIMEOUT',
        ],
      ])('starts fresh at once after %s', async (_case, failure, code) => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          failure,
          apiError(409, 'conflict_error', 'This conversation is answering a request.'),
          message({ conversationId: CONV_B }),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState(input);
        const err = await provider.extractBoardState(input).catch((e: unknown) => e);
        const next = await provider.extractBoardState(input);

        expect(codeOf(err)).toBe(code);
        // The next read does not wait for the old one to stop its turn.
        expect(next.boardDetected).toBe(true);
        expect(named(calls)).toEqual([undefined, CONV_A, undefined]);
        expect(forgotten(calls)).toEqual([CONV_A]);
      });

      it('begins again when its very first read was not answered', async () => {
        const calls = scriptFetch([timedOut(), message({ conversationId: CONV_A })]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState(input).catch(() => undefined);
        await provider.extractBoardState(input);
        await provider.extractBoardState(input);

        expect(named(calls)).toEqual([undefined, undefined, CONV_A]);
        // Mother Claude forgets a conversation that never answered by itself.
        expect(forgotten(calls)).toEqual([]);
      });

      // Mother Claude's own refusals carry error.code and come before any turn.
      it.each([
        [
          'a missing key (401)',
          apiError(
            401,
            'authentication_error',
            'This server takes requests with its key.',
            'api_key_required',
          ),
        ],
        [
          'its failed-auth block (429)',
          apiError(429, 'rate_limit_error', 'Too many failed attempts.', 'rate_limited'),
        ],
        [
          'not being started (503)',
          apiError(503, 'api_error', 'The HTTP API has not been started.', 'bridge_not_started'),
        ],
        [
          'an unreachable server',
          Object.assign(new Error('fetch failed'), {
            cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
          }),
        ],
        [
          "a tunnel's error page",
          new Response('<html><body>ERR_NGROK_3200</body></html>', {
            status: 404,
            headers: { 'content-type': 'text/html' },
          }),
        ],
        ['an answer that is not a board', message({ text: 'I cannot see a board here.' })],
      ])('goes on in it after %s: no turn is left unanswered', async (_case, outcome) => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          outcome,
          message({ conversationId: CONV_A }),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState(input);
        await provider.extractBoardState(input).catch(() => undefined);
        await provider.extractBoardState(input);

        expect(named(calls)).toEqual([undefined, CONV_A, CONV_A]);
        expect(forgotten(calls)).toEqual([]);
      });
    });

    it('reads again in a fresh one when Mother Claude no longer has it (no turn ran)', async () => {
      const calls = scriptFetch([
        message({ conversationId: CONV_A }),
        apiError(404, 'not_found_error', `x-conversation-id: no conversation ${CONV_A}`),
        message({ conversationId: CONV_B }),
        message({ conversationId: CONV_B }),
      ]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState(input);
      const second = await provider.extractBoardState(input);
      await provider.extractBoardState(input);

      expect(second.boardDetected).toBe(true);
      expect(named(calls)).toEqual([undefined, CONV_A, undefined, CONV_B]);
      expect(logMock).not.toHaveBeenCalled();
    });

    it('leaves a read whose conversation is busy (409) to the cloud, and starts fresh next', async () => {
      const calls = scriptFetch([
        message({ conversationId: CONV_A }),
        apiError(409, 'conflict_error', 'This conversation is answering another request.'),
        deleted(CONV_A),
        message({ conversationId: CONV_C }),
      ]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState(input);
      const err = await provider.extractBoardState(input).catch((e: unknown) => e);
      await provider.extractBoardState(input);

      expect(codeOf(err)).toBe('VISION_API_ERROR');
      // About this device's conversation, not the server: it must not pause the bridge.
      expect(isReadFailure(err)).toBe(true);
      expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 409'));
      expect(named(calls)).toEqual([undefined, CONV_A, undefined]);
      expect(forgotten(calls)).toEqual([CONV_A]);
    });

    describe('forgetting one', () => {
      it('tries again while it is busy, then takes a 404 as gone', async () => {
        jest.useFakeTimers({ now: new Date(NOW) }); // Timers too: the retries wait.
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
          apiError(409, 'conflict_error', 'This conversation is answering a request.'),
          apiError(404, 'not_found_error', `conversation: ${CONV_A}`),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState(input);
        await provider.extractBoardState(input).catch(() => undefined);
        await jest.advanceTimersByTimeAsync(3_000);

        expect(forgotten(calls)).toEqual([CONV_A, CONV_A]);
        expect(loggerWarnSpy).not.toHaveBeenCalledWith(expect.stringContaining('could not forget'));
      });

      it.each([
        ['a 500: nothing was deleted', apiError(500, 'api_error', 'Could not be written down.')],
        [
          'an unreachable server (it is being updated, say)',
          Object.assign(new Error('fetch failed'), {
            cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
          }),
        ],
      ])('tries again after %s', async (_case, first) => {
        jest.useFakeTimers({ now: new Date(NOW) }); // Timers too: the retries wait.
        const calls = scriptFetch([message({ conversationId: CONV_A }), first, deleted(CONV_A)]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState({ ...input, deviceId: undefined }); // A one-off.
        await jest.advanceTimersByTimeAsync(3_000);

        expect(forgotten(calls)).toEqual([CONV_A, CONV_A]);
        expect(loggerWarnSpy).not.toHaveBeenCalledWith(expect.stringContaining('could not forget'));
      });

      it('stops after a minute, with a warning', async () => {
        jest.useFakeTimers({ now: new Date(NOW) });
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          apiError(500, 'api_error', 'Could not be written down.'),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState({ ...input, deviceId: undefined });
        await jest.advanceTimersByTimeAsync(10 * 60_000);

        expect(forgotten(calls)).toHaveLength(20);
        expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 500, api_error'));
      });

      it('gives up with a warning, never naming the device', async () => {
        const calls = scriptFetch([
          message({ conversationId: CONV_A }),
          apiError(500, 'api_error', 'The turn failed.'),
          apiError(
            401,
            'authentication_error',
            'A tunneled request needs the key.',
            'tunneled_request_requires_token',
          ),
          message({ conversationId: CONV_B }),
        ]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        await provider.extractBoardState(input);
        await provider.extractBoardState(input).catch(() => undefined);
        await settle();
        await provider.extractBoardState(input);

        expect(forgotten(calls)).toEqual([CONV_A]);
        const warned = loggerWarnSpy.mock.calls.map(([text]) => String(text)).join('\n');
        expect(warned).toContain(`could not forget conversation ${CONV_A}`);
        expect(warned).toContain('HTTP 401, tunneled_request_requires_token');
        expect(warned).not.toContain(DEVICE_FOLDER);
      });
    });
  });

  describe('the answer', () => {
    it('reads only the text blocks of the answer', async () => {
      const half = Math.floor(VALID_BOARD.length / 2);
      scriptFetch([
        message({
          content: [
            { type: 'thinking', thinking: 'Scanning the top row first.', signature: 'sig' },
            { type: 'text', text: VALID_BOARD.slice(0, half) },
            { type: 'text', text: VALID_BOARD.slice(half) },
          ],
        }),
      ]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const result = await provider.extractBoardState(input);

      expect(result.boardDetected).toBe(true);
    });

    it('logs how many warnings an answer has, never what they say', async () => {
      const warning = 'A chat notification covers the top row.';
      scriptFetch([
        message({ text: VALID_BOARD.replace('"warnings":[]', `"warnings":["${warning}"]`) }),
        message({ text: '{"boardDetected":false,"grid":[],"warnings":["A home screen."]}' }),
      ]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState(input);
      await provider.extractBoardState(input);

      const completed = loggerLogSpy.mock.calls
        .map(([text]) => String(text))
        .filter((text) => text.startsWith('Local Claude request completed'));
      expect(completed[0]).toContain('"warnings":1');
      expect(completed[0]).not.toContain('boardDetected');
      expect(completed[1]).toContain('"boardDetected":false');
      expect(completed.join()).not.toContain('notification');
    });

    it('logs the conversation the answer names', async () => {
      scriptFetch([message({ conversationId: CONV_B })]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState(input);

      const completed = loggerLogSpy.mock.calls
        .map(([text]) => String(text))
        .find((text) => text.startsWith('Local Claude request completed'));
      expect(completed).toContain(`"conversationId":"${CONV_B}"`);
      expect(completed).toContain('"conversation":"new"');
    });

    it('reports an answer cut off by max_tokens as truncation', async () => {
      // Non-empty but cut off mid-JSON. Calling this "the screenshot may not
      // clearly show a board" would send the user to retake a perfectly good one.
      scriptFetch([
        message({ text: '{"boardDetected": true, "grid": ["....k...', stopReason: 'max_tokens' }),
      ]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);

      expect(codeOf(err)).toBe('VISION_OUTPUT_TRUNCATED');
      expect(logMock).toHaveBeenCalledWith(
        'local-claude',
        expect.objectContaining({ stopReason: 'max_tokens' }),
      );
    });

    it('reports a refusal as an API error', async () => {
      scriptFetch([message({ text: '', stopReason: 'refusal' })]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);

      expect(codeOf(err)).toBe('VISION_API_ERROR');
      // The server answered: a refusal is about this screenshot.
      expect(isReadFailure(err)).toBe(true);
      expect(logMock).toHaveBeenCalledWith(
        'local-claude',
        expect.objectContaining({ stopReason: 'refusal' }),
      );
    });

    it('rejects an empty answer', async () => {
      scriptFetch([message({ text: '   ' })]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);
      expect(codeOf(err)).toBe('VISION_EMPTY_RESPONSE');
    });

    it('rejects a success that is not a message', async () => {
      scriptFetch([new Response('{}', { status: 200 })]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);
      expect(codeOf(err)).toBe('VISION_API_ERROR');
    });

    it('rejects an answer that is not a board, and logs a bounded snippet', async () => {
      scriptFetch([message({ text: 'I am afraid I cannot see a board here.' })]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);
      expect(codeOf(err)).toBe('VISION_INVALID_RESPONSE');
      expect(logMock).toHaveBeenCalledWith(
        'vision-invalid',
        expect.objectContaining({
          rawResponseSnippet: expect.stringContaining('cannot see a board'),
        }),
      );
    });
  });

  describe('errors', () => {
    it.each([
      [
        503,
        'api_error',
        'The HTTP API has not been started.',
        'bridge_not_started',
        'VISION_UNAVAILABLE',
      ],
      [
        401,
        'authentication_error',
        'Not logged in · Please run /login',
        'claude_login_required',
        'VISION_UNAVAILABLE',
      ],
      [
        503,
        'api_error',
        'The Claude Code runtime exited.',
        'runtime_unavailable',
        'VISION_UNAVAILABLE',
      ],
      [
        401,
        'authentication_error',
        'This server takes requests with its key.',
        'api_key_required',
        'VISION_UNAVAILABLE',
      ],
      [
        401,
        'authentication_error',
        'A tunneled request needs the key.',
        'tunneled_request_requires_token',
        'VISION_UNAVAILABLE',
      ],
      [403, 'permission_error', 'Not allowed.', undefined, 'VISION_UNAVAILABLE'],
      [504, 'timeout_error', 'The answer took too long.', undefined, 'VISION_TIMEOUT'],
      [429, 'rate_limit_error', 'Rate limited.', undefined, 'VISION_API_ERROR'],
      [529, 'overloaded_error', 'Overloaded.', undefined, 'VISION_API_ERROR'],
      [400, 'invalid_request_error', 'model: Field required', undefined, 'VISION_API_ERROR'],
    ])(
      'maps HTTP %d %s (%s) from the error envelope',
      async (status, type, text, code, expected) => {
        scriptFetch([apiError(status, type, text, code)]);
        const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

        const err = await provider.extractBoardState(input).catch((e: unknown) => e);

        expect(codeOf(err)).toBe(expected);
        expect((err as Error).message).toContain(`(HTTP ${status}, ${code ?? type})`);
        expect((err as Error).message).toContain(text);
        expect(logMock).toHaveBeenCalledWith(
          'local-claude',
          expect.objectContaining({
            status,
            errorType: type,
            ...(code ? { errorCode: code } : {}),
            requestId: 'req_err',
          }),
        );
      },
    );

    it.each([
      // Claude Code's own request refused: one image the API can't process, or
      // a setting every read fails on. The gate pauses only after a few in a row.
      ["a turn's own 400", undefined, 'unsure'],
      // Mother Claude's own refusal, the same for every read: about the bridge.
      ["Mother Claude's own 400", 'unsupported_media_type', undefined],
    ])('marks how sure %s is to be about the bridge', async (_case, code, scope) => {
      scriptFetch([apiError(400, 'invalid_request_error', 'Could not process image.', code)]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);

      expect(codeOf(err)).toBe('VISION_API_ERROR');
      expect(isReadFailure(err)).toBe(false);
      expect(((err as HttpException).getResponse() as { scope?: string }).scope).toBe(scope);
    });

    it("reports a tunnel's own error page without sending the read again", async () => {
      const offline = new Response(
        '<!DOCTYPE html><html><body>The endpoint codertapsu.ngrok.app is offline. ' +
          'ERR_NGROK_3200</body></html>',
        { status: 404, headers: { 'content-type': 'text/html' } },
      );
      const calls = scriptFetch([offline]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);

      expect(codeOf(err)).toBe('VISION_API_ERROR');
      expect(logMock).toHaveBeenCalledWith(
        'local-claude',
        expect.objectContaining({
          status: 404,
          bodySnippet: expect.stringContaining('ERR_NGROK_3200'),
        }),
      );
      expect(calls).toHaveLength(1);
    });

    it('surfaces a transport failure as a timeout when the deadline fired', async () => {
      const abort = new Error('This operation was aborted');
      abort.name = 'AbortError';
      scriptFetch([abort]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);
      expect(codeOf(err)).toBe('VISION_TIMEOUT');
      expect(logMock).toHaveBeenCalledWith(
        'local-claude',
        expect.objectContaining({ timedOut: true }),
      );
    });

    it.each([
      ['a request budget shorter than the configured timeout wins', 40_000, 40_000],
      ['the configured timeout caps a longer request budget', 600_000, 180_000],
      ['no request budget keeps the configured timeout', undefined, 180_000],
    ])('%s', async (_case, budget, expected) => {
      scriptFetch([message()]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      await provider.extractBoardState({ ...input, timeoutMs: budget });

      const started = loggerLogSpy.mock.calls
        .map(([text]) => String(text))
        .find((text) => text.startsWith('Local Claude request started'));
      expect(started).toContain(`"timeoutMs":${expected}`);
    });

    it('describes an unreachable server without losing the underlying cause', async () => {
      const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5612'), {
        code: 'ECONNREFUSED',
        port: 5612,
      });
      scriptFetch([Object.assign(new Error('fetch failed'), { cause })]);
      const provider = new LocalClaudeVisionProvider(configWith(), errorLog);

      const err = await provider.extractBoardState(input).catch((e: unknown) => e);
      expect(codeOf(err)).toBe('VISION_API_ERROR');
      // "fetch failed" alone is useless; the real reason lives on `cause`.
      const [, fields] = logMock.mock.calls[0] as [string, Record<string, unknown>];
      expect(JSON.stringify(fields.networkError)).toContain('ECONNREFUSED');
    });

    it('never logs the bearer token, the device, its folder, the address or the image bytes', async () => {
      scriptFetch([apiError(502, 'api_error', 'nope')]);
      const provider = new LocalClaudeVisionProvider(
        configWith({
          localClaudeToken: 'super-secret',
          localClaudeClientId: 'xiangqi-solver/{deviceId}/{ip}/{date}',
        }),
        errorLog,
      );

      await provider
        .extractBoardState({ ...input, clientIp: '198.51.100.23' })
        .catch(() => undefined);

      const logged = JSON.stringify([
        logMock.mock.calls,
        loggerErrorSpy.mock.calls,
        loggerLogSpy.mock.calls,
        loggerWarnSpy.mock.calls,
      ]);
      expect(logged).not.toContain('super-secret');
      expect(logged).not.toContain(DEVICE);
      expect(logged).not.toContain(DEVICE_FOLDER);
      expect(logged).not.toContain('198.51.100.23');
      expect(logged).not.toContain(input.imageBuffer.toString('base64'));
      // The size is useful and safe; the bytes are not.
      expect(logMock).toHaveBeenCalledWith(
        'local-claude',
        expect.objectContaining({ imageBytes: input.imageBuffer.byteLength }),
      );
    });
  });
});
