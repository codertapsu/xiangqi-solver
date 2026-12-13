import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../config/configuration';

/** How long reads skip the local bridge after it fails. Each failure in a row doubles it. */
export const LOCAL_VISION_FIRST_PAUSE_MS = 60_000;
/** The longest pause, so a bridge that comes back is used again within minutes. */
export const LOCAL_VISION_LONGEST_PAUSE_MS = 5 * 60_000;
/**
 * Failures in a row that pause the bridge when each may be about the read
 * rather than the bridge: a timeout, or a failure marked `scope: 'unsure'`.
 * One slow read is usually a cold start (a device's first read of the day
 * starts a Claude Code process), and one refused request usually one odd
 * image; several in a row mean the bridge can't answer in time, or that every
 * read fails the same way (a setting the model refuses).
 */
export const LOCAL_VISION_UNSURE_FAILURES_BEFORE_PAUSE = 3;
/** AI_LOCAL_VISION_MAX_CONCURRENT when the config leaves it out. */
const DEFAULT_MAX_CONCURRENT = 4;

/**
 * Failure codes about one screenshot rather than about the bridge: the bridge
 * answered, only not with a usable board. They never pause the bridge.
 */
const READ_FAILURE_CODES = new Set([
  'VISION_INVALID_RESPONSE',
  'VISION_OUTPUT_TRUNCATED',
  'VISION_EMPTY_RESPONSE',
]);

/** Why a read went straight to the cloud provider. */
export type LocalVisionSkipReason = 'paused' | 'busy';

/** A read admitted to the local bridge. Report back exactly once. */
export interface LocalVisionPass {
  /** The bridge answered. */
  answered(): void;
  /** The read failed; the error says whether the bridge or only this screenshot is at fault. */
  failed(err: unknown): void;
}

export type LocalVisionAdmission =
  | { admitted: true; pass: LocalVisionPass }
  | { admitted: false; reason: LocalVisionSkipReason };

/**
 * Whether a failure was about the screenshot (the bridge answered) rather than
 * the bridge itself. A local provider marks one either with one of the codes
 * above or with `scope: 'read'` in its exception's body. `scope: 'unsure'`
 * marks one that may be about either: it counts like a timeout.
 */
export function isReadFailure(err: unknown): boolean {
  const { code, scope } = failureBody(err);
  return scope === 'read' || (typeof code === 'string' && READ_FAILURE_CODES.has(code));
}

/** What a failure says about the bridge: nothing, maybe something, or that it is down. */
function failureKind(err: unknown): 'read' | 'unsure' | 'bridge' {
  if (isReadFailure(err)) return 'read';
  const { code, scope } = failureBody(err);
  return code === 'VISION_TIMEOUT' || scope === 'unsure' ? 'unsure' : 'bridge';
}

function failureBody(err: unknown): { code?: unknown; scope?: unknown } {
  if (!(err instanceof HttpException)) return {};
  const body = err.getResponse();
  return typeof body === 'object' && body !== null ? body : {};
}

/**
 * Decides, per read, whether the local vision bridge is tried at all.
 *
 * The bridge is one computer (the operator's) behind a tunnel, so it can be
 * off, asleep, signed out, at its usage limit or slow, and when it serves
 * every user a dead bridge must not cost each of them a failed attempt first.
 * So the gate:
 *
 * - **Pauses after a bridge failure.** Reads go straight to the cloud provider
 *   for {@link LOCAL_VISION_FIRST_PAUSE_MS}, doubled for each failure in a row
 *   up to {@link LOCAL_VISION_LONGEST_PAUSE_MS}. Then ONE read tries the bridge
 *   again while the rest keep going to the cloud: an answer resumes it, a
 *   failure pauses it again for longer. A failure that is about the screenshot
 *   (see {@link isReadFailure}) does not count: the bridge answered. Timeouts,
 *   and failures marked `scope: 'unsure'`, pause it only
 *   {@link LOCAL_VISION_UNSURE_FAILURES_BEFORE_PAUSE} in a row (or on the read
 *   that tries it again).
 * - **Caps reads in flight** at AI_LOCAL_VISION_MAX_CONCURRENT. Past it a read
 *   goes to the cloud at once rather than queue behind the others.
 *
 * State is in memory: a restart starts with the bridge assumed up.
 */
@Injectable()
export class LocalVisionGate {
  private readonly logger = new Logger(LocalVisionGate.name);
  private inFlight = 0;
  private failuresInARow = 0;
  /** Reads that timed out (or failed `unsure`) since the bridge last answered. */
  private unsureInARow = 0;
  private pausedUntil = 0;
  /** A read is finding out whether the bridge is back after a pause. */
  private trialRunning = false;

  constructor(private readonly config: ConfigService) {}

  /** Lets a read try the bridge, or says why it goes to the cloud. */
  admit(): LocalVisionAdmission {
    if (this.failuresInARow > 0 && (Date.now() < this.pausedUntil || this.trialRunning)) {
      return { admitted: false, reason: 'paused' };
    }
    if (this.inFlight >= this.maxConcurrent()) {
      return { admitted: false, reason: 'busy' };
    }
    const trial = this.failuresInARow > 0;
    if (trial) this.trialRunning = true;
    this.inFlight += 1;

    let settled = false;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      this.inFlight -= 1;
      if (trial) this.trialRunning = false;
      return true;
    };
    return {
      admitted: true,
      pass: {
        answered: () => {
          if (settle()) this.resume();
        },
        failed: (err: unknown) => {
          if (!settle()) return;
          const kind = failureKind(err);
          if (kind === 'read') {
            // The bridge answered; only this screenshot failed.
            this.unsureInARow = 0;
            if (trial) this.resume();
            return;
          }
          if (kind === 'unsure' && !trial) {
            this.unsureInARow += 1;
            if (this.unsureInARow < LOCAL_VISION_UNSURE_FAILURES_BEFORE_PAUSE) return;
          }
          this.pause(err);
        },
      },
    };
  }

  private maxConcurrent(): number {
    const configured = this.config.get<AppConfig['ai']>('app.ai')?.localVisionMaxConcurrent;
    return configured && configured > 0 ? configured : DEFAULT_MAX_CONCURRENT;
  }

  private resume(): void {
    this.unsureInARow = 0;
    if (this.failuresInARow === 0) return;
    this.logger.log(
      `Local vision answers again after ${this.failuresInARow} failure(s) in a row; ` +
        'reads try it first again.',
    );
    this.failuresInARow = 0;
    this.pausedUntil = 0;
  }

  private pause(err: unknown): void {
    // Reads that were already running when another one paused the bridge fail
    // for the same reason: they don't make the pause longer.
    if (Date.now() < this.pausedUntil) return;
    this.unsureInARow = 0;
    this.failuresInARow += 1;
    const pauseMs = Math.min(
      LOCAL_VISION_FIRST_PAUSE_MS * 2 ** (this.failuresInARow - 1),
      LOCAL_VISION_LONGEST_PAUSE_MS,
    );
    this.pausedUntil = Date.now() + pauseMs;
    this.logger.warn(
      `Local vision failed (${err instanceof Error ? err.message : String(err)}); reads go ` +
        `to the cloud provider for ${Math.round(pauseMs / 1000)} s, then one read tries ` +
        `it again (${this.failuresInARow} failure(s) in a row).`,
    );
  }
}
