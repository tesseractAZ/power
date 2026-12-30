/**
 * v1.228.1 — a reserve write the EcoFlow cloud accepted and the panel never read back is told as that on EVERY leg: on the card, in the morning summary,
 * in a daytime charge's summary. Until then only a night with an outage line said so; any other read "Reserve raised to 50%" and "completed" to its end
 * (the write of 2026-08-16, which the cloud accepted three times and the panel never took).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nightChargeMorningAccount } from '../src/notify.js';
import { middayChargeAccount } from '../src/chargeText.js';
import { middaySummaryFromLeg } from '../src/chargeAnnounce.js';
import { writeUnreadStatus } from '../src/chargeCycle.js';
import { actuationBannerState } from '../../web/src/cards/nightChargeText.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(resolve(HERE, '../src/index.ts'), 'utf8');
const phx = (h: number, mi = 0): number => Date.UTC(2027, 0, 5, h + 7, mi);
const RAISED = /raised|held at/;

type Night = Parameters<typeof nightChargeMorningAccount>[0];
const night = (o: Partial<Night> = {}): ReturnType<typeof nightChargeMorningAccount> => nightChargeMorningAccount({
  day: '2027-01-04', targetPct: 50, restorePct: 16, expectedKwh: 12.4, forceCharge: { kind: 'none', expectedLeg: false }, ended: 'window', restore: 'readBack',
  writeUnread: true, ...o,
} as Night);

test('★★★ a night with no outage line whose write never read back: said in the body, the title and the card, never "raised", "held" or "completed"', () => {
  const a = night();
  assert.equal(a.message.title, 'Night-charge: reserve write never read back — reserve restored to 16%');
  assert.ok(a.message.body.startsWith('Supervised night charge for 2027-01-04 closed without its reserve write read back: the reserve write to 50% never read back; the reserve is restored to 16%. '), a.message.body);
  assert.doesNotMatch(a.message.body, RAISED);
  assert.doesNotMatch(a.message.body, /completed|expected/);
  assert.equal(a.closeFlag, 'reserve write never read back', 'the card reads it in place of "Completed"');
  // A floor with no charge expected, and a restore only sent so far.
  const held = night({ expectedKwh: 0, restore: 'acknowledged' });
  assert.equal(held.message.title, 'Night-charge: reserve write never read back — reserve restore to 16% sent');
  assert.doesNotMatch(held.message.body, RAISED);
});

test('★★★ a worse finish keeps its own name, a line night is judged by its line, a cancel is nobody\'s failure, and a write that read back changes nothing', () => {
  const cost = { announcedLevelPct: 50, poolPct: 24, readLate: false, announcedWindowBound: false, offReason: null, offAtMs: null, onReissues: 0 };
  const low = night({ cost } as Partial<Night>);
  assert.equal(low.closeFlag, 'fell short (24% at the close, ~50% announced)');
  assert.ok(low.message.body.includes('the reserve write to 50% never read back'), low.message.body);
  assert.equal(night({ linePct: 40, closePoolPct: 55 }).closeFlag, null, 'it closed over its outage line');
  const cancelled = night({ ended: 'cancelled' });
  assert.equal(cancelled.closeFlag, null);
  assert.ok(cancelled.message.body.includes('was cancelled after the write: the reserve write to 50% never read back; the reserve is restored to 16%'), cancelled.message.body);
  const read = night({ writeUnread: false });
  assert.deepEqual([read.closeFlag, read.message.title], [null, 'Night-charge: reserve restored to 16%']);
  assert.ok(read.message.body.includes('completed: reserve raised to 50%'), read.message.body);
});

type Leg = Parameters<typeof middaySummaryFromLeg>[0];
type Said = Parameters<typeof middaySummaryFromLeg>[1];
const LEG: Leg = { windowStartMs: phx(10), windowEndMs: phx(15), targetPct: 50, forceChargeOffAtMs: null, forceChargeOffReason: null, applyVerifiedAtMs: null };
const day = (o: Partial<Said> = {}, leg: Partial<Leg> = {}): ReturnType<typeof middayChargeAccount> => middayChargeAccount(middaySummaryFromLeg({ ...LEG, ...leg }, {
  restorePct: 16, restoredAtMs: phx(15), expectedKwh: 20, forceCharge: { kind: 'none', expectedLeg: false }, onPeak: { startMs: phx(16), endMs: phx(19) }, ended: 'window',
  close: { poolPct: 71, readLate: false, announcedPct: null, windowBound: false, low: false }, ...o,
}));

test('★★★ a daytime charge whose write never read back: its summary and the card\'s words, at the close, after a cancel and after a lost grid', () => {
  const a = day();
  assert.equal(a.closeFlag, 'reserve write never read back');
  assert.ok(a.message.title.includes(': reserve write never read back — reserve restored to 16%'), a.message.title);
  assert.ok(a.message.body.includes('closed without its reserve write read back: the reserve write to 50% never read back'), a.message.body);
  for (const ended of ['window', 'cancelled', 'gridLoss'] as const) for (const restore of ['readBack', 'acknowledged'] as const) {
    const body = day({ ended, restore }).message.body;
    assert.ok(body.includes('the reserve write to 50% never read back; the '), body);
    assert.doesNotMatch(body, /kWh/, 'no figure beside a write that never took');
    assert.doesNotMatch(body, RAISED, body);
  }
  // With Charge Now still on, the two statements stay apart.
  const on = day({ ended: 'cancelled' }, { forceChargeOnAtMs: phx(11), forceChargeOffAtMs: phx(12), forceChargeOffVerifiedAtMs: null }).message.body;
  assert.ok(on.includes('never read back; the reserve is restored to 16%. Charge Now was ordered off at'), on);
});

test('★★★ a daytime charge that read back, or whose caller does not say, keeps its words', () => {
  for (const v of [phx(10, 1), undefined]) {
    const a = day({}, { applyVerifiedAtMs: v });
    assert.equal(a.closeFlag, null);
    assert.ok(a.message.body.includes('completed: reserve held at 50%'), a.message.body);
    assert.ok(day({ ended: 'cancelled' }, { applyVerifiedAtMs: v }).message.body.includes('the reserve, held at 50%, is restored to 16% and nothing more is charged'));
  }
});

test('★★★ the card: "raised" only once the panel read it back, by night and by day', () => {
  const rec = { targetPct: 50, priorReservePct: 16, appliedAtMs: phx(10), applyVerifiedAtMs: null as number | null, revertedAtMs: null, cancelled: false, cancelDeadlineMs: phx(10) };
  const text = (o: object, daytimeWhen?: string): string => {
    const a = { ...rec, ...o };
    return actuationBannerState({ ...a, ...writeUnreadStatus(a as never), ...(daytimeWhen != null ? { daytimeWhen } : {}) } as never, '10:00', 16).text;
  };
  assert.equal(text({}), 'Reserve write to 50% has not read back (was 16%); auto-restores after the window closes.');
  assert.equal(text({ applyVerifiedAtMs: phx(10, 1) }), 'Reserve raised to 50% (was 16%); auto-restores after the window closes.');
  assert.equal(text({}, 'Today 10am–3pm'), 'Today 10am–3pm charge: the reserve write to 50% has not read back (was 16%); auto-restores after the window closes.');
  assert.equal(text({ applyVerifiedAtMs: phx(10, 1) }, 'Today 10am–3pm'), 'Today 10am–3pm charge: reserve raised to 50% (was 16%); auto-restores after the window closes.');
  assert.deepEqual(writeUnreadStatus({ appliedAtMs: null, applyVerifiedAtMs: null }), {}, 'nothing was written');
  // The other end of the night: "restored" is the panel's word too.
  assert.equal(text({ revertedAtMs: phx(15), revertVerifiedAtMs: null }), 'Completed — reserve restore to 16% sent.');
  assert.equal(text({ revertedAtMs: phx(15), revertVerifiedAtMs: phx(15, 1) }), 'Completed — reserve restored to 16%.');
});

test('★★★ the wiring: both summaries and the status route read the record itself, on every leg', () => {
  const at = INDEX.indexOf('function sendRestoreSummary('), fn = INDEX.slice(at, INDEX.indexOf('\n}\n', at));
  assert.ok(fn.includes('middayChargeAccount(middaySummaryFromLeg(state, {'), 'the record, with its applyVerifiedAtMs');
  assert.ok(fn.includes('      writeUnread: state.applyVerifiedAtMs == null,\n'));
  assert.equal(INDEX.split('      ...writeUnreadStatus(nightActuationMem),\n').length, 2);
});
