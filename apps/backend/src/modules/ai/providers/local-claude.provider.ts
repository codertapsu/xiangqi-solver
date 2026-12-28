import {
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../../config/configuration';
import {
  AiVisionProvider,
  ExtractBoardStateInput,
  ExtractBoardStateResult,
} from '../ai-provider.interface';
import { BOARD_EXTRACTION_PROMPT } from '../prompts/board-extraction.prompt';
import { perReadText } from '../prompts/per-read.prompt';
import { parseVisionResponse } from '../vision-response.schema';
import { impossiblePieces } from '../../board/standing-points';
import { TokenCounts, UsageStore } from '../../usage/usage.store';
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

/**
 * A board read is a single vision turn, not a coding task, so it should take
 * seconds (the first read of a conversation also starts a Claude Code process,
 * a few more). Failing here well before Mother Claude's own deadline is what
 * lets AiService fall back to the cloud provider while the user is still waiting.
 */
const DEFAULT_TIMEOUT_MS = 180_000;
/** The answer is small, but thinking counts against `max_tokens` too. */
const DEFAULT_MAX_TOKENS = 16_384;
/** Reads a conversation takes before a fresh one takes over. */
const DEFAULT_READS_PER_CONVERSATION = 20;
/** Minutes without a read after which a folder's next one starts fresh. */
const DEFAULT_FRESH_AFTER_IDLE_MINUTES = 30;
/** Folders whose conversation is remembered; past it, the one used longest ago starts fresh. */
const REMEMBERED_FOLDERS = 1_000;
/** How long preparing a conversation may take (Mother Claude's own deadline for a turn). */
const PREPARE_TIMEOUT_MS = 120_000;
/** Conversations being prepared at once, across all devices. */
const MAX_PREPARING = 2;
/** One try at forgetting a conversation: Mother Claude waits up to 35 s for a turn to end. */
const FORGET_TIMEOUT_MS = 40_000;
/** Forgetting that did not work yet (busy, a 5xx, no connection) is tried again this often. */
const FORGET_RETRY_MS = 3_000;
/** For this long. */
const FORGET_FOR_MS = 60_000;
/** How long a shutdown waits for its deletes to be sent (PM2 kills after 1.6 s). */
const SHUTDOWN_FORGET_MS = 1_000;

/** Names the conversation to go on in; every answer names the one it went on in. */
const CONVERSATION_HEADER = 'x-conversation-id';
/** How much of an answer's `Server-Timing` header goes in the log. */
const SERVER_TIMING_LOG_CHARS = 300;

/**
 * How much to think, tested on real users' boards (2026-12-23, Opus 5.5 at
 * medium effort). A fresh read thought for about 350 tokens instead of 420, and
 * a follow-up read of the same game for almost none instead of 130: with the
 * board before it in view, most follow-ups went straight to the JSON. Both stayed
 * as accurate as without it. The example is our own position.
 */
const HOW_MUCH_TO_THINK = `HOW MUCH TO THINK
Almost every screenshot is a clear board from an app. For those, scan the rows once, top to bottom, and write the JSON straight away, with no deliberation first. The self-check is only for a real doubt: a row that does not come to 9 characters, a king that seems missing, or a glyph you cannot make out. Then look again at that spot only, fix it, and answer.

EXAMPLE — the complete answer to a clear middlegame screenshot (Red at the bottom), written at once:
{"boardDetected":true,"grid":["r.eakae.r",".........",".ch...h..","p.p.p.p.p",".........","..P......","P...P.P.P","..H.C.H..",".........","R.EAKAE.R"],"redHomeAtTop":false,"sideToMove":"unknown","confidence":0.97,"warnings":[]}`;

/**
 * A legal way to correct a slip. The rows are written one after the other, so
 * the model sees a wrong one only when it is already in the answer. In 6 of the 7
 * answers that could not be read (of some 2,500, to 2026-12-27) it had then tried
 * to repair the row: with code (`"....p..".replace?"":""`), a second object, or
 * an apology in the warnings. Those reads fell back to the slower cloud reader.
 * parseVisionResponse puts a row marked with "=" in its place. The number of
 * entries is spelled out because the model otherwise counted the extra one as one
 * of the ten rows and left the next row out.
 */
const IF_A_ROW_WENT_WRONG = `IF A ROW WENT WRONG
The answer is one plain JSON object, never code: no .replace(), .slice() or .trim(), and no second object. When you notice that the grid row you have just written is wrong, add the right one as an extra entry, with "=" in front: "..EAEAE.R","=..EAKAE.R". It takes the place of the entry before it and is not a row of its own, so the grid then has 11 entries: go on with the next row of the board as usual.`;

/**
 * What not to spend words on. Many answers explained things that hid no piece
 * (last-move markers, highlights, our own app in the picture), which costs
 * thinking, and the app shows those warnings to the user. Replaying eight real
 * games (2026-12-24, 56 follow-up reads): warnings on 5% of the reads instead of
 * 44%, answers of 158 tokens instead of 196, every board as exact as before.
 */
const WHAT_TO_LEAVE_OUT = `WHAT TO LEAVE OUT
- "warnings" is only for doubt: a piece or an intersection you may have misread. Name it and say why, in one short line. Everything you could read is no warning: last-move markers, highlights, selection arrows, a popup or button that hides nothing, cropped edges, whose turn it is. Then "warnings" is [].
- The picture may show two boards: the game being played, and this app's own analysis page with an earlier position (a cream page titled "Phân tích" or "Analysis", a gold arrow on the board). Read the game being played, and say nothing about the other one.`;

/**
 * The system prompt of every read. It must stay byte-identical from request to
 * request: a ready Claude Code process only serves requests with the settings
 * it started with (the system prompt, effort, speed and `max_tokens` among
 * them), so everything that varies per read goes in the message instead.
 */
export const LOCAL_CLAUDE_SYSTEM_PROMPT = `${BOARD_EXTRACTION_PROMPT}

${HOW_MUCH_TO_THINK}

${IF_A_ROW_WENT_WRONG}

${WHAT_TO_LEAVE_OUT}

THIS CONVERSATION
- It can hold many board reads. Each user message carries ONE new screenshot.
- Read ONLY the image in the latest user message. Boards in earlier messages are history: never copy, merge, or carry over pieces from them, even when the new position looks similar.`;

/** The text sent with each image; what varies per read (see perReadText) follows it. */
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
  /** LOCAL_CLAUDE_READS_PER_CONVERSATION; 0 = no limit. */
  readsPerConversation: number;
  /** LOCAL_CLAUDE_FRESH_AFTER_IDLE_MINUTES, in ms; 0 = never. */
  freshAfterIdleMs: number;
}

/** The conversation a device's reads go on in, for its folder of the day. */
interface DeviceConversation {
  /** Named on each read; none until a read in it has been answered. */
  id?: string;
  /** The boards it holds. */
  reads: number;
  /** When its last read was answered. */
  answeredAt: number;
  /** A fresh conversation, already holding the device's last board, to go on in next. */
  next?: { id: string; answeredAt: number };
  /** One is being prepared. */
  preparing?: boolean;
  /** Deletes it once no read can go on in it any more (see keepUntilIdle). */
  expiry?: NodeJS.Timeout;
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
 * Which conversation a read went in, for the log: a new one, the device's own
 * from its earlier reads, or a one-off (a read without a device ID, or on an
 * override model).
 */
type ConversationUse = 'new' | 'continued' | 'one-off';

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
  const details = usage.output_tokens_details;
  if (isRecord(details) && typeof details.thinking_tokens === 'number') {
    out.thinking = details.thinking_tokens; // Part of `output`.
  }
  if (typeof usage.speed === 'string') out.speed = usage.speed.slice(0, 20);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** An answer's text: the board. Thinking and any other blocks are left out. */
function textOf(message: ClaudeMessage): string {
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block): block is { type: 'text'; text: string } => {
      return isRecord(block) && block.type === 'text' && typeof block.text === 'string';
    })
    .map((block) => block.text)
    .join('');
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

/**
 * Mother Claude does not have the conversation a read named (forgotten on its
 * side): no turn ran, so it is the one answer after which a read may go again.
 * A tunnel's own 404 is a page, not this error.
 */
function isGone(exchange: Exchange): boolean {
  return exchange.status === 404 && errorOf(exchange.payload).type === 'not_found_error';
}

/** A conversation no read has gone in yet. */
function newConversation(): DeviceConversation {
  return { reads: 0, answeredAt: 0 };
}

/** The intersections two reads of one image differ on. */
function differingSquares(a: ExtractBoardStateResult, b: ExtractBoardStateResult): number {
  const squares = (r: ExtractBoardStateResult): Map<string, string> =>
    new Map(r.pieces.map((p) => [`${p.file},${p.rank}`, `${p.color} ${p.type}`]));
  const [left, right] = [squares(a), squares(b)];
  const all = new Set([...left.keys(), ...right.keys()]);
  return [...all].filter((square) => left.get(square) !== right.get(square)).length;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

/**
 * Vision provider backed by Mother Claude's Claude API (`POST /v1/messages` on
 * its HTTP API server), where Claude Code answers in a bare session: the
 * request's own system prompt, no Claude Code tools, no CLAUDE.md, settings,
 * hooks or MCP servers.
 *
 * **A folder per device and day.** Every read carries an `X-Client-Id` filled in
 * from LOCAL_CLAUDE_CLIENT_ID (default `xiangqi-solver/{deviceId}/{date}`),
 * which is its folder inside Mother Claude's Clients' folder ("Tell clients
 * apart by: X-Client-Id header"). Mother Claude keeps a Claude Code process
 * ready for the folders under `xiangqi-solver/`, and gives them their own idle
 * time.
 *
 * **A device's reads share a conversation because that makes them fast.** Every
 * board is read on its own, but a read right after one of the same game thinks
 * for a fraction as long (tested 2026-12-23 on real boards): Claude has the
 * position a move or two earlier, and its own reading of it, in view. A board
 * from much earlier in the session, a worked example, or the last board handed
 * over as text all helped no more than nothing. So a folder's reads go on in one
 * conversation, named by its id, and it is kept short and recent:
 * - after LOCAL_CLAUDE_FRESH_AFTER_IDLE_MINUTES without a read, the next one
 *   starts fresh: an older conversation is resumed from its whole history, and
 *   past an hour that history is cached again too (9 s and ten times the cost
 *   on 2026-12-22);
 * - once it holds LOCAL_CLAUDE_READS_PER_CONVERSATION reads, a fresh one is
 *   prepared in the background by reading the last board there again, and the
 *   device's next read goes on in that. No read waits for it: until it is ready,
 *   reads go on in the full one.
 *
 * **Nothing is kept longer than it is useful.** The conversations hold the users'
 * screenshots, and forgetting one deletes them for good on the server. So one
 * that no read can go on in any more is forgotten right away: after that idle
 * time, when a fresh one takes over, and on a shutdown.
 *
 * What a device's conversation is lives in memory: after a restart each device
 * starts fresh once. Two reads get a one-off conversation instead, which leaves
 * the device's alone: one without a device ID (strangers are never merged), and
 * one on an override model (a second opinion on the same image, which must not
 * see the first read's answer).
 *
 * A folder's reads run one at a time, so a device never collides with itself
 * (409) on its own conversation.
 *
 * **Unanswered reads.** Mother Claude keeps a turn that failed (a timeout, or
 * any error without Mother Claude's own `error.code`) in its conversation and
 * does not take it back, so the next read there would see that board,
 * unanswered. The folder leaves such a conversation at once: its next read
 * starts fresh, or goes on in the one prepared.
 *
 * **Never retried.** A read is a turn, and a turn is never sent twice: a
 * connection failure can leave one running even when this process never saw
 * its answer. The one exception ran no turn: a conversation Mother Claude no
 * longer has (404 `not_found_error`), after which the read starts a fresh one.
 * AiService owns the fallback to the normal cloud provider.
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
  /** Per folder: the conversation its next read goes on in. */
  private readonly conversations = new LruCache<DeviceConversation>(REMEMBERED_FOLDERS);
  /** Conversations being prepared right now (see prepareNext). */
  private preparing = 0;
  /** The conversations a shutdown has to forget, each with how to. */
  private readonly kept = new Map<DeviceConversation, () => Promise<unknown>[]>();

  constructor(
    private readonly config: ConfigService,
    private readonly errorLog: ErrorLogService,
    /** Told of every answered read; see LocalClaudeGroupingCheck. */
    @Optional() private readonly groupingCheck?: LocalClaudeGroupingCheck,
    @Optional() private readonly usage?: UsageStore,
  ) {}

  /**
   * After a restart nobody knows these conversations any more, and each device
   * starts fresh, so they go now. One try each: the server carries a delete out
   * even when this process is gone before the answer.
   */
  async onModuleDestroy(): Promise<void> {
    const deletes = [...this.kept.values()].flatMap((forget) => forget());
    for (const conversation of this.kept.keys()) clearTimeout(conversation.expiry);
    this.kept.clear();
    await Promise.race([Promise.allSettled(deletes), delay(SHUTDOWN_FORGET_MS)]);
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
    const own = folderName(input.deviceId) !== undefined && !input.modelOverride?.trim();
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
        conversation: own ? 'device' : 'one-off',
        readsPerConversation: settings.readsPerConversation,
        freshAfterIdleMinutes: settings.freshAfterIdleMs / 60_000,
        bearerTokenConfigured: Boolean(settings.token),
      })}`,
    );

    if (!own) {
      const exchange = await this.post(settings, input, deadline, startedAt, { clientId });
      // No read goes on in it, so its process need not wait to be closed for being idle.
      if (exchange.conversationId) {
        void this.forget(clientId, exchange.conversationId, settings, 'held a one-off read');
      }
      return this.answer(exchange, settings, input, startedAt, 'one-off');
    }
    return this.oneAtATime(clientId, settings, input, deadline, startedAt, () =>
      this.readInConversation(clientId, settings, input, deadline, startedAt),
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
      freshAfterIdleMs:
        (ai?.localClaudeFreshAfterIdleMinutes ?? DEFAULT_FRESH_AFTER_IDLE_MINUTES) * 60_000,
    };
  }

  /** A read in the device's conversation, or the first in a fresh one. */
  private async readInConversation(
    clientId: string,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    deadline: number,
    startedAt: number,
  ): Promise<ExtractBoardStateResult> {
    let conversation = this.conversationFor(clientId, settings);
    clearTimeout(conversation.expiry); // Not while a read is in it; set again below.
    let use: ConversationUse = conversation.id ? 'continued' : 'new';
    let exchange: Exchange;
    try {
      exchange = await this.send(clientId, conversation, settings, input, deadline, startedAt);
    } catch (err) {
      this.keepUntilIdle(clientId, conversation, settings);
      throw err;
    }
    if (conversation.id && isGone(exchange)) {
      this.logger.log(
        `Local Claude conversation ${conversation.id} is gone; starting the folder's next one fresh.`,
      );
      this.drop(clientId, conversation);
      conversation = newConversation();
      use = 'new';
      exchange = await this.send(clientId, conversation, settings, input, deadline, startedAt);
    }

    if (exchange.status === 409) {
      // Not expected: no read is sent into a conversation that may still be
      // ending a turn. The cloud reads this board sooner than waiting here
      // would, and the bridge itself is fine.
      this.leave(clientId, conversation, settings, 'was busy (HTTP 409)');
      this.logger.warn(
        "Local Claude: the device's conversation is busy (HTTP 409); the cloud provider reads " +
          "this board, and the folder's next read starts fresh.",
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
    if (exchange.ok) this.wentOn(clientId, conversation, exchange);
    else if (mayHoldTheTurn(exchange)) {
      this.leave(clientId, conversation, settings, 'ended a read without an answer');
    }
    this.keepUntilIdle(clientId, conversation, settings);
    const result = this.answer(exchange, settings, input, startedAt, use);
    if (this.isFull(conversation, settings)) {
      void this.prepareNext(clientId, conversation, settings, input, result);
    }
    return result;
  }

  /** Sends a read into `conversation`, and leaves it when no answer came in time. */
  private async send(
    clientId: string,
    conversation: DeviceConversation,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    deadline: number,
    startedAt: number,
  ): Promise<Exchange> {
    try {
      return await this.post(settings, input, deadline, startedAt, {
        clientId,
        conversationId: conversation.id,
      });
    } catch (err) {
      // Mother Claude interrupts a turn that timed out but keeps it (and one
      // that finishes anyway holds a board this process never got). A request
      // that never reached Mother Claude (a refused connection, a tunnel's
      // error page) left nothing behind.
      if (failureCode(err) === 'VISION_TIMEOUT') {
        this.leave(clientId, conversation, settings, 'ended a read without an answer');
      }
      throw err;
    }
  }

  /** The conversation the folder's next read goes on in, or a new one. */
  private conversationFor(clientId: string, settings: ReadSettings): DeviceConversation {
    const current = this.conversations.get(clientId);
    if (!current) return newConversation();
    const idleMs = Date.now() - current.answeredAt;
    if (settings.freshAfterIdleMs > 0 && idleMs > settings.freshAfterIdleMs) {
      this.logger.log(
        `Local Claude conversation ${current.id ?? '(none)'} had no read for ` +
          `${Math.round(idleMs / 60_000)} min; starting the folder's next one fresh.`,
      );
      this.drop(clientId, current);
      for (const id of [current.id, current.next?.id]) {
        if (id) void this.forget(clientId, id, settings, 'had no read for a while');
      }
      return newConversation();
    }
    if (current.next) {
      const { id: full, reads } = current;
      current.id = current.next.id;
      current.answeredAt = current.next.answeredAt;
      current.reads = 1; // The board it was prepared with.
      current.next = undefined;
      this.logger.log(
        `Local Claude conversation ${full ?? '(none)'} holds ${reads} reads; the folder's ` +
          `reads go on in ${current.id}, prepared with its last board.`,
      );
      if (full) void this.forget(clientId, full, settings, `holds ${reads} reads`);
    }
    return current;
  }

  /** Counts an answered read in `conversation`, the folder's from now on. */
  private wentOn(clientId: string, conversation: DeviceConversation, exchange: Exchange): void {
    if (!exchange.conversationId) return; // Mother Claude always names it.
    if (conversation.id !== exchange.conversationId) {
      conversation.id = exchange.conversationId;
      conversation.reads = 0;
    }
    conversation.reads += 1;
    conversation.answeredAt = Date.now();
    this.conversations.set(clientId, conversation);
  }

  /** Stops going on in `conversation`; the one prepared, if any, takes over. */
  private leave(
    clientId: string,
    conversation: DeviceConversation,
    settings: ReadSettings,
    why: string,
  ): void {
    this.drop(clientId, conversation);
    if (conversation.next) {
      // Prepared from an answered board, so it holds no unanswered one.
      const { id, answeredAt } = conversation.next;
      const prepared: DeviceConversation = { id, reads: 1, answeredAt };
      this.conversations.set(clientId, prepared);
      this.keepUntilIdle(clientId, prepared, settings);
    }
    if (conversation.id) void this.forget(clientId, conversation.id, settings, why);
  }

  private drop(clientId: string, conversation: DeviceConversation): void {
    clearTimeout(conversation.expiry);
    this.kept.delete(conversation);
    if (this.conversations.get(clientId) === conversation) this.conversations.delete(clientId);
  }

  /**
   * Forgets the folder's conversation once it had no read for
   * LOCAL_CLAUDE_FRESH_AFTER_IDLE_MINUTES: the device's next read starts fresh
   * then, so all it would still do is hold the user's screenshots. Called after
   * every read in it; each one starts the time again.
   */
  private keepUntilIdle(
    clientId: string,
    conversation: DeviceConversation,
    settings: ReadSettings,
  ): void {
    clearTimeout(conversation.expiry);
    if (!conversation.id || this.conversations.get(clientId) !== conversation) return;
    const ids = (): string[] =>
      [conversation.id, conversation.next?.id].filter((id): id is string => Boolean(id));
    this.kept.set(conversation, () => ids().map((id) => this.tryForget(clientId, id, settings)));
    if (settings.freshAfterIdleMs <= 0) return;
    conversation.expiry = setTimeout(() => {
      const idle = ids();
      this.drop(clientId, conversation);
      for (const id of idle) {
        void this.forget(clientId, id, settings, 'had no read for a while');
      }
    }, settings.freshAfterIdleMs);
    conversation.expiry.unref?.();
  }

  private isFull(conversation: DeviceConversation, settings: ReadSettings): boolean {
    return (
      settings.readsPerConversation > 0 &&
      conversation.reads >= settings.readsPerConversation &&
      !conversation.next &&
      !conversation.preparing &&
      this.preparing < MAX_PREPARING
    );
  }

  /**
   * Reads the device's last board again in a conversation of its own, which the
   * device's next read then goes on in, so that read has the position before
   * its own in view although it starts a short conversation. In the background:
   * reads go on in the full conversation until this one is ready, and when it
   * fails, the next read there tries again. Its answer is compared with the one
   * the user got: two independent reads of one image, which makes every full
   * conversation a small accuracy check.
   */
  private async prepareNext(
    clientId: string,
    conversation: DeviceConversation,
    settings: ReadSettings,
    input: ExtractBoardStateInput,
    board: ExtractBoardStateResult,
  ): Promise<void> {
    conversation.preparing = true;
    this.preparing += 1;
    const startedAt = Date.now();
    try {
      const exchange = await this.post(
        settings,
        input,
        startedAt + PREPARE_TIMEOUT_MS,
        startedAt,
        { clientId },
        { quiet: true },
      );
      this.countUse(exchange, input.deviceId, true);
      const again = this.boardIn(exchange);
      const id = exchange.conversationId;
      if (!exchange.ok || !id || !again) {
        const error = errorOf(exchange.payload);
        this.logger.warn(
          'Local Claude warm-up failed: ' +
            `${JSON.stringify({
              status: exchange.status,
              ...(exchange.ok ? { reason: 'no board in the answer' } : { error: error.type }),
              elapsedMs: Date.now() - startedAt,
            })}. Reads go on in the full conversation; trying again after the next one.`,
        );
        if (id) void this.forget(clientId, id, settings, 'was not a usable warm-up');
        return;
      }
      const differs = differingSquares(board, again);
      const usage = isRecord(exchange.payload) ? usageOf(exchange.payload) : undefined;
      this.logger.log(
        `Local Claude warm-up completed: ${JSON.stringify({
          baseUrl: settings.baseUrl,
          conversationId: id,
          elapsedMs: Date.now() - startedAt,
          ...(exchange.serverTiming ? { serverTiming: exchange.serverTiming } : {}),
          ...(usage ? { usage } : {}),
          differingSquares: differs,
        })}`,
      );
      if (differs > 0) {
        this.logger.warn(
          `Local Claude read one board two ways: ${differs} square(s) differ between the read ` +
            `the user got and the warm-up's.`,
        );
      }
      const next = { id, answeredAt: Date.now() };
      if (this.conversations.get(clientId) === conversation) conversation.next = next;
      // The full one was left meanwhile (a failed read); nothing has replaced it yet.
      else if (!this.conversations.get(clientId)) {
        const prepared: DeviceConversation = { ...next, reads: 1 };
        this.conversations.set(clientId, prepared);
        this.keepUntilIdle(clientId, prepared, settings);
      } else void this.forget(clientId, id, settings, 'was no longer needed');
    } catch (err) {
      this.logger.warn(
        `Local Claude warm-up failed: ${JSON.stringify(describeFetchError(err))}. Reads go on ` +
          'in the full conversation; trying again after the next one.',
      );
    } finally {
      conversation.preparing = false;
      this.preparing -= 1;
    }
  }

  /** The board an answer holds, without logging anything about a bad one. */
  private boardIn(exchange: Exchange): ExtractBoardStateResult | undefined {
    if (!exchange.ok || !isRecord(exchange.payload)) return undefined;
    try {
      return parseVisionResponse(textOf(exchange.payload as ClaudeMessage));
    } catch {
      return undefined;
    }
  }

  /**
   * `DELETE /v1/conversations/{id}`, in the background: Mother Claude forgets
   * the conversation, closes its process and (newer versions) deletes its
   * transcript with the user's screenshots, so it is worth a few tries: while it
   * is still ending a turn (409), after a 5xx (nothing was deleted), and while
   * the server can't be reached. Its own 404 means it is gone already. Never
   * throws, and no read waits for it: left alone, the conversation closes once
   * it is idle.
   */
  private async forget(
    clientId: string,
    conversationId: string,
    settings: ReadSettings,
    why: string,
  ): Promise<void> {
    const giveUpAt = Date.now() + FORGET_FOR_MS;
    let failure = await this.tryForget(clientId, conversationId, settings);
    while (failure?.again && Date.now() + FORGET_RETRY_MS < giveUpAt) {
      await delay(FORGET_RETRY_MS);
      failure = await this.tryForget(clientId, conversationId, settings);
    }
    if (failure) {
      this.logger.warn(
        `Local Claude could not forget conversation ${conversationId}, which ${why} ` +
          `(${failure.reason}); it closes once idle.`,
      );
    }
  }

  /** One try at {@link forget}: nothing once it is gone, else why not, and whether to try again. */
  private async tryForget(
    clientId: string,
    conversationId: string,
    settings: ReadSettings,
  ): Promise<{ reason: string; again: boolean } | undefined> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FORGET_TIMEOUT_MS);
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
      if (response.ok || (response.status === 404 && error.type === 'not_found_error')) {
        return undefined;
      }
      return {
        reason: `HTTP ${response.status}, ${error.code ?? error.type ?? 'unknown_error'}`,
        again: response.status === 409 || response.status >= 500,
      };
    } catch (err) {
      return { reason: JSON.stringify(describeFetchError(err)), again: true };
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
    /** `quiet`: a request no user waits for (a warm-up) logs its own failure. */
    { quiet = false }: { quiet?: boolean } = {},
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
      if (!quiet) {
        this.logFailure('local-claude', input, settings.model, err, {
          endpoint,
          timeoutMs: settings.timeoutMs,
          elapsedMs: Date.now() - startedAt,
          timedOut,
          networkError: describeFetchError(err),
        });
      }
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
      if (!quiet) {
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
      }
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
    const perRead = perReadText(input);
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
            { type: 'text', text: perRead ? `${READ_THIS_IMAGE}\n\n${perRead}` : READ_THIS_IMAGE },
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

  /** Adds what an answer used to the operator's usage file, even if it holds no usable board. */
  private countUse(exchange: Exchange, deviceId: string | undefined, prepared = false): void {
    const used = isRecord(exchange.payload) ? usageOf(exchange.payload) : undefined;
    if (!used) return;
    const firstToken = /\bttft;dur=(\d+)/.exec(exchange.serverTiming ?? '')?.[1];
    this.usage?.used(deviceId, {
      tokens: used as Partial<TokenCounts>,
      speed: used.speed as string | undefined,
      firstTokenMs: firstToken === undefined ? undefined : Number(firstToken),
      prepared,
    });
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
    this.countUse(exchange, input.deviceId);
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

    const text = textOf(message);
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
    const misplaced = impossiblePieces(result.pieces);
    this.logger.log(
      `Local Claude request completed: ${JSON.stringify({
        baseUrl: settings.baseUrl,
        conversation: use,
        ...(exchange.conversationId ? { conversationId: exchange.conversationId } : {}),
        elapsedMs: Date.now() - startedAt,
        ...(exchange.serverTiming ? { serverTiming: exchange.serverTiming } : {}),
        ...(usage ? { usage } : {}),
        // Counts only: a warning can describe what else was on the user's screen.
        warnings: result.warnings.length,
        ...(result.boardDetected ? {} : { boardDetected: false }),
        ...(misplaced > 0 ? { misplaced } : {}),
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
