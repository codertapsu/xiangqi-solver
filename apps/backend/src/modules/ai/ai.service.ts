import { createHash } from 'node:crypto';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../config/configuration';
import { LruCache } from '../../common/utils/lru-cache';
import {
  AiVisionProvider,
  ExtractBoardStateInput,
  ExtractBoardStateResult,
} from './ai-provider.interface';
import { ImagePreprocessService } from './image-preprocess.service';
import { MockVisionProvider } from './providers/mock-vision.provider';
import { GeminiVisionProvider } from './providers/gemini.provider';
import { OpenAiVisionProvider } from './providers/openai.provider';
import { ApikeyFunVisionProvider } from './providers/apikeyfun.provider';
import { LocalCodexVisionProvider } from './providers/local-codex.provider';
import { LocalClaudeVisionProvider } from './providers/local-claude.provider';
import { LocalCodexVisionAllowlist } from './local-codex-vision.allowlist';
import { LocalVisionGate, LocalVisionSkipReason } from './local-vision.gate';

export type AiProviderName = 'gemini' | 'openai' | 'apikeyfun' | 'mock';

/** Request-scoped inputs that decide whether, and for how long, a local bridge runs. */
export interface LocalVisionRouting {
  /** `x-device-id` — matched against the local-vision allowlist, and handed to
   *  the local bridge (Local Claude groups a device's reads by it). */
  deviceId?: string;
  /** The end user's IP address, handed to the local bridge only (Local
   *  Claude's `{ip}` grouping). Never part of the authorization. */
  clientIp?: string;
  /**
   * Cap on the local attempt, so the cloud fallback can still answer before
   * the client gives up. Unset = the bridge's configured timeout.
   */
  localBudgetMs?: number;
}

/** Device-aware extraction result, including the provider that produced it. */
export interface VisionExtractionOutcome {
  result: ExtractBoardStateResult;
  providerName: string;
  /** Present when the local bridge failed and the standard provider completed. */
  fallbackFrom?: string;
}

/** Display names for the local bridges, used in the operator's fallback note. */
const LOCAL_PROVIDER_LABELS: Record<string, string> = {
  'local-codex': 'Local Codex',
  'local-claude': 'Local Claude',
};

/** The operator's note when a read did not try the local bridge at all. */
const SKIP_NOTES: Record<LocalVisionSkipReason, string> = {
  paused: 'is paused after a recent failure',
  busy: 'was busy with other reads',
};

function withNote(result: ExtractBoardStateResult, note: string): ExtractBoardStateResult {
  return { ...result, warnings: [...result.warnings, note] };
}

/** Identical re-captures are common (retry taps, mode fallbacks re-reading the
 *  same screenshot) — memoizing the extraction skips a multi-second LLM call. */
const VISION_CACHE_ENTRIES = 100;

/**
 * Facade that selects the active AI vision provider by name and exposes a
 * single extractBoardState entry point. Defaults to the configured
 * AI_PROVIDER when no explicit provider is requested.
 *
 * Cross-cutting solve-latency work happens here, once, for every provider:
 * - the upload is downscaled/recompressed to the provider's own pixel budget
 *   (ImagePreprocessService) before being base64'd, and
 * - results are memoized by (provider, side hint, image hash) in a small LRU.
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly cache = new LruCache<ExtractBoardStateResult>(VISION_CACHE_ENTRIES);
  /** Single-flight: concurrent identical extractions share ONE provider call. */
  private readonly inFlight = new Map<string, Promise<ExtractBoardStateResult>>();

  constructor(
    private readonly config: ConfigService,
    private readonly preprocess: ImagePreprocessService,
    private readonly mockProvider: MockVisionProvider,
    private readonly geminiProvider: GeminiVisionProvider,
    private readonly openaiProvider: OpenAiVisionProvider,
    private readonly apikeyfunProvider: ApikeyFunVisionProvider,
    private readonly localCodexProvider: LocalCodexVisionProvider,
    private readonly localClaudeProvider: LocalClaudeVisionProvider,
    // One rollout, one device list: the allowlist gates whichever local bridge
    // is selected, so it is still read from local-codex-vision-devices.json.
    private readonly localVisionAllowlist: LocalCodexVisionAllowlist,
    private readonly localVisionGate: LocalVisionGate,
  ) {}

  /** Resolve the configured default provider name. */
  get defaultProvider(): AiProviderName {
    return this.config.get<AppConfig['ai']>('app.ai')?.provider ?? 'mock';
  }

  /**
   * The provider that WILL run for a request, after applying enforcement: when
   * AI_PROVIDER_ENFORCE is set the client's choice is ignored and the
   * configured default wins. Used for both selection and the response envelope
   * (so vision.provider reflects what actually ran).
   */
  effectiveProviderName(provider?: AiProviderName): AiProviderName {
    const enforce = this.config.get<AppConfig['ai']>('app.ai')?.providerEnforce ?? false;
    return (enforce ? undefined : provider) ?? this.defaultProvider;
  }

  /** Pick a vision provider implementation by name. */
  resolve(provider?: AiProviderName): AiVisionProvider {
    const name = this.effectiveProviderName(provider);
    switch (name) {
      case 'mock':
        return this.mockProvider;
      case 'gemini':
        return this.geminiProvider;
      case 'openai':
        return this.openaiProvider;
      case 'apikeyfun':
        return this.apikeyfunProvider;
      default:
        throw new BadRequestException({
          message: `Unknown AI provider "${String(name)}". Use "gemini", "openai", "apikeyfun", or "mock".`,
          code: 'UNKNOWN_AI_PROVIDER',
        });
    }
  }

  /** Run board extraction against the selected provider. */
  async extractBoardState(
    input: ExtractBoardStateInput,
    provider?: AiProviderName,
  ): Promise<ExtractBoardStateResult> {
    return this.extractVia(this.resolve(provider), input);
  }

  /**
   * The local bridge this deployment runs, or null when none is selected.
   *
   * Both bridges drive a coding agent on the operator's own machine, share one
   * device allowlist and one fallback path, so running them together would mean
   * two competing answers for the same screenshot and no rule for choosing.
   * AI_LOCAL_VISION_PROVIDER is therefore a single slot rather than a pair of
   * flags: "both at once" is not a state this can be configured into.
   */
  private localProvider(): AiVisionProvider | null {
    const selected = this.config.get<AppConfig['ai']>('app.ai')?.localVisionProvider ?? 'codex';
    switch (selected) {
      case 'codex':
        return this.localCodexProvider;
      case 'claude':
        return this.localClaudeProvider;
      default:
        return null;
    }
  }

  /**
   * Device-aware request path used by screenshot endpoints. Who tries the
   * selected local bridge first is AI_LOCAL_VISION_DEVICES: the devices in the
   * allowlist (see [LocalCodexVisionAllowlist]; the default), or every device
   * (`all`). Then [LocalVisionGate] decides whether this read tries it now: not
   * while the bridge is paused after a failure, nor past the cap on reads in
   * flight. If the attempt throws, run the normally resolved provider
   * (currently apikeyfun) and report that provider as the one that actually
   * produced the board.
   *
   * Only allowlisted devices (the operator's own) are told, in a warning, that
   * their read did not come from the bridge. Everyone else just gets the board.
   *
   * The local bridges stay out of AiProviderName intentionally: clients cannot
   * opt themselves in by posting a provider name. Only the operator's
   * allowlist or AI_LOCAL_VISION_DEVICES can.
   */
  async extractBoardStateForRequest(
    input: ExtractBoardStateInput,
    provider?: AiProviderName,
    routing: LocalVisionRouting = {},
  ): Promise<VisionExtractionOutcome> {
    const standard = this.resolve(provider);
    const local = this.localProvider();
    // Authorize only when a local bridge could actually serve the request —
    // with none selected there is nothing to gate, and the allowlist file read
    // would be pure overhead on every screenshot.
    if (!local) return this.viaStandard(standard, input);
    const allowlisted = await this.localVisionAllowlist.isAllowlisted(routing.deviceId);
    if (!allowlisted && this.localVisionDevices() !== 'all') {
      return this.viaStandard(standard, input);
    }

    const label = LOCAL_PROVIDER_LABELS[local.name] ?? local.name;
    const admission = this.localVisionGate.admit();
    if (!admission.admitted) {
      const note = `${label} vision ${SKIP_NOTES[admission.reason]}; used ${standard.name} instead.`;
      return this.viaStandard(standard, input, allowlisted ? note : undefined);
    }

    try {
      const result = await this.extractVia(local, {
        ...input,
        timeoutMs: routing.localBudgetMs,
        deviceId: routing.deviceId,
        clientIp: routing.clientIp,
      });
      admission.pass.answered();
      return { result, providerName: local.name };
    } catch (err) {
      admission.pass.failed(err);
      this.logger.warn(
        `Vision extraction via "${local.name}" failed; ` +
          `falling back to "${standard.name}": ${(err as Error).message}`,
      );
      const note = `${label} vision was unavailable; used ${standard.name} instead.`;
      return {
        ...(await this.viaStandard(standard, input, allowlisted ? note : undefined)),
        fallbackFrom: local.name,
      };
    }
  }

  /** AI_LOCAL_VISION_DEVICES: who tries the local bridge first. */
  private localVisionDevices(): 'allowlist' | 'all' {
    return this.config.get<AppConfig['ai']>('app.ai')?.localVisionDevices ?? 'allowlist';
  }

  /** The normally resolved provider's read, with the operator's note when there is one. */
  private async viaStandard(
    standard: AiVisionProvider,
    input: ExtractBoardStateInput,
    note?: string,
  ): Promise<VisionExtractionOutcome> {
    const result = await this.extractVia(standard, input);
    return { result: note ? withNote(result, note) : result, providerName: standard.name };
  }

  /** Run one concrete provider with provider-specific cache/single-flight keys. */
  private async extractVia(
    impl: AiVisionProvider,
    input: ExtractBoardStateInput,
  ): Promise<ExtractBoardStateResult> {
    // Key on the ORIGINAL upload bytes so a cache hit skips both the LLM call
    // and the (sharp) preprocessing work entirely.
    const hash = createHash('sha256').update(input.imageBuffer).digest('hex');
    const key = `${impl.name}|${input.sideToMoveHint ?? 'unknown'}|${hash}`;

    const hit = this.cache.get(key);
    // Clone: downstream repair/normalize steps reorder piece arrays in place.
    if (hit) return structuredClone(hit);

    // Coalesce concurrent identical requests (app double-fire, two devices on
    // the same board) onto ONE provider call.
    const existing = this.inFlight.get(key);
    if (existing) return structuredClone(await existing);

    const work = this.compute(impl, input, key);
    this.inFlight.set(key, work);
    try {
      return structuredClone(await work);
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** Preprocess → extract (+ optional cascade) → memoize. */
  private async compute(
    impl: AiVisionProvider,
    input: ExtractBoardStateInput,
    cacheKey: string,
  ): Promise<ExtractBoardStateResult> {
    const { buffer, mimeType } = await this.preprocess.normalizeForVision(
      input.imageBuffer,
      input.mimeType,
    );
    const baseInput: ExtractBoardStateInput = {
      imageBuffer: buffer,
      mimeType,
      sideToMoveHint: input.sideToMoveHint,
      timeoutMs: input.timeoutMs,
      deviceId: input.deviceId,
      clientIp: input.clientIp,
    };

    let result = await impl.extractBoardState(baseInput);
    result = await this.maybeCascade(impl, baseInput, result);

    // Memoize only USABLE extractions (board found, both generals present).
    // Vision is nondeterministic, so a "no board" / garbled read must stay
    // retryable — the UI explicitly tells the user to try again, and pinning
    // the failure for byte-identical retries (history re-solve, re-share)
    // would make that advice a lie. Mirrors the engine cache, which never
    // memoizes failures.
    if (this.isUsable(result)) {
      this.cache.set(cacheKey, structuredClone(result));
    }
    return result;
  }

  /** Whether this is one of the local bridges rather than a cloud provider. */
  private isLocalBridge(impl: AiVisionProvider): boolean {
    // Identity, not a name prefix: these are the two instances this service was
    // constructed with, so the check cannot drift as names change.
    return impl === this.localCodexProvider || impl === this.localClaudeProvider;
  }

  /**
   * Accuracy cascade (config-gated, default off): when the primary read is
   * unusable (no board / a general missing) or below the confidence floor,
   * re-run ONCE on a stronger model and keep it if it's better. Costs a second
   * call only on ambiguous boards; a failure of the second call keeps the first.
   *
   * Never runs on a local bridge. VISION_CASCADE_MODEL is a single global id
   * written for whichever cloud provider AI_PROVIDER names, and handing that id
   * to a bridge that has never heard of it buys a second multi-minute call that
   * can only fail. A weak local read is returned as it is; the bridge's own
   * failure path already falls back to the cloud provider.
   */
  private async maybeCascade(
    impl: AiVisionProvider,
    baseInput: ExtractBoardStateInput,
    primary: ExtractBoardStateResult,
  ): Promise<ExtractBoardStateResult> {
    const cascade = this.config.get<AppConfig['ai']>('app.ai')?.cascade;
    if (
      !cascade?.enabled ||
      !cascade.model ||
      impl.name === 'mock' ||
      this.isLocalBridge(impl) ||
      !this.isWeak(primary, cascade.minConfidence)
    ) {
      return primary;
    }
    try {
      const strong = await impl.extractBoardState({ ...baseInput, modelOverride: cascade.model });
      const better =
        this.isUsable(strong) &&
        (!this.isUsable(primary) || strong.confidence >= primary.confidence);
      return better ? strong : primary;
    } catch {
      // Cascade is best-effort: keep the primary read on any failure.
      return primary;
    }
  }

  private isWeak(result: ExtractBoardStateResult, minConfidence: number): boolean {
    return !this.isUsable(result) || result.confidence < minConfidence;
  }

  private isUsable(result: ExtractBoardStateResult): boolean {
    return result.boardDetected && this.hasBothGenerals(result);
  }

  private hasBothGenerals(result: ExtractBoardStateResult): boolean {
    return (['red', 'black'] as const).every((color) =>
      result.pieces.some((p) => p.type === 'king' && p.color === color),
    );
  }
}
