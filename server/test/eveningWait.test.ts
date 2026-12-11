import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { eveningBasisDefers, pvRefusalStands, NIGHT_PLAN_STALE_DEFER_UNTIL_MIN } from '../src/nightChargeAdvisor.js';
import type { PvBasisReason } from '../src/panelPvSelection.js';

/**
 * v1.213.0 — THE EVENING PLAN DOES NOT WAIT FOR THE CORES (nightChargeAdvisor.eveningBasisDefers, pvRefusalStands).
 *
 * A cushion-only plan made with 0 scored days of the Cores' solar waits from 21:30 to 22:30: after a restart the full plan is minutes away.
 * With the Cores dark nothing fills that count, so the evenings the panel's own readings were refused (2026-12-01, 12-02 and 12-05, each on
 * the energy balance) waited the hour for nothing. A refusal that is a VERDICT, on days already past, now ends the wait of a CHARGE. A hold
 * keeps its second look at 22:30: nothing is there to cancel, and the hour's drain can turn it into a charge (panelPvReplay.test.ts).
 */

const AT_2130 = 21 * 60 + 30;
type Code = PvBasisReason['code'];
const VERDICTS: Code[] = ['no-constants', 'overlap-hold', 'night-reading', 'vendor-mismatch', 'restart',
  'too-few-field-days', 'stale', 'balance', 'slot-unresolved'];
/** No verdict read, every Core's own meter covered yesterday, or a refusal a moment can make (review of v1.213.0: 'band' is a forecast at
 *  the climatology tier while the weather cache refills after a restart or a failed fetch; the other three read this poll of the panel,
 *  the cushion tracker's seeded scale, and the slot map). Each still waits for its second look at 22:30, as in v1.212.1. */
const NOT_VERDICTS: Code[] = ['advisory', 'stale-panel', 'cancelled', 'latched', 'not-needed', 'band', 'no-capacity', 'no-capacity-ratio', 'no-membership-record'];
const cushionOnly = (code: Code | null, o: object = {}) =>
  ({ basisComplete: true, basisTransient: false, chargeTonight: true, cushionOnly: { transient: true }, pvBasisTransient: false, pvBasisRefusedBy: code == null ? null : { code }, ...o });

test('★★★ a cushion-only CHARGE whose panel readings a verdict refused is decided at 21:30; a hold waits for its second look at 22:30', () => {
  for (const code of VERDICTS) {
    assert.equal(pvRefusalStands({ code }), true, code);
    assert.equal(eveningBasisDefers(cushionOnly(code), AT_2130), false, code);
    for (const chargeTonight of [false, undefined]) {
      assert.equal(eveningBasisDefers(cushionOnly(code, { chargeTonight }), AT_2130), true, code);
      assert.equal(eveningBasisDefers(cushionOnly(code, { chargeTonight }), NIGHT_PLAN_STALE_DEFER_UNTIL_MIN), false, code);
    }
  }
});

test('★★★ with no verdict read it waits to 22:30, as it did: nothing said, the plan not judged on the panel, or every Core covered yesterday', () => {
  for (const code of [...NOT_VERDICTS, null]) {
    assert.equal(pvRefusalStands(code == null ? null : { code }), false, `${code}`);
    assert.equal(eveningBasisDefers(cushionOnly(code), AT_2130), true, `${code}`);
    assert.equal(eveningBasisDefers(cushionOnly(code), NIGHT_PLAN_STALE_DEFER_UNTIL_MIN), false, `${code}`);
  }
  assert.equal(pvRefusalStands(undefined), false);
});

test('★★★ a verdict ends only the cushion-only plan\'s wait: no plan, an incomplete basis and a panel report not in yet still wait', () => {
  assert.equal(eveningBasisDefers(null, AT_2130), true);
  assert.equal(eveningBasisDefers(cushionOnly('balance', { pvBasisTransient: true }), AT_2130), true);
  assert.equal(eveningBasisDefers(cushionOnly('balance', { basisComplete: false, basisTransient: true, cushionOnly: null }), AT_2130), true);
  // Never longer than before: a plan that did not wait does not start to.
  for (const code of [...VERDICTS, ...NOT_VERDICTS]) {
    assert.equal(eveningBasisDefers(cushionOnly(code, { cushionOnly: { transient: false } }), AT_2130), false);
    assert.equal(eveningBasisDefers(cushionOnly(code, { cushionOnly: null }), AT_2130), false);
  }
});

test('★★★ every code the type names is decided here', () => {
  const src = readFileSync(new URL('../src/nightChargeAdvisor.ts', import.meta.url), 'utf8');
  const map = src.slice(src.indexOf('const REFUSAL_STANDS'), src.indexOf('};', src.indexOf('const REFUSAL_STANDS')));
  const named = [...map.matchAll(/(?:'([a-z-]+)'|\b([a-z]+)): (?:true|false)/g)].map((m) => m[1] ?? m[2]).sort();
  assert.deepEqual(named, [...VERDICTS, ...NOT_VERDICTS].sort());
});

test('★★ the deferral\'s log line does not call a sized plan\'s basis incomplete', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.ok(idx.includes("${fresh ? `${fresh.plan.basisComplete ? 'a fuller solar basis may be minutes away' : 'the basis is incomplete'} (${fresh.plan.rationale})` : 'inputs unavailable'}"));
});
