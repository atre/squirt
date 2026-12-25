import { createHash } from 'node:crypto';
import { mask } from './mask.js';
import type { ClusterOptions, ClusterResult, Level, Signature, TaggedLine, TimeRange } from './types.js';

// Leading timestamp, optionally wrapped in [] — ISO 8601 (kubectl --timestamps,
// most app loggers) or syslog "Aug 16 09:18:00". Followed by separator junk.
const TS_PREFIX =
  /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?|[A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2})\]?[\s:|-]*/;
const LEVEL_RE = /\b(FATAL|FTL|PANIC|PNC|CRITICAL|CRIT|ERROR|ERR|WARNING|WARN|WRN|INFO|INF|DEBUG|DBG|TRACE|TRC)\b/;
// Body-scan fallback may only assign ERROR/WARN family — "user asked for INFO"
// is not an INFO line. INFO/DEBUG/TRACE come from a leading token or JSON field.
const LEVEL_BODY_RE = /\b(FATAL|PANIC|CRITICAL|CRIT|ERROR|ERR|WARNING|WARN)\b/;
// The level token when it is the leading decoration of the message:
// "ERROR msg", "[error] msg", "level=info msg", "app.ERROR: msg", "INFO: msg", zerolog "INF msg".
const LEVEL_PREFIX =
  /^(?:\[?(?:level|lvl|severity)=)?[\[(]?(?:[\w.]+\.)?(FATAL|FTL|PANIC|PNC|CRITICAL|CRIT|ERROR|ERR|WARNING|WARN|WRN|INFO|INF|DEBUG|DBG|TRACE|TRC)[\])]?:?\s+/i;
// Stack-trace bodies and wrapped lines attach to the signature above them
// instead of polluting the digest with one-off "signatures".
const CONTINUATION = /^(\s+\S|at |Caused by|Traceback|\.\.\.|File ")/;
// The folded line worth surfacing: the root cause, not the frame list.
const DETAIL = /^\s*(Caused by:|\[cause\]:?|[\w.]*(Error|Exception):)/;
// Real ESC sequences, and the caret notation (`^[[31m`) some CI steps print literally.
const ANSI_SGR = /(?:\x1b|\^\[)\[[0-9;]*m/g;
// kubectl logs --prefix: "[pod/api-7f9/app] msg" (also "[pod/api-7f9] msg").
const POD_PREFIX = /^\[pod\/([^\/\]\s]+)(?:\/[^\]\s]+)?\]\s+/;
// `gh run view --log` / `--log-failed`: "<job>\t<step>\t<ISO timestamp> msg".
// Only the two name fields (and the byte-order mark gh leaves on a step's first
// line) are stripped — the timestamp stays for TS_PREFIX. The timestamp must have
// the Actions form (fractional seconds, `Z`, then a space): other tab-separated
// output with a time in column 3 keeps its columns.
const GHA_PREFIX = /^([^\t]+)\t[^\t]+\t\uFEFF?(?=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z(?: |$))/;
// A short timestamp-ish prefix in front of a JSON object ("<epoch>\t{…}",
// "<ISO ts> {…}") — `aws logs … --query 'events[].[timestamp,message]' --output text`.
const JSON_PREFIX = /^[\d\sT:.,Z+-]{1,40}(?=\{")/;
// Several JSON objects glued by a raw tab on one line (`--query 'events[].message'
// --output text`). A raw tab cannot occur inside a JSON string, so this is always a boundary.
const JSON_TAB = /(?<=\})\t(?=\{")/;
// Python tracebacks: the header, the two chain sentences, the SQLAlchemy trailer,
// and an exception line outside a traceback ("pkg.SomeError: msg").
const PY_TRACEBACK = /^Traceback \(most recent call last\):/;
const PY_CHAIN = /^(?:The above exception was the direct cause of the following exception:|During handling of the above exception, another exception occurred:)/;
const PY_TRAILER = /^\(Background on this error at: /;
// A class name (last dotted segment capitalised) ending in Error/Exception, alone or
// followed by a message — not a key/value line such as "lastError: null".
const PY_EXC = /^(?:[A-Za-z_]\w*\.)*[A-Z]\w*(?:Error|Exception)(?::\s(?!(?:null|true|false|-?[\d.]+)\s*$)|$)/;
// The line that ends a traceback, alone or followed by ": msg". Python prints the
// module path for every class outside builtins and __main__, so the name is either
// dotted (django.http.response.Http404, main.<locals>.ConfigError, binascii.Error)
// or a bare class with a builtin ending (StopIteration, KeyboardInterrupt), or a
// bare CamelCase class from the script itself with a message ("QuotaExceeded: …")
// — never an ordinary word such as "Done" or "Result: ok".
const PY_EXC_LINE =
  /^(?:(?:(?:[A-Za-z_]\w*\.|<locals>\.)+[A-Za-z_]\w*|[A-Z]\w*(?:Error|Exception|Exit|Interrupt|Iteration|Warning))(?::\s|:$|$)|[A-Z][a-z0-9]+[A-Z]\w*:\s)/;
// A leading timestamp and ONE separating space (kubectl/docker --timestamps, Python
// logging) — unlike TS_PREFIX it keeps the indentation that marks a traceback frame.
const PY_TS = /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]? ?/;
// logfmt key=value token: bare word or a quoted string (escapes allowed).
const KV_RE = /(\w[\w.-]*)=("(?:[^"\\]|\\.)*"|\S+)/;
// Markdown table row: starts with `|`, ends with `|`, non-empty between —
// matches header/data rows and the `|---|---|` separator row alike.
const TABLE_ROW = /^\s*\|.+\|\s*$/;
// Lambda `--log-type Tail` embeds the last 4KB of invocation logs as
// base64 in a `LogResult` field — pure JSON or an `--output text`
// tab-separated line alike.
const LOG_RESULT_RE = /"LogResult"\s*:\s*"([A-Za-z0-9+/=]+)"/;
const B64_RUN = /(?<![\w+/=])[A-Za-z0-9+/]{64,}={0,2}(?![\w+/=])/g;
const PRINTABLE = /^[\x20-\x7e\t\r\n]*$/;

// A whole `aws logs … --output text` response can arrive as ONE line with the
// records glued by literal "\n" (two chars) or by their CloudWatch prefix.
const RESPLIT_MIN = 2000;
const RESPLIT_ESC = /\\n/;
const CW_RECORD = /(?=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\t[0-9a-f-]{36}\t)/;

// Hard per-line cap: base64 dumps / minified stacks stay linear through masking.
const MAX_LINE = 4000;
// Pretty-printed JSON objects span multiple lines; cap so a stream that never
// closes its braces doesn't buffer forever.
const MAX_JSON_BUF = 200;

const LEVEL_MAP: Record<string, Level> = {
  FATAL: 'ERROR',
  FTL: 'ERROR',
  PANIC: 'ERROR',
  PNC: 'ERROR',
  CRITICAL: 'ERROR',
  CRIT: 'ERROR',
  ERROR: 'ERROR',
  ERR: 'ERROR',
  WARNING: 'WARN',
  WARN: 'WARN',
  WRN: 'WARN',
  INFO: 'INFO',
  INF: 'INFO',
  DEBUG: 'DEBUG',
  DBG: 'DEBUG',
  TRACE: 'DEBUG',
  TRC: 'DEBUG',
};

export const SEVERITY: Record<Level, number> = { ERROR: 0, WARN: 1, OTHER: 2, INFO: 3, DEBUG: 4 };

// CI/test-runner failure lines carry no ERROR/WARN token but are
// unambiguous failure signals — consulted only when neither LEVEL_PREFIX
// nor LEVEL_BODY_RE found an explicit level (parseText).
const FAILURE_SHAPES: RegExp[] = [
  /^FAIL\s+\S+/, // jest/vitest suite failure
  /^\s*●\s+/, // jest bullet detail
  /^Tests:\s+\d+ failed/, // jest summary
  /^Test Suites:\s+\d+ failed/, // jest summary
  /^FAILED\s/, // pytest
  /^E\s{3,}/, // pytest assertion detail
  /^not ok \d+/, // node --test
  /^--- FAIL:/, // go test
];

// Time histogram: fixed bucket count, bucket width doubles (buckets merge
// pairwise) whenever a timestamp lands past the end — constant memory per
// signature regardless of input span. Rendered as a sparkline.
export const HIST_BUCKETS = 120;

// Epoch ms for the timestamp formats TS_PREFIX / parseJson produce; syslog
// has no year, assume the current one.
export function toEpoch(ts: string): number | undefined {
  const syslog = /^[A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2}$/.test(ts);
  const t = syslog ? Date.parse(`${ts.replace(/ {2,}/g, ' ')} ${new Date().getFullYear()}`) : Date.parse(ts);
  return Number.isNaN(t) ? undefined : t;
}

/** Stable signature id: sha1(`${level} ${template}`), 4 hex chars. */
export function sigId(level: Level, template: string): string {
  return createHash('sha1').update(`${level} ${template}`).digest('hex').slice(0, 4);
}

interface Parsed {
  ts?: string;
  level: Level;
  message: string;
}

function levelFromString(s: string): Level | undefined {
  const m = LEVEL_RE.exec(s.toUpperCase());
  return m ? LEVEL_MAP[m[1]] : undefined;
}

// pino/bunyan numeric levels: 10 trace, 20 debug, 30 info, 40 warn, 50 error, 60 fatal
function levelFromNumber(n: number): Level {
  if (n >= 50) return 'ERROR';
  if (n >= 40) return 'WARN';
  if (n >= 30) return 'INFO';
  return 'DEBUG';
}

function pick(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
}

// Lambda invoke-error JSON shape: {errorType, errorMessage, FunctionError,
// stackTrace} — none of these are in parseJson's msg/err field lists, so
// without this the whole object falls through to `message = raw`.
function errorShapeFromObject(o: Record<string, unknown>): string | undefined {
  const errorType = o.errorType;
  const errorMessage = o.errorMessage;
  const functionError = o.FunctionError;
  const stackTrace = o.stackTrace;
  if (typeof errorType === 'string' && typeof errorMessage === 'string') return `${errorType}: ${errorMessage}`;
  if (typeof errorType === 'string') return errorType;
  if (typeof errorMessage === 'string') return errorMessage;
  if (typeof functionError === 'string') return `FunctionError ${functionError}`;
  if (Array.isArray(stackTrace) && typeof stackTrace[0] === 'string') return stackTrace[0];
  return undefined;
}

// JSON-lines (pino, bunyan, zap, logrus, slog, structlog…): trust the fields
// instead of regex-guessing, and drop the envelope from the template. Also
// handles pretty-printed objects joined across lines by the caller.
function parseJson(raw: string): Parsed | undefined {
  if (raw[0] !== '{' || raw[raw.length - 1] !== '}') return undefined;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const o = obj as Record<string, unknown>;

  const rawLevel = pick(o, ['level', 'lvl', 'severity', 'levelname']);
  let level: Level = 'OTHER';
  if (typeof rawLevel === 'number') level = levelFromNumber(rawLevel);
  else if (typeof rawLevel === 'string') level = levelFromString(rawLevel) ?? 'OTHER';

  const rawTs = pick(o, ['time', 'timestamp', 'ts', '@timestamp', 'asctime']);
  let ts: string | undefined;
  if (typeof rawTs === 'string') ts = rawTs;
  else if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    // seconds vs milliseconds epoch
    const ms = rawTs < 1e11 ? rawTs * 1000 : rawTs;
    // Date range is ±8.64e15 ms; past it toISOString() throws and would abort the digest.
    if (Math.abs(ms) <= 8.64e15) ts = new Date(ms).toISOString();
  }

  const msg = pick(o, ['msg', 'message', 'event', 'log']);
  const err = pick(o, ['err', 'error', 'exception']);
  const errText =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object' && typeof (err as Record<string, unknown>).message === 'string'
        ? ((err as Record<string, unknown>).message as string)
        : undefined;

  let message = typeof msg === 'string' ? msg : msg !== undefined ? JSON.stringify(msg) : '';
  if (errText && !message.includes(errText)) message = message ? `${message}: ${errText}` : errText;
  if (level === 'OTHER') {
    const errMsg = errorShapeFromObject(o);
    if (errMsg) {
      level = 'ERROR';
      message = errMsg;
    }
  }
  // Nothing recognisable: fall back to the raw object so the line isn't lost.
  if (!message) message = raw;
  return { ts, level, message };
}

// logfmt (level=info msg="…" dur=12ms): a line is logfmt when it starts with
// ≥2 contiguous key=value pairs. level|lvl and time|ts are lifted out; the
// rest stays in order as the message, quotes and all (mask() handles them).
function parseLogfmt(raw: string): Parsed | undefined {
  const pairs: { key: string; raw: string }[] = [];
  let idx = 0;
  while (idx < raw.length) {
    const m = KV_RE.exec(raw.slice(idx));
    if (!m || m.index !== 0) break;
    pairs.push({ key: m[1], raw: m[0] });
    idx += m[0].length;
    while (raw[idx] === ' ') idx++;
  }
  if (pairs.length < 2) return undefined;

  let level: Level = 'OTHER';
  let ts: string | undefined;
  const rest: string[] = [];
  for (const p of pairs) {
    const val = p.raw.slice(p.key.length + 1);
    if ((p.key === 'level' || p.key === 'lvl') && level === 'OTHER') level = levelFromString(val) ?? 'OTHER';
    else if ((p.key === 'time' || p.key === 'ts') && ts === undefined) ts = val.replace(/^"|"$/g, '');
    else rest.push(p.raw);
  }
  return { ts, level, message: rest.join(' ') };
}

function parseText(raw: string): Parsed {
  const tsMatch = TS_PREFIX.exec(raw);
  const ts = tsMatch?.[1];
  let rest = tsMatch ? raw.slice(tsMatch[0].length) : raw;

  let level: Level = 'OTHER';
  const prefix = LEVEL_PREFIX.exec(rest);
  if (prefix) {
    level = LEVEL_MAP[prefix[1].toUpperCase()];
    rest = rest.slice(prefix[0].length);
  } else {
    const m = LEVEL_BODY_RE.exec(rest.slice(0, 120).toUpperCase());
    level = m ? LEVEL_MAP[m[1]] : 'OTHER';
  }

  let message = rest;
  if (level === 'OTHER') {
    if (FAILURE_SHAPES.some((re) => re.test(rest)) || PY_EXC.test(rest)) {
      level = 'ERROR';
    } else {
      const braceIdx = rest.indexOf('{');
      if (braceIdx !== -1) {
        try {
          const obj = JSON.parse(rest.slice(braceIdx));
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            const errMsg = errorShapeFromObject(obj as Record<string, unknown>);
            if (errMsg) {
              level = 'ERROR';
              message = errMsg;
            }
          }
        } catch {
          // not JSON — leave level as OTHER
        }
      }
    }
  }
  return { ts, level, message };
}

function tokenize(template: string): string[] {
  return template.split(' ');
}

const isPlaceholder = (t: string): boolean => /^<.*>$/.test(t);

// Merge near-duplicate templates (same level, ≤2 tokens differ) — opt-in
// (`--fuzzy`), bounded to the top 50 signatures per level (O(k²) on that).
function mergeNear(signatures: Signature[]): Signature[] {
  const byLevel = new Map<Level, Signature[]>();
  for (const s of signatures) {
    const arr = byLevel.get(s.level);
    if (arr) arr.push(s);
    else byLevel.set(s.level, [s]);
  }
  const removed = new Set<Signature>();

  for (const sigs of byLevel.values()) {
    const candidates = [...sigs].sort((a, b) => b.count - a.count).slice(0, 50);
    for (let i = 0; i < candidates.length; i++) {
      const a = candidates[i];
      if (removed.has(a)) continue;
      for (let j = i + 1; j < candidates.length; j++) {
        const b = candidates[j];
        if (removed.has(b)) continue;
        const at = tokenize(a.template);
        const bt = tokenize(b.template);
        if (at.length !== bt.length) continue;
        const diffIdx: number[] = [];
        for (let k = 0; k < at.length && diffIdx.length <= 2; k++) if (at[k] !== bt[k]) diffIdx.push(k);
        if (diffIdx.length === 0 || diffIdx.length > 2) continue;

        const winner = a.count >= b.count ? a : b;
        const loser = winner === a ? b : a;
        const wt = tokenize(winner.template);
        const lt = tokenize(loser.template);
        for (const k of diffIdx) wt[k] = isPlaceholder(wt[k]) ? wt[k] : isPlaceholder(lt[k]) ? lt[k] : '<*>';
        winner.template = wt.join(' ');
        winner.count += loser.count;
        winner.id = sigId(winner.level, winner.template);
        if (loser.firstSeen && (!winner.firstSeen || loser.firstSeen < winner.firstSeen)) winner.firstSeen = loser.firstSeen;
        if (loser.lastSeen && (!winner.lastSeen || loser.lastSeen > winner.lastSeen)) winner.lastSeen = loser.lastSeen;
        if (loser.hist) {
          if (!winner.hist) winner.hist = loser.hist;
          else for (let h = 0; h < winner.hist.length; h++) winner.hist[h] += loser.hist[h];
        }
        removed.add(loser);
        if (loser === a) break;
      }
    }
  }
  return signatures.filter((s) => !removed.has(s));
}

/** Re-split a glued multi-record line into records before it is counted. */
async function* resplit(
  lines: Iterable<string | TaggedLine> | AsyncIterable<string | TaggedLine>,
): AsyncIterable<string | TaggedLine> {
  for await (const line of lines) {
    const text = typeof line === 'string' ? line : line.text;
    const t = text.trimEnd();
    if (t.startsWith('{"') && JSON_TAB.test(t)) {
      for (const p of t.split(JSON_TAB)) yield typeof line === 'string' ? p : { text: p, source: line.source };
      continue;
    }
    if (t.length < RESPLIT_MIN || (t[0] === '{' && t.endsWith('}'))) { yield line; continue; }
    // One prefixed JSON object ("<epoch>\t{…}") stays whole — but only when the rest
    // really is one object: glued "<ts> {…}\\n<ts> {…}" records also start with "{" and end with "}".
    const body = t.replace(JSON_PREFIX, '');
    if (body !== t && body[0] === '{' && body.endsWith('}')) {
      let whole = true;
      try {
        JSON.parse(body);
      } catch {
        whole = false;
      }
      if (whole) { yield line; continue; }
    }
    const parts = t.split(CW_RECORD).flatMap((p) => p.split(RESPLIT_ESC)).filter((p) => p.trim());
    if (parts.length < 2) { yield line; continue; }
    for (const p of parts) yield typeof line === 'string' ? p : { text: p, source: line.source };
  }
}

export async function cluster(
  lines: Iterable<string | TaggedLine> | AsyncIterable<string | TaggedLine>,
  opts: ClusterOptions = {},
): Promise<ClusterResult> {
  const groups = new Map<string, Signature>();
  const maxSamples = Math.max(1, opts.samples ?? 1);
  const extraMasks = opts.masks ?? [];
  const sampleCap = opts.wide ? 2000 : 300;
  const showLimit = opts.showLimit ?? 20;
  const causeCap = Math.min(20, Math.max(1, opts.causes ?? 1));
  const shown: string[] = [];
  const firstEpoch = new Map<string, number>();
  let total = 0;
  let folded = 0;
  let tableRows = 0;
  let last: Signature | undefined;
  let lastWasJson = false;
  // Python traceback state: inTb = between the header and its exception line;
  // tbHost = the ERROR/WARN record the traceback hangs off (logger.exception);
  // pyPending = an exception line held back until we know whether a chained
  // traceback follows (then it becomes a cause of the later exception).
  let inTb = false;
  let tbHost: Signature | undefined;
  // tbSpent = a host that already took its exception: a further traceback with no
  // "direct cause"/"during handling" line in between is unrelated and stands alone.
  let tbSpent: Signature | undefined;
  let pyChain = false;
  let pyPending: { raw: string; body: string; source: string | undefined; prefix: string | undefined; causes: string[] } | undefined;
  let time: TimeRange | undefined;
  let firstTs: { ts: string; t: number } | undefined;
  let lastTs: { ts: string; t: number } | undefined;

  const bucketOf = (t: number): number => {
    if (!time) time = { start: t, end: t, bucketMs: 1000 };
    if (t < time.start) return 0; // out-of-order (merged streams): clamp
    if (t > time.end) time.end = t;
    let idx = Math.floor((t - time.start) / time.bucketMs);
    while (idx >= HIST_BUCKETS) {
      time.bucketMs *= 2;
      for (const sig of groups.values()) {
        if (!sig.hist) continue;
        const merged = new Array<number>(HIST_BUCKETS).fill(0);
        for (let i = 0; i < HIST_BUCKETS; i++) merged[i >> 1] += sig.hist[i];
        sig.hist = merged;
      }
      idx = Math.floor((t - time.start) / time.bucketMs);
    }
    return idx;
  };

  const addCause = (sig: Signature, line: string): void => {
    const cause = line.trim().slice(0, 200);
    sig.causes ??= [];
    if (sig.causes.length < causeCap && !sig.causes.includes(cause)) sig.causes.push(cause);
    sig.detail = sig.causes[0];
  };

  const flushPending = (): void => {
    if (!pyPending) return;
    const p = pyPending;
    pyPending = undefined;
    pyChain = false;
    ingest(p.raw, p.source, p.prefix, p.causes);
  };

  function handleRecord(raw: string, source: string | undefined, prefix?: string): void {
    const recluster = (decoded: string): void => {
      for (const dLine of decoded.split(/\r?\n/)) {
        if (dLine.trim()) handleRecord(dLine, source, '[LogResult] ');
      }
    };
    if (!prefix) {
      const lr = LOG_RESULT_RE.exec(raw);
      if (lr) recluster(Buffer.from(lr[1], 'base64').toString('utf8'));
      else if (opts.decodeB64) {
        for (const m of raw.matchAll(B64_RUN)) {
          const decoded = Buffer.from(m[0], 'base64').toString('utf8');
          if (decoded && PRINTABLE.test(decoded)) recluster(decoded);
        }
      }
    }
    // JSON-lines never emit stack-trace continuations; an indented line after a
    // JSON record is a new (pretty-printed) record, not a fold target.
    // Traceback lines are recognised behind a timestamp too; `body` keeps the indentation.
    const body = raw.replace(PY_TS, '');
    // A blank line inside a traceback block (behind a timestamp it is the timestamp alone).
    if (body === '' && (inTb || pyPending || tbHost)) {
      folded++;
      return;
    }
    if (PY_TRACEBACK.test(body)) {
      folded++;
      inTb = true;
      if (!pyPending) {
        const host = last && !lastWasJson && SEVERITY[last.level] <= SEVERITY.WARN ? last : undefined;
        tbHost = host !== tbSpent ? host : undefined;
      }
      return;
    }
    if (pyPending && PY_CHAIN.test(body)) {
      folded++;
      pyChain = true;
      return;
    }
    if (tbHost && !inTb && PY_CHAIN.test(body)) {
      folded++;
      tbSpent = undefined;
      return;
    }
    if (inTb) {
      if (/^\s/.test(body)) {
        folded++;
        return;
      }
      inTb = false;
      // First unindented line after the frames: the exception itself — when it looks
      // like one. A traceback cut short (Lambda prints none) must not take the next
      // ordinary record with it; that line falls through to normal handling.
      if (PY_EXC_LINE.test(body)) {
        if (tbHost) {
          folded++;
          addCause(tbHost, body);
          tbSpent = tbHost;
          return;
        }
        if (pyPending && pyChain) {
          folded++;
          pyPending = { raw, body, source, prefix, causes: [...pyPending.causes, pyPending.body] };
          pyChain = false;
        } else {
          flushPending();
          pyPending = { raw, body, source, prefix, causes: [] };
        }
        return;
      }
    }
    if ((pyPending || tbHost) && PY_TRAILER.test(body)) {
      folded++;
      return;
    }
    flushPending();
    tbHost = undefined;
    tbSpent = undefined;

    if (last && !lastWasJson && CONTINUATION.test(raw)) {
      folded++;
      if (DETAIL.test(raw)) addCause(last, raw);
      return;
    }
    ingest(raw, source, prefix);
  }

  function ingest(raw: string, source: string | undefined, prefix?: string, pyCauses?: string[]): void {
    let json = parseJson(raw);
    if (!json) {
      const pre = JSON_PREFIX.exec(raw);
      if (pre) {
        json = parseJson(raw.slice(pre[0].length));
        if (json && !json.ts) json.ts = TS_PREFIX.exec(pre[0])?.[1];
      }
    }
    const logfmt = json ? undefined : parseLogfmt(raw);
    lastWasJson = json !== undefined;
    const parsed = json ?? logfmt ?? parseText(raw);
    const { ts, message } = parsed;
    // An exception line that ended a traceback is an error whatever its class is called.
    const level: Level = pyCauses && parsed.level === 'OTHER' ? 'ERROR' : parsed.level;

    let template = mask(message, extraMasks).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (prefix) template = `${prefix}${template}`.slice(0, 200);
    const key = `${level} ${template}`;
    const sample = message.trim().slice(0, sampleCap);

    let sig = groups.get(key);
    // sha1 only on first sight of a template — not once per line (hot path).
    if (opts.show && (sig?.id ?? sigId(level, template)) === opts.show && shown.length < showLimit) shown.push(message.trim());
    if (!sig) {
      sig = { id: sigId(level, template), template, level, count: 0, sample };
      if (source) sig.source = source;
      groups.set(key, sig);
    } else if (level === 'ERROR' && maxSamples > 1 && sample !== sig.sample) {
      const extra = (sig.samples ??= []);
      if (extra.length < maxSamples - 1 && !extra.includes(sample)) extra.push(sample);
    }
    sig.count++;
    if (ts) {
      if (!sig.firstSeen) sig.firstSeen = ts;
      sig.lastSeen = ts;
      const t = toEpoch(ts);
      if (t !== undefined) {
        if (!firstTs || t < firstTs.t) firstTs = { ts, t };
        if (!lastTs || t > lastTs.t) lastTs = { ts, t };
        if (!firstEpoch.has(key)) firstEpoch.set(key, t);
        const idx = bucketOf(t);
        (sig.hist ??= new Array<number>(HIST_BUCKETS).fill(0))[idx]++;
      }
    }
    if (pyCauses) for (const c of pyCauses) addCause(sig, c);
    last = sig;
  }

  const countBraces = (s: string): number => {
    let d = 0;
    for (const ch of s) {
      if (ch === '{') d++;
      else if (ch === '}') d--;
    }
    return d;
  };

  let jsonBuf: { raw: string; source: string | undefined }[] | undefined;
  let jsonDepth = 0;

  for await (const line of resplit(lines)) {
    const tagged = typeof line === 'string' ? { text: line } : line;
    let raw = tagged.text.trimEnd().replace(ANSI_SGR, '');
    if (!raw.trim()) continue;
    total++;

    if (total === 1 && raw.includes('\0')) {
      throw new Error('input looks binary (NUL byte in first line) — refusing to digest');
    }
    if (raw.length > MAX_LINE) raw = `${raw.slice(0, MAX_LINE)}…`;
    if (TABLE_ROW.test(raw)) tableRows++;

    let source = tagged.source;
    const podMatch = POD_PREFIX.exec(raw);
    if (podMatch) {
      source = podMatch[1];
      raw = raw.slice(podMatch[0].length);
    }
    const ghaMatch = GHA_PREFIX.exec(raw);
    if (ghaMatch) {
      source ??= ghaMatch[1];
      raw = raw.slice(ghaMatch[0].length);
    }

    if (jsonBuf) {
      jsonBuf.push({ raw, source });
      jsonDepth += countBraces(raw);
      if (jsonDepth <= 0) {
        const buf = jsonBuf;
        jsonBuf = undefined;
        handleRecord(
          buf.map((b) => b.raw).join('\n'),
          buf[0].source,
        );
      } else if (jsonBuf.length >= MAX_JSON_BUF) {
        const buf = jsonBuf;
        jsonBuf = undefined;
        for (const b of buf) handleRecord(b.raw, b.source);
      }
      continue;
    }

    // A line that is (or ends with) an opening brace starts a pretty-printed
    // JSON object — buffer until the braces balance.
    if (raw.trim() === '{' || raw.endsWith('{')) {
      jsonBuf = [{ raw, source }];
      jsonDepth = countBraces(raw);
      continue;
    }

    handleRecord(raw, source);
  }
  if (jsonBuf) {
    const buf: { raw: string; source: string | undefined }[] = jsonBuf;
    for (const b of buf) handleRecord(b.raw, b.source);
  }
  flushPending();

  let signatures = [...groups.values()];
  if (opts.fuzzy) signatures = mergeNear(signatures);

  // Rare-signature promotion: a single ERROR occurrence in the last 5% of the
  // stream is the thing that broke — bubble it above high-count noise.
  if (time) {
    const novelFloor = time.start + 0.95 * (time.end - time.start);
    for (const sig of signatures) {
      if (sig.level !== 'ERROR' || sig.count !== 1) continue;
      const epoch = firstEpoch.get(`${sig.level} ${sig.template}`);
      if (epoch !== undefined && epoch >= novelFloor) sig.novel = true;
    }
  }

  signatures.sort(
    (a, b) =>
      SEVERITY[a.level] - SEVERITY[b.level] || (a.novel ? 0 : 1) - (b.novel ? 0 : 1) || b.count - a.count,
  );
  const result: ClusterResult = { lines: total, folded, signatures };
  if (time) result.time = time;
  if (firstTs && lastTs) {
    result.first = firstTs.ts;
    result.last = lastTs.ts;
  }
  if (opts.show) result.shown = shown;
  if (total >= 5 && tableRows / total >= 0.3) {
    result.warning = 'input looks like a markdown table, not a log — dedup may have collapsed real per-row values (e.g. row ids) into placeholders';
  }
  return result;
}
