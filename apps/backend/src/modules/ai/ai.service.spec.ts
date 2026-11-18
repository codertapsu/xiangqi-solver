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
    );
    const input: ExtractBoardStateInput = { imageBuffer: image, mimeType: 'image/png' };
    await svc.extractBoardState(input);
    await svc.extractBoardState(input);
    // Vision is nondeterministic: a retry of the same bytes must re-query.
    expect(failing.calls).toBe(2);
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

  function localBridge(name: string, options: { localFails?: boolean }) {
    return {
      name,
      calls: 0,
      timeouts: [] as (number | undefined)[],
      callers: [] as Caller[],
      async extractBoardState(input: ExtractBoardStateInput): Promise<ExtractBoardStateResult> {
        this.calls++;
        this.timeouts.push(input.timeoutMs);
        this.callers.push({ deviceId: input.deviceId, clientIp: input.clientIp });
        if (options.localFails) throw new Error('bridge unavailable');
        return usable(`from ${name}`);
      },
    };
  }

  function setup(options: {
    allowed: boolean;
    localFails?: boolean;
    selected?: 'codex' | 'claude' | 'none';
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
    const service = new AiService(
      buildConfig({
        provider: 'apikeyfun',
        providerEnforce: true,
        // Omitted entirely in most cases, so the default ('codex') is exercised
        // by the existing expectations rather than assumed.
        ...(options.selected ? { localVisionProvider: options.selected } : {}),
      }),
      identityPreprocess,
      {} as MockVisionProvider,
      {} as GeminiVisionProvider,
      {} as OpenAiVisionProvider,
      standard as unknown as ApikeyFunVisionProvider,
      local as unknown as LocalCodexVisionProvider,
      claude as unknown as LocalClaudeVisionProvider,
      allowlist as unknown as LocalCodexVisionAllowlist,
    );
    return { service, local, claude, standard, allowlist };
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
});
