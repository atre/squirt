# squirt

[![CI](https://github.com/atre/squirt/actions/workflows/ci.yml/badge.svg)](https://github.com/atre/squirt/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Log triage compressor. Pipe in thousands of raw log lines, get back a ~20-line
digest: unique message templates with counts, severity, a time sparkline, and
first/last-seen.
Built so an AI session (or a human) reads the digest instead of the firehose —
2,000 lines become 20, and the rare error buried on page 7 surfaces to the top.

## Install

Node ≥ 20. Straight from GitHub (not on npm):

```bash
npm install -g github:atre/squirt
```

Or from source: `git clone … && cd squirt && npm install && npm link`.

## Usage

```
kubectl logs -n myapp deploy/api --since=1h | squirt
docker logs api 2>&1 | squirt --json
squirt /var/log/app.log --top 10 --level warn

squirt k8s -n myapp deploy/api --since 1h         # runs kubectl logs (--prefix --timestamps --all-containers)
squirt docker api --since 1h                      # runs docker logs (stdout+stderr, --timestamps)
squirt journal nginx --since -1h                  # runs journalctl -u nginx

squirt diff before.log after.log                  # what's new / grown in after.log
squirt snap pre-deploy < before.log               # save a baseline (scoped to cwd, --scope to override)
squirt diff pre-deploy < after.log                # compare against it

squirt init --claude                              # install the squirt skill into .claude/skills (the log guard itself is owned by `tally hooks --install`)
squirt guard-stats                                # N log dumps prevented (rewritten/blocked), last 7d — read from tally's guard.log
```

Output:

```
14 signatures · 8,412 lines (96 folded) · 09:00→10:02
[ERROR] #a3f1 ×312 (4%)  09:14→10:02  ▁▁▂█▃▁▁▁▁▁  pg pool timeout connecting to <ip>
  ↳ pg pool timeout connecting to 10.0.3.4:5432
  ⤷ Caused by: ETIMEDOUT
[WARN] #08c2 ×2,100 (25%)  09:00→10:02  ▅▆▅▅▄▆█▃▅▆  retry <n> of <n> for job <n>
...
```

With `--level`/`--grep` the first line reads `2/14 signatures · 314/8,412 lines · 09:00→10:02` — signatures and lines kept/scanned plus the time window actually seen (`Z` = UTC input), so a `0/…` verdict carries its own coverage. Empty input adds `squirt: empty input (0 lines scanned)` on stderr (exit code unchanged).

`squirt --show a3f1`: dump the raw lines behind one signature id (`--limit`, default 20).

`squirt diff`:

```
1 new · 0 grown · 2 gone · 4 unchanged  (vs before.log; after: 674 lines)
[ERROR] #7be0 +×30 (4%)  09:59  ▁▁▁▁▁▁▁▁▁█  redis: connection refused <ip>
  ↳ redis: connection refused 10.0.4.1:6379
```

`+` = new signature, `×5→×120` = count grew ≥3× (and ≥5).

## How it works

1. JSON lines (pino, zap, logrus, slog…): take `level`/`msg`/`time` from the
   object. Otherwise strip a leading timestamp (ISO, `[…]`, syslog — kept for
   first/last-seen) and the leading level token (`ERROR`, `[warn]`,
   `level=info`, `app.ERROR:`, and the zerolog/cloudflared 3-letter forms
   `INF`/`WRN`/`ERR`/`DBG`/`FTL`/`TRC`/`PNC`). CI failure lines
   (jest/vitest, pytest, `node --test`, `go test`) and Lambda invoke-error
   JSON (`errorType`/`errorMessage`/`FunctionError`/`stackTrace`, embedded
   mid-line or standalone) also count as ERROR when nothing else gives them a
   level. `LogResult` (Lambda `--log-type Tail`) is base64-decoded and its
   lines re-clustered with a `[LogResult]` template prefix. With `--decode-b64`
   the same decoding applies to any ≥64-char base64 run in any field. A line
   ≥ 2000 chars that is not a JSON object is first re-split on literal `\n`
   and on CloudWatch record prefixes, and the header counts the split lines.
   A JSON object behind a short timestamp prefix (`<epoch>\t{…}`, `<ISO ts> {…}`)
   is parsed like a bare one, and several objects glued by tabs on one line
   are split into records (`aws logs … --output text`).
2. Mask variables — uuids, urls, emails, quoted strings, paths, ips, hex ids,
   sha256/base64 blobs, mid-message timestamps, `key=value` (logfmt) values,
   numbers — so lines that differ only in data collapse into one template.
   Diagnostic codes — 1–2 capital letters plus 2–4 digits as a whole word
   (`W3005`, `E501`, `TS2345`) — keep their digits: the rule id is the content.
   ANSI colour (also in `^[[31m` caret notation), kubectl `--prefix` pod tags
   and the GitHub Actions `<job>\t<step>\t` prefix (`gh run view --log`) are
   stripped first; the job name tags the sample like a pod name does.
3. Pretty-printed multi-line JSON objects are buffered and parsed as one
   record; logfmt lines (`level=info msg="…" dur=12ms`) lift `level`/`ts` out
   the same way JSON lines do.
4. Fold stack-trace continuation lines into the signature above them; the
   first `Caused by:` / `FooError:` line is surfaced as `⤷` detail. A Python
   traceback (also behind `--timestamps`) under an ERROR/WARN line becomes that line's cause; with no such
   line its exception line is the signature (ERROR), and in a chained
   traceback the first exception is the `⤷` detail of the last one.
5. Bucket timestamps into a sparkline (10 buckets over the whole input:
   right-edge spike = "started recently", flat = "always there"). A single
   ERROR in the last 5% of the stream is bubbled above high-count noise.
6. Sort by severity, then count. Each signature gets a stable 4-hex-char id
   (`squirt --show <id>` drills into the raw lines). `--json` for machine
   consumption.
7. Input that looks like a markdown table (≥ 5 lines, ≥ 30 % `| … |` rows)
   and is at most 500 lines is printed unchanged by `squirt` / `squirt
   digest`, with `squirt: markdown table detected — passthrough` on stderr —
   a digest would collapse the per-row values. `--json`, `--brief`,
   `--show`, larger inputs and the `k8s`/`docker`/`journal`/`snap`/`diff`
   commands keep the digest with its `⚠` warning.
8. Plain text with no log features — no timestamp, no level, nothing folded —
   where at least 80 % of the lines are distinct (a result table, a short
   note), at most 500 lines and 8,000 characters, is printed unchanged the same way, with
   `squirt: not log-shaped (N lines, nothing to compress) — passthrough` on
   stderr: its digest would be larger than the input. Only the bare call does
   this — `--json`, `--brief`, `--show`, `--level`, `--grep`, `--top`,
   `--tokens`, `--mask`, `--fuzzy`, `--sample`, `--causes`, `--wide`,
   `--no-sample` and `--decode-b64` keep the digest.

## Flags

| Flag | Meaning |
|---|---|
| `--json` | machine-readable output |
| `--top <n>` | max signatures shown (default 20) |
| `--level <lvl>` | minimum severity: `error`, `warn`, `other`, `info`, `debug` |
| `--decode-b64` | decode base64 runs in any field (Lambda tails from `aws logs --output text`) and cluster the decoded lines under `[LogResult]` |
| `--grep <re>` | only signatures whose template or sample matches |
| `--sample <n>` | keep up to n distinct samples for ERROR signatures |
| `--tokens <n>` | budget mode: drop non-error samples, then shrink `--top`, until the digest fits ~n tokens (chars/4) |
| `--mask <re>` | extra masking rule, repeatable; matches become `<mask>` |
| `--merge` | multi-file input: tag samples with the source file (`↳ [api.log] …`) |
| `--scope <s>` | snapshot scope for `snap`/`diff` (default: cwd) |
| `--wide` | longer sample lines (2000 chars instead of 300) |
| `--no-sample` | drop the `↳ sample` line (`⤷` detail still shows) |
| `--fuzzy` | merge near-duplicate templates (same level, ≤2 tokens differ) |
| `--show <id>` | dump the raw lines behind one signature id (see `--limit`) |
| `--limit <n>` | max raw lines for `--show` (default 20) |
| `--causes <n>` | keep up to n folded cause lines per signature (default 1) |
| `--fail-on <lvl>` | exit 1 if any visible signature is at this severity or worse (usage errors exit 2, so CI can tell them apart) |
| `--format <fmt>` | wrap text output in a fenced block: `md` (or `claude`, an alias) |
| `--brief` | red-only digest, ≤10 lines, silent when nothing is at warn+ |
| `-` | read stdin (can be mixed with files, once) |

## `--json` schema

Stable within a major version; new fields may be added, existing ones are not
renamed or removed.

```jsonc
{
  "lines": 8412, "folded": 96, "totalSignatures": 14,
  "warning": "input looks like a markdown table, not a log — …", // absent unless input looks tabular
  "time": { "start": "…ISO…", "end": "…ISO…" },        // absent if no timestamps
  "signatures": [{                                     // top N, sorted
    "id": "a3f1",                                      // stable: sha1(`${level} ${template}`).slice(0,4)
    "template": "pg pool timeout connecting to <ip>",
    "level": "ERROR",                                  // ERROR|WARN|OTHER|INFO|DEBUG
    "count": 312,
    "firstSeen": "…", "lastSeen": "…",                 // as written in the log
    "sample": "…", "samples": ["…"],                   // samples: extras from --sample
    "detail": "Caused by: ETIMEDOUT",                  // first root-cause continuation line
    "source": "api-7f9",                               // pod (kubectl --prefix) or file (--merge)
    "spark": [0,0,1,9,2,0,0,0,0,0]                     // ≤10 time buckets over the input span
  }]
}
```

`squirt diff --json`: `{ baseline, lines, unchanged, gone: [{template, level, count}],
changes: [signature + { change: "new"|"grown", before: <count> }],
findings: [{ id: "log:<sig-id>", scope: "log", severity: "crit"|"warn", title, detail, hint }] }`.
`findings` covers only *new* ERROR/WARN signatures — the fleet `Finding` shape
consumed by `pulse diff` / `/ship`.
Snapshots live in `~/.squirt/<scope>-<hash>/<name>.json` (`SQUIRT_HOME` overrides).

## Log-dump guard

The PreToolUse guard that rewrites raw `kubectl logs` / `docker logs` /
`journalctl` calls to `… | squirt` is owned by tally — install it once with
`tally hooks --install --global`. `squirt init --claude [--global] [--print]`
installs the squirt skill into `.claude/skills/squirt/` so agents reach for
squirt automatically. `squirt guard-stats [--since 7d]` reads tally's
`~/.tally/guard.log` (`<ts> <hook> <blocked|rewritten>`) and prints how many
log dumps were prevented: `pre-bash/squirt` lines only. Bare `pre-bash` lines
(tally's older shared name for log-dump rewrites and `sed -i` fixes alike)
are reported apart as `(+N older pre-bash events, kind unknown)`.

## Library

```js
import { cluster, diff, renderText } from 'squirt';

const result = await cluster(['ERROR boom', 'ERROR boom']);
console.log(renderText(result, { top: 20 }));
```

Side-effect free — importing never touches stdin/argv/`process.exitCode`.
`RenderOptions.maxLines` caps output by line count the same way `tokens` caps
it by estimated tokens.

## For AI sessions

`skills/squirt/SKILL.md` is a drop-in Claude Code skill ("when logs > 200
lines, pipe through squirt"); `.claude-snippet.md` is the two-line CLAUDE.md
version. The value only materialises if the agent reaches for squirt on its
own — install one of them.

## Status

Phases 1–7 of [PLAN.md](PLAN.md) shipped: digest, sources, diff/snap,
filters, sparkline, token budget, parsing/robustness backlog, the log-dump
guard, and the fleet `Finding` shape.

## Development

```
npm install
npm run build     # tsc → dist/
npm test          # node --test (excludes test/perf/)
npm run test:perf # 1M-line streaming budget test
npm link          # install the `squirt` command globally
```

No runtime dependencies so far — Node ≥ 20 built-ins.
