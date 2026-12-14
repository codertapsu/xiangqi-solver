/**
 * What every request to Mother Claude's Claude API shares: where it goes by
 * default, the headers it is filed under, and how its error answers read.
 */

/** Where Mother Claude's HTTP API server listens by default. */
export const DEFAULT_LOCAL_CLAUDE_URL = 'http://127.0.0.1:5612';

/** The Claude API version the requests are written against. */
export const ANTHROPIC_VERSION = '2023-06-01';

/** The read's folder, when Mother Claude tells clients apart by this header. */
export const CLIENT_HEADER = 'X-Client-Id';

/** The Claude API's error envelope, with Mother Claude's own `code` when it has one. */
interface ClaudeApiErrorEnvelope {
  error?: {
    type?: unknown;
    message?: unknown;
    code?: unknown;
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** A body as JSON, or undefined when it is empty or not JSON. */
export function parseJson(text: string): unknown {
  try {
    return text.trim() ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

/** The fields of the Claude API's error envelope, where they are strings. */
export function errorOf(payload: unknown): { type?: string; code?: string; message?: string } {
  const error = isRecord(payload) ? (payload as ClaudeApiErrorEnvelope).error : undefined;
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' ? value : undefined;
  return { type: text(error?.type), code: text(error?.code), message: text(error?.message) };
}
