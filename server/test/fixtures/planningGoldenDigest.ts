/**
 * v1.217.0 — the form planningGolden.v12167.json is kept in: per world and report of planningGoldenCapture.ts, the
 * SHA-256 of the report's JSON (so one changed byte of any figure fails, as the whole text would) and, for a failure
 * to name what moved, each top-level field: its value when short, else the first 10 hex digits of its own SHA-256.
 * One line per report. A digest that differs says which field to compare; the figures themselves are printed by
 *   node --import tsx test/fixtures/planningGoldenCapture.ts      (cwd server/, TZ=America/Phoenix)
 * on this tree and on v1.216.7 (3d9bbaa9). PURE.
 */
import { createHash } from 'node:crypto';

export interface ReportDigest { sha256: string; fields: Record<string, unknown> }
export type WorldDigests = Record<string, Record<string, ReportDigest>>;

/** A field's JSON up to this long is kept as the value itself. */
const LITERAL_MAX = 40;
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

export function digestReport(report: unknown): ReportDigest {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries((report ?? {}) as Record<string, unknown>)) {
    const json = JSON.stringify(v);
    if (json === undefined) continue; // not in the report's JSON either
    fields[k] = json.length <= LITERAL_MAX ? JSON.parse(json) : `#${sha(json).slice(0, 10)}`;
  }
  return { sha256: sha(JSON.stringify(report)), fields };
}

export function digestWorlds(worlds: Record<string, Record<string, unknown>>): WorldDigests {
  return Object.fromEntries(Object.entries(worlds).map(([w, reports]) =>
    [w, Object.fromEntries(Object.entries(reports).map(([name, r]) => [name, digestReport(r)]))]));
}

/** The golden file's text: one line per report. */
export function formatDigests(d: WorldDigests): string {
  const worlds = Object.entries(d).map(([w, reports]) =>
    ` ${JSON.stringify(w)}: {\n${Object.entries(reports).map(([n, r]) => `  ${JSON.stringify(n)}: ${JSON.stringify(r)}`).join(',\n')}\n }`);
  return `{\n${worlds.join(',\n')}\n}\n`;
}

/** Every way `live` differs from `golden`, each naming the world, the report and the field. Empty: the same bytes. */
export function digestDiff(golden: WorldDigests, live: WorldDigests): string[] {
  const out: string[] = [];
  const keys = (a: object = {}, b: object = {}): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])];
  for (const w of keys(golden, live)) {
    for (const name of keys(golden[w], live[w])) {
      const g = golden[w]?.[name];
      const l = live[w]?.[name];
      if (g && l && g.sha256 === l.sha256) continue;
      const moved = keys(g?.fields, l?.fields)
        .map((k) => ({ k, a: JSON.stringify(g?.fields[k]), b: JSON.stringify(l?.fields[k]) }))
        .filter(({ a, b }) => a !== b);
      if (!g || !l) out.push(`${w}.${name}: only in ${g ? 'the golden' : 'the live capture'}`);
      else if (moved.length === 0) out.push(`${w}.${name}: the JSON differs (field order)`);
      for (const { k, a, b } of g && l ? moved : []) out.push(`${w}.${name}.${k}: golden ${a} ≠ live ${b}`);
    }
  }
  return out;
}
