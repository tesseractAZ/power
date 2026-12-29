import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walkYear, closeUnder, panelGridAt, WALK_HOURS_ALL, WALK_HOURS_SAMPLE, type Basis, type WalkCase, type WalkRow } from './fixtures/lineStandingWalk.js';
import { onReferenceWalk } from './fixtures/planWalk.js';

/**
 * v1.200.1 — THE YEAR ON A STANDING 50, walked through the real decisions (fixtures/lineStandingWalk.ts). Case A: 50 at the plan and the open. B: 50 at the plan, the
 * plant's own floor at the open. C: the own floor at the plan, 50 at the open. O: the plant's own floor throughout. W: 49 throughout, the written control of A.
 * The suite walks four hours; A5_IDENTITY_FULL=1 walks every hour, as the gates run it. STANDING_WALK_WRITE=1 writes lineStanding.walkIdentity.json (on a3588d96 only).
 * v1.202.0 — re-written on v1.202.0: its nameplate groups equal a3588d96's (regenerated on c692f30e) with the walk past a cost stop disabled, and move only
 * where the plan names a cost-carried night's close under its line, disclosed where its sizing held the line and beside the caps note where it fell short
 * (O at 7-20 h, W at 4-9 h); the 0.944 groups move with the walks on the measured pool.
 * v1.205.0 — RE-CUT: the fixture's `excluded` list names, per group, the walks the claim side of v1.205.0 moves and no other: a
 * cost-carried night on a bound window whose close past the stop is now capped at the window's reach (H1; the rationale names that
 * close), and a night disclosed 'lateStart' (the at-open allowance). The base cannot classify either, so they are enumerated: listed
 * from a per-walk diff against the base, where every other walk was byte-identical, then the groups regenerated ON THE BASE
 * (e2474798) with the list kept (STANDING_WALK_WRITE=1 keeps the fixture's `excluded`). W1 checks that every listed walk is one of
 * the two on this build; nothing written or walked moves on any of them (the diff found only the plan's words).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, 'fixtures/lineStanding.walkIdentity.json');
const FULL = process.env.A5_IDENTITY_FULL === '1' || process.env.STANDING_WALK_WRITE === '1';
const HOURS = FULL ? WALK_HOURS_ALL : WALK_HOURS_SAMPLE;
const ROWS = walkYear(HOURS, new Set<WalkCase>(['A', 'B', 'C', 'O', 'W']));
/** v1.212.1 — the no-move walks (O, W) again on the reference walk, the one the identity fixture was written on
 *  (fixtures/planWalk.ts): W1 holds them to it. Every other test walks the year as production plans it. */
const REF_ROWS = onReferenceWalk(() => walkYear(HOURS, new Set<WalkCase>(['O', 'W'])));

/** No-move walks, one digest per group: what writes went and what the night did, the rationale with them on the own floor. */
const FIELDS = ['label', 'L', 'reason', 'armedAsk', 'shortfall', 'rationale', 'close', 'onMin', 'reOns', 'onAt', 'onMode', 'bought', 'writes', 'push', 'onPool', 'applied', 'verified', 'ask', 'offReason', 'ceilRestored', 'closed', 'account', 'wMin'] as const;
const digest = (rows: WalkRow[]): { n: number; sha: string } => ({
  n: rows.length, sha: createHash('sha256').update(rows.map((r) => JSON.stringify(FIELDS.map((k) => r[k] ?? null))).join('\n')).digest('hex').slice(0, 24),
});
type Fixture = { generatedOn: string; walks: number; excluded?: Record<string, string[]>; groups: Record<string, { n: number; sha: string }> };
/** v1.205.0 — the walks v1.205.0's claim moves, per group (see the header): left out of the digest on both sides. */
const EXCLUDED: Record<string, string[]> = (() => {
  try { return (JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture).excluded ?? {}; } catch { return {}; }
})();
const groupRows = (cs: 'O' | 'W', b: Basis, h: number) => REF_ROWS.filter((r) => r.cs === cs && r.b === b && r.h === h);
const group = (cs: 'O' | 'W', b: Basis, h: number) => {
  const out = new Set(EXCLUDED[`${cs}|${b}|${h}`] ?? []);
  return digest(groupRows(cs, b, h).filter((r) => !out.has(r.label)));
};

if (process.env.STANDING_WALK_WRITE === '1') {
  const groups: Record<string, { n: number; sha: string }> = {};
  for (const cs of ['O', 'W'] as const) for (const b of ['np', 'm'] as const) for (const h of WALK_HOURS_ALL) groups[`${cs}|${b}|${h}`] = group(cs, b, h);
  writeFileSync(FIXTURE, `${JSON.stringify({ generatedOn: process.env.STANDING_WALK_BASE ?? 'a3588d96', walks: Object.values(groups).reduce((n, g) => n + g.n, 0), excluded: EXCLUDED, groups }, null, 1)}\n`);
  test('wrote the walk identity fixture', () => { assert.ok(true); });
} else {
  const FX = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture;

  test(`★★★ W1 the identity: every walk with no move of the reserve writes and does what ${FX.generatedOn} did, to the rationale (${FULL ? 'every hour' : `sample: ${WALK_HOURS_SAMPLE.join(', ')} h`}), on the reference walk`, () => {
    let walks = 0;
    for (const cs of ['O', 'W'] as const) for (const b of ['np', 'm'] as const) for (const h of HOURS) {
      const g = group(cs, b, h);
      assert.deepEqual(g, FX.groups[`${cs}|${b}|${h}`], `${cs} ${b} ${h}`);
      walks += g.n;
      // v1.205.0 — every walk left out is one the claim moves, and no other: 'lateStart', or (review) a cost-carried night whose close
      // past the stop the window's reach actually capped (H1) — not merely one on a bound window.
      const rows = groupRows(cs, b, h);
      for (const label of EXCLUDED[`${cs}|${b}|${h}`] ?? []) {
        const r = rows.find((x) => x.label === label);
        assert.ok(r != null && (r.reason === 'lateStart' || r.capped === true), `${cs} ${b} ${h} ${label}: excluded, yet neither 'lateStart' nor a cost-carried close the reach capped`);
      }
    }
    if (FULL) assert.equal(walks, FX.walks);
    assert.equal(REF_ROWS.filter((r) => r.standing).length, 0, 'no stamp on a no-move walk');
    assert.equal(ROWS.filter((r) => (r.cs === 'O' || r.cs === 'W') && r.standing).length, 0, 'no stamp on a no-move walk, as production plans it');
  });

  const cell = (cs: WalkCase, b: Basis, h: number) => ROWS.filter((r) => r.cs === cs && r.b === b && r.h === h && (cs === 'C' || r.stands === true));
  const mean = (xs: number[]): number => Math.round((xs.reduce((a, x) => a + x, 0) / xs.length) * 10) / 10;
  const stat = (rs: WalkRow[]) => ({
    nights: rs.length, on: rs.filter((r) => r.onMin > 0).length, cost: rs.filter((r) => r.onMode === 'cost').length, under: rs.filter(closeUnder).length,
    close: mean(rs.map((r) => r.close!)), onMin: Math.round(mean(rs.filter((r) => r.onMin > 0).map((r) => r.onMin))),
  });
  const PIN_A: Record<string, ReturnType<typeof stat>> = {
    'np|4': { nights: 237, on: 237, cost: 81, under: 18, close: 73.1, onMin: 115 },
    'np|8': { nights: 254, on: 254, cost: 53, under: 48, close: 78.6, onMin: 131 },
    'np|12': { nights: 257, on: 257, cost: 23, under: 82, close: 84.5, onMin: 155 }, 'np|20': { nights: 257, on: 257, cost: 3, under: 161, close: 89.3, onMin: 175 },
    // v1.212.1 — re-measured on the walk as it runs, the hour in progress stood in (the reference walk: np|4 233 nights / 79 cost /
    // 73 / 116 min, np|8 247 / 52 / 78.5 / 134, np|12 256 / 156 min, m|4 235 / 78 / 73.2 / 117, m|8 250 / 137 min): more nights ride,
    // and the ON runs a minute or so shorter on the mean.
    // v1.202.0 — re-measured with the walks on the measured pool (v1.201.0: m|4 234 / 21, m|8 248 / 79.3, m|12 256 / 95,
    // m|20 170 / 176 min).
    'm|4': { nights: 239, on: 239, cost: 80, under: 22, close: 73.3, onMin: 115 },
    'm|8': { nights: 255, on: 255, cost: 44, under: 52, close: 79.4, onMin: 135 },
    'm|12': { nights: 257, on: 257, cost: 20, under: 93, close: 85.3, onMin: 159 }, 'm|20': { nights: 257, on: 257, cost: 3, under: 169, close: 89.6, onMin: 177 },
  };

  test('★★★ W2 case A, a standing 50: every night rides, with no reserve write, no restore, and the ceiling back; the exposure is pinned', () => {
    for (const k of Object.keys(PIN_A)) {
      const [b, h] = k.split('|');
      const rs = cell('A', b as Basis, Number(h));
      assert.deepEqual(stat(rs), PIN_A[k], k);
      for (const r of rs) {
        assert.deepEqual([r.writes.reserve, r.writes.restore], [0, 0], `${r.label}: no reserve write and no restore on a standing record`);
        assert.equal(r.standing, true, r.label);
        assert.equal(r.applied, false, r.label);
        assert.equal(r.verified, false, r.label);
        assert.equal(r.ceilRestored, true, `${r.label}: the panel's own ceiling comes back`);
        assert.equal(r.account, 'standing', r.label);
        assert.ok(r.reOns <= 2, r.label);
        assert.ok(r.writes.on <= 3, `${r.label}: at most one ON and two line re-ONs`);
      }
    }
  });

  test('★★★ W3 case B, 50 at the plan and lowered by the open: the record has its ask, the write goes, the ON rides it (or the pool never comes down to the ask), the restore comes; no stamp', () => {
    const noOn: string[] = [];
    for (const b of ['np', 'm'] as const) for (const h of HOURS) {
      const rs = cell('B', b, h);
      assert.ok(rs.length > 0);
      for (const r of rs) {
        assert.deepEqual([r.writes.reserve, r.writes.restore, r.standing, r.account], [1, 1, false, null], `${r.label} ${b} ${h}`);
        if (r.onMin > 0) continue;
        // A night with no ON bought nothing and still closed at or above its line: the pool never came down to the ask.
        noOn.push(`${r.label} ${b} ${h}`);
        assert.equal(r.bought, 0, `${r.label} ${b} ${h}`);
        assert.ok(r.close != null && r.L != null && r.close >= r.L, `${r.label} ${b} ${h}: no ON, and the close ${r.close}% is under the ${r.L}% line`);
      }
    }
    // v1.212.1 — on the walk as it runs one night of the year carries an ask its pool never needs: 2026-10-22 at ×0.944, 6 h (a 63%
    // ask on a 62.66% line; the pool opens near 88% and closes at 74%). The reference walk put no ask on that plan, and every
    // case-B night it walked had its ON. None in the sample hours.
    assert.deepEqual(noOn, FULL ? ['2026-10-22 21:30 m 6'] : []);
    assert.deepEqual(stat(cell('B', 'np', 8)), { nights: 254, on: 254, cost: 53, under: 61, close: 76.3, onMin: 151 });
  });

  test('★★★ W4 case C, the own floor at the plan and 50 at the open: the night rides what it reads, with no write; it never ended "noWrite"', () => {
    for (const b of ['np', 'm'] as const) for (const h of HOURS) {
      for (const r of cell('C', b, h)) assert.deepEqual([r.writes.reserve, r.writes.restore, r.standing, r.account, r.closed === 'noWrite'], [0, 0, true, 'standing', false], `${r.label} ${b} ${h}`);
    }
  });

  /** Claimed (no disclosure on the plan) and under, against the written control one point lower. */
  const claimed = (cs: 'A' | 'W') => {
    const rs = ROWS.filter((r) => r.cs === cs && r.armedAsk != null && r.shortfall !== true
      && (cs === 'W' ? ROWS.some((a) => a.cs === 'A' && a.stands === true && a.label === r.label && a.b === r.b && a.h === r.h) : r.stands === true));
    return { claimed: rs.length, under: rs.filter(closeUnder).length };
  };
  // v1.202.0 — re-measured (v1.201.0: full A 3854 / 188, W 3978 / 184; sample A 1005 / 45, W 1026 / 40): the walks on the measured pool, and the
  // cost-carried nights the walk past the stop discloses no longer claimed.
  // v1.205.0 — the at-open allowance: the nights whose walk holds the line on the median but not with nothing charging before the
  // allowance's end are no longer claimed ('lateStart'; full A 3904 / 189 → 3864 / 169, W 4025 / 183 → 3985 / 168; sample A 1009 / 40,
  // W 1028 / 37): 40 claimed nights fewer on each side, and 20 / 15 fewer claimed nights closing under (6 / 3 in the sample).
  // v1.212.1 — re-measured on the walk as it runs, the hour in progress stood in: full A 3826 / 160, W 3944 / 157; sample A 990 / 34,
  // W 1009 / 34 (the reference walk: full A 3864 / 169, W 3985 / 168; sample A 992 / 34, W 1012 / 34).
  const PIN_STANDING_CLAIMED = FULL ? { A: { claimed: 3826, under: 160 }, W: { claimed: 3944, under: 157 } } : { A: { claimed: 990, under: 34 }, W: { claimed: 1009, under: 34 } };

  test('★★★ W5 PIN_STANDING_CLAIMED: the nights a standing 50 claims and closes under, beside the written control: the same order, and each short by what its line is higher', () => {
    assert.deepEqual({ A: claimed('A'), W: claimed('W') }, PIN_STANDING_CLAIMED);
    const worst = { n: 0, short: 0 };
    for (const a of ROWS.filter((r) => r.cs === 'A' && r.stands === true)) {
      const w = ROWS.find((r) => r.cs === 'W' && r.label === a.label && r.b === a.b && r.h === a.h);
      if (w == null || !closeUnder(a) || closeUnder(w)) continue;
      worst.n += 1;
      worst.short = Math.max(worst.short, Math.round((Math.min(a.L!, 100) - a.close!) * 100) / 100);
    }
    assert.ok(worst.short <= 2.02, `under at 50, held at 49: at most 2.02 points short (${worst.n} cells, worst ${worst.short})`);
  });

  /** The grid read false on every tick of [open, open + B min), then true: every stood night, with its written control. Sampled hours at every level. */
  const BLIPS = new Map<number, ReturnType<typeof blipOf>>();
  const blip = (B: number): ReturnType<typeof blipOf> => { if (!BLIPS.has(B)) BLIPS.set(B, blipOf(B)); return BLIPS.get(B)!; };
  const blipOf = (B: number) => {
    const rows = walkYear(WALK_HOURS_SAMPLE, new Set<WalkCase>(['A', 'W']), (t, open) => !(t >= open && t < open + B * 60_000));
    const a = rows.filter((r) => r.cs === 'A' && r.stands === true);
    const w = rows.filter((r) => r.cs === 'W');
    return {
      stood: a.length, stamped: a.filter((r) => r.standing).length, on: a.filter((r) => r.onAt != null).length, lost: a.filter((r) => r.gridLost === 1).length,
      lostTwice: a.filter((r) => r.gridLost > 1).length, ceilingWrites: a.reduce((n, r) => n + r.writes.ceiling, 0), reserveWrites: a.reduce((n, r) => n + r.writes.reserve + r.writes.restore, 0),
      accounts: [...new Set(a.map((r) => r.account))], written: w.length, writtenOn: w.filter((r) => r.onAt != null).length,
    };
  };

  test('★★★ W6 a grid read lost in the window, the year: no stood night rides after the blip, whatever its length, and each takes one stamp and the standing account', () => {
    const clean = blip(0);
    assert.equal(clean.on, clean.stood, 'the control: every night rides');
    assert.equal(clean.stamped, clean.stood);
    assert.equal(clean.lost, 0);
    for (const B of [1, 2, 6, 15, 30]) {
      const r = blip(B);
      assert.deepEqual(
        [r.stood, r.stamped, r.on, r.lost, r.lostTwice, r.ceilingWrites, r.reserveWrites, r.accounts],
        [clean.stood, 0, 0, clean.stood, 0, 0, 0, ['standing']],
        `grid false for ${B} min from the open`,
      );
      assert.equal(r.written, clean.written);
    }
    // v1.228.0 — the written control: no reserve is raised into a lost grid, so with the grid back inside the apply window (30 minutes) every night has its
    // charge. Up to here the raise went at the open, and a loss of two minutes took it back, with the night's charge: none of these nights had one.
    assert.ok(clean.writtenOn > 0);
    assert.deepEqual([1, 2, 6, 15, 30, 31].map((B) => blip(B).writtenOn), [...Array(5).fill(clean.writtenOn), 0]);
  });

  test('★★★ W6 a grid the panel still reads lost at the open loses the ride, whenever that reading was taken, and a stood night that loses the grid after its stamp keeps its one stamp', () => {
    const clean = walkYear([4], new Set<WalkCase>(['A']));
    const pick = (rs: typeof clean) => rs.filter((r) => r.stands === true).map((r) => [r.label, r.b, r.standing, r.onAt, r.gridLost]);
    // The grid read from the panel's last quota, 30 s before each tick, through the real resolver (panelGridAt): the first tick of the window
    // reads a sample from before the open. A loss that ended 40 s before the open, that sample reading Grid OK: every night rides, as clean.
    const back = walkYear([4], new Set<WalkCase>(['A']), panelGridAt({ sta: (q, open) => (q < open - 40_000 ? 0 : 1) }));
    assert.ok(pick(clean).length > 0 && pick(clean).every((x) => x[2] === true && x[3] != null), 'the control: every stood night rides');
    assert.deepEqual(pick(back), pick(clean));
    // A loss that ended 10 s before the open, still in that sample; and replies that omit gridSta, the last that carried it a 0 three hours
    // before the open, Grid OK from open + 10. Each stood night: no stamp, no ON, no write, one grid-lost action (its one push) and no other,
    // and the standing account at the close.
    for (const [what, g] of [
      ['a 0 sampled before the open', panelGridAt({ sta: (q, open) => (q < open - 10_000 ? 0 : 1) })],
      ['an omitted gridSta carrying an old 0', panelGridAt({ sta: (q, open) => (q < open + 10 * 60_000 ? null : 1), carried: { sta: 0, atMs: (open) => open - 3 * 3_600_000 } })],
    ] as const) {
      const lost = walkYear([4], new Set<WalkCase>(['A']), g).filter((r) => r.stands === true);
      assert.equal(lost.length, pick(clean).length, what);
      for (const r of lost) {
        assert.deepEqual([r.standing, r.gridLost, r.onAt, r.push, r.writes.on, r.writes.ceiling, r.writes.reserve + r.writes.restore, r.account], [false, 1, null, null, 0, 0, 0, 'standing'], `${what}: ${r.label} ${r.b}`);
      }
    }
    const after = walkYear([4], new Set<WalkCase>(['A']), (t, open) => !(t >= open + 60_000 && t < open + 6 * 60_000)).filter((r) => r.stands === true);
    assert.ok(after.length > 0);
    for (const r of after) assert.deepEqual([r.standing, r.gridLost, r.onAt], [true, 1, null], `${r.label} ${r.b}: stamped on the open's tick, then one-way`);
  });
}
