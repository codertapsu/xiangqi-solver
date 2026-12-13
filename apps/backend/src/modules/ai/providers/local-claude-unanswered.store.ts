import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { promises as fs, readFileSync } from 'fs';
import * as path from 'path';

/** The file the marks are kept in, inside HINTS_DATA_DIR. */
export const UNANSWERED_FILE = 'local-claude-unanswered.json';
/** A mark older than this is dropped when the file is read: a folder is usually one device's day. */
const KEEP_MS = 7 * 24 * 60 * 60_000;
/** Marks kept at most; past it, the oldest go. */
const MAX_MARKS = 1_000;

/** A folder's mark, as kept in the file. */
interface Mark {
  /** The conversation to forget before the folder's next read; `null`: the folder's newest. */
  conversationId: string | null;
  /** When it was marked (ISO). */
  at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** A folder names its device: the file keeps its SHA-256 instead. */
function keyOf(folder: string): string {
  return createHash('sha256').update(folder).digest('hex');
}

/**
 * The folders whose last read ended without an answer, kept on disk so a
 * backend restart between that read and the folder's next one doesn't lose
 * them. Mother Claude can't tell (a conversation's counts change only when a
 * read is answered), so the next read would otherwise go on in a conversation
 * that holds that board, unanswered.
 *
 * Writes are serialized, atomic (temp file + rename) and best effort: a mark
 * that can't be written stays in memory. Without a file (no HINTS_DATA_DIR, as
 * in unit tests) the marks live in memory only.
 */
export class UnansweredMarks {
  private readonly logger = new Logger(UnansweredMarks.name);
  /** By folder hash, oldest first. Read from the file on first use. */
  private marks?: Map<string, Mark>;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly file?: string) {}

  /**
   * The folder's mark: `undefined` when it has none, else the conversation to
   * forget (`null`: the folder's newest).
   */
  get(folder: string): string | null | undefined {
    return this.load().get(keyOf(folder))?.conversationId;
  }

  /** Marks the folder (the conversation, when known). */
  set(folder: string, conversationId: string | undefined): void {
    const marks = this.load();
    const key = keyOf(folder);
    const next = conversationId ?? null;
    if (marks.get(key)?.conversationId === next) return;
    marks.delete(key); // Newest last, for the cap below.
    marks.set(key, { conversationId: next, at: new Date().toISOString() });
    for (const oldest of marks.keys()) {
      if (marks.size <= MAX_MARKS) break;
      marks.delete(oldest);
    }
    this.save();
  }

  /** Clears the folder's mark, if it has one. */
  delete(folder: string): void {
    if (this.load().delete(keyOf(folder))) this.save();
  }

  /** Waits for the writes queued so far. */
  flush(): Promise<void> {
    return this.writeChain;
  }

  private load(): Map<string, Mark> {
    if (this.marks) return this.marks;
    const marks = new Map<string, Mark>();
    this.marks = marks;
    if (!this.file) return marks;

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(
          `Ignoring ${this.file}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return marks;
    }
    if (!isRecord(parsed)) return marks;
    const now = Date.now();
    for (const [key, value] of Object.entries(parsed)) {
      if (!isRecord(value) || typeof value.at !== 'string') continue;
      const { conversationId, at } = value;
      if (conversationId !== null && typeof conversationId !== 'string') continue;
      if (!(now - Date.parse(at) < KEEP_MS)) continue; // Old, or not a date.
      marks.set(key, { conversationId, at });
    }
    return marks;
  }

  private save(): void {
    const file = this.file;
    if (!file) return;
    // Taken now, so the writes land in the order the marks changed.
    const body = `${JSON.stringify(Object.fromEntries(this.load()), null, 2)}\n`;
    this.writeChain = this.writeChain
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        await fs.writeFile(tmp, body, 'utf8');
        await fs.rename(tmp, file);
      })
      .catch((err: unknown) => {
        this.logger.warn(
          `Could not save ${file} (${err instanceof Error ? err.message : String(err)}); ` +
            'its marks stay in memory until a restart.',
        );
      });
  }
}
