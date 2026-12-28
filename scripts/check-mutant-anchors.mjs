#!/usr/bin/env node
/**
 * v1.129.0 — anchor validation for the committed mutation harnesses.
 *
 * WHY THIS EXISTS. Every `scripts/mutate-*.mjs` pins its mutants to literal
 * source strings and ABORTS when one no longer matches exactly once. That abort
 * is correct and loud — but nothing runs the harnesses, so nobody sees it.
 *
 * `mutate-pool-membership.mjs` was dead from v1.117.0 to v1.129.0 for exactly
 * this reason: that release split a one-line ternary into three lines to insert
 * the last-known-roster tier, which orphaned four of its six anchors. The
 * harness did not fail — it stopped running, and an aborted harness reads
 * exactly like a clean one unless someone reads the output. The guarantee it
 * holds (the 2026-08-20 roster defect, which had already caused a real audible
 * incident) was uncovered that whole time.
 *
 * Running the harnesses themselves in CI is too slow — each one runs the full
 * 2000-test suite once per mutant. Validating that their ANCHORS still resolve
 * is nearly free and catches the entire failure mode: a refactor that moves the
 * code out from under a mutant now fails CI instead of silently disarming it.
 *
 * This deliberately does NOT check that mutants still get killed. It checks that
 * they can still be APPLIED. A harness whose anchors resolve can be run on
 * demand; one whose anchors do not is not a weak test, it is no test.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = join(ROOT, 'scripts');
const SERVER = join(ROOT, 'server');

/**
 * Source files a harness may target, resolved once.
 *
 * v1.146.0 — keyed on an ABSOLUTE path, and resolved against either base. This
 * checker previously understood only `resolve(SERVER, '...')`, so a harness
 * targeting anything outside `server/` was invisible to it: not "0 anchors", but
 * silently uncounted. `mutate-web-parity.mjs` targets three files under `web/`,
 * and the checker reported 5 of its 6 anchors unresolvable while the harness
 * itself ran them all cleanly.
 *
 * That is this project's own recurring defect applied to its meta-tooling — a
 * guard that cannot see part of the domain it claims to cover reads exactly like
 * a guard finding nothing wrong.
 */
const targetCache = new Map();
const readTarget = (abs) => {
  if (!targetCache.has(abs)) {
    try { targetCache.set(abs, readFileSync(abs, 'utf8')); }
    catch { targetCache.set(abs, null); }
  }
  return targetCache.get(abs);
};

let checked = 0, bad = 0, named = 0;
const harnesses = readdirSync(SCRIPTS).filter((f) => /^mutate-.*\.mjs$/.test(f)).sort();

for (const h of harnesses) {
  const src = readFileSync(join(SCRIPTS, h), 'utf8');
  // Every `resolve(SERVER, '...')` OR `resolve(REPO|ROOT, '...')` is a candidate
  // target. Both bases are in use; missing one makes whole harnesses invisible.
  const targets = [
    ...[...src.matchAll(/resolve\(SERVER,\s*'([^']+)'\)/g)].map((m) => join(SERVER, m[1])),
    // `.filter` because every harness also writes `const SERVER = resolve(REPO,
    // 'server')` — a BASE definition, not a target. Require a path separator and
    // a source extension so a base can never be mistaken for a file.
    // v1.187.3 — `.yml` / `.yaml` too: mutate-v1187-3i.mjs mutates the release workflow's
    // timeouts, and an anchor in a file this list cannot see would read as 0 matches.
    // v1.187.16 — `.txt` too: mutate-v1187-15.mjs mutates ecoflow_panel/apparmor.txt.
    // `.py` too: mutate-v1187-18r.mjs mutates scripts/check-release-pr.py.
    // v1.187.20 — any file under rootfs/ too, extension or not: mutate-v1187-20d.mjs mutates the
    // backup hook rootfs/usr/bin/ecoflow-panel-backup-hook, which (like every executable the image
    // ships in /usr/bin) has no extension.
    // v1.187.22 — `.md` too: mutate-v1187-22d.mjs mutates .github/PULL_REQUEST_TEMPLATE.md.
    // v1.193.0 — `.mts` too: mutate-screenshot-gate.mjs mutates scripts/screenshots/*.mts.
    ...[...src.matchAll(/resolve\((?:REPO|ROOT),\s*'([^']+)'\)/g)]
      .map((m) => m[1])
      .filter((rel) => rel.includes('/') && (/\.(ts|tsx|mts|mjs|js|ya?ml|txt|py|md)$/.test(rel) || rel.startsWith('rootfs/')))
      .map((rel) => join(ROOT, rel)),
  ];
  if (targets.length === 0) { console.log(`  skip   ${h} (no resolvable target)`); continue; }
  const unreadable = targets.filter((t) => readTarget(t) == null);
  if (unreadable.length) {
    // A target path that does not exist would otherwise present as "every anchor
    // in this harness is dead", sending the reader after the anchors instead of
    // the path.
    console.log(`  DEAD   ${h} — ${unreadable.length} target file(s) unreadable:`);
    for (const u of unreadable) console.log(`           ${u.replace(ROOT + '/', '')}`);
    bad += unreadable.length;
    continue;
  }

  // Each mutant's `find:` literal must appear EXACTLY ONCE in one of them —
  // the same condition the harness itself enforces before mutating.
  // SINGLE PASS, deliberately. Unescaping sequentially -- quote-escapes, then
  // backslash-escapes, then newline-escapes -- re-processes the backslashes an
  // earlier step produced. An anchor containing an escaped backslash followed by
  // "n" would come out as a real newline, stop matching, and this checker would
  // then report a LIVE harness as dead. (CodeQL js/double-escaping caught exactly
  // that here.) One regex, each escape consumed exactly once, left to right.
  const unescape = (lit) => lit.replace(/\\(.)/gs, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
  // v1.154.0 — ALL THREE QUOTE STYLES. This matched single-quoted literals only, so
  // every anchor NOT written as a single-quoted literal went unchecked: 110 of 359. One of them, mutate-ledger-legibility vi,
  // had been dead since v1.148.0 while this checker reported every anchor resolving.
  // A backtick literal with `${` interpolation cannot be resolved statically, so it
  // FAILS the run instead of being skipped.
  // v1.225.0 — and each in the file ITS mutant names, where it names one. "Once in one of the harness's files" was also true of an anchor
  // whose code had moved to another of them: the harness aborts on it, and this checker counted it as fine. `namedAt`: the target of the
  // `file: IDENT` that stands between the entry's `id:` and its `find:`, IDENT a `const` of this harness; null for the rest, as before.
  const files = new Map([...src.matchAll(/\nconst\s+([A-Za-z_$][\w$]*)\s*=\s*resolve\((SERVER|REPO|ROOT),\s*'([^']+)'\)/g)]
    .map((m) => [m[1], join(m[2] === 'SERVER' ? SERVER : ROOT, m[3])]));
  const namedAt = (at) => {
    const entry = src.slice(src.lastIndexOf('id:', at), at);
    const file = files.get(entry.match(/\bfile:\s*([A-Za-z_$][\w$]*)\s*,/)?.[1]);
    return file != null && targets.includes(file) ? file : null;
  };
  const found = [...src.matchAll(/\n\s*find:\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)/g)];
  const lits = found.map((m) => m[1]);
  const interpolated = lits.filter((l) => l[0] === '`' && l.includes('${'));
  if (interpolated.length) {
    checked += interpolated.length;
    bad += interpolated.length;
    console.log(`  DEAD   ${h} — ${interpolated.length} interpolated backtick anchor(s) cannot be checked statically`);
  }
  const finds = found.filter((m) => !interpolated.includes(m[1])).map((m) => ({ f: unescape(m[1].slice(1, -1)), file: namedAt(m.index) }));
  // v1.205.0 (review) — IDENTIFIER ANCHORS. A harness may name an anchor by a same-file constant (`find: LATE,` beside
  // `const LATE = '…';`), usually one line two mutants change two ways, or a concatenation of such constants (`find: A + B,`).
  // The regex above reads quoted literals only, so every one of them went unchecked: 32 anchors in six harnesses, while this
  // checker reported every anchor resolving. Each is resolved through a top-level `const IDENT = <quoted or backtick literal>;`
  // in the same file — or a `+` concatenation of such literals, as mutate-v1191-review3.mjs's RUN_TAIL is written — none a
  // backtick with ${}, and then checked exactly as a literal is. One that cannot be resolved that way FAILS the run, as an
  // interpolated backtick does: an anchor this checker cannot see is not an anchor it may count as fine.
  const LIT = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/;
  const consts = new Map(
    [...src.matchAll(new RegExp(`\\nconst\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*((?:${LIT.source})(?:\\s*\\+\\s*(?:${LIT.source}))*)\\s*;`, 'g'))]
      .map((m) => [m[1], [...m[2].matchAll(new RegExp(LIT.source, 'g'))].map((x) => x[0])]),
  );
  const idents = [...src.matchAll(/\n\s*find:\s*([A-Za-z_$][\w$]*(?:\s*\+\s*[A-Za-z_$][\w$]*)*)\s*,/g)].map((m) => [m[1], m.index]);
  const unresolved = [];
  for (const [expr, at] of idents) {
    const parts = expr.split('+').map((x) => x.trim()).map((name) => ({ name, lits: consts.get(name) }));
    const missing = parts.filter((x) => x.lits == null || x.lits.some((l) => l[0] === '`' && l.includes('${')));
    if (missing.length) { unresolved.push(`${expr} (${missing.map((x) => x.name).join(', ')}: no top-level literal const)`); continue; }
    finds.push({ f: parts.flatMap((x) => x.lits).map((l) => unescape(l.slice(1, -1))).join(''), file: namedAt(at) });
  }
  if (unresolved.length) {
    checked += unresolved.length;
    bad += unresolved.length;
    console.log(`  DEAD   ${h} — ${unresolved.length} identifier anchor(s) cannot be resolved statically:`);
    for (const u of unresolved) console.log(`           ${u}`);
  }
  if (finds.length === 0) { console.log(`  skip   ${h} (no literal find: anchors)`); continue; }

  const misses = [];
  for (const { f, file } of finds) {
    checked += 1;
    if (file != null) named += 1;
    const hits = (file != null ? [file] : targets).reduce((n, t) => n + ((readTarget(t) ?? '').split(f).length - 1), 0);
    if (hits !== 1) misses.push({ f, hits, file });
  }
  if (misses.length) {
    bad += misses.length;
    console.log(`  DEAD   ${h} — ${misses.length}/${finds.length} anchors do not resolve:`);
    for (const m of misses) console.log(`           (${m.hits} matches${m.file ? ` in ${m.file.replace(ROOT + '/', '')}` : ''}) ${m.f.trim().slice(0, 96)}`);
  } else {
    console.log(`  ok     ${h} (${finds.length} anchors)`);
  }
}

console.log(`\n${checked - bad}/${checked} mutant anchors resolve across ${harnesses.length} harnesses.`);
console.log(`${named} of them were looked for in the file their mutant names, the others in every file of their harness.`);
if (bad > 0) {
  console.error(
    `\nFAIL: ${bad} anchor(s) no longer match their source. The mutant cannot be applied, so the\n` +
    `guarantee it holds is UNCOVERED — the harness will abort rather than fail. Repoint the\n` +
    `anchor at the code's current shape (do not delete the mutant; the property it protects did\n` +
    `not go away just because the line moved).`,
  );
  process.exit(1);
}
