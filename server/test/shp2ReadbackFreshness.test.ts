import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shp2ReadbackFresh, SHP2_READBACK_STALE_MS } from '../src/shp2Membership.js';

/**
 * v1.140.0 — R3: a CONTROL READBACK must be a live reading, never a frozen one.
 *
 * `setDeviceList` preserves `projection` VERBATIM across an offline transition,
 * by design. The night-charge actuator compares `backupReserveSoc` to its target
 * by STRICT EQUALITY to decide whether a write landed, so over one cloud-dark
 * night a frozen pre-write value never equals the target: `retryApply`, then
 * `applyFailed` — a critical push saying the write NEVER TOOK EFFECT. The
 * scheduled revert then finds `currentReservePct === priorReservePct` and stamps
 * `revertVerified` for a revert no device confirmed. Frozen at the raised target
 * instead, the revert escalates to `revertFailed`: a spoken bilingual CRITICAL
 * broadcast, from a sample that may be hours old.
 *
 * `gridState.ts` already applies this gate to sibling fields on the same
 * projection, for the same stated reason. This shares it so the two cannot drift.
 */
const NOW = 1_788_900_000_000;

test('★ an OFFLINE panel is never a readback, however fresh its sample looks', () => {
  assert.equal(shp2ReadbackFresh({ online: false, lastQuotaAtMs: NOW }, NOW), false);
});

test('★ an online panel whose sample is stale is not a readback either', () => {
  assert.equal(shp2ReadbackFresh({ online: true, lastQuotaAtMs: NOW - SHP2_READBACK_STALE_MS - 1 }, NOW), false);
});

test('an online panel with a fresh sample IS a readback', () => {
  assert.equal(shp2ReadbackFresh({ online: true, lastQuotaAtMs: NOW - 30_000 }, NOW), true);
});

test('the staleness boundary is inclusive', () => {
  assert.equal(shp2ReadbackFresh({ online: true, lastQuotaAtMs: NOW - SHP2_READBACK_STALE_MS }, NOW), true);
});

test('★ lastUpdated 0 — never successfully fetched — is not a readback', () => {
  // Live right now: four accessory devices report online:true with lastQuotaAtMs:0.
  // The far-future NOW makes a naive `now - 0 <= staleMs` fail by accident, which
  // hides the bug; the SECOND case is the discriminating one — early in an epoch
  // (or on a device whose clock has not advanced) a zero would read as FRESH.
  assert.equal(shp2ReadbackFresh({ online: true, lastQuotaAtMs: 0 }, NOW), false);
  assert.equal(
    shp2ReadbackFresh({ online: true, lastQuotaAtMs: 0 }, 100_000), false,
    'zero means NEVER FETCHED, not "timestamp 0, which happens to be recent"',
  );
  assert.equal(shp2ReadbackFresh({ online: true, lastQuotaAtMs: -1 }, 100_000), false);
});

test('a missing device, or one with no lastUpdated, is not a readback', () => {
  assert.equal(shp2ReadbackFresh(undefined, NOW), false);
  assert.equal(shp2ReadbackFresh(null, NOW), false);
  assert.equal(shp2ReadbackFresh({ online: true }, NOW), false);
  assert.equal(shp2ReadbackFresh({ online: true, lastQuotaAtMs: NaN }, NOW), false);
});

test('online must be exactly true — undefined is not permission', () => {
  assert.equal(shp2ReadbackFresh({ lastQuotaAtMs: NOW }, NOW), false);
});

// ── the production bridge ────────────────────────────────────────────────────
test('★ BRIDGE: the night-charge actuator actually gates its readback', () => {
  // The predicate can be perfect and the actuator inert. runNightActuationTickInner
  // is not reachable from a test (it closes over the live store and the actuation
  // state machine), so this is a source pin — the convention this repo uses for
  // exactly that situation.
  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8');
  const i = src.indexOf('async function runNightActuationTickInner');
  assert.ok(i > 0, 'actuator tick located');
  const body = src.slice(i, src.indexOf('const gridNow = liveGridBackstop', i));
  assert.match(
    body, /shp2ReadbackFresh\(shp2, nowMs\)/,
    'the actuator must resolve its SHP2 projection through shp2ReadbackFresh — a frozen sample drives applyFailed/revertFailed verdicts, and revertFailed SPEAKS a bilingual critical broadcast',
  );
});

test('★★★ BRIDGE v1.225.0 — so is every other reading of the panel that the night charge writes, stops, reports or explains by', () => {
  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8');
  for (const [name, start, asFrozen] of [
    ['the pool in the morning summary', 'function freshPoolSocPct(nowMs: number): number | null {', 0],
    ['the reserve that an open leg reads', 'function freshReserveReadingPct(nowMs: number): number | null {', 0],
    ['the force charge, on and off', 'async function runForceChargeTick(', 2], // `frozenFullWh` and `slotCount`: the words for a start that waits for a reading
    ['a leg whose window is over', 'async function runTrailingLegTick(undoOnly = false): Promise<void> {', 0],
    ['why nothing was written', 'async function runMissedApplyStep(): Promise<void> {', 0],
  ] as const) {
    assert.equal(src.split(start).length, 2, name);
    const from = src.slice(src.indexOf(start));
    const body = from.slice(0, from.indexOf('\n}\n'));
    assert.equal([...body.matchAll(/&& shp2ReadbackFresh\(shp2, nowMs\) \? shp2\.projection : null;/g)].length, 1, `${name}: its one reading is a readback`);
    assert.equal([...body.matchAll(/shp2\.projection(?!\?\.kind)/g)].length, 1 + asFrozen, `${name}: and there is no other way to the panel's figures`);
  }
});

// ── v1.142.0 — the clock, and the shadow ─────────────────────────────────────
/**
 * F6: `setDeviceOnline` bumps `lastUpdated` on a bare /status flip that carries
 * no telemetry and never touches the projection — the same defect v0.97.0 fixed
 * for `setDeviceError` and documented directly below it. So the readback is now
 * keyed on `lastQuotaAtMs`, which only a real quota write advances.
 *
 * The exposure window is not one poll: the freeze scenario is precisely one
 * where no REST poll is coming, because refreshAll only fetches devices the
 * cloud list reports online. The gate would have stayed true for the full 300 s
 * and been renewed by every further flip.
 */
test('★ F6: a bare online-flip does NOT make a stale projection a readback', () => {
  // lastUpdated is recent (the flip bumped it) but no quota has ever landed.
  assert.equal(
    shp2ReadbackFresh({ online: true, lastQuotaAtMs: NOW - 10 * 60_000 } as never, NOW), false,
    'an old quota is old however recently the device flipped online',
  );
  assert.equal(
    shp2ReadbackFresh({ online: true } as never, NOW), false,
    'no quota write at all is never a readback',
  );
});

test('★ a payload the cloud is REPLAYING is not a reading, however recently it arrived', () => {
  // The 16-minute freeze: 200 OK every 60 s, lastQuotaAtMs always seconds old.
  assert.equal(
    shp2ReadbackFresh({ online: true, lastQuotaAtMs: NOW - 5_000, contentStaleSinceMs: NOW - 600_000 }, NOW),
    false,
  );
  assert.equal(
    shp2ReadbackFresh({ online: true, lastQuotaAtMs: NOW - 5_000, contentStaleSinceMs: null }, NOW),
    true, 'a moving payload is unaffected',
  );
});
