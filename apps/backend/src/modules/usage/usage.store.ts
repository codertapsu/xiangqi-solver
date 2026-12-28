import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../config/configuration';
import { AdminService } from '../admin/admin.service';
import { folderName } from '../ai/providers/local-claude-client-id';

/** Days are counted where the users are. */
const TIME_ZONE = 'Asia/Ho_Chi_Minh';
/** Our own test devices (x-device-id: probe-...) are not usage. */
const TEST_DEVICE = /^probe-/i;

const ABOUT =
  'Usage per day in Vietnam time. "phones": a short hash of each phone, with a letter per ' +
  'picture (B = a board, x = no board in it). "tokens": what Local Claude used, by speed. ' +
  "The admins' own phones (admins.json) are counted apart.";

/** Tokens as the Claude API counts them. */
export interface TokenCounts {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

interface Tally {
  /** Pictures answered. */
  reads: number;
  /** Used by those reads, and by the ones that prepare a conversation, by speed. */
  tokens: Record<string, TokenCounts>;
}

interface UsersTally extends Tally {
  phones: Record<string, string>;
  /** How long each answer took. */
  seconds: number[];
  /** How long Local Claude took to begin each answer. */
  firstToken: number[];
  /** Answers with a note about an unclear piece. */
  notes: number;
  /** Answers with a piece where it can never stand: a certain misread. */
  misplaced: number;
  /** Answered by the cloud reader. */
  cloud: number;
  /** Answered by nobody. */
  failed: number;
  /** Conversations prepared in the background. */
  prepared: number;
}

export interface UsageDay {
  users: UsersTally;
  admin: Tally;
}

/** How a picture was answered. */
export interface AnsweredRead {
  ms: number;
  board: boolean;
  notes: number;
  misplaced: number;
  cloud: boolean;
}

/** What one reading by Local Claude used. */
export interface UsedByRead {
  tokens?: Partial<TokenCounts>;
  /** `fast` or `standard`. */
  speed?: string;
  firstTokenMs?: number;
  /** It prepared a conversation in the background, and no user waited for it. */
  prepared?: boolean;
}

const newDay = (): UsageDay => ({
  users: {
    reads: 0,
    phones: {},
    seconds: [],
    firstToken: [],
    notes: 0,
    misplaced: 0,
    cloud: 0,
    failed: 0,
    prepared: 0,
    tokens: {},
  },
  admin: { reads: 0, tokens: {} },
});

const tenths = (ms: number): number => Math.round(ms / 100) / 10;

/**
 * Usage, in one JSON file: `<HINTS_DATA_DIR>/usage.json`, a line per day (a few
 * hundred bytes), so nothing has to be counted from logs. The numbers are for
 * the operator only. No device ID is stored, no picture and no board.
 *
 * Every change reads the file, updates its day and replaces it (temp + rename,
 * one at a time), which is plenty for some hundred reads a day and keeps edits
 * made by hand. Recording never delays or fails a read. A file that can't be
 * read is left as it is, for someone to repair, and nothing is recorded.
 */
@Injectable()
export class UsageStore implements OnModuleDestroy {
  private readonly logger = new Logger(UsageStore.name);
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: ConfigService,
    private readonly admins: AdminService,
  ) {}

  /** A picture was answered. */
  answered(deviceId: string | undefined, read: AnsweredRead): void {
    this.record(deviceId, ({ users, admin }, isAdmin) => {
      if (isAdmin) {
        admin.reads += 1;
        return;
      }
      const phone = this.phoneOf(deviceId);
      users.reads += 1;
      users.phones[phone] = (users.phones[phone] ?? '') + (read.board ? 'B' : 'x');
      users.seconds.push(tenths(read.ms));
      if (read.notes > 0) users.notes += 1;
      if (read.misplaced > 0) users.misplaced += 1;
      if (read.cloud) users.cloud += 1;
    });
  }

  /** No reader could answer a picture. */
  failed(deviceId: string | undefined): void {
    this.record(deviceId, ({ users }, isAdmin) => {
      if (!isAdmin) users.failed += 1;
    });
  }

  /** Local Claude read a board: what that used. */
  used(deviceId: string | undefined, { tokens, speed, firstTokenMs, prepared }: UsedByRead): void {
    this.record(deviceId, ({ users, admin }, isAdmin) => {
      const all = (isAdmin ? admin : users).tokens;
      const sum = (all[speed || 'standard'] ??= {
        input: 0,
        cacheWrite: 0,
        cacheRead: 0,
        output: 0,
      });
      for (const kind of Object.keys(sum) as (keyof TokenCounts)[])
        sum[kind] += tokens?.[kind] ?? 0;
      if (isAdmin) return;
      if (prepared) users.prepared += 1;
      else if (firstTokenMs !== undefined) users.firstToken.push(tenths(firstTokenMs));
    });
  }

  /** Waits for what is still being written (shutdown, tests). */
  onModuleDestroy(): Promise<void> {
    return this.queue;
  }

  private get filePath(): string {
    const dir = this.config.get<AppConfig['hints']>('app.hints')?.dataDir ?? './data';
    return path.join(dir, 'usage.json');
  }

  private record(
    deviceId: string | undefined,
    change: (day: UsageDay, isAdmin: boolean) => void,
  ): void {
    if (deviceId && TEST_DEVICE.test(deviceId)) return;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date());
    this.queue = this.queue
      .then(async () => {
        const days = await this.read();
        change((days[today] ??= newDay()), await this.admins.isAdmin(deviceId ?? ''));
        await this.write(days);
      })
      .catch((err: unknown) =>
        this.logger.warn(`Usage was not recorded: ${err instanceof Error ? err.message : err}`),
      );
  }

  /** The same short name for a phone as in Local Claude's folders. */
  private phoneOf(deviceId: string | undefined): string {
    const name = folderName(deviceId);
    return name ? createHash('sha256').update(name).digest('hex').slice(0, 8) : 'unknown';
  }

  private async read(): Promise<Record<string, UsageDay>> {
    try {
      return JSON.parse(await fs.readFile(this.filePath, 'utf8')) as Record<string, UsageDay>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return { _about: ABOUT } as unknown as Record<string, UsageDay>;
    }
  }

  private async write(days: Record<string, UsageDay>): Promise<void> {
    const lines = Object.entries(days).map(
      ([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`,
    );
    const tmp = `${this.filePath}.tmp`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(tmp, `{\n${lines.join(',\n')}\n}\n`, 'utf8');
    await fs.rename(tmp, this.filePath);
  }
}
