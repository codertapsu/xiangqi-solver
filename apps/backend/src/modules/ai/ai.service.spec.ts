import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiService } from './ai.service';
import { ImagePreprocessService } from './image-preprocess.service';
import { MockVisionProvider } from './providers/mock-vision.provider';
import { GeminiVisionProvider } from './providers/gemini.provider';
import { OpenAiVisionProvider } from './providers/openai.provider';
import { ApikeyFunVisionProvider } from './providers/apikeyfun.provider';
import { LocalCodexVisionProvider } from './providers/local-codex.provider';
import { LocalClaudeVisionProvider } from './providers/local-claude.provider';
import { LocalCodexVisionAllowlist } from './local-codex-vision.allowlist';
import { LocalVisionGate } from './local-vision.gate';
import { UsageStore } from '../usage/usage.store';
import { ExtractBoardStateInput, ExtractBoardStateResult } from './ai-provider.interface';

function buildConfig(ai: Record<string, unknown> = { provider: 'mock' }): ConfigService {
  return {
    get: (key: string) => (key === 'app.ai' ? ai : undefined),
  } as unknown as ConfigService;
}

const identityPreprocess = {
  normalizeForVision: async (buffer: Buffer, mimeType: string) => ({ buffer, mimeType }),
} as unknown as ImagePreprocessService;

const unusedLocalProvider = {} as LocalCodexVisionProvider;
const unusedLocalClaudeProvider = {} as LocalClaudeVisionProvider;
const noLocalDevices = {
  isAllowlisted: async () => false,
} as unknown as LocalCodexVisionAllowlist;
/** Never consulted: no local bridge runs in these tests. */
const unusedGate = new LocalVisionGate(buildConfig());

/** Mock provider stand-in that counts real extractions. */
class CountingProvider {
  readonly name = 'mock';
  calls = 0;

  async extractBoardState(input: ExtractBoardStateInput): Promise<ExtractBoardStateResult> {
    this.calls++;
    // Both generals present: only USABLE extractions are memoized.
    return {
      boardDetected: true,
      sideToMove: input.sideToMoveHint ?? 'unknown',
      confidence: 0.9,
      pieces: [
        { color: 'red', type: 'king', file: 4, rank: 0 },
        { color: 'black', type: 'king', file: 4, rank: 9 },
      ],
      warnings: [],
    };
  }
}

describe('AiService extraction cache', () => {
  let counting: CountingProvider;
  let service: AiService;

  beforeEach(() => {
    const config = buildConfig();
    counting = new CountingProvider();
    service = new AiService(
      config,
      identityPreprocess,
      counting as unknown as MockVisionProvider,
      {} as GeminiVisionProvider,
      {} as OpenAiVisionProvider,
      {} as ApikeyFunVisionProvider,
      unusedLocalProvider,
      unusedLocalClaudeProvider,
      noLocalDevices,
      unusedGate,
    );
  });

  const image = Buffer.from('fake-png-bytes');

  it('memoizes identical (image, hint) extractions', async () => {
    const input: ExtractBoardStateInput = {
      imageBuffer: image,
      mimeType: 'image/png',
      sideToMoveHint: 'red',
    };
    const first = await service.extractBoardState(input);
    const second = await service.extractBoardState(input);
    expect(counting.calls).toBe(1);
    expect(second).toEqual(first);
    // Cached results are cloned: downstream board repair mutates piece arrays.
    second.pieces.pop();
    const third = await service.extractBoardState(input);
    expect(third.pieces).toHaveLength(2);
  });

  it('does NOT memoize unusable extractions (no board / missing generals)', async () => {
    const failing = {
      name: 'mock',
      calls: 0,
      async extractBoardState(): Promise<ExtractBoardStateResult> {
        this.calls++;
        return {
          boardDetected: false,
          sideToMove: 'unknown',
          confidence: 0,
          pieces: [],
          warnings: ['no board visible'],
        };
      },
    };
    const svc = new AiService(
      buildConfig(),
      identityPreprocess,
      failing as unknown as MockVisionProvider,
      {} as GeminiVisionProvider,
      {} as OpenAiVisionProvider,
      {} as ApikeyFunVisionProvider,
      unusedLocalProvider,
      unusedLocalClaudeProvider,
      noLocalDevices,
      unusedGate,
    );
    const input: ExtractBoardStateInput = { imageBuffer: image, mimeType: 'image/png' };
    await svc.extractBoardState(input);
    await svc.extractBoardState(input);
    // Vision is nondeterministic: a retry of the same bytes must re-query.
    expect(failing.calls).toBe(2);
  });

  it("passes the user's language on, and keeps a board per language: its warnings differ", async () => {
    const read = jest.spyOn(counting, 'extractBoardState');
    const input: ExtractBoardStateInput = { imageBuffer: image, mimeType: 'image/png' };
    await service.extractBoardState({ ...input, language: 'vi' });
    await service.extractBoardState({ ...input, language: 'vi' });
    await service.extractBoardState({ ...input, language: 'en' });
    expect(read.mock.calls.map(([sent]) => sent.language)).toEqual(['vi', 'en']);
  });

  it('different image bytes or hints are different cache entries', async () => {
    await service.extractBoardState({ imageBuffer: image, mimeType: 'image/png' });
    await service.extractBoardState({
      imageBuffer: image,
      mimeType: 'image/png',
      sideToMoveHint: 'black',
    });
    await service.extractBoardState({
      imageBuffer: Buffer.from('other-bytes'),
      mimeType: 'image/png',
    });
    expect(counting.calls).toBe(3);
  });
});

describe('AiService provider enforcement', () => {
  const allProviders = (calls: { name: string }[]) => ({
    mock: {
      name: 'mock',
      extractBoardState: async () => {
        calls.push({ name: 'mock' });
        return base();
      },
    },
    gemini: {
      name: 'gemini',
      extractBoardState: async () => {
        calls.push({ name: 'gemini' });
        return base();
      },
    },
    openai: {
      name: 'openai',
      extractBoardState: async () => {
        calls.push({ name: 'openai' });
        return base();
      },
    },
  });
  const base = (): ExtractBoardStateResult => ({
    boardDetected: true,
    sideToMove: 'red',
    confidence: 0.9,
    pieces: [
      { color: 'red', type: 'king', file: 4, rank: 0 },
      { color: 'black', type: 'king', file: 4, rank: 9 },
    ],
    warnings: [],
  });

  function svc(ai: Record<string, unknown>, calls: { name: string }[]): AiService {
    const p = allProviders(calls);
    return new AiService(
      buildConfig(ai),
      identityPreprocess,
      p.mock as unknown as MockVisionProvider,
      p.gemini as unknown as GeminiVisionProvider,
      p.openai as unknown as OpenAiVisionProvider,
      {} as ApikeyFunVisionProvider,
      unusedLocalProvider,
      unusedLocalClaudeProvider,
      noLocalDevices,
      unusedGate,
    );
  }

  const img = Buffer.from('img');

  it('honors the client provider when enforce is off (default)', async () => {
    const calls: { name: string }[] = [];
    const service = svc({ provider: 'gemini', providerEnforce: false }, calls);
    await service.extractBoardState({ imageBuffer: img, mimeType: 'image/png' }, 'openai');
    expect(calls).toEqual([{ name: 'openai' }]);
    expect(service.effectiveProviderName('openai')).toBe('openai');
  });

  it('ignores the client provider and uses the configured default when enforce is on', async () => {
    const calls: { name: string }[] = [];
    const service = svc({ provider: 'gemini', providerEnforce: true }, calls);
    // Old app sends provider=openai; the server must still use gemini.
    await service.extractBoardState({ imageBuffer: img, mimeType: 'image/png' }, 'openai');
    expect(calls).toEqual([{ name: 'gemini' }]);
    expect(service.effectiveProviderName('openai')).toBe('gemini');
  });
});

describe('AiService single-flight coalescing', () => {
  it('collapses concurrent identical extractions onto ONE provider call', async () => {
    const counting = new CountingProvider();
    const service = new AiService(
      buildConfig(),
      identityPreprocess,
      counting as unknown as MockVisionProvider,
      {} as GeminiVisionProvider,
      {} as OpenAiVisionProvider,
      {} as ApikeyFunVisionProvider,
      unusedLocalProvider,
      unusedLocalClaudeProvider,
      noLocalDevices,
      unusedGate,
    );
    const input: ExtractBoardStateInput = {
      imageBuffer: Buffer.from('same-bytes'),
      mimeType: 'image/png',
      sideToMoveHint: 'red',
    };
    const [a, b] = await Promise.all([
      service.extractBoardState(input),
      service.extractBoardState(input),
    ]);
    expect(counting.calls).toBe(1);
    expect(a).toEqual(b);
    // Cloned per caller: mutating one must not affect the other or the cache.
    a.pieces.pop();
    expect(b.pieces).toHaveLength(2);
  });
});

describe('AiService accuracy cascade', () => {
  const weak = (): ExtractBoardStateResult => ({
    boardDetected: true, // a board, but missing the black general -> unusable
    sideToMove: 'red',
    confidence: 0.4,
    pieces: [{ color: 'red', type: 'king', file: 4, rank: 0 }],
    warnings: [],
  });
  const strong = (): ExtractBoardStateResult => ({
    boardDetected: true,
    sideToMove: 'red',
    confidence: 0.95,
    pieces: [
      { color: 'red', type: 'king', file: 4, rank: 0 },
      { color: 'black', type: 'king', file: 4, rank: 9 },
    ],
    warnings: [],
  });

  /** Provider that reads "weak" on its base model and "strong" on the override. */
  function cascadeProvider() {
    return {
      name: 'openai',
      calls: 0,
      models: [] as (string | undefined)[],
      async extractBoardState(input: ExtractBoardStateInput): Promise<ExtractBoardStateResult> {
        this.calls++;
        this.models.push(input.modelOverride);
        return input.modelOverride ? strong() : weak();
      },
    };
  }

  function build(ai: Record<string, unknown>, provider: ReturnType<typeof cascadeProvider>) {
    return new AiService(
      buildConfig({ provider: 'openai', ...ai }),
      identityPreprocess,
      {} as MockVisionProvider,
      {} as GeminiVisionProvider,
      provider as unknown as OpenAiVisionProvider,
      {} as ApikeyFunVisionProvider,
      unusedLocalProvider,
      unusedLocalClaudeProvider,
      noLocalDevices,
      unusedGate,
    );
  }
  const img: ExtractBoardStateInput = { imageBuffer: Buffer.from('x'), mimeType: 'image/png' };

  it('re-reads a weak board on the stronger model when enabled', async () => {
    const provider = cascadeProvider();
    const service = build(
      { cascade: { enabled: true, model: 'gpt-strong', minConfidence: 0 } },
      provider,
    );
    const result = await service.extractBoardState(img);
    expect(result.pieces).toHaveLength(2); // the strong, usable read won
    expect(provider.calls).toBe(2);
    expect(provider.models).toEqual([undefined, 'gpt-strong']);
  });

  it('does NOT cascade on a local bridge, whose model ids are not the cloud ones', async () => {
    // VISION_CASCADE_MODEL is a single global id written for the configured
    // cloud provider. Sending it to a bridge that has never heard of it buys a
    // second multi-minute call that can only fail.
    const bridge = cascadeProvider();
    bridge.name = 'local-claude';
    const service = new AiService(
      buildConfig({
        provider: 'openai',
        providerEnforce: true,
        localVisionProvider: 'claude',
        cascade: { enabled: true, model: 'gpt-strong', minConfidence: 0 },
      }),
      identityPreprocess,
      {} as MockVisionProvider,
      {} as GeminiVisionProvider,
      {} as OpenAiVisionProvider,
      {} as ApikeyFunVisionProvider,
      unusedLocalProvider,
      bridge as unknown as LocalClaudeVisionProvider,
      { isAllowlisted: async () => true } as unknown as LocalCodexVisionAllowlist,
      new LocalVisionGate(buildConfig()),
    );

    const outcome = await service.extractBoardStateForRequest(
      { imageBuffer: Buffer.from('bridge-cascade'), mimeType: 'image/png' },
      undefined,
      { deviceId: 'device-allowed' },
    );

    // One call, with no model override — the weak read is returned as it is.
    expect(bridge.calls).toBe(1);
    expect(bridge.models).toEqual([undefined]);
    expect(outcome.providerName).toBe('local-claude');
  });

  it('does NOT cascade when disabled (default) — returns the weak read as-is', async () => {
    const provider = cascadeProvider();
    const service = build(
      { cascade: { enabled: false, model: 'gpt-strong', minConfidence: 0 } },
      provider,
    );
    const result = await service.extractBoardState(img);
    expect(result.pieces).toHaveLength(1);
    expect(provider.calls).toBe(1);
  });

  it('keeps the primary read when the cascade call fails', async () => {
    const provider = {
      name: 'openai',
      calls: 0,
      async extractBoardState(input: ExtractBoardStateInput): Promise<ExtractBoardStateResult> {
        this.calls++;
        if (input.modelOverride) throw new Error('strong model unavailable');
        return weak();
      },
    };
    const service = build(
      { cascade: { enabled: true, model: 'gpt-strong', minConfidence: 0 } },
      provider as unknown as ReturnType<typeof cascadeProvider>,
    );
    const result = await service.extractBoardState(img);
    expect(result.pieces).toHaveLength(1); // fell back to the primary
    expect(provider.calls).toBe(2);
  });
});

describe('AiService Local Codex device routing', () => {
  const usable = (warning = ''): ExtractBoardStateResult => ({
    boardDetected: true,
    sideToMove: 'red',
    confidence: 0.95,
    pieces: [
      { color: 'red', type: 'king', file: 4, rank: 0 },
      { color: 'black', type: 'king', file: 4, rank: 9 },
    ],
    warnings: warning ? [warning] : [],
  });

  /** Who a provider was told asked: the device and the address. */
  type Caller = Pick<ExtractBoardStateInput, 'deviceId' | 'clientIp'>;

  function localBridge(name: string, options: { localFails?: boolean; failure?: Error }) {
    return {
      name,
      calls: 0,
      timeouts: [] as (number | undefined)[],
      callers: [] as Caller[],
      async extractBoardState(input: ExtractBoardStateInput): Promise<ExtractBoardStateResult> {
        this.calls++;
        this.timeouts.push(input.timeoutMs);
        this.callers.push({ deviceId: input.deviceId, clientIp: input.clientIp });
        if (options.failure) throw options.failure;
        if (options.localFails) throw new Error('bridge unavailable');
        return usable(`from ${name}`);
      },
    };
  }

  function setup(options: {
    allowed: boolean;
    localFails?: boolean;
    failure?: Error;
    selected?: 'codex' | 'claude' | 'none';
    devices?: 'allowlist' | 'all';
    maxConcurrent?: number;
  }) {
    const local = localBridge('local-codex', options);
    const claude = localBridge('local-claude', options);
    const standard = {
      name: 'apikeyfun',
      calls: 0,
      timeouts: [] as (number | undefined)[],
      callers: [] as Caller[],
      async extractBoardState(input: ExtractBoardStateInput): Promise<ExtractBoardStateResult> {
        this.calls++;
        this.timeouts.push(input.timeoutMs);
        this.callers.push({ deviceId: input.deviceId, clientIp: input.clientIp });
        return usable('from standard');
      },
    };
    const allowlist = {
      seen: [] as (string | undefined)[],
      async isAllowlisted(deviceId?: string): Promise<boolean> {
        this.seen.push(deviceId);
        return options.allowed;
      },
    };
    const config = buildConfig({
      provider: 'apikeyfun',
      providerEnforce: true,
      // Omitted entirely in most cases, so the defaults ('codex', 'allowlist')
      // are exercised by the existing expectations rather than assumed.
      ...(options.selected ? { localVisionProvider: options.selected } : {}),
      ...(options.devices ? { localVisionDevices: options.devices } : {}),
      ...(options.maxConcurrent ? { localVisionMaxConcurrent: options.maxConcurrent } : {}),
    });
    const gate = new LocalVisionGate(config);
    const usage = { answered: jest.fn(), failed: jest.fn() };
    const service = new AiService(
      config,
      identityPreprocess,
      {} as MockVisionProvider,
      {} as GeminiVisionProvider,
      {} as OpenAiVisionProvider,
      standard as unknown as ApikeyFunVisionProvider,
      local as unknown as LocalCodexVisionProvider,
      claude as unknown as LocalClaudeVisionProvider,
      allowlist as unknown as LocalCodexVisionAllowlist,
      gate,
      usage as unknown as UsageStore,
    );
    return { service, local, claude, standard, allowlist, gate, usage };
  }

  const input: ExtractBoardStateInput = {
    imageBuffer: Buffer.from('device-routed-image'),
    mimeType: 'image/png',
  };

  it('uses Local Codex only for an allowlisted device and reports it', async () => {
    const { service, local, standard, allowlist } = setup({ allowed: true });
    const outcome = await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-allowed',
    });

    expect(allowlist.seen).toEqual(['device-allowed']);
    expect(local.calls).toBe(1);
    expect(standard.calls).toBe(0);
    expect(outcome.providerName).toBe('local-codex');
    expect(outcome.result.warnings).toContain('from local-codex');
  });

  it('counts each answered picture once for the operator, and which reader answered', async () => {
    const options = { allowed: true, selected: 'claude' as const, localFails: false };
    const { service, usage } = setup(options);
    const routing = { deviceId: 'device-allowed' };
    await service.extractBoardStateForRequest(input, undefined, routing);
    expect(usage.answered).toHaveBeenCalledTimes(1);
    const [device, read] = usage.answered.mock.calls[0] as [string, Record<string, unknown>];
    expect(device).toBe('device-allowed');
    expect(read).toEqual({
      ms: expect.any(Number) as number,
      board: true,
      notes: 1,
      misplaced: 0,
      cloud: false,
    });

    options.localFails = true;
    const other = { ...input, imageBuffer: Buffer.from('another-image') };
    await service.extractBoardStateForRequest(other, undefined, routing);
    expect(usage.answered).toHaveBeenCalledTimes(2);
    expect(usage.answered).toHaveBeenLastCalledWith(
      'device-allowed',
      expect.objectContaining({ cloud: true }),
    );
    expect(usage.failed).not.toHaveBeenCalled();
  });

  it('counts a picture nobody could read', async () => {
    const { service, usage, standard } = setup({ allowed: true, localFails: true });
    jest.spyOn(standard, 'extractBoardState').mockRejectedValue(new Error('cloud down'));
    const reading = service.extractBoardStateForRequest(input, undefined, { deviceId: 'device-x' });
    await expect(reading).rejects.toThrow('cloud down');
    expect(usage.failed).toHaveBeenCalledWith('device-x');
    expect(usage.answered).not.toHaveBeenCalled();
  });

  it('uses the normally resolved provider when the device is not allowlisted', async () => {
    const { service, local, standard } = setup({ allowed: false });
    const outcome = await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-standard',
    });

    expect(local.calls).toBe(0);
    expect(standard.calls).toBe(1);
    expect(outcome.providerName).toBe('apikeyfun');
    expect(outcome.fallbackFrom).toBeUndefined();
  });

  it('falls back after a Local Codex exception and caches under the standard provider', async () => {
    const options = { allowed: true, localFails: true };
    const { service, local, standard } = setup(options);
    const first = await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-allowed',
    });

    expect(local.calls).toBe(1);
    expect(standard.calls).toBe(1);
    expect(first.providerName).toBe('apikeyfun');
    expect(first.fallbackFrom).toBe('local-codex');
    expect(first.result.warnings.some((warning) => /used apikeyfun/i.test(warning))).toBe(true);

    // A standard-path request for the same image reuses the fallback provider's
    // own cache entry. It is never stored under the Local Codex cache key.
    options.allowed = false;
    await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-standard',
    });
    expect(standard.calls).toBe(1);
  });

  it('runs Local Claude instead of Local Codex when it is the selected bridge', async () => {
    const { service, local, claude, standard } = setup({ allowed: true, selected: 'claude' });
    const outcome = await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-allowed',
    });

    expect(claude.calls).toBe(1);
    // The decisive assertion: selecting one bridge does not merely prefer it,
    // it excludes the other. Both must never run for one request.
    expect(local.calls).toBe(0);
    expect(standard.calls).toBe(0);
    expect(outcome.providerName).toBe('local-claude');
    expect(outcome.result.warnings).toContain('from local-claude');
  });

  it('names Local Claude in the fallback warning when it is the one that failed', async () => {
    const { service, claude, standard } = setup({
      allowed: true,
      selected: 'claude',
      localFails: true,
    });
    const outcome = await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-allowed',
    });

    expect(claude.calls).toBe(1);
    expect(standard.calls).toBe(1);
    expect(outcome.fallbackFrom).toBe('local-claude');
    expect(
      outcome.result.warnings.some((warning) =>
        /Local Claude vision was unavailable/.test(warning),
      ),
    ).toBe(true);
  });

  it('caps only the local attempt with the request budget', async () => {
    const { service, claude, standard } = setup({
      allowed: true,
      selected: 'claude',
      localFails: true,
    });
    await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-allowed',
      localBudgetMs: 40_000,
    });

    expect(claude.timeouts).toEqual([40_000]);
    // The cloud fallback keeps its own timeout.
    expect(standard.timeouts).toEqual([undefined]);
  });

  it('hands the device ID and the address to the local bridge only', async () => {
    const { service, claude, standard } = setup({
      allowed: true,
      selected: 'claude',
      localFails: true,
    });
    await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-allowed',
      clientIp: '203.0.113.7',
    });

    // Local Claude files the read by them (LOCAL_CLAUDE_CLIENT_ID).
    expect(claude.callers).toEqual([{ deviceId: 'device-allowed', clientIp: '203.0.113.7' }]);
    // The cloud fallback is never told who asked.
    expect(standard.callers).toEqual([{ deviceId: undefined, clientIp: undefined }]);
  });

  it('skips both bridges — and the allowlist read — when none is selected', async () => {
    const { service, local, claude, standard, allowlist } = setup({
      allowed: true,
      selected: 'none',
    });
    const outcome = await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-allowed',
    });

    expect(local.calls).toBe(0);
    expect(claude.calls).toBe(0);
    expect(standard.calls).toBe(1);
    expect(outcome.providerName).toBe('apikeyfun');
    expect(outcome.fallbackFrom).toBeUndefined();
    expect(allowlist.seen).toEqual([]);
  });

  describe('with AI_LOCAL_VISION_DEVICES=all', () => {
    const image = (name: string): ExtractBoardStateInput => ({
      imageBuffer: Buffer.from(name),
      mimeType: 'image/png',
    });

    it('reads every device on the bridge, not only the allowlisted ones', async () => {
      const { service, claude, standard } = setup({
        allowed: false,
        selected: 'claude',
        devices: 'all',
      });
      const outcome = await service.extractBoardStateForRequest(input, undefined, {
        deviceId: 'device-anyone',
        clientIp: '203.0.113.9',
      });

      expect(claude.calls).toBe(1);
      expect(claude.callers).toEqual([{ deviceId: 'device-anyone', clientIp: '203.0.113.9' }]);
      expect(standard.calls).toBe(0);
      expect(outcome.providerName).toBe('local-claude');
    });

    it('falls back without a note for a device that is not the operator’s', async () => {
      const { service, claude, standard } = setup({
        allowed: false,
        selected: 'claude',
        devices: 'all',
        localFails: true,
      });
      const outcome = await service.extractBoardStateForRequest(input, undefined, {
        deviceId: 'device-anyone',
      });

      expect(claude.calls).toBe(1);
      expect(standard.calls).toBe(1);
      expect(outcome.providerName).toBe('apikeyfun');
      expect(outcome.fallbackFrom).toBe('local-claude');
      // The user gets a board; which provider read it is not theirs to puzzle over.
      expect(outcome.result.warnings).toEqual(['from standard']);
    });

    it('still tells an allowlisted device that the bridge failed', async () => {
      const { service, standard } = setup({
        allowed: true,
        selected: 'claude',
        devices: 'all',
        localFails: true,
      });
      const outcome = await service.extractBoardStateForRequest(input, undefined, {
        deviceId: 'device-allowed',
      });

      expect(standard.calls).toBe(1);
      expect(outcome.result.warnings).toContain(
        'Local Claude vision was unavailable; used apikeyfun instead.',
      );
    });

    it('stops trying a bridge that just failed, then tries it again after the pause', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-13T05:00:00Z') });
      try {
        const options = { allowed: false, selected: 'claude' as const, devices: 'all' as const };
        const failing = { ...options, localFails: true };
        const { service, claude, standard } = setup(failing);

        await service.extractBoardStateForRequest(image('first'), undefined, {
          deviceId: 'device-one',
        });
        // Paused: the next reads go straight to the cloud, with no attempt first.
        const skipped = await service.extractBoardStateForRequest(image('second'), undefined, {
          deviceId: 'device-two',
        });
        expect(claude.calls).toBe(1);
        expect(standard.calls).toBe(2);
        expect(skipped.providerName).toBe('apikeyfun');
        expect(skipped.fallbackFrom).toBeUndefined();
        expect(skipped.result.warnings).toEqual(['from standard']);

        // After the pause one read finds the bridge back, and reads use it again.
        jest.advanceTimersByTime(60_000);
        failing.localFails = false;
        const back = await service.extractBoardStateForRequest(image('third'), undefined, {
          deviceId: 'device-three',
        });
        expect(back.providerName).toBe('local-claude');
        const after = await service.extractBoardStateForRequest(image('fourth'), undefined, {
          deviceId: 'device-four',
        });
        expect(after.providerName).toBe('local-claude');
        expect(claude.calls).toBe(3);
      } finally {
        jest.useRealTimers();
      }
    });

    it('notes a paused bridge to an allowlisted device only', async () => {
      const { service, gate } = setup({ allowed: true, selected: 'claude', devices: 'all' });
      const admission = gate.admit();
      if (!admission.admitted) throw new Error('expected the first read to be admitted');
      admission.pass.failed(new Error('tunnel offline'));

      const outcome = await service.extractBoardStateForRequest(input, undefined, {
        deviceId: 'device-allowed',
      });
      expect(outcome.providerName).toBe('apikeyfun');
      expect(outcome.result.warnings).toContain(
        'Local Claude vision is paused after a recent failure; used apikeyfun instead.',
      );
    });

    it('keeps the bridge for the next read when only the screenshot failed', async () => {
      const failure = new ServiceUnavailableException({
        message: 'not a board',
        code: 'VISION_INVALID_RESPONSE',
      });
      const options = {
        allowed: false,
        selected: 'claude' as const,
        devices: 'all' as const,
        failure: failure as Error | undefined,
      };
      const { service, claude } = setup(options);

      await service.extractBoardStateForRequest(image('blurry'), undefined, {
        deviceId: 'device-one',
      });
      options.failure = undefined;
      const next = await service.extractBoardStateForRequest(image('sharp'), undefined, {
        deviceId: 'device-two',
      });

      expect(claude.calls).toBe(2);
      expect(next.providerName).toBe('local-claude');
    });

    it('sends reads past AI_LOCAL_VISION_MAX_CONCURRENT straight to the cloud', async () => {
      const { service, claude, standard, gate } = setup({
        allowed: false,
        selected: 'claude',
        devices: 'all',
        maxConcurrent: 1,
      });
      const running = gate.admit();
      if (!running.admitted) throw new Error('expected the first read to be admitted');

      const outcome = await service.extractBoardStateForRequest(input, undefined, {
        deviceId: 'device-two',
      });
      expect(claude.calls).toBe(0);
      expect(standard.calls).toBe(1);
      expect(outcome.result.warnings).toEqual(['from standard']);

      running.pass.answered();
      const next = await service.extractBoardStateForRequest(
        { imageBuffer: Buffer.from('later'), mimeType: 'image/png' },
        undefined,
        { deviceId: 'device-three' },
      );
      expect(next.providerName).toBe('local-claude');
    });
  });

  it('keeps the allowlist as the gate by default', async () => {
    const { service, claude, standard } = setup({ allowed: false, selected: 'claude' });
    const outcome = await service.extractBoardStateForRequest(input, undefined, {
      deviceId: 'device-anyone',
    });

    expect(claude.calls).toBe(0);
    expect(standard.calls).toBe(1);
    expect(outcome.providerName).toBe('apikeyfun');
  });
});

describe('AiService hedge (AI_LOCAL_VISION_HEDGE_MS)', () => {
  const board = (warning: string): ExtractBoardStateResult => ({
    boardDetected: true,
    sideToMove: 'red',
    confidence: 0.9,
    pieces: [
      { color: 'red', type: 'king', file: 4, rank: 0 },
      { color: 'black', type: 'king', file: 4, rank: 9 },
    ],
    warnings: [warning],
  });

  /** A provider whose reads end only when the test says so, in the order they started. */
  function controlled(name: string) {
    const reads: { resolve: (r: ExtractBoardStateResult) => void; reject: (e: unknown) => void }[] =
      [];
    return {
      name,
      get calls(): number {
        return reads.length;
      },
      extractBoardState(): Promise<ExtractBoardStateResult> {
        return new Promise((resolve, reject) => reads.push({ resolve, reject }));
      },
      answer(read = 0): void {
        reads[read].resolve(board(`from ${name}`));
      },
      fail(err: unknown, read = 0): void {
        reads[read].reject(err);
      },
      /** An answer, but not a usable board: no board found. */
      noBoard(read = 0): void {
        reads[read].resolve({
          boardDetected: false,
          sideToMove: 'unknown',
          confidence: 0.1,
          pieces: [],
          warnings: [`no board from ${name}`],
        });
      },
    };
  }

  function setup(options: { hedgeMs?: number; allowed?: boolean; maxConcurrent?: number } = {}) {
    const claude = controlled('local-claude');
    const standard = controlled('apikeyfun');
    const config = buildConfig({
      provider: 'apikeyfun',
      providerEnforce: true,
      localVisionProvider: 'claude',
      localVisionDevices: 'all',
      ...(options.hedgeMs !== undefined ? { localVisionHedgeMs: options.hedgeMs } : {}),
      ...(options.maxConcurrent ? { localVisionMaxConcurrent: options.maxConcurrent } : {}),
    });
    const service = new AiService(
      config,
      identityPreprocess,
      {} as MockVisionProvider,
      {} as GeminiVisionProvider,
      {} as OpenAiVisionProvider,
      standard as unknown as ApikeyFunVisionProvider,
      unusedLocalProvider,
      claude as unknown as LocalClaudeVisionProvider,
      {
        isAllowlisted: async () => options.allowed ?? false,
      } as unknown as LocalCodexVisionAllowlist,
      new LocalVisionGate(config),
    );
    return { service, claude, standard };
  }

  let screenshots = 0;
  /** A new screenshot each time, so neither the cache nor single-flight joins two reads. */
  const read = (service: AiService) =>
    service.extractBoardStateForRequest(
      { imageBuffer: Buffer.from(`hedge-${++screenshots}`), mimeType: 'image/png' },
      undefined,
      { deviceId: 'device-anyone' },
    );
  /** Lets the reads already started run their next steps, without moving the clock. */
  const settle = () => jest.advanceTimersByTimeAsync(0);

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('asks the cloud provider too once the bridge is late, and answers with the first board', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000 });
    const outcome = read(service);

    await jest.advanceTimersByTimeAsync(11_999);
    expect(claude.calls).toBe(1);
    expect(standard.calls).toBe(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(standard.calls).toBe(1);

    standard.answer();
    const result = await outcome;
    expect(result.providerName).toBe('apikeyfun');
    expect(result.fallbackFrom).toBe('local-claude');
    // No note for a device that is not the operator's: it just gets its board.
    expect(result.result.warnings).toEqual(['from apikeyfun']);
  });

  it('keeps the bridge’s board when it comes before the cloud’s', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000 });
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    expect(standard.calls).toBe(1);

    claude.answer();
    const result = await outcome;
    expect(result.providerName).toBe('local-claude');
    expect(result.fallbackFrom).toBeUndefined();
    expect(result.result.warnings).toEqual(['from local-claude']);
    standard.answer();
  });

  it('never asks the cloud provider when the bridge answers in time', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000 });
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(5_000);
    claude.answer();

    expect((await outcome).providerName).toBe('local-claude');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(standard.calls).toBe(0);
  });

  it('waits for the bridge alone when the hedge is off, the default', async () => {
    const { service, claude, standard } = setup();
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(standard.calls).toBe(0);

    claude.answer();
    expect((await outcome).providerName).toBe('local-claude');
  });

  it('uses the cloud read already running when the bridge then fails', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000, allowed: true });
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    claude.fail(new Error('bridge unavailable'));
    await settle();
    standard.answer();

    const result = await outcome;
    expect(result.providerName).toBe('apikeyfun');
    expect(result.fallbackFrom).toBe('local-claude');
    expect(result.result.warnings).toEqual([
      'from apikeyfun',
      'Local Claude vision was unavailable; used apikeyfun instead.',
    ]);
    // The read already running is the fallback: the cloud provider is not asked twice.
    expect(standard.calls).toBe(1);
  });

  it('waits for the bridge when the cloud read fails first', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000 });
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    standard.fail(new Error('cloud down'));
    await settle();
    claude.answer();

    expect((await outcome).providerName).toBe('local-claude');
  });

  it('throws the cloud provider’s error when both reads fail', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000 });
    const outcome = read(service);
    const rejected = expect(outcome).rejects.toThrow('cloud down');
    await jest.advanceTimersByTimeAsync(12_000);
    standard.fail(new Error('cloud down'));
    await settle();
    claude.fail(new Error('bridge unavailable'));

    await rejected;
  });

  it('waits for the bridge when the cloud quickly finds no board', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000 });
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    standard.noBoard();
    await settle();
    claude.answer();

    const result = await outcome;
    expect(result.providerName).toBe('local-claude');
    expect(result.result.boardDetected).toBe(true);
  });

  it('uses the cloud’s board when the bridge finds none after the hedge began', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000, allowed: true });
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    claude.noBoard();
    await settle();
    standard.answer();

    const result = await outcome;
    expect(result.providerName).toBe('apikeyfun');
    expect(result.fallbackFrom).toBe('local-claude');
    expect(result.result.warnings).toEqual([
      'from apikeyfun',
      'Local Claude vision found no board; used apikeyfun instead.',
    ]);
  });

  it('returns the first answer when neither reader finds a board', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000 });
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    standard.noBoard();
    await settle();
    claude.noBoard();

    const result = await outcome;
    expect(result.providerName).toBe('apikeyfun');
    expect(result.result.boardDetected).toBe(false);
    expect(result.result.warnings).toEqual(['no board from apikeyfun']);
  });

  it('returns the cloud’s answer, even without a board, when the bridge fails', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000 });
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    claude.fail(new Error('bridge unavailable'));
    await settle();
    standard.noBoard();

    const result = await outcome;
    expect(result.providerName).toBe('apikeyfun');
    expect(result.result.boardDetected).toBe(false);
  });

  it('tells an allowlisted device that the bridge was too slow', async () => {
    const { service, standard } = setup({ hedgeMs: 12_000, allowed: true });
    const outcome = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    standard.answer();

    expect((await outcome).result.warnings).toEqual([
      'from apikeyfun',
      'Local Claude vision was still reading after 12 s; used apikeyfun instead.',
    ]);
  });

  it('keeps the bridge’s slot until its late read ends', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000, maxConcurrent: 1 });
    const first = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    standard.answer(0);
    expect((await first).providerName).toBe('apikeyfun');

    // The bridge is still reading the first screenshot and holds the only slot.
    const second = read(service);
    await settle();
    expect(claude.calls).toBe(1);
    expect(standard.calls).toBe(2);
    standard.answer(1);
    expect((await second).providerName).toBe('apikeyfun');

    claude.answer(0);
    await settle();
    const third = read(service);
    await settle();
    expect(claude.calls).toBe(2);
    claude.answer(1);
    expect((await third).providerName).toBe('local-claude');
  });

  it('pauses the bridge when its late read fails, though the user already has a board', async () => {
    const { service, claude, standard } = setup({ hedgeMs: 12_000 });
    const first = read(service);
    await jest.advanceTimersByTimeAsync(12_000);
    standard.answer(0);
    await first;
    claude.fail(new Error('tunnel offline'));
    await settle();

    const second = read(service);
    await settle();
    expect(claude.calls).toBe(1);
    standard.answer(1);
    expect((await second).providerName).toBe('apikeyfun');
  });
});
