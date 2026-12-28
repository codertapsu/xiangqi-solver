import { z } from 'zod';
import {
  clientIdTemplateProblem,
  DEFAULT_LOCAL_CLAUDE_CLIENT_ID,
} from '../modules/ai/providers/local-claude-client-id';

/**
 * Zod schema that validates AND defaults the process environment.
 *
 * Every field has a safe default so the application boots with ZERO
 * configuration. The defaults select the fully offline / deterministic
 * "mock" providers, meaning no secrets or external binaries are required.
 */

/** Coerce a string env value into a bounded integer with a default. */
const intFromEnv = (def: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(def);

/** Coerce a string env value into a bounded float with a default. */
const floatFromEnv = (def: number, min: number, max: number) =>
  z.coerce.number().min(min).max(max).default(def);

/** Whether `zone` is a time zone this runtime knows (an IANA name). */
const isTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** Coerce a string env flag ("true"/"1") into a boolean with a default. */
const boolFromEnv = (def: boolean) =>
  z.preprocess(
    (v) => (v === undefined ? def : v === true || v === 'true' || v === '1'),
    z.boolean(),
  );

export const aiProviderSchema = z.enum(['gemini', 'openai', 'apikeyfun', 'mock']);
export const engineProviderSchema = z.enum(['pikafish', 'mock']);

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  PORT: intFromEnv(3000, 1, 65535),

  AI_PROVIDER: aiProviderSchema.default('mock'),
  ENGINE_PROVIDER: engineProviderSchema.default('mock'),
  // Operator authority over which provider runs. The analysis endpoints accept
  // an optional per-request provider/engineProvider, and by default the server
  // HONORS it (handy for dev: a client can request mock). Set these true in
  // production so the server ALWAYS uses AI_PROVIDER/ENGINE_PROVIDER regardless
  // of what the app sends — this lets you switch the fleet's cloud vision (e.g.
  // openai -> gemini) for ALREADY-INSTALLED apps via a restart, no app release.
  // Default false to keep the e2e/dev "request mock" override working.
  AI_PROVIDER_ENFORCE: boolFromEnv(false),
  ENGINE_PROVIDER_ENFORCE: boolFromEnv(false),

  // AI credentials (optional; required only by the matching real provider).
  // Default real provider is OpenAI (gpt-5.4). To switch the cloud vision to
  // Gemini 3 Flash, set AI_PROVIDER=gemini + GEMINI_API_KEY (GEMINI_MODEL
  // already defaults to the Gemini 3 Flash id). Both providers return the
  // SAME parsed board, so the app behaves identically either way.
  GEMINI_API_KEY: z.string().default(''),
  OPENAI_API_KEY: z.string().default(''),
  OPENAI_MODEL: z.string().default('gpt-5.4'),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash'),
  // api.apikey.fun — an OpenAI-COMPATIBLE aggregator (Bearer auth, SSE streaming).
  // Set AI_PROVIDER=apikeyfun + APIKEYFUN_API_KEY to use it; the model is whatever
  // that service exposes (the example uses gpt-5.5).
  APIKEYFUN_API_KEY: z.string().default(''),
  APIKEYFUN_MODEL: z.string().default('gpt-5.5'),
  // Device-gated Codex HTTP bridge. Model/reasoning are optional: blank values
  // inherit the bridge's own server-level defaults. The timeout deliberately
  // exceeds the bridge's default ten-minute request deadline.
  LOCAL_CODEX_URL: z.string().url().default('https://codertapsu.ngrok.app'),
  LOCAL_CODEX_TOKEN: z.string().default(''),
  LOCAL_CODEX_MODEL: z.string().default(''),
  LOCAL_CODEX_REASONING_EFFORT: z
    .enum(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
    .default(''),
  LOCAL_CODEX_TIMEOUT_MS: intFromEnv(620_000, 1_000, 1_800_000),
  // Which local bridge an allowlisted device tries first. Exactly one may run:
  // both bridges drive a coding agent on the operator's own machine, and there
  // is one allowlist and one fallback path, so this is a single slot rather
  // than a pair of flags that could contradict each other. `none` keeps every
  // device on AI_PROVIDER while leaving the bridge settings in place.
  AI_LOCAL_VISION_PROVIDER: z.enum(['codex', 'claude', 'none']).default('codex'),
  // Who tries that bridge first: `allowlist`, the devices in
  // local-codex-vision-devices.json, or `all`, every device. Either way a read
  // skips the bridge while it is paused after a failure, and past
  // AI_LOCAL_VISION_MAX_CONCURRENT reads in flight (see LocalVisionGate).
  AI_LOCAL_VISION_DEVICES: z.enum(['allowlist', 'all']).default('allowlist'),
  AI_LOCAL_VISION_MAX_CONCURRENT: intFromEnv(4, 1, 64),
  // How long a read waits for the bridge's answer before it ALSO asks
  // AI_PROVIDER, then uses whichever read succeeds first (AiService's hedge).
  // 0 = no hedge: the cloud provider reads only after the bridge fails.
  AI_LOCAL_VISION_HEDGE_MS: intFromEnv(0, 0, 600_000),
  // Device-gated Local Claude: Mother Claude's Claude API (POST /v1/messages on
  // its HTTP API server). A blank model uses the server's default model; a
  // blank effort leaves output_config out. The default URL is the server's
  // loopback port — a backend running anywhere other than the operator's
  // machine needs a tunnel URL here.
  LOCAL_CLAUDE_URL: z.string().url().default('http://127.0.0.1:5612'),
  LOCAL_CLAUDE_TOKEN: z.string().default(''),
  LOCAL_CLAUDE_MODEL: z.string().default(''),
  LOCAL_CLAUDE_EFFORT: z.enum(['', 'low', 'medium', 'high', 'xhigh', 'max']).default(''),
  // `fast` asks for the model's fast output (`speed: "fast"`, up to 2.5x the
  // writing speed, paid beyond a Claude plan as usage credits); blank leaves
  // `speed` out. Needs a Mother Claude that passes it on (0.20.2 or later).
  LOCAL_CLAUDE_SPEED: z.enum(['', 'fast']).default(''),
  // The answer is ~300 tokens, but thinking counts against max_tokens too, and
  // at high effort it can run to thousands. Too low surfaces as
  // VISION_OUTPUT_TRUNCATED (and falls back to the cloud provider).
  LOCAL_CLAUDE_MAX_TOKENS: intFromEnv(16_384, 1_024, 128_000),
  // How reads are grouped: the X-Client-Id template, which Mother Claude (with
  // "Tell clients apart by: X-Client-Id header") takes as the read's folder
  // inside its Clients' folder. {deviceId} (`anonymous` without one), {date}
  // (YYYY-MM-DD in LOCAL_CLAUDE_TIME_ZONE) and {ip} (the end user's address);
  // up to 6 folders. A read goes on in its folder's latest conversation
  // (x-conversation-id: latest); one without a device ID is a one-off. Blank =
  // xiangqi-solver/{deviceId}/{date}: a folder per device per day.
  LOCAL_CLAUDE_CLIENT_ID: z
    .string()
    .default(DEFAULT_LOCAL_CLAUDE_CLIENT_ID)
    .transform((template) => template.trim() || DEFAULT_LOCAL_CLAUDE_CLIENT_ID)
    .superRefine((template, ctx) => {
      const problem = clientIdTemplateProblem(template);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    }),
  // The calendar of {date} in LOCAL_CLAUDE_CLIENT_ID. Blank = this process's
  // own time zone. Set it to the time zone of the computer running Mother
  // Claude when the backend runs elsewhere, so a day's folder starts at that
  // computer's midnight.
  LOCAL_CLAUDE_TIME_ZONE: z
    .string()
    .default('')
    .refine((zone) => zone === '' || isTimeZone(zone), {
      message: 'must be an IANA time zone such as Asia/Ho_Chi_Minh, or empty',
    }),
  // How many reads a device's conversation takes before a fresh one takes over,
  // so a busy day doesn't slow down (or cost more) as it grows. The fresh one is
  // prepared in the background with the device's last board, so no read waits for
  // it; the full one is then forgotten (DELETE /v1/conversations/{id}),
  // which newer servers do for good, with its screenshots. 0 = no limit.
  LOCAL_CLAUDE_READS_PER_CONVERSATION: intFromEnv(20, 0, 10_000),
  // After this many minutes without a read, a device's conversation is forgotten
  // and its next read starts a fresh one: resuming an old one is slower, and past an
  // hour much slower and dearer, and it holds the user's screenshots. Keep it at or
  // below Mother Claude's idle time for the folder. 0 = never.
  LOCAL_CLAUDE_FRESH_AFTER_IDLE_MINUTES: intFromEnv(30, 0, 1_440),
  // Far shorter than the Codex deadline on purpose: a vision turn should take
  // seconds, and failing fast is what lets the cloud fallback answer while the
  // user is still waiting.
  LOCAL_CLAUDE_TIMEOUT_MS: intFromEnv(180_000, 1_000, 1_800_000),
  // Vision-image normalization. Providers downscale internally anyway (OpenAI
  // "high" detail: fit in 2048px then shortest side 768px), so pixels beyond
  // that budget only cost upload time and tiles. We mirror the budget server-
  // side and re-encode as JPEG before base64'ing the image into the API call.
  VISION_PREPROCESS: boolFromEnv(true),
  VISION_IMAGE_SHORT_SIDE: intFromEnv(768, 256, 4096),
  VISION_IMAGE_LONG_SIDE: intFromEnv(2048, 512, 8192),
  // Optional cap on the model's output tokens (0 = OFF, the default — so the
  // current behavior is unchanged and a reasoning model is never truncated).
  // The grid response is ~250 tokens, so set e.g. 1536 to bound a runaway
  // generation (cost + tail latency) IF your model is non-reasoning. For a
  // REASONING model, hidden tokens count against this budget, so either leave it
  // off or set it generously — a truncated completion is surfaced as a clear
  // error (raise the cap), never silently retried.
  VISION_MAX_OUTPUT_TOKENS: intFromEnv(0, 0, 32768),
  // Retry a vision call on a TRANSIENT failure (HTTP 429/5xx, timeout, empty
  // body) with short backoff — a transient blip otherwise wastes the whole
  // multi-second solve. Never retried: 4xx (bad key / unreadable image) and a
  // 200 that parses to an invalid board (re-asking yields the same).
  VISION_MAX_RETRIES: intFromEnv(1, 0, 5),
  // Optional accuracy CASCADE (default off): when the primary read comes back
  // unusable (no board / a general missing) or below VISION_CASCADE_MIN_CONFIDENCE,
  // re-run ONCE on a stronger model (same provider). Costs a second call only on
  // ambiguous boards. VISION_CASCADE_MODEL must be a valid id for the active
  // provider (e.g. gpt-5.4 when the primary is a cheaper/faster model).
  VISION_CASCADE_ENABLED: boolFromEnv(false),
  VISION_CASCADE_MODEL: z.string().default(''),
  VISION_CASCADE_MIN_CONFIDENCE: floatFromEnv(0, 0, 1),

  // Engine settings.
  PIKAFISH_BINARY_PATH: z.string().default(''),
  // UCI_Variant to select before loading the net. Empty for Pikafish. Set to
  // 'xiangqi' when PIKAFISH_BINARY_PATH points at Fairy-Stockfish (so you can
  // run the CC0 xiangqi net — the commercially-clean engine). See MONETIZATION.md.
  ENGINE_UCI_VARIANT: z.string().default(''),
  // Absolute path to pikafish.nnue. If empty, the engine relies on its default
  // (a "pikafish.nnue" co-located with the binary's working directory).
  PIKAFISH_NNUE_PATH: z.string().default(''),
  ENGINE_DEFAULT_DEPTH: intFromEnv(12, 1, 30),
  ENGINE_DEFAULT_MOVE_TIME_MS: intFromEnv(1000, 50, 60000),
  // Pikafish UCI options (no-ops for the mock engine). Pikafish has NO skill/elo
  // option — strength is controlled only by depth/movetime above.
  ENGINE_THREADS: intFromEnv(1, 1, 1024),
  ENGINE_HASH_MB: intFromEnv(128, 1, 32768),
  ENGINE_MULTIPV: intFromEnv(1, 1, 10),
  ENGINE_MOVE_OVERHEAD_MS: intFromEnv(10, 0, 5000),
  // Warm engine pool: persistent engine processes kept alive between requests
  // (NNUE + hash loaded once, reused). Also the hard cap on CONCURRENT engine
  // searches — further requests queue. Size for the host: ~1 per spare core.
  ENGINE_POOL_SIZE: intFromEnv(2, 1, 16),
  // Spawn + warm an engine at boot so the very first solve doesn't pay the cold
  // start (process spawn + ~50 MB NNUE load). No-op when ENGINE_PROVIDER=mock or
  // the binary isn't configured. Best-effort: a failure just falls back to
  // on-demand spawning.
  ENGINE_PREWARM: boolFromEnv(true),
  // Keep at least this many engines warm — the idle reaper never drops below it,
  // so a low-traffic server doesn't pay a cold start on each session's first
  // solve. 0 restores "reap everything when idle".
  ENGINE_KEEP_WARM: intFromEnv(1, 0, 16),

  // Upload guardrails.
  MAX_UPLOAD_BYTES: intFromEnv(8_388_608, 1, 64 * 1024 * 1024),

  // Which reverse-proxy hops Express may trust for the client IP. EMPTY (the
  // default) uses the socket peer, which is correct when the app talks to this
  // process directly. Behind the documented Caddy setup (deploy/Caddyfile
  // proxies to 127.0.0.1:3000) set TRUST_PROXY=loopback, or BOTH IP-based caps
  // — the global throttle and the per-source-IP analysis cap — see only Caddy
  // and become one fleet-wide bucket. Do NOT set 'true' unless the proxy in
  // front REPLACES X-Forwarded-For: a spoofable header is worse than no header.
  // Accepts '', 'loopback' | 'linklocal' | 'uniquelocal', a hop count, 'true',
  // or a comma-separated IP/CIDR list.
  TRUST_PROXY: z.string().default(''),

  // Rate limiting.
  // Global per-IP throttle (all endpoints).
  RATE_LIMIT_TTL: intFromEnv(60, 1, 86400),
  RATE_LIMIT_LIMIT: intFromEnv(30, 1, 100000),
  // Per-device cap for the (paid) analysis endpoints — keyed by the x-device-id
  // header. Hints are a device-local counter on the client, so this is the cheap
  // server-side abuse cap that bounds OpenAI cost per device. Defaults: 100/day.
  RATE_LIMIT_DEVICE_WINDOW_SECONDS: intFromEnv(86400, 1, 2592000),
  RATE_LIMIT_DEVICE_LIMIT: intFromEnv(100, 1, 100000),
  // Companion cap on the SOURCE IP over the same window, counted on every
  // analysis request (not only when x-device-id is absent). The header is
  // client-controlled, so a caller rotating it would otherwise get an unlimited
  // budget; this is the floor that a rotating or missing id falls back to.
  // 0 (the default) means AUTO: five times RATE_LIMIT_DEVICE_LIMIT. Deriving it
  // matters — a fixed default would sit BELOW a deployment that raised the
  // device cap and would silently become every user's real limit. The multiple
  // is there because several phones legitimately share one NAT.
  RATE_LIMIT_IP_LIMIT: intFromEnv(0, 0, 100000),

  // Runtime data dir. Holds install-grant ledgers plus hand-edited device
  // allowlists such as local-codex-vision-devices.json. These files are
  // gitignored; put the directory on a persistent volume in production.
  HINTS_DATA_DIR: z.string().default('./data'),

  // Directory for date-grouped error/failure logs (<LOGS_DIR>/<YYYY-MM-DD>.log),
  // written by the global exception filter and the OpenAI provider. Gitignored;
  // keep it on a persistent volume in production (it survives `rsync --delete`
  // via the --exclude in scripts/build-release.sh).
  LOGS_DIR: z.string().default('./logs'),
  // Days these logs are kept: older files are deleted once a day. 0 = for ever.
  LOGS_KEEP_DAYS: intFromEnv(14, 0, 3_650),

  // ---------------------------------------------------------------------------
  // Remote config / feature flags — served by GET /api/config so the app's
  // behavior is tunable WITHOUT a new release. Change these on the server and
  // restart; the app picks them up on next launch.
  // ---------------------------------------------------------------------------
  // Which ad formats the app may show. Rewarded ads are a capped loss-leader, so
  // they default OFF; banner ads are the primary format and default ON.
  FEATURE_REWARDED_ADS: boolFromEnv(false),
  FEATURE_BANNER_ADS: boolFromEnv(true),
  FEATURE_APP_OPEN_ADS: boolFromEnv(false),
  // Whether the app uses the REAL ad unit ids (vs Google's test units). Default
  // OFF so a build never serves real ads until the server explicitly enables it.
  FEATURE_USE_REAL_ADS: boolFromEnv(false),
  // Hint economy. Free hints granted on first install; with the user's OWN
  // OpenAI key we charge 1 hint per N analyses (their key, our engine cost only);
  // with OUR key it's always 1 per analysis (enforced client-side).
  HINTS_FREE_ON_INSTALL: intFromEnv(10, 0, 100000),
  HINTS_OWN_KEY_DIVISOR: intFromEnv(3, 1, 100),
  // How many of the most-recent analyzed screenshots the app keeps on the
  // device (when the user enables "Store screenshots"). Older ones are pruned,
  // so History shows the image for the last N analyses. Tunable from the server.
  STORED_SCREENSHOTS_MAX: intFromEnv(5, 0, 100),
  // On-device Pikafish. The engine binary ships in the APK; the NNUE net is
  // downloaded at runtime from this URL (default = the official master-net, which
  // matches the bundled binary). netBytes lets the app verify a complete download.
  ONDEVICE_ENABLED: boolFromEnv(true),
  // Absolute URL the app downloads the on-device net from (returned to the app in
  // /api/config). Defaults to THIS backend's own GET /api/engine/net endpoint
  // (served from ONDEVICE_NET_PATH) so the app downloads the net from us, not
  // GitHub (which 504'd). Override per host; the release build pins it.
  ONDEVICE_NET_URL: z.string().default('http://103.157.205.175:3000/api/engine/net'),
  // Server-side path to the Pikafish master-net file served at GET /api/engine/net.
  // MUST be the ONDEVICE_NET_BYTES-sized master-net — a DIFFERENT file from the
  // server engine's PIKAFISH_NNUE_PATH (release/engine/pikafish.nnue). Staged by
  // scripts/build-release.sh (with a size check) and pinned in the release .env.
  ONDEVICE_NET_PATH: z.string().default('./release/engine/master-net.nnue'),
  ONDEVICE_NET_BYTES: intFromEnv(50760458, 0, 1024 * 1024 * 1024),
  // Default OpenAI model the app uses for the on-device (BYO-key) board reading.
  // On-device vision is OpenAI-only; this is the model used when the user hasn't
  // overridden it in Settings. Keep it a capable model (gpt-4o-mini misreads the
  // small glyphs). Tunable from the server without an app release.
  ONDEVICE_VISION_MODEL: z.string().default('gpt-5.4'),
  // Which OPTIONAL settings sections the app exposes. All default OFF (hidden)
  // so a shipped build shows only the core flow; flip per environment to reveal
  // these power-user / debug sections WITHOUT a new release.
  FEATURE_UI_BACKEND: boolFromEnv(false),
  FEATURE_UI_PROVIDERS: boolFromEnv(false),
  FEATURE_UI_ENGINE_TUNING: boolFromEnv(false),
  FEATURE_UI_VISION_MODEL: boolFromEnv(false),
  // The "Open-source licenses" entry in Settings (GPLv3 on-device engine notice).
  FEATURE_UI_LICENSES: boolFromEnv(false),
  // The "Device ID" tile in Settings (users share it to receive a Hint Grant).
  FEATURE_UI_DEVICE_ID: boolFromEnv(false),

  // Which launcher icon + name variant the app shows. 'auto' = follow the in-app
  // App-language; 'vi'/'en' force one. Switches among the icons BUNDLED in the
  // app (Android can't apply a runtime-downloaded image).
  APP_ICON_VARIANT: z.enum(['auto', 'vi', 'en']).default('auto'),

  // Admin API. Shared secret that AUTHORIZES admin mutations (remote config /
  // grants / installs). Empty = admin write API DISABLED (fail closed). Admins
  // are also identified by device id in <HINTS_DATA_DIR>/admins.json.
  ADMIN_SECRET: z.string().default(''),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Validate the raw env. Throws a readable aggregated error on failure so
 * misconfiguration fails fast at boot instead of at request time.
 */
export function validateEnv(config: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(config);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
