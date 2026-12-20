import {
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as path from 'path';
import { AppConfig } from '../../../config/configuration';
import {
  AiVisionProvider,
  ExtractBoardStateInput,
  ExtractBoardStateResult,
} from '../ai-provider.interface';
import { BOARD_EXTRACTION_PROMPT } from '../prompts/board-extraction.prompt';
import { parseVisionResponse } from '../vision-response.schema';
import { ErrorLogFields, ErrorLogService } from '../../logging/error-log.service';
import { LruCache } from '../../../common/utils/lru-cache';
import { describeFetchError } from './fetch-error.util';
import {
  ANTHROPIC_VERSION,
  CLIENT_HEADER,
  DEFAULT_LOCAL_CLAUDE_URL,
  errorOf,
  isRecord,
  parseJson,
} from './local-claude-api';
import { LocalClaudeGroupingCheck } from './local-claude-grouping.check';
import {
  DEFAULT_LOCAL_CLAUDE_CLIENT_ID,
  folderName,
  resolveClientId,
} from './local-claude-client-id';
import { UNANSWERED_FILE, UnansweredMarks } from './local-claude-unanswered.store';

/**
 * A board read is a single vision turn, not a coding task, so it should take
 * seconds (the first read of a conversation also starts a Claude Code process,
 * a few more). Failing here well before Mother Claude's own deadline is what
 * lets AiService fall back to the cloud provider while the user is still waiting.
 */
const DEFAULT_TIMEOUT_MS = 180_000;
/** The answer is small, but thinking counts against `max_tokens` too. */
const DEFAULT_MAX_TOKENS = 16_384;
/** Reads a conversation takes before its folder starts a fresh one. */
const DEFAULT_READS_PER_CONVERSATION = 20;
/** Folders whose reads are counted at once; past it, the one used longest ago counts again. */
const COUNTED_FOLDERS = 1_000;
/** How long forgetting a full conversation may hold up the read that follows it. */
const FORGET_TIMEOUT_MS = 5_000;

/** Names the conversation to go on in; every answer names the one it went on in. */
const CONVERSATION_HEADER = 'x-conversation-id';
/** Goes on in the client folder's latest conversation with the same settings, or starts one. */
const LATEST_CONVERSATION = 'latest';
/** How much of an answer's `Server-Timing` header goes in the log. */
const SERVER_TIMING_LOG_CHARS = 300;

/**
 * The system prompt of every read. It must stay byte-identical from request to
 * request: `latest` only goes on in a conversation with the same system prompt
 * (and effort and `max_tokens`), so everything that varies per read goes in the
 * message instead.
 */
export const LOCAL_CLAUDE_SYSTEM_PROMPT = `${BOARD_EXTRACTION_PROMPT}

THIS CONVERSATION
- It can hold many board reads. Each user message carries ONE new screenshot.
- Read ONLY the image in the latest user message. Boards in earlier messages are history: never copy, merge, or carry over pieces from them, even when the new position looks similar.`;

/** The text sent with each image; the side hint, when there is one, follows it. */
const READ_THIS_IMAGE =
  'Read the board in the image attached to this message, and only that board.';

/**
 * Mother Claude's own error codes that mean it is not set up for this request
 * (not started, signed out, a missing or wrong key) rather than that the model
 * failed.
 */
const UNAVAILABLE_CODES = new Set([
  'bridge_not_started',
  'claude_login_required',
  'runtime_unavailable',
  'messages_api_unconfigured',
  'api_key_required',
  'invalid_api_key',
  'tunneled_request_requires_token',
  'bridge_exposed_requires_token',
]);
/** The Claude API's error types that mean the same. */
const UNAVAILABLE_TYPES = new Set(['authentication_error', 'permission_error', 'billing_error']);

/** The settings one read runs with. */
interface ReadSettings {
  baseUrl: string;
  token: string;
  model: string;
  effort: string;
  /** LOCAL_CLAUDE_SPEED: `fast`, or blank for standard output. */
  speed: string;
  maxTokens: number;
  timeoutMs: number;
  timeZone?: string;
  /** LOCAL_CLAUDE_CLIENT_ID: the `X-Client-Id` template. */
  clientIdTemplate: string;
  /** LOCAL_CLAUDE_READS_PER_CONVERSATION; 0 = never start fresh. */
  readsPerConversation: number;
}

/** A folder's latest conversation, and how many reads it holds. */
interface ConversationCount {
  /** Unknown when a read failed before any answer in this process named it. */
  conversationId?: string;
  reads: number;
  /** A read in it ended without an answer: forget it before the folder's next read. */
  unanswered?: boolean;
}

/** Where a request goes: its folder, and the conversation to go on in (none = a new one). */
interface Target {
  clientId: string;
  conversationId?: string;
}

/** One request's answer, before it is judged. */
interface Exchange {
  status: number;
  ok: boolean;
  payload: unknown;
  /** The conversation the request went on in, as the answer names it. */
  conversationId?: string;
  requestId?: string;
  /** Where the answer's time went, as Mother Claude reports it (newer versions); for the log. */
  serverTiming?: string;
}

/**
 * Which conversation a read went in, for the log: the folder's latest, or a
 * one-off one (a read without a device ID, or on an override model).
 */
type ConversationUse = 'latest' | 'one-off';

/** A Claude API message, the answer to a request that does not stream. */
interface ClaudeMessage {
  content?: unknown;
  stop_reason?: unknown;
  usage?: unknown;
}

/**
 * The answer's token counts and the speed it was written at, for the log: what
 * a read cost, and whether a read sent with LOCAL_CLAUDE_SPEED=fast really ran
 * fast (Claude Code falls back to standard speed when fast output is refused).
 */
function usageOf(message: ClaudeMessage): Record<string, number | string> | undefined {
  if (!isRecord(message.usage)) return undefined;
  const usage = message.usage;
  const out: Record<string, number | string> = {};
  for (const [key, name] of [
    ['input_tokens', 'input'],
    ['cache_creation_input_tokens', 'cacheWrite'],
    ['cache_read_input_tokens', 'cacheRead'],
    ['output_tokens', 'output'],
  ] as const) {
    if (typeof usage[key] === 'number') out[name] = usage[key];
  }
  if (typeof usage.speed === 'string') out.speed = usage.speed.slice(0, 20);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The `code` of a failure this provider threw. */
function failureCode(err: unknown): unknown {
  if (!(err instanceof HttpException)) return undefined;
  const body = err.getResponse();
  return isRecord(body) ? body.code : undefined;
}

/**
 * Whether a failed answer may have left its turn in the conversation. Mother
 * Claude's own refusals come before any turn and carry `error.code`
 * (`api_key_required`, `bridge_not_started`, its failed-auth block's
 * `rate_limited`, …). A turn's own errors carry none, whatever their status: a
 * 400 for an image the API can't process, 401 signed out, 402, 429 at the
 * plan's limit, 5xx, its own 504 deadline. Mother Claude interrupts such a
 * turn but does not take it back, so the next read would see that board,
 * unanswered, in its history (and an image the API can't process would fail
 * every later read there).
 */
function mayHoldTheTurn(exchange: Exchange): boolean {
  return !exchange.ok && errorOf(exchange.payload).code === undefined;
}

/** The answer to `GET /v1/conversations`: the models list's page shape. */
interface ConversationPage {
  data?: unknown;
}

/**
 * Vision provider backed by Mother Claude's Claude API (`POST /v1/messages` on
 * its HTTP API server), where Claude Code answers in a bare session: the
 * request's own system prompt, no Claude Code tools, no CLAUDE.md, settings,
 * hooks or MCP servers.
 *
 * **Grouping is a folder.** Every read carries an `X-Client-Id` filled in from
 * LOCAL_CLAUDE_CLIENT_ID (default `xiangqi-solver/{deviceId}/{date}`), which is
 * its folder inside Mother Claude's Clients' folder ("Tell clients apart by:
 * X-Client-Id header"). A read with a device ID also sends
 * `x-conversation-id: latest`, sending only its new image: Mother Claude goes
 * on in that folder's latest conversation with the same settings, or starts
 * one. Only read counts are kept here, so a restart changes little. Two reads
 * get a one-off conversation instead: one without a device ID (strangers are never
 * merged), and one on an override model (a second opinion on the same image,
 * which must not see the first read's answer or the day's earlier boards).
 * `latest` never picks a conversation begun without it, so a one-off leaves the
 * device's conversation alone.
 * Needs Mother Claude 0.16.3 or later; older versions refuse `latest` with a
 * 400, and those reads fall back to the cloud provider.
 *
 * A folder's reads run one at a time, so a device never collides with itself
 * (409) on its own conversation.
 *
 * **Starting fresh.** Once a folder's conversation holds
 * LOCAL_CLAUDE_READS_PER_CONVERSATION reads, the folder's next read first
 * forgets it (`DELETE /v1/conversations/{id}`; its transcript stays on Mother
 * Claude's computer), so that read's `latest` begins a fresh conversation and
 * a busy device's day doesn't slow down as it grows. The reads are counted in
 * memory: a restart counts again.
 *
 * **Unanswered reads.** Mother Claude keeps a turn that failed (a timeout, or
 * any error without Mother Claude's own `error.code`) in its conversation and
 * does not take it back, so a `latest` read after it would see that board,
 * unanswered, in its history. The folder's next read therefore first forgets
 * that conversation, as a full one, and begins a fresh one. Error answers never
 * name their conversation: it is the one the folder's earlier answers named,
 * or after a restart the folder's newest (`GET /v1/conversations`). While the
 * conversation is still stopping that turn (a 409), the read goes to the cloud
 * provider instead, and the next one tries again. The marks are also kept in
 * `<HINTS_DATA_DIR>/local-claude-unanswered.json` (folders as SHA-256), since
 * Mother Claude can't tell such a conversation apart and a restart before the
 * folder's next read would otherwise lose them.
 *
 * **Never retried.** A read is a turn, and a turn is never sent twice: a
 * connection failure can leave one running even when this process never saw
 * its answer. A read whose conversation is busy (409) with a request this
 * process did not queue is not sent again either. AiService owns the fallback
 * to the normal cloud provider.
 *
 * Mutually exclusive with {@link LocalCodexVisionProvider} — see
 * `AI_LOCAL_VISION_PROVIDER`, which selects at most one of them.
 */
@Injectable()
export class LocalClaudeVisionProvider implements AiVisionProvider, OnModuleDestroy {
  readonly name = 'local-claude';
  private readonly logger = new Logger(LocalClaudeVisionProvider.name);

  /** The last read queued per folder; the next one waits for it. */
  private readonly queues = new Map<string, Promise<void>>();
  /** Per folder: its latest conversation and the reads it holds. */
  private readonly counts = new LruCache<ConversationCount>(COUNTED_FOLDERS);
  /** The unanswered marks again, on disk: they must outlive a restart. */
  private readonly unanswered: UnansweredMarks;

  constructor(
    private readonly config: ConfigService,
    private readonly errorLog: ErrorLogService,
    /** Told of every answered read; see LocalClaudeGroupingCheck. */
    @Optional() private readonly groupingCheck?: LocalClaudeGroupingCheck,
  ) {
    const dataDir = this.config.get<AppConfig['hints']>('app.hints')?.dataDir;
    this.unanswered = new UnansweredMarks(
      dataDir ? path.join(dataDir, UNANSWERED_FILE) : undefined,
    );
  }

  /** Lets the marks being written land before the process goes. */
  async onModuleDestroy(): Promise<void> {
    await this.unanswered.flush();
  }

  async extractBoardState(input: ExtractBoardStateInput): Promise<ExtractBoardStateResult> {
    const settings = this.settingsFor(input);
    const startedAt = Date.now();
    const deadline = startedAt + settings.timeoutMs;
    // A read without a usable device ID has nobody to be grouped with: a
    // conversation of its own (in the `anonymous` folder), never a stranger's.
    // So does a read on an override model (the accuracy cascade's re-read): a
    // second opinion on the same image, which the device's conversation would
    // anchor to the first read's answer.
    const latest = folderName(input.deviceId) !== undefined && !input.modelOverride?.trim();
    const clientId = resolveClientId(settings.clientIdTemplate, {
      deviceId: input.deviceId,
      date: this.today(settings.timeZone),
      ip: input.clientIp,
    });

    this.logger.log(
      `Local Claude request started: ${JSON.stringify({
        baseUrl: settings.baseUrl,
        model: settings.model || 'server-default',
        effort: settings.effort || 'default',
        speed: settings.speed || 'standard',
        maxTokens: settings.maxTokens,
        timeoutMs: settings.timeoutMs,
        imageBytes: input.imageBuffer.byteLength,
        mimeType: input.mimeType,
        // The template, not the filled-in folder: that names the device.
        clientIdTemplate: settings.clientIdTemplate,
        conversation: latest ? 'latest' : 'one-off',
        readsPerConversation: settings.readsPerConversation,
        bearerTokenConfigured: Boolean(settings.token),
      })}`,
    );

    if (!latest) {
      const exchange = await this.post(settings, input, deadline, startedAt, { clientId });
      return this.answer(exchange, settings, input, startedAt, 'one-off');
    }
    return this.oneAtATime(clientId, settings, input, deadline, startedAt, () =>
      this.readLatest(clientId, settings, input, deadline, startedAt),
    );
  }

  private settingsFor(input: ExtractBoardStateInput): ReadSettings {
    const ai = this.config.get<AppConfig['ai']>('app.ai');
    return {
      baseUrl: (ai?.localClaudeUrl?.trim() || DEFAULT_LOCAL_CLAUDE_URL).replace(/\/+$/, ''),
      token: ai?.localClaudeToken?.trim() || '',
      model: input.modelOverride?.trim() || ai?.localClaudeModel?.trim() || '',
      effort: ai?.localClaudeEffort?.trim() || '',
      speed: ai?.localClaudeSpeed?.trim() || '',
      maxTokens: ai?.localClaudeMaxTokens ?? DEFAULT_MAX_TOKENS,
      timeoutMs: Math.min(
        ai?.localClaudeTimeoutMs ?? DEFAULT_TIMEOUT_MS,
        input.timeoutMs ?? Number.POSITIVE_INFINITY,
      ),
      timeZone: ai?.localClaudeTimeZone?.trim() || undefined,
      clientIdTemplate: ai?.localClaudeClientId?.trim() || DEFAULT_LOCAL_CLAUDE_CLIENT_ID,
      readsPerConversation: ai?.localClaudeReadsPerConversation ?? DEFAULT_READS_PER_CONVERSATION,
    };
  }

  /** A read in the folder's latest conversation. */
  private async readLatest(
    clientId: string,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    deadline: number,
    startedAt: number,
  ): Promise<ExtractBoardStateResult> {
    await this.prepareConversation(clientId, settings, input, deadline, startedAt);
    let exchange: Exchange;
    try {
      exchange = await this.post(settings, input, deadline, startedAt, {
        clientId,
        conversationId: LATEST_CONVERSATION,
      });
    } catch (err) {
      // No answer in time. Mother Claude interrupts the turn but keeps it (and
      // one that finishes anyway holds a board this process never got). A
      // request that never reached Mother Claude (refused connection, a
      // tunnel's error page) left nothing behind.
      if (failureCode(err) === 'VISION_TIMEOUT') this.forgetBeforeNextRead(clientId);
      throw err;
    }

    if (exchange.status === 409) {
      // Busy with a request this process did not queue: most likely one it
      // gave up on, still stopping. The cloud reads this board sooner than a
      // cold one-off conversation would, and the bridge itself is fine.
      this.forgetBeforeNextRead(clientId);
      this.logger.warn(
        "Local Claude: the folder's latest conversation is busy (HTTP 409); the cloud " +
          "provider reads this board, and the folder's next read starts fresh.",
      );
      throw this.failure(
        "Local Claude: this device's conversation is busy (HTTP 409).",
        'VISION_API_ERROR',
        settings,
        input,
        startedAt,
        { status: 409, conversationBusy: true },
        'read',
      );
    }
    if (exchange.ok) this.count(clientId, exchange);
    else if (mayHoldTheTurn(exchange)) this.forgetBeforeNextRead(clientId);
    return this.answer(exchange, settings, input, startedAt, 'latest');
  }

  /**
   * Marks the folder's conversation to be forgotten before its next read,
   * because a read in it ended without an answer. Error answers never name
   * their conversation, so it is the one the folder's earlier answers named;
   * without one (the folder's first read since this process started failed),
   * the next read asks Mother Claude for the folder's newest.
   */
  private forgetBeforeNextRead(clientId: string): void {
    const counted = this.counts.get(clientId);
    this.counts.set(clientId, {
      conversationId: counted?.conversationId,
      reads: counted?.reads ?? 0,
      unanswered: true,
    });
    this.unanswered.set(clientId, counted?.conversationId);
  }

  /** Counts a read that went on in (or began) the folder's latest conversation. */
  private count(clientId: string, exchange: Exchange): void {
    if (!exchange.ok || !exchange.conversationId) return;
    const counted = this.counts.get(clientId);
    if (counted?.conversationId === exchange.conversationId) {
      counted.reads += 1;
      return;
    }
    // An unanswered read this process could not place was most likely in the
    // conversation this read went on in: forget it before the next one. One
    // it could place is in a conversation `latest` no longer goes on in.
    const unanswered = Boolean(counted?.unanswered && !counted.conversationId);
    this.counts.set(clientId, {
      conversationId: exchange.conversationId,
      reads: 1,
      ...(unanswered ? { unanswered } : {}),
    });
    if (unanswered) this.unanswered.set(clientId, exchange.conversationId);
    else if (counted?.unanswered) this.unanswered.delete(clientId);
  }

  /**
   * Before a read, forgets the folder's conversation when a read in it ended
   * without an answer, or once it holds LOCAL_CLAUDE_READS_PER_CONVERSATION
   * reads, so this read's `latest` begins a fresh one.
   *
   * Forgetting a full conversation is best effort: the read goes ahead
   * whatever happens. An unanswered read's conversation is not gone on in
   * while it is still busy (stopping that turn): this read goes to the cloud
   * provider instead, and the next one tries again.
   */
  private async prepareConversation(
    clientId: string,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    deadline: number,
    startedAt: number,
  ): Promise<void> {
    let counted = this.counts.get(clientId);
    if (!counted) {
      // A read that ended without an answer before this process started.
      const marked = this.unanswered.get(clientId);
      if (marked === undefined) return;
      counted = { conversationId: marked ?? undefined, reads: 0, unanswered: true };
      this.counts.set(clientId, counted);
    }

    if (counted.unanswered) {
      const conversationId =
        counted.conversationId ?? (await this.newestConversation(clientId, settings, deadline));
      if (conversationId === null) {
        // None listed: Mother Claude forgot it itself (it never answered).
        this.counts.delete(clientId);
        this.unanswered.delete(clientId);
        return;
      }
      if (conversationId === undefined) return; // Could not ask: go ahead; it stays marked.
      if (!counted.conversationId) this.unanswered.set(clientId, conversationId);
      counted.conversationId = conversationId;
      const outcome = await this.forget(clientId, conversationId, counted, settings, deadline);
      if (outcome === 'forgotten') {
        this.counts.delete(clientId);
        this.unanswered.delete(clientId);
      }
      if (outcome !== 'busy') return; // 'failed': go ahead; it stays marked for the next read.
      throw this.failure(
        "Local Claude: this device's conversation is still ending a read that was not " +
          'answered.',
        'VISION_API_ERROR',
        settings,
        input,
        startedAt,
        { conversationBusy: true },
        'read',
      );
    }

    const { conversationId } = counted;
    const limit = settings.readsPerConversation;
    if (!conversationId || limit <= 0 || counted.reads < limit) return;
    const outcome = await this.forget(clientId, conversationId, counted, settings, deadline);
    if (outcome === 'forgotten') {
      this.counts.delete(clientId);
    } else if (outcome === 'failed') {
      // Refused (no key through a tunnel, say) or unreachable: go on in this
      // conversation, and try again after another round of reads. A busy one
      // (still ending its last turn) is tried again at the next read.
      counted.reads = 0;
    }
  }

  /**
   * The folder's newest conversation (`GET /v1/conversations?limit=1`, newest
   * first): its id; `null` when the folder lists none (Mother Claude forgets a
   * conversation that never answered by itself); `undefined` when Mother
   * Claude could not be asked. Never throws.
   */
  private async newestConversation(
    clientId: string,
    settings: ReadSettings,
    deadline: number,
  ): Promise<string | null | undefined> {
    const budgetMs = Math.min(FORGET_TIMEOUT_MS, deadline - Date.now());
    if (budgetMs <= 0) return undefined;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), budgetMs);
    timeout.unref?.();
    const unlisted = "Local Claude could not list the folder's conversations to forget one";
    try {
      const response = await fetch(`${settings.baseUrl}/v1/conversations?limit=1`, {
        method: 'GET',
        headers: this.headersFor(settings, { clientId }),
        signal: controller.signal,
      });
      const payload = parseJson(await response.text());
      const page = isRecord(payload) ? (payload as ConversationPage) : undefined;
      if (response.ok && Array.isArray(page?.data)) {
        const [newest] = page.data as unknown[];
        return isRecord(newest) && typeof newest.id === 'string' && newest.id ? newest.id : null;
      }
      const error = errorOf(payload);
      this.logger.warn(
        `${unlisted} with an unanswered read (HTTP ${response.status}, ` +
          `${error.code ?? error.type ?? 'unknown_error'}): ` +
          `${(error.message ?? 'No error detail.').slice(0, 200)} Trying again at the next read.`,
      );
      return undefined;
    } catch (err) {
      this.logger.warn(
        `${unlisted} with an unanswered read: ${JSON.stringify(describeFetchError(err))}. ` +
          'Trying again at the next read.',
      );
      return undefined;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * `DELETE /v1/conversations/{id}` in the read's folder: Mother Claude forgets
   * the conversation (its record goes and its process closes, its transcript
   * stays), so the folder's next `latest` begins a new one. Its own 404 means
   * the conversation is already gone. Never throws.
   */
  private async forget(
    clientId: string,
    conversationId: string,
    counted: ConversationCount,
    settings: ReadSettings,
    deadline: number,
  ): Promise<'forgotten' | 'busy' | 'failed'> {
    const { reads, unanswered } = counted;
    const why = unanswered ? 'ended a read without an answer' : `holds ${reads} reads`;
    const budgetMs = Math.min(FORGET_TIMEOUT_MS, deadline - Date.now());
    if (budgetMs <= 0) return 'busy';

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), budgetMs);
    timeout.unref?.();
    try {
      const response = await fetch(
        `${settings.baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}`,
        {
          method: 'DELETE',
          headers: this.headersFor(settings, { clientId }),
          signal: controller.signal,
        },
      );
      const error = errorOf(parseJson(await response.text()));
      // Mother Claude's own 404: already gone (deleted on its HTTP API page).
      if (response.ok || (response.status === 404 && error.type === 'not_found_error')) {
        this.logger.log(
          `Local Claude conversation ${conversationId} ${why}; ` +
            "starting the folder's next one fresh.",
        );
        return 'forgotten';
      }
      if (response.status === 409) return 'busy';
      this.logger.warn(
        `Local Claude could not forget conversation ${conversationId} to start a fresh one ` +
          `(HTTP ${response.status}, ${error.code ?? error.type ?? 'unknown_error'}): ` +
          `${(error.message ?? 'No error detail.').slice(0, 200)} Going on in it; trying ` +
          (unanswered ? 'again at the next read.' : 'again after another round of reads.'),
      );
      return 'failed';
    } catch (err) {
      this.logger.warn(
        `Local Claude could not forget conversation ${conversationId} to start a fresh one: ` +
          `${JSON.stringify(describeFetchError(err))}. Going on in it.`,
      );
      return 'failed';
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Runs `read` after the reads queued before it under `key` (a folder), so a
   * device never collides with itself (409) on its own conversation. The wait
   * counts against the read's deadline: a read stuck behind a slow one gives
   * up in time for the cloud fallback to answer.
   */
  private async oneAtATime<T>(
    key: string,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    deadline: number,
    startedAt: number,
    read: () => Promise<T>,
  ): Promise<T> {
    const before = this.queues.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = before.then(() => mine);
    this.queues.set(key, tail);
    try {
      await this.waitForTurn(before, settings, input, deadline, startedAt);
      return await read();
    } finally {
      release();
      if (this.queues.get(key) === tail) this.queues.delete(key);
    }
  }

  private async waitForTurn(
    before: Promise<void>,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    deadline: number,
    startedAt: number,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => resolve('expired'), Math.max(0, deadline - Date.now()));
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([before.then(() => 'ready' as const), expired]);
      if (outcome === 'expired') {
        // About this device's queue, not the bridge: the read ahead of it
        // reports the bridge's own state when it ends.
        throw this.timeoutFailure(
          settings,
          input,
          startedAt,
          { queued: true, reason: 'the previous read in this conversation was still running' },
          'read',
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * `POST /v1/messages` with one user message: the image and the per-read text.
   *
   * The deadline stays armed until the body has been read, not merely until the
   * headers arrive — a server that accepts the request and then stalls mid-turn
   * would otherwise hang here forever.
   */
  private async post(
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    deadline: number,
    startedAt: number,
    target: Target,
  ): Promise<Exchange> {
    const endpoint = `${settings.baseUrl}/v1/messages`;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw this.timeoutFailure(settings, input, startedAt, { endpoint });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), remainingMs);
    timeout.unref?.();

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: this.headersFor(settings, target),
        body: JSON.stringify(this.bodyFor(settings, input)),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      const timedOut = err instanceof Error && err.name === 'AbortError';
      const failure = new ServiceUnavailableException({
        message: timedOut
          ? `Local Claude timed out after ${settings.timeoutMs}ms.`
          : `Local Claude request error: ${err instanceof Error ? err.message : String(err)}`,
        code: timedOut ? 'VISION_TIMEOUT' : 'VISION_API_ERROR',
      });
      this.logFailure('local-claude', input, settings.model, err, {
        endpoint,
        timeoutMs: settings.timeoutMs,
        elapsedMs: Date.now() - startedAt,
        timedOut,
        networkError: describeFetchError(err),
      });
      throw failure;
    }

    let text: string | undefined;
    try {
      text = await response.text();
      return {
        status: response.status,
        ok: response.ok,
        // An empty body is not an error here; the caller decides.
        payload: text.trim() ? (JSON.parse(text) as unknown) : undefined,
        conversationId: this.conversationIdOf(response),
        requestId: response.headers.get('request-id') ?? undefined,
        serverTiming: this.serverTimingOf(response),
      };
    } catch (err) {
      const timedOut =
        controller.signal.aborted || (err instanceof Error && err.name === 'AbortError');
      const failure = new ServiceUnavailableException({
        message: timedOut
          ? `Local Claude timed out after ${settings.timeoutMs}ms.`
          : `Local Claude returned an unreadable body (HTTP ${response.status}).`,
        code: timedOut ? 'VISION_TIMEOUT' : 'VISION_API_ERROR',
      });
      this.logFailure('local-claude', input, settings.model, err, {
        endpoint,
        timeoutMs: settings.timeoutMs,
        elapsedMs: Date.now() - startedAt,
        timedOut,
        status: response.status,
        responseError: describeFetchError(err),
        // A tunnel's own error page (an offline ngrok endpoint, say) says why.
        ...(text ? { bodySnippet: text.replace(/\s+/g, ' ').trim().slice(0, 300) } : {}),
      });
      throw failure;
    } finally {
      clearTimeout(timeout);
    }
  }

  private headersFor(settings: ReadSettings, target: Target): Record<string, string> {
    return {
      'content-type': 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
      [CLIENT_HEADER]: target.clientId,
      ...(target.conversationId ? { [CONVERSATION_HEADER]: target.conversationId } : {}),
      ...(settings.token ? { Authorization: `Bearer ${settings.token}` } : {}),
    };
  }

  private bodyFor(settings: ReadSettings, input: ExtractBoardStateInput): Record<string, unknown> {
    const hint = this.hintText(input.sideToMoveHint);
    return {
      // Left out when blank: the server's default model applies.
      ...(settings.model ? { model: settings.model } : {}),
      max_tokens: settings.maxTokens,
      system: LOCAL_CLAUDE_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: input.mimeType,
                data: input.imageBuffer.toString('base64'),
              },
            },
            { type: 'text', text: hint ? `${READ_THIS_IMAGE}\n\n${hint}` : READ_THIS_IMAGE },
          ],
        },
      ],
      ...(settings.effort ? { output_config: { effort: settings.effort } } : {}),
      ...(settings.speed ? { speed: settings.speed } : {}),
    };
  }

  /** The conversation the answer says it went on in (for the log only). */
  private conversationIdOf(response: Response): string | undefined {
    return response.headers.get(CONVERSATION_HEADER)?.trim().slice(0, 100) || undefined;
  }

  /**
   * The answer's `Server-Timing` header, for the log only: Mother Claude's own
   * time, the queue, opening Claude Code, its start, time to first token,
   * generation and the total, in ms. Older versions send none.
   */
  private serverTimingOf(response: Response): string | undefined {
    return (
      response.headers.get('server-timing')?.trim().slice(0, SERVER_TIMING_LOG_CHARS) || undefined
    );
  }

  /** Judges an answer: a board, or a typed failure. */
  private answer(
    exchange: Exchange,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    startedAt: number,
    use: ConversationUse,
  ): ExtractBoardStateResult {
    if (!exchange.ok) throw this.apiFailure(exchange, settings, input, startedAt);

    const endpoint = `${settings.baseUrl}/v1/messages`;
    const diagnostics = {
      endpoint,
      status: exchange.status,
      ...(exchange.conversationId ? { conversationId: exchange.conversationId } : {}),
      ...(exchange.requestId ? { requestId: exchange.requestId } : {}),
    };
    const message = isRecord(exchange.payload) ? (exchange.payload as ClaudeMessage) : undefined;
    if (!message || !Array.isArray(message.content)) {
      throw this.failure(
        'Local Claude did not answer with a message.',
        'VISION_API_ERROR',
        settings,
        input,
        startedAt,
        diagnostics,
      );
    }

    // Checked BEFORE the text, not inside it. A model that runs out of output
    // budget mid-JSON returns a non-empty but unparseable answer, which would
    // otherwise surface as "the screenshot may not clearly show a board" — a
    // diagnosis that sends the user to retake a perfectly good screenshot.
    if (message.stop_reason === 'max_tokens') {
      throw this.failure(
        'Local Claude hit its output limit before finishing the board. Raise ' +
          'LOCAL_CLAUDE_MAX_TOKENS, or lower LOCAL_CLAUDE_EFFORT.',
        'VISION_OUTPUT_TRUNCATED',
        settings,
        input,
        startedAt,
        { ...diagnostics, stopReason: 'max_tokens' },
      );
    }
    if (message.stop_reason === 'refusal') {
      throw this.failure(
        'Local Claude declined to read the board.',
        'VISION_API_ERROR',
        settings,
        input,
        startedAt,
        { ...diagnostics, stopReason: 'refusal' },
        'read',
      );
    }

    // Thinking and any other blocks are left out: the board is in the text.
    const text = message.content
      .filter((block): block is { type: 'text'; text: string } => {
        return isRecord(block) && block.type === 'text' && typeof block.text === 'string';
      })
      .map((block) => block.text)
      .join('');
    if (!text.trim()) {
      throw this.failure(
        'Local Claude returned an empty response.',
        'VISION_EMPTY_RESPONSE',
        settings,
        input,
        startedAt,
        diagnostics,
      );
    }

    const result = this.parseOutput(text, input, settings.model, settings.baseUrl);
    const usage = usageOf(message);
    this.logger.log(
      `Local Claude request completed: ${JSON.stringify({
        baseUrl: settings.baseUrl,
        conversation: use,
        ...(exchange.conversationId ? { conversationId: exchange.conversationId } : {}),
        elapsedMs: Date.now() - startedAt,
        ...(exchange.serverTiming ? { serverTiming: exchange.serverTiming } : {}),
        ...(usage ? { usage } : {}),
      })}`,
    );
    // A conversation now exists, so a folder no read uses can tell whether
    // Mother Claude really keeps folders apart.
    void this.groupingCheck?.afterAnsweredRead();
    return result;
  }

  /**
   * The Claude API's error envelope as a typed failure.
   *
   * The distinction that matters to whoever reads the log: Mother Claude not
   * set up for the request (not started, Claude signed out, a missing or wrong
   * key) is an operator problem, while a model or transport failure is not.
   * Both fall back to the cloud provider, but only one of them is worth acting on.
   */
  private apiFailure(
    exchange: Exchange,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    startedAt: number,
  ): ServiceUnavailableException {
    const { type: errorType, code: errorCode, message } = errorOf(exchange.payload);
    const reason = errorCode ?? errorType ?? 'unknown_error';
    const detail = message ?? 'No error detail.';

    const unavailable =
      (errorCode !== undefined && UNAVAILABLE_CODES.has(errorCode)) ||
      (errorType !== undefined && UNAVAILABLE_TYPES.has(errorType));
    const timedOut = errorCode === 'timeout' || errorType === 'timeout_error';
    const code = unavailable
      ? 'VISION_UNAVAILABLE'
      : timedOut
        ? 'VISION_TIMEOUT'
        : 'VISION_API_ERROR';

    // A turn's own 400 (no error.code: the API refused Claude Code's request)
    // may be about this read (an image it can't process) or about every read
    // (a setting the model refuses): LocalVisionGate pauses the bridge only
    // when several come in a row, as for timeouts.
    const unsure = exchange.status === 400 && errorCode === undefined;
    const failure = new ServiceUnavailableException({
      message: `Local Claude could not read the board (HTTP ${exchange.status}, ${reason}): ${detail}`,
      code,
      details: detail.slice(0, 500),
      ...(unsure ? { scope: 'unsure' } : {}),
    });
    this.logFailure('local-claude', input, settings.model, failure, {
      endpoint: `${settings.baseUrl}/v1/messages`,
      status: exchange.status,
      ...(errorType ? { errorType } : {}),
      ...(errorCode ? { errorCode } : {}),
      errorMessage: detail,
      ...(exchange.requestId ? { requestId: exchange.requestId } : {}),
      ...(exchange.serverTiming ? { serverTiming: exchange.serverTiming } : {}),
      elapsedMs: Date.now() - startedAt,
    });
    return failure;
  }

  private timeoutFailure(
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    startedAt: number,
    diagnostics: Record<string, unknown>,
    scope?: 'read',
  ): ServiceUnavailableException {
    return this.failure(
      `Local Claude timed out after ${settings.timeoutMs}ms.`,
      'VISION_TIMEOUT',
      settings,
      input,
      startedAt,
      { timeoutMs: settings.timeoutMs, timedOut: true, ...diagnostics },
      scope,
    );
  }

  /**
   * A logged failure of the answer itself (as opposed to the transport).
   * `scope: 'read'` marks one that is about this read rather than the server,
   * so it does not pause the bridge for everyone (see LocalVisionGate).
   */
  private failure(
    message: string,
    code: string,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    startedAt: number,
    diagnostics: Record<string, unknown>,
    scope?: 'read',
  ): ServiceUnavailableException {
    const failure = new ServiceUnavailableException({ message, code, ...(scope ? { scope } : {}) });
    this.logFailure('local-claude', input, settings.model, failure, {
      ...diagnostics,
      elapsedMs: Date.now() - startedAt,
    });
    return failure;
  }

  private parseOutput(
    rawText: string,
    input: ExtractBoardStateInput,
    model: string,
    baseUrl: string,
  ): ExtractBoardStateResult {
    try {
      return parseVisionResponse(rawText);
    } catch (err) {
      this.logFailure('vision-invalid', input, model, err, {
        baseUrl,
        rawResponseSnippet: rawText.slice(0, 2000),
        parseError: describeFetchError(err),
      });
      throw new ServiceUnavailableException({
        message:
          'Local Claude returned a response that could not be read as a Xiangqi board ' +
          '(the screenshot may not clearly show a board).',
        code: 'VISION_INVALID_RESPONSE',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Today's date (`{date}`), `YYYY-MM-DD`, in `timeZone` (this process's own when unset). */
  private today(timeZone?: string): string {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const part = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((p) => p.type === type)?.value ?? '';
    return `${part('year')}-${part('month')}-${part('day')}`;
  }

  private hintText(hint?: ExtractBoardStateInput['sideToMoveHint']): string {
    return hint && hint !== 'unknown'
      ? `HINT: The user indicated it is ${hint}'s turn to move.`
      : '';
  }

  /**
   * Log bounded diagnostics without the bearer token, the image bytes, the
   * device or the user's address (nor the folder, which names them).
   */
  private logFailure(
    category: 'local-claude' | 'vision-invalid',
    input: ExtractBoardStateInput,
    model: string,
    err: unknown,
    diagnostics: Record<string, unknown> = {},
  ): void {
    const fields: ErrorLogFields = {
      message: err instanceof Error ? err.message : String(err),
      provider: this.name,
      model: model || 'server-default',
      imageBytes: input.imageBuffer.byteLength,
      mimeType: input.mimeType,
      sideToMoveHint: input.sideToMoveHint,
      ...diagnostics,
    };
    this.errorLog.log(category, fields);
    this.logger.error(`Local Claude failure: ${JSON.stringify({ category, ...fields })}`);
  }
}
