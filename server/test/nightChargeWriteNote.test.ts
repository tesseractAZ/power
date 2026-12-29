/**
 * v1.216.7 — the night-charge card's readiness reason, its effective write mode, and its write-mode note.
 *
 * Live 2026-12-15 the card showed "readiness: blocked" with no reason beside "Auto write mode — …", while the
 * status payload carried the gate's own reason ("under-buy rate 13% exceeds the 10% cap over 35 actuated night(s) …")
 * and the actuator, with writeReady false, ran auto as supervised (effectiveActuationMode) (F9). And the note said the
 * add-on "performs at most one bounded reserve write … the prior reserve is auto-restored after it", on a night that
 * also set the panel's force-charge ceiling 100 → 80 and back, and switched Charge Now on for slots 1-3 and off (F10).
 * The note now names every panel write a charge night may make; its anchors in the server code are pinned below.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  effectiveWriteMode, readinessReasonText, writeModeNote, READINESS_LABEL, LINE_REON_TIMES_TEXT, type NightWriteMode,
} from '../../web/src/cards/nightChargeText.js';
import { effectiveActuationMode, RESERVE_WRITE_MAX_PCT } from '../src/nightChargeActuator.js';
import {
  forceChargeEnabled, lineForceChargeEnabled, lineReOnTimesWords, FORCE_CHARGE_LINE_REON_MAX, type ForceChargeOffReason,
} from '../src/nightForceCharge.js';

const card = readFileSync(new URL('../../web/src/cards/NightChargeCard.tsx', import.meta.url), 'utf8');
const BLOCKED = {
  state: 'BLOCKED' as const,
  writeReady: false,
  blocking: ['under-buy rate 13% exceeds the 10% cap over 35 actuated night(s) — under-buy is a safety miss (§5.1 HARD).'],
};

/* ── F9 — the effective mode and the gate's reason ──────────────────────────────────── */

test('★★★ F9 effectiveWriteMode is the server\'s effectiveActuationMode on every input the payload can carry', () => {
  const modes: NightWriteMode[] = ['advisory', 'supervised', 'auto'];
  for (const mode of modes) {
    for (const readiness of [null, undefined, { writeReady: true }, { writeReady: false }]) {
      // The actuator tick passes getLatestReadiness()?.writeReady === true (index.ts); the route serves getLatestReadiness().
      assert.equal(effectiveWriteMode(mode, readiness), effectiveActuationMode(mode, readiness?.writeReady === true), `${mode} / ${JSON.stringify(readiness)}`);
    }
  }
  assert.equal(effectiveWriteMode('auto', BLOCKED), 'supervised');
  assert.equal(effectiveWriteMode('auto', { writeReady: true }), 'auto');
});

test('★★★ F9 the blocked pill carries the server\'s own reason, word for word', () => {
  assert.equal(
    readinessReasonText(BLOCKED),
    'Write readiness blocked: under-buy rate 13% exceeds the 10% cap over 35 actuated night(s) — under-buy is a safety miss (§5.1 HARD).',
  );
  assert.equal(
    readinessReasonText({ state: 'LEARNING', blocking: ['actuated nights 12 < 21.', 'sizing bias n/a kWh outside the band.'] }),
    'Write readiness learning: actuated nights 12 < 21. sizing bias n/a kWh outside the band.',
  );
  assert.equal(readinessReasonText({ state: 'READY_TO_CONSIDER_WRITES', blocking: [] }), null);
  assert.equal(readinessReasonText({ state: 'BLOCKED', blocking: [] }), null, 'no reason served: none invented');
  assert.equal(readinessReasonText({ state: 'BLOCKED', blocking: ['  ', ''] }), null);
  assert.equal(readinessReasonText(null), null);
  assert.equal(READINESS_LABEL.BLOCKED, 'blocked');
});

test('★★★ F9 the card renders the reason under the pill in the hold and the charge shapes', () => {
  assert.match(card, /\n\s+const readinessReason = readinessReasonText\(readiness\);\n/);
  assert.equal(card.split('{readinessReason && <div className="text-xs text-muted').length - 1, 3, 'the hold shape, the charge shape and (v1.228.0) that of a night left without a charge');
  assert.doesNotMatch(card, /\nconst READINESS_LABEL/, 'one label table, in nightChargeText.ts');
});

/* ── F10 — every write a charge night may make ──────────────────────────────────────── */

const RESERVE_LINE = "Reserve: raised to the night's target only when it reads under it — one bounded value for the night, re-sent if it does not read back — and the prior reserve is restored afterwards. A reserve that already reads the target gets no write and no restore.";
const FORCE_LINE = "Force-charge, only on a night one rides (the cost objective with a charge ceiling above the 50% reserve maximum, or an outage line the 50% reserve cannot hold) and only once the reserve reads the night's target: the panel's force-charge ceiling is set for the night where it reads another value, and restored afterwards; Charge Now is switched on for the panel's connected slots in its backup pool at a start timed to reach the night's level by the close, and off by the window close at the latest — at the night's target on a cost night, while a line night runs to the close and switches a slot back on after the panel's own stop at its ceiling, at most twice. A switch that does not read back may be re-sent.";

test('★★★ F10 the note names the reserve write AND the force-charge writes (ceiling set and restored, Charge Now on and off)', () => {
  const n = writeModeNote('supervised', null, 50)!;
  assert.equal(n.lead, 'Supervised write mode — on a charge night the add-on writes the panel only as below; the night is announced each evening and cancellable above.');
  assert.deepEqual(n.lines, [RESERVE_LINE, FORCE_LINE, 'The reserve-floor alarms are independent of this path.']);
  assert.equal(writeModeNote('supervised', null)!.lines[1], FORCE_LINE, 'the panel maximum defaults to 50');
});

test('★★★ F9 the lead names the mode the actuator runs: auto with readiness not met is supervised in effect', () => {
  assert.equal(writeModeNote('auto', BLOCKED, 50)!.lead, 'Auto write mode, in effect supervised (write readiness not met) — on a charge night the add-on writes the panel only as below; the night is announced each evening and cancellable above.');
  assert.equal(writeModeNote('auto', null, 50)!.lead, 'Auto write mode, in effect supervised (no write-readiness verdict) — on a charge night the add-on writes the panel only as below; the night is announced each evening and cancellable above.');
  assert.equal(writeModeNote('auto', { writeReady: true }, 50)!.lead, 'Auto write mode — on a charge night the add-on writes the panel only as below; the night is announced each evening and cancellable above.');
  assert.equal(writeModeNote('advisory', BLOCKED, 50), null, 'advisory keeps its own note: nothing is written');
});

test('★★★ F10 the note\'s anchors in the server: the reserve maximum, the two force-charge gates, the re-ON budget, the OFF reasons', () => {
  // "50% reserve maximum": the actuator's write envelope.
  assert.equal(RESERVE_WRITE_MAX_PCT, 50);
  // "the cost objective with a charge ceiling above the 50% reserve maximum": the cost gate, in a write mode only.
  assert.equal(forceChargeEnabled({ mode: 'supervised', objective: 'cost', costMaxSocPct: 80, reserveWriteMaxPct: 50 }), true);
  assert.equal(forceChargeEnabled({ mode: 'auto', objective: 'cost', costMaxSocPct: 50, reserveWriteMaxPct: 50 }), false);
  assert.equal(forceChargeEnabled({ mode: 'supervised', objective: 'resilience', costMaxSocPct: 80, reserveWriteMaxPct: 50 }), false);
  assert.equal(forceChargeEnabled({ mode: 'advisory', objective: 'cost', costMaxSocPct: 80, reserveWriteMaxPct: 50 }), false);
  // "or an outage line the 50% reserve cannot hold": the line gate, any write mode.
  assert.equal(lineForceChargeEnabled({ mode: 'supervised' }), true);
  assert.equal(lineForceChargeEnabled({ mode: 'auto' }), true);
  assert.equal(lineForceChargeEnabled({ mode: 'advisory' }), false);
  // "at most twice": the line re-ON budget.
  assert.equal(lineReOnTimesWords(FORCE_CHARGE_LINE_REON_MAX), LINE_REON_TIMES_TEXT);
  // "off by the window close at the latest — at the night's target on a cost night": every OFF reason the server stamps.
  const reasons: Record<ForceChargeOffReason, true> = {
    windowEnd: true, cancelled: true, reverted: true, gridLoss: true, disabled: true, maxRun: true, target: true, onPeakGuard: true, foreign: true,
  };
  assert.equal(Object.keys(reasons).length, 9);
  // The writes the force-charge makes, by the server's action kinds: the ceiling set and restored, Charge Now on and off.
  const fc = readFileSync(new URL('../src/nightForceCharge.ts', import.meta.url), 'utf8');
  for (const kind of ["kind: 'syncCeiling'", "kind: 'restoreCeiling'", "kind: 'on'", "kind: 'off'", "kind: 'lineReOn'", "kind: 'onRetry'", "kind: 'offRetry'"]) {
    assert.ok(fc.includes(`| { ${kind};`), kind);
  }
});

test('★★ F10 the card renders the note from writeModeNote in both shapes, and keeps the advisory note', () => {
  assert.equal(card.split('<AdvisoryNote mode={status.mode} readiness={readiness} maxPct={status.reserveWriteMaxPct ?? null} daytimeWindow={status.daytimeWindow} />').length - 1, 3);
  const fn = card.slice(card.indexOf('function AdvisoryNote('), card.indexOf('function fmtSoc('));
  assert.match(fn, /const note = writeModeNote\(mode, readiness, maxPct, daytimeWindow === true\);/);
  assert.match(fn, /Advisory only — this add-on never charges the battery itself\./);
  assert.doesNotMatch(card, /performs at most\s+one bounded reserve write/, 'the reserve-only sentence is gone');
});
