/**
 * v1.216.7 — the Strategy tab's charge-schedule words, pure (run by server/test/strategyScheduleText.test.ts; no
 * browser imports).
 *
 * The panel's time-of-use task acts on its windows only while the task is enabled AND its time-range gate is on.
 * The caption called the windows "Active" on the gate alone, so a disabled task read "Active windows: … task
 * currently disabled, so this window is not being acted on" (two windows, one "this window"), over a timeline drawn
 * at full emphasis.
 */

export interface ScheduleTask {
  isEnabled: boolean;
  rangeEnabled: boolean;
  windows: ReadonlyArray<{ startMinute: number; endMinute: number }>;
  slotMinutes: number;
}

/** The panel acts on the task's windows: the task enabled and its time-range gate on. */
export function scheduleActing(t: Pick<ScheduleTask, 'isEnabled' | 'rangeEnabled'>): boolean {
  return t.isEnabled && t.rangeEnabled;
}

/** "10:40a" — a minute of the day on a 12-hour clock. */
export function fmtClock(minute: number): string {
  const h = Math.floor(minute / 60) % 24;
  const m = minute % 60;
  const ampm = h < 12 ? 'a' : 'p';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')}${ampm}`;
}

/** The caption under the schedule's timeline: "Active" only for windows the panel acts on, "Configured" otherwise,
 *  with what stops them and the number agreeing with the count. */
export function scheduleCaption(t: ScheduleTask): string {
  const n = t.windows.length;
  if (n === 0) return 'No window set in the schedule bitmap.';
  const plural = n > 1;
  const list = t.windows.map((w) => `${fmtClock(w.startMinute)}–${fmtClock(w.endMinute)}`).join(', ');
  const head = `${scheduleActing(t) ? 'Active' : 'Configured'} window${plural ? 's' : ''}: ${list} · ${t.slotMinutes}-min resolution`;
  const off: string[] = [];
  if (!t.isEnabled) off.push('task disabled');
  if (!t.rangeEnabled) off.push('time-range gate disabled');
  if (off.length === 0) return head;
  return `${head} · ${off.join(' and ')}, so ${plural ? 'these windows are' : 'this window is'} not acted on.`;
}

/** The task's type in words. DISCHARGE is tested first: /charge/ also matches "DISCHARGE_TIME_TASK". */
export function taskLabel(type: string | null): string {
  if (!type) return '—';
  if (/discharge/i.test(type)) return 'Scheduled discharge';
  if (/charge/i.test(type)) return 'Scheduled charge';
  return type;
}
