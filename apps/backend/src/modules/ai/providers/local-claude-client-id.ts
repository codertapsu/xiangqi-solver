/**
 * Where Local Claude files a read, and so which reads share a conversation.
 *
 * With Mother Claude's HTTP API set to "Tell clients apart by: X-Client-Id
 * header", a request's `X-Client-Id` is its folder inside the server's Clients'
 * folder (`xiangqi-solver/abc/2026-11-18` → `<Clients' folder>/xiangqi-solver/
 * abc/2026-11-18`), and `x-conversation-id: latest` goes on in that folder's
 * latest conversation. LOCAL_CLAUDE_CLIENT_ID is the template of that path.
 */

/** A device's reads, in one folder (and so one conversation) a day. */
export const DEFAULT_LOCAL_CLAUDE_CLIENT_ID = 'xiangqi-solver/{deviceId}/{date}';

/** How deep Mother Claude nests a client's folder. */
export const MAX_CLIENT_ID_LEVELS = 6;

/** What `{deviceId}` becomes for a read without a usable device ID. */
export const ANONYMOUS_DEVICE = 'anonymous';

/** What a template can group reads by. */
export interface ClientIdValues {
  /** The request's `x-device-id`, as sent. */
  deviceId?: string;
  /** The local date, `YYYY-MM-DD`. */
  date: string;
  /** The end user's IP address. */
  ip?: string;
}

const PLACEHOLDER_NAMES = ['deviceId', 'date', 'ip'];
/** The placeholders a template may use. */
const KNOWN_PLACEHOLDER = /\{(deviceId|date|ip)\}/g;
/** Anything written as a placeholder, known or not. */
const ANY_PLACEHOLDER = /\{([^{}]*)\}/g;

/**
 * `value` as one folder name, the way Mother Claude names folders: lower case,
 * with anything but letters, digits, `.`, `-` and `_` turned into `-`. So a
 * value can never add a level (base64 device IDs can hold `/`). Undefined when
 * nothing usable is left, as Mother Claude drops empty and dot-only names.
 */
export function folderName(value: string | undefined): string | undefined {
  const name = (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-');
  return isFolder(name) ? name : undefined;
}

/** The `X-Client-Id` of a read: the template's folders, filled in. */
export function resolveClientId(template: string, values: ClientIdValues): string {
  const filled = template.replace(KNOWN_PLACEHOLDER, (_placeholder, name: string) => {
    if (name === 'date') return values.date;
    if (name === 'ip') {
      // An IPv4 client behind a dual-stack socket arrives as `::ffff:a.b.c.d`.
      return folderName(values.ip?.replace(/^::ffff:(?=\d+\.)/i, '')) ?? 'unknown';
    }
    return folderName(values.deviceId) ?? ANONYMOUS_DEVICE;
  });
  return levels(filled).join('/');
}

/** Why `template` cannot be LOCAL_CLAUDE_CLIENT_ID; undefined when it can. */
export function clientIdTemplateProblem(template: string): string | undefined {
  for (const [, name] of template.matchAll(ANY_PLACEHOLDER)) {
    if (!PLACEHOLDER_NAMES.includes(name)) {
      return `unknown placeholder {${name}}: use {deviceId}, {date} or {ip}`;
    }
  }
  if (/[^A-Za-z0-9._/-]/.test(template.replace(KNOWN_PLACEHOLDER, ''))) {
    return "use letters, digits, '.', '-', '_' and '/' around the placeholders";
  }
  const depth = levels(template).length;
  if (depth === 0) return 'names no folder';
  if (depth > MAX_CLIENT_ID_LEVELS) {
    return `is ${depth} folders deep; Mother Claude allows ${MAX_CLIENT_ID_LEVELS}`;
  }
  return undefined;
}

/** A path's folders, without the empty and dot-only names Mother Claude drops. */
function levels(path: string): string[] {
  return path.split('/').filter(isFolder);
}

function isFolder(name: string): boolean {
  return name !== '' && !/^\.+$/.test(name);
}
