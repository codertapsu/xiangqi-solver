import { createHash } from 'node:crypto';
import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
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
import { impossiblePieces } from '../board/standing-points';
import { UsageStore } from '../usage/usage.store';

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

/** How one provider's read ended, as a value: these promises never reject. */
type Settled = { ok: true; result: ExtractBoardStateResult } | { ok: false; err: unknown };

/** The two readers of a hedged read (see AiService.hedge). */
type HedgeSide = 'local' | 'cloud';
interface HedgeEnd {
  side: HedgeSide;
  outcome: Settled;
}

/** The read's outcome if it ends within `ms`, otherwise undefined (the read goes on). */
function settledWithin(read: Promise<Settled>, ms: number): Promise<Settled | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
 * - results are memoized by (provider, side hint, language, image hash) in a
 *   small LRU.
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
    @Optional() private readonly usage?: UsageStore,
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
   * Reads a user's picture (see {@link readForRequest}) and counts it for the
   * operator: how long the user waited, and which reader answered.
   */
  async extractBoardStateForRequest(
    input: ExtractBoardStateInput,
    provider?: AiProviderName,
    routing: LocalVisionRouting = {},
  ): Promise<VisionExtractionOutcome> {
    const startedAt = Date.now();
    try {
      const outcome = await this.readForRequest(input, provider, routing);
      const { result, providerName } = outcome;
      if (providerName !== 'mock') {
        this.usage?.answered(routing.deviceId, {
          ms: Date.now() - startedAt,
          board: result.boardDetected,
          notes: result.warnings.length,
          misplaced: impossiblePieces(result.pieces),
          cloud: !(providerName in LOCAL_PROVIDER_LABELS),
        });
      }
      return outcome;
    } catch (err) {
      this.usage?.failed(routing.deviceId);
      throw err;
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
  private async readForRequest(
    input: ExtractBoardStateInput,
    provider: AiProviderName | undefined,
    routing: LocalVisionRouting,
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

    // The gate hears how the bridge did whenever its read ends, even after a
    // hedged cloud read has already answered the user.
    const localRead: Promise<Settled> = this.extractVia(local, {
      ...input,
      timeoutMs: routing.localBudgetMs,
      deviceId: routing.deviceId,
      clientIp: routing.clientIp,
    }).then(
      (result) => {
        admission.pass.answered();
        return { ok: true, result };
      },
      (err: unknown) => {
        admission.pass.failed(err);
        return { ok: false, err };
      },
    );

    const hedgeMs = this.localVisionHedgeMs();
    const early = hedgeMs > 0 ? await settledWithin(localRead, hedgeMs) : await localRead;
    if (!early) {
      return this.hedge({ local, standard, input, localRead, hedgeMs, label, allowlisted });
    }
    if (early.ok) return { result: early.result, providerName: local.name };
    this.logger.warn(
      `Vision extraction via "${local.name}" failed; ` +
        `falling back to "${standard.name}": ${errorMessage(early.err)}`,
    );
    const note = `${label} vision was unavailable; used ${standard.name} instead.`;
    return {
      ...(await this.viaStandard(standard, input, allowlisted ? note : undefined)),
      fallbackFrom: local.name,
    };
  }

  /**
   * The hedge (AI_LOCAL_VISION_HEDGE_MS): the bridge has not answered in time,
   * so the cloud provider reads the same screenshot too, and the first USABLE
   * board either one returns is the answer.
   *
   * Most reads never get here: the bridge usually answers in a few seconds.
   * What does is the long tail, mostly a hard photo the model thinks about for
   * a minute, so a user waits about the delay plus one cloud read at worst
   * instead of the whole bridge read.
   *
   * Usable (a board with both kings, see isUsable) rather than first: a quick
   * "no board here" from one reader must not beat a board the other one is
   * still reading. When neither finds a board, the first answer is returned,
   * as it would be without the hedge; when neither answers at all, the cloud
   * provider's error is thrown, as when it is only asked after the bridge
   * failed.
   *
   * Neither read is cancelled when the other wins. The bridge's read is left
   * to finish so its conversation stays whole (the device's next read is then
   * a quick follow-up rather than a fresh start), and the gate still hears how
   * it went. The cloud read is shared with any identical request in flight
   * (single-flight) and its board is cached, so cutting it short could fail a
   * read that is not this one; letting it finish costs one cloud call.
   */
  private async hedge(args: {
    local: AiVisionProvider;
    standard: AiVisionProvider;
    input: ExtractBoardStateInput;
    localRead: Promise<Settled>;
    hedgeMs: number;
    label: string;
    allowlisted: boolean;
  }): Promise<VisionExtractionOutcome> {
    const { local, standard, input, localRead, hedgeMs, label, allowlisted } = args;
    const waited = `${Math.round(hedgeMs / 100) / 10} s`;
    this.logger.log(`${label} has not answered after ${waited}; asking ${standard.name} too.`);
    const startedAt = Date.now();
    const after = (): string => `${((hedgeMs + Date.now() - startedAt) / 1000).toFixed(1)} s`;
    const names: Record<HedgeSide, string> = { local: label, cloud: standard.name };

    // Registered before the race below, so it is current whenever the race settles.
    let localEnded: Settled | undefined;
    void localRead.then((outcome) => {
      localEnded = outcome;
    });
    const cloudRead: Promise<Settled> = this.extractVia(standard, input).then(
      (result) => ({ ok: true, result }),
      (err: unknown) => ({ ok: false, err }),
    );

    const answer = (side: HedgeSide, result: ExtractBoardStateResult): VisionExtractionOutcome => {
      if (side === 'local') return { result, providerName: local.name };
      const why = !localEnded
        ? `was still reading after ${waited}`
        : localEnded.ok
          ? 'found no board'
          : 'was unavailable';
      const note = `${label} vision ${why}; used ${standard.name} instead.`;
      return {
        result: allowlisted ? withNote(result, note) : result,
        providerName: standard.name,
        fallbackFrom: local.name,
      };
    };

    const pending = new Map<HedgeSide, Promise<HedgeEnd>>([
      ['local', localRead.then((outcome) => ({ side: 'local' as const, outcome }))],
      ['cloud', cloudRead.then((outcome) => ({ side: 'cloud' as const, outcome }))],
    ]);
    const ended: HedgeEnd[] = [];
    while (pending.size > 0) {
      const next = await Promise.race(pending.values());
      pending.delete(next.side);
      ended.push(next);
      const { side, outcome } = next;
      const otherSide: HedgeSide = side === 'local' ? 'cloud' : 'local';
      const otherReading = pending.size > 0;

      if (outcome.ok && this.isUsable(outcome.result)) {
        if (!otherReading) {
          this.logger.log(`Hedge: ${names[side]} answered after ${after()}.`);
        } else if (side === 'local') {
          this.logger.log(`Hedge: ${label} answered first, after ${after()}.`);
        } else {
          this.logger.log(
            `Hedge: ${standard.name} answered first, after ${after()}; ${label} is still reading.`,
          );
          // The bridge's own outcome still reaches the gate (see localRead); a
          // failure is logged here because nothing else will mention it.
          void localRead.then((late) => {
            if (!late.ok) {
              this.logger.warn(
                `${label} failed after ${standard.name} had answered: ${errorMessage(late.err)}`,
              );
            }
          });
        }
        return answer(side, outcome.result);
      }

      if (!otherReading) break;
      if (outcome.ok) {
        this.logger.log(`Hedge: ${names[side]} found no board; waiting for ${names[otherSide]}.`);
      } else if (side === 'local') {
        this.logger.warn(
          `Vision extraction via "${local.name}" failed; falling back to "${standard.name}", ` +
            `which is already reading: ${errorMessage(outcome.err)}`,
        );
      } else {
        this.logger.warn(
          `Hedge: ${standard.name} failed while ${label} was still reading; waiting for ` +
            `${label}: ${errorMessage(outcome.err)}`,
        );
      }
    }

    // Neither read found a usable board.
    const summary = ended
      .map(({ side, outcome }) =>
        outcome.ok ? `${names[side]}: no board` : `${names[side]}: ${errorMessage(outcome.err)}`,
      )
      .join('; ');
    const message = `Hedge: neither ${label} nor ${standard.name} found a board (${summary}).`;
    const answered = ended.find((end) => end.outcome.ok);
    if (answered?.outcome.ok) {
      if (ended.every((end) => end.outcome.ok)) this.logger.log(message);
      else this.logger.warn(message);
      return answer(answered.side, answered.outcome.result);
    }
    this.logger.warn(message);
    const cloud = ended.find((end) => end.side === 'cloud')?.outcome;
    throw cloud && !cloud.ok ? cloud.err : new Error(message);
  }

  /** AI_LOCAL_VISION_HEDGE_MS: how long a read waits for the bridge alone. 0 = no hedge. */
  private localVisionHedgeMs(): number {
    const configured = this.config.get<AppConfig['ai']>('app.ai')?.localVisionHedgeMs;
    return configured && configured > 0 ? configured : 0;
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
    const key = `${impl.name}|${input.sideToMoveHint ?? 'unknown'}|${input.language ?? 'en'}|${hash}`;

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
      language: input.language,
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
