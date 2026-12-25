#!/usr/bin/env node

import { createReadStream, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs, printHelp, printVersion, type Flags } from './cli.js';
import { cluster } from './cluster.js';
import { diff, renderDiffJson, renderDiffText, type Baseline } from './diff.js';
import { guardStats, parseDuration } from './guard.js';
import { cmdInit } from './init.js';
import { compileMask } from './mask.js';
import { parseLevel, renderBrief, renderJson, renderText, shouldFail, type RenderOptions } from './render.js';
import { defaultScope, loadSnapshot, saveSnapshot } from './snap.js';
import { streamSource } from './sources.js';
import type { ClusterOptions, ClusterResult, TaggedLine } from './types.js';

// Stream lines from every input in order — never buffer the whole firehose.
// "-" means stdin, consumed in argv order alongside files; it can appear once.
async function* readLines(files: string[], merge = false): AsyncIterable<string | TaggedLine> {
  const sources = files.length > 0 ? files : ['-'];
  if (sources.filter((f) => f === '-').length > 1) throw new Error("stdin ('-') given more than once");
  const tag = merge && sources.length > 1;
  for (const f of sources) {
    const input = f === '-' ? process.stdin : createReadStream(f, 'utf8');
    const rl = createInterface({ input, crlfDelay: Infinity });
    if (!tag) yield* rl;
    else {
      const source = f === '-' ? 'stdin' : basename(f);
      for await (const text of rl) yield { text, source };
    }
  }
}

function renderOpts(flags: Flags): RenderOptions {
  return {
    top: flags.top,
    level: flags.level ? parseLevel(flags.level) : undefined,
    grep: flags.grep ? new RegExp(flags.grep) : undefined,
    tokens: flags.tokens,
    noSample: flags.noSample,
  };
}

function clusterOpts(flags: Flags): ClusterOptions {
  return {
    masks: flags.mask.map(compileMask),
    samples: flags.sample,
    wide: flags.wide,
    fuzzy: flags.fuzzy,
    decodeB64: flags.decodeB64,
    show: flags.show,
    showLimit: flags.limit,
    causes: flags.causes,
  };
}

const noStdin = (files: string[]): boolean => files.length === 0 && Boolean(process.stdin.isTTY);

class UsageError extends Error {}

// Markdown-table passthrough: a digest of a table collapses per-row values into
// placeholders, so small tabular input is printed unchanged instead. Raw lines are
// kept only up to this cap — past it the buffer is dropped (never buffer the
// firehose) and the warned digest ships as before.
const PASSTHROUGH_MAX = 500;
// Non-log passthrough only: total size cap, so one huge line (a minified response,
// a base64 dump) or 500 long ones never reach the context unchanged.
const PASSTHROUGH_MAX_CHARS = 8000;

async function* tee(
  input: AsyncIterable<string | TaggedLine>,
  raw: { lines: string[] | null },
): AsyncIterable<string | TaggedLine> {
  for await (const line of input) {
    if (raw.lines) {
      if (raw.lines.length < PASSTHROUGH_MAX) raw.lines.push(typeof line === 'string' ? line : line.text);
      else raw.lines = null;
    }
    yield line;
  }
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const { command, files, passthrough, flags } = parsed;

  if (flags.help) return printHelp();
  if (flags.version) return printVersion();

  if (command === 'init') {
    process.exitCode = cmdInit({ root: process.cwd(), global: flags.global, print: flags.print });
    return;
  }

  if (command === 'guard-stats') {
    const home = process.env.TALLY_HOME || join(homedir(), '.tally');
    const logPath = join(home, 'guard.log');
    if (!existsSync(logPath)) {
      console.log(`no guard log at ${logPath} — is tally installed? (tally hooks --install --global)`);
      return;
    }
    const text = await readFile(logPath, 'utf8');
    const since = flags.since ?? '7d';
    const n = guardStats(text, Date.now() - parseDuration(since));
    const older = n.unsplit > 0 ? ` (+${n.unsplit} older pre-bash events, kind unknown)` : '';
    console.log(`${n.total} log dumps prevented (${since}) — ${n.rewritten} rewritten, ${n.blocked} blocked — via tally pre-bash${older}`);
    return;
  }

  const ropts = renderOpts(flags);
  const copts = clusterOpts(flags);
  const digest = async (input: AsyncIterable<string | TaggedLine>): Promise<ClusterResult> => cluster(input, copts);
  const print = (result: ClusterResult): void => {
    if (result.lines === 0) console.error('squirt: empty input (0 lines scanned)');
    if (flags.show) {
      const sig = result.signatures.find((s) => s.id === flags.show);
      if (!sig) {
        console.error(`squirt: no signature with id ${JSON.stringify(flags.show)} in this input — ids are ephemeral: --show re-scans the input, so re-run the same pipeline with --show appended (e.g. \`… | squirt --show ${flags.show}\`)`);
        process.exitCode = 1;
        return;
      }
      console.log(`#${sig.id} ×${sig.count} ${sig.template}`);
      for (const line of result.shown ?? []) console.log(line);
      return;
    }
    if (flags.brief) {
      const brief = renderBrief(result, flags.top);
      if (brief) console.log(brief);
    } else if (flags.json) {
      console.log(renderJson(result, ropts));
    } else if (flags.format) {
      console.log(`\`\`\`text\n${renderText(result, ropts)}\n\`\`\``);
    } else {
      console.log(renderText(result, ropts));
    }
    if (flags.failOn && shouldFail(result, parseLevel(flags.failOn))) process.exitCode = 1;
  };

  switch (command) {
    case 'digest': {
      if (noStdin(files)) {
        printHelp();
        process.exitCode = 1;
        return;
      }
      const raw: { lines: string[] | null } = { lines: [] };
      const result = await digest(tee(readLines(files, flags.merge), raw));
      if (raw.lines && result.warning?.includes('markdown table') && !flags.json && !flags.brief && !flags.show) {
        console.error('squirt: markdown table detected — passthrough');
        const body = raw.lines.join('\n');
        console.log(flags.format ? `\`\`\`text\n${body}\n\`\`\`` : body);
        if (flags.failOn && shouldFail(result, parseLevel(flags.failOn))) process.exitCode = 1;
        return;
      }
      // Non-log passthrough: text with no log features (no timestamp, no level, nothing
      // folded) that barely compresses is a result table or a short note, not a log —
      // its digest is larger than the input and masks the values that are the content.
      // Only for the bare call: any digest-shaping flag means the caller wants a digest.
      const shaped =
        flags.json || flags.brief || flags.show !== undefined || flags.level !== undefined ||
        flags.grep !== undefined || flags.tokens !== undefined || flags.mask.length > 0 ||
        flags.fuzzy || flags.noSample || flags.wide || flags.decodeB64 || flags.merge ||
        flags.top !== 20 || flags.sample !== 1 || flags.causes !== 1;
      if (
        raw.lines && !shaped && result.lines > 0 && !result.first && result.folded === 0 &&
        result.signatures.every((s) => s.level === 'OTHER') &&
        result.signatures.length / result.lines >= 0.8 &&
        // every line is exactly one record: a decoded payload (LogResult) adds records
        // without lines, and what it decoded to is the content worth digesting
        result.signatures.reduce((n, s) => n + s.count, 0) === result.lines &&
        raw.lines.reduce((n, l) => n + l.length + 1, 0) <= PASSTHROUGH_MAX_CHARS
      ) {
        console.error(`squirt: not log-shaped (${result.lines} lines, nothing to compress) — passthrough`);
        const body = raw.lines.join('\n');
        console.log(flags.format ? `\`\`\`text\n${body}\n\`\`\`` : body);
        if (flags.failOn && shouldFail(result, parseLevel(flags.failOn))) process.exitCode = 1;
        return;
      }
      return print(result);
    }

    case 'k8s':
    case 'docker':
    case 'journal':
      return print(await digest(streamSource(command, passthrough)));

    case 'snap': {
      const [name, ...rest] = files;
      if (!name) throw new Error('usage: squirt snap <name> [file...]');
      if (noStdin(rest)) throw new Error('squirt snap: no input (pipe logs in or pass files)');
      const result = await digest(readLines(rest, flags.merge));
      const path = await saveSnapshot(name, flags.scope ?? defaultScope(), result);
      print(result);
      console.error(`squirt: saved ${result.signatures.length} signatures → ${path}`);
      return;
    }

    case 'diff': {
      const [a, ...rest] = files;
      if (!a) throw new Error('usage: squirt diff <before> <after> | squirt diff <name> [file...]');
      let baseline: Baseline;
      let label: string;
      let afterInput: AsyncIterable<string | TaggedLine>;
      if (existsSync(a) && rest.length === 1 && rest[0] !== '-' && existsSync(rest[0])) {
        // two-file mode: both positionals are files
        baseline = (await digest(readLines([a]))).signatures;
        label = basename(a);
        afterInput = readLines(rest, flags.merge);
      } else if (existsSync(a) && rest.length === 1 && rest[0] === '-') {
        baseline = (await digest(readLines([a]))).signatures;
        label = basename(a);
        afterInput = readLines(['-']);
      } else {
        const scope = flags.scope ?? defaultScope();
        const snap = await loadSnapshot(a, scope);
        if (!snap) {
          throw new Error(
            existsSync(a)
              ? `squirt diff ${a}: second file missing (two-file mode) and no snapshot named ${JSON.stringify(a)} in scope ${scope}`
              : `no snapshot named ${JSON.stringify(a)} in scope ${scope} (create one: squirt snap ${a})`,
          );
        }
        if (noStdin(rest)) throw new Error('squirt diff: no input to compare (pipe logs in or pass files)');
        baseline = snap.signatures;
        label = `snap ${a} @ ${snap.savedAt.slice(0, 16).replace('T', ' ')}`;
        afterInput = readLines(rest, flags.merge);
      }
      const d = diff(baseline, await digest(afterInput));
      console.log(flags.json ? renderDiffJson(d, ropts, label) : renderDiffText(d, ropts, label));
      if (flags.failOn && shouldFail(d.after, parseLevel(flags.failOn))) process.exitCode = 1;
      return;
    }
  }
}

main().catch((err: unknown) => {
  console.error(`squirt: ${err instanceof Error ? err.message : String(err)}`);
  // 2 = usage error (bad flag/arg) so CI can tell it apart from --fail-on (1)
  process.exitCode = err instanceof UsageError ? 2 : 1;
});
