import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../../config/configuration';
import { describeFetchError } from './fetch-error.util';
import {
  ANTHROPIC_VERSION,
  CLIENT_HEADER,
  DEFAULT_LOCAL_CLAUDE_URL,
  errorOf,
  isRecord,
  parseJson,
} from './local-claude-api';

/** A folder no read ever goes to: while folders are kept apart, it holds no conversation. */
export const GROUPING_CHECK_CLIENT_ID = 'xiangqi-solver/grouping-check';

/** After the check that follows the first answered read, answered reads check again this often. */
export const GROUPING_RECHECK_MS = 60 * 60 * 1000;

/** How long one check may wait for Mother Claude. */
const CHECK_TIMEOUT_MS = 5_000;

/** What prompted a check. */
type Occasion = 'startup' | 'first-read' | 'recheck';

/**
 * Warns when Mother Claude does not tell clients apart by `X-Client-Id`.
 *
 * Every read is filed in its device's folder for the day, under `xiangqi-solver/`.
 * That holds only while Mother Claude's HTTP API server has "Tell clients apart
 * by" set to the X-Client-Id header; under any other setting all of the
 * backend's reads land in one folder. Each read still names its device's own
 * conversation by id, so boards never mix, but the reads lose what Mother Claude
 * keeps for the folders under `xiangqi-solver/` (a Claude Code process always
 * ready, so a first read is quick, and a longer idle time), and the folders no
 * longer show which devices used the server. A server started with empty
 * defaults is in that state without any error.
 *
 * The check costs no model usage: `GET /v1/conversations?limit=1` in a folder
 * no read goes to. Kept apart, that folder lists nothing. Not kept apart, the
 * request lands in the shared folder and lists its conversations, but only once
 * there is one: an empty shared folder looks the same as a kept-apart one. So
 * the check runs at startup, again after the first answered read (when a
 * conversation surely exists), and then at most once an hour after an answered
 * read, since the server may have restarted with other settings meanwhile.
 *
 * It only logs, and never throws. A warning says why reads would go wrong; an
 * all-clear is logged at startup and after the first answered read.
 */
@Injectable()
export class LocalClaudeGroupingCheck implements OnApplicationBootstrap {
  private readonly logger = new Logger(LocalClaudeGroupingCheck.name);
  /** The check in progress, so two never overlap. */
  private running?: Promise<void>;
  /** When an answered read last started a check; unset until the first one has. */
  private lastAfterRead?: number;

  constructor(private readonly config: ConfigService) {}

  onApplicationBootstrap(): void {
    // Not awaited: the server must not wait for Mother Claude to start up.
    void this.check('startup');
  }

  /**
   * Called after every answered read. Checks after the first one, then at most
   * once every GROUPING_RECHECK_MS. Resolves when that check is done.
   */
  afterAnsweredRead(): Promise<void> {
    if (this.running) return this.running;
    const last = this.lastAfterRead;
    if (last !== undefined && Date.now() - last < GROUPING_RECHECK_MS) return Promise.resolve();
    this.lastAfterRead = Date.now();
    return this.check(last === undefined ? 'first-read' : 'recheck');
  }

  /** Resolves once the check in progress, if any, is done. */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  private check(occasion: Occasion): Promise<void> {
    const ai = this.config.get<AppConfig['ai']>('app.ai');
    if (ai?.localVisionProvider !== 'claude') return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.run(occasion, ai).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async run(occasion: Occasion, ai: AppConfig['ai']): Promise<void> {
    const baseUrl = (ai.localClaudeUrl?.trim() || DEFAULT_LOCAL_CLAUDE_URL).replace(/\/+$/, '');
    const token = ai.localClaudeToken?.trim() || '';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
    timeout.unref?.();
    const unchecked = 'Local Claude: could not check that reads are kept apart by device';
    try {
      const response = await fetch(`${baseUrl}/v1/conversations?limit=1`, {
        method: 'GET',
        headers: {
          'anthropic-version': ANTHROPIC_VERSION,
          [CLIENT_HEADER]: GROUPING_CHECK_CLIENT_ID,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: controller.signal,
      });
      const payload = parseJson(await response.text());
      if (response.ok && isRecord(payload) && Array.isArray(payload.data)) {
        if (payload.data.length > 0) {
          this.logger.warn(
            `Local Claude does NOT keep reads apart by device: a folder no read goes to ` +
              `(${CLIENT_HEADER}: ${GROUPING_CHECK_CLIENT_ID}) lists a conversation. ` +
              'Boards do not mix (each read names its own conversation), but reads lose ' +
              'the ready process and longer idle time kept for xiangqi-solver/, so they ' +
              `are slower. Set the HTTP API server's "Tell clients apart by" to the ` +
              `${CLIENT_HEADER} header.`,
          );
        } else if (occasion === 'startup') {
          this.logger.log(
            'Local Claude: a folder no read goes to lists no conversation, as it should ' +
              'while reads are kept apart by device. Checked again after the first ' +
              'answered read, which proves it.',
          );
        } else if (occasion === 'first-read') {
          this.logger.log(
            'Local Claude keeps reads apart by device: after an answered read, a folder ' +
              'no read goes to still lists no conversation.',
          );
        }
        return;
      }
      const error = errorOf(payload);
      this.logger.warn(
        `${unchecked} (HTTP ${response.status}, ${error.code ?? error.type ?? 'unknown_error'}): ` +
          `${(error.message ?? 'No error detail.').slice(0, 200)}`,
      );
    } catch (err) {
      this.logger.warn(`${unchecked}: ${JSON.stringify(describeFetchError(err))}`);
    } finally {
      clearTimeout(timeout);
    }
  }
}
