/**
 * v1.221.0 — ONE CLOCK FOR A WHOLE PROCESS: Date, setTimeout and setInterval run on a time that is SET, never left flowing.
 *
 * `advance(ms)` runs every timer that falls due, in order, each at its own minute, and lets the real I/O and the promises it
 * started run to their end before the next. A retry, a gate and a poll therefore meet in the order they would in a house,
 * and a hundred minutes of it take about a second. With Date alone replaced, a retry's timer goes on in real time against
 * gates whose clock has jumped.
 *
 * Import it before anything of the product: a module that keeps a reference to a timer function takes it as it loads. For a
 * child process of its own (helpers/wholeHouse.ts): the test runner's process needs the real ones.
 */
type Fn = (...args: unknown[]) => void;
interface Timer { id: number; atMs: number; everyMs: number | null; fn: Fn; args: unknown[] }

const RealDate = globalThis.Date;
const realImmediate = globalThis.setImmediate;
const timers = new Map<number, Timer>();
let nowMs = RealDate.UTC(2026, 11, 24, 17, 0, 0);
let lastId = 0;

/** What setTimeout gives back: the product calls unref() on it, and hands it to clearTimeout. */
class Handle {
  constructor(readonly id: number) {}
  unref(): this { return this; }
  ref(): this { return this; }
  hasRef(): boolean { return true; }
  refresh(): this { const t = timers.get(this.id); if (t?.everyMs != null) t.atMs = nowMs + t.everyMs; return this; }
  close(): void { timers.delete(this.id); }
  [Symbol.toPrimitive](): number { return this.id; }
}
const add = (fn: Fn, ms: unknown, every: boolean, args: unknown[]): Handle => {
  const wait = Math.max(1, Number(ms) || 0);
  lastId += 1;
  timers.set(lastId, { id: lastId, atMs: nowMs + wait, everyMs: every ? wait : null, fn, args });
  return new Handle(lastId);
};
const clear = (h: unknown): void => { if (h != null) timers.delete(h instanceof Handle ? h.id : Number(h)); };
Object.assign(globalThis, {
  setTimeout: (fn: Fn, ms?: number, ...args: unknown[]) => add(fn, ms, false, args),
  setInterval: (fn: Fn, ms?: number, ...args: unknown[]) => add(fn, ms, true, args),
  clearTimeout: clear,
  clearInterval: clear,
  Date: class extends RealDate {
    constructor(...args: unknown[]) { if (args.length === 0) super(nowMs); else super(...(args as [number])); }
    static override now(): number { return nowMs; }
  },
});

export const nowIs = (): number => nowMs;
/** The clock is set (before a process's parts start: no timer runs on the way). */
export const setNow = (ms: number): void => { nowMs = ms; };

/** A file is being opened, read, written or closed. v1.229.3: closed, too (CloseReq, at the end of every readFile and writeFile). Without it the
 *  clock ran on while a slow disk closed one, by some seconds of the night, and an announcement ended in the next minute. */
export const filesBusy = (): boolean => process.getActiveResourcesInfo().some((x) => /^(FS|FileHandle|CloseReq)/.test(x));
/** Files being read or written, and every promise that waits on them, run to their end. The clock stands meanwhile. */
export async function drain(): Promise<void> {
  let quiet = 0;
  for (let i = 0; quiet < 4; i++) {
    if (i > 200_000) throw new Error('virtualTime: the process never came to rest');
    await new Promise<void>((done) => { realImmediate(done); });
    quiet = filesBusy() ? 0 : quiet + 1;
  }
}

/** The clock runs `ms` on, timer by timer. */
export async function advance(ms: number): Promise<void> {
  const end = nowMs + ms;
  await drain();
  for (;;) {
    let next: Timer | null = null;
    for (const t of timers.values()) {
      if (t.atMs <= end && (next == null || t.atMs < next.atMs || (t.atMs === next.atMs && t.id < next.id))) next = t;
    }
    if (next == null) break;
    nowMs = Math.max(nowMs, next.atMs);
    if (next.everyMs != null) next.atMs = nowMs + next.everyMs;
    else timers.delete(next.id);
    next.fn(...next.args);
    await drain();
  }
  nowMs = end;
}
