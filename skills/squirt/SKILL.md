---
name: squirt
description: Compress raw logs into a compact signature digest before reading them. Use whenever log output (kubectl/docker/journalctl/files/CI) would exceed ~200 lines — pipe it through `squirt` instead of reading raw lines into context. SKIP for short output you can read directly, when one exact raw line matters (a single stack trace), and for "is anything down" (pulse).
---

# squirt — keep raw logs out of context

Raw logs are ~95% duplicates. `squirt` clusters them into templates
(`×count`, severity, sparkline, first/last-seen, one sample, root cause) so
you read ~20 lines instead of thousands. Never `cat`/`tail -n 2000` a log
into context when squirt is available.

## Do this

```sh
kubectl logs -n <ns> deploy/<name> --since=1h | squirt        # or: squirt k8s -n <ns> deploy/<name> --since 1h
docker logs <ctr> 2>&1 | squirt                                # or: squirt docker <ctr> --since 1h
squirt journal <unit> --since -1h                              # journalctl -u
squirt /var/log/app.log --level warn                           # files; "-" = stdin, mixable
squirt <file> --tokens 800                                     # hard budget: digest shrinks to fit
```

Triage flow:
1. `squirt … --level warn` — errors/warnings only. Or `squirt … --brief` for a
   ≤10-line red-only digest that's silent when nothing is at warn+.
2. Interesting signature? `squirt … --grep '<re>' --sample 5` — more samples of just that one.
   Or grab its id from the digest (`#a3f1`) and `squirt … --show a3f1` to dump the raw lines behind it (same pipeline — ids aren't persisted between runs). Deep cause chain? `--causes 3` keeps up to 3 `⤷` cause lines per signature.
3. "What changed since the deploy?" — `squirt diff before.log after.log`, or
   `squirt snap pre` before / `squirt diff pre` after (scoped to cwd, `--scope` to override).
4. Machine-readable: `--json` (schema in README); `--format md` wraps the digest in a fence
   for pasting. CI gate: `--fail-on error` exits 1 if any visible signature is ERROR or worse
   (usage errors exit 2).
5. Human reading? `--wide` unclips samples (2000 chars); `--no-sample` drops the ↳ line;
   `--show <id> --limit <n>` caps the raw-line dump (default 20).
6. Lambda / `aws logs --output text`? `--decode-b64` decodes base64 tails in any field;
   glued single-line responses are re-split automatically.

## Reading the digest

```
14 signatures · 8,412 lines (96 folded) · 09:00→10:02
[ERROR] #a3f1 ×312 (4%)  09:14→10:02  ▁▁▂█▃▁▁▁▁▁  pg pool timeout connecting to <ip>
  ↳ pg pool timeout connecting to 10.0.3.4:5432        ← sample (raw)
  ⤷ Caused by: ETIMEDOUT                                ← first root-cause line from the folded stack
```

- Sorted by severity, then count (a lone ERROR very late in the stream bubbles
  above high-count noise — likely the thing that broke). `<ip> <n> <str>
  <path> <uuid> <hex> <sha> <b64> <ts> <v> <url> <email>` are masked variables.
- `#a3f1` is a stable id (same input → same id) — pass it to `--show` to drill in.
- Sparkline = 10 time buckets over the whole input; a spike at the right end
  means "started recently", flat means "always there".
- `[pod-name]` before a sample = which pod (kubectl `--prefix`), GitHub Actions job (`gh run view --log`) or file (`--merge`) it first came from.
- Codes like `W3005` / `E501` / `TS2345` stay literal — one signature per rule id.
- Raw input instead of a digest, with `squirt: … — passthrough` on stderr, is deliberate: the input was a
  markdown table, or plain text with no timestamps or levels that does not compress (≤ 500 lines, ≤ 8,000 characters). Read it as is.
- Add ad-hoc masking with `--mask '<re>'` when a variable slips through and splits one signature into many.
  `--fuzzy` merges near-duplicate templates (same level, ≤2 tokens differ) as a broader net.

## Don't

- Don't raise `--top` above ~40; use `--grep` / `--level` to reach a specific signature.
- Don't paste the digest back with raw lines appended — the digest is the artifact.

## Guard hook

The global log-dump guard (rewrites raw `kubectl logs` / `docker logs` /
`journalctl` to `… | squirt`) is owned by tally: `tally hooks --install
--global`. `squirt init --claude` installs this skill into `.claude/skills/`
(`--global` for `~/.claude`). `squirt guard-stats` reads tally's guard log
and shows how many dumps were prevented.
