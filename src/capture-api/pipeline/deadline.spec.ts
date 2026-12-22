import { withDeadline } from './deadline';

/** A manual scheduler and clock: no real time passes in these tests. */
function manual() {
  let now = 0;
  const timers: { at: number; cb: () => void; live: boolean }[] = [];
  return {
    runtime: {
      monotonicClock: () => now,
      scheduler: {
        schedule(cb: () => void, ms: number) {
          const timer = { at: now + ms, cb, live: true };
          timers.push(timer);
          return () => {
            timer.live = false;
          };
        },
      },
    },
    advance(ms: number) {
      now += ms;
      for (const t of timers) if (t.live && t.at <= now) { t.live = false; t.cb(); }
    },
    jump(ms: number) {
      now += ms; // time passes without any timer running
    },
    liveTimers: () => timers.filter((t) => t.live).length,
  };
}

describe('withDeadline', () => {
  it('returns the value and clears its timer when the operation settles in time', async () => {
    const m = manual();
    const result = await withDeadline(() => Promise.resolve(7), 100, m.runtime);
    expect(result).toEqual({ timedOut: false, value: 7 });
    expect(m.liveTimers()).toBe(0);
  });

  it('times out an operation that never settles, aborting its signal', async () => {
    const m = manual();
    let signal: AbortSignal | undefined;
    const running = withDeadline((s) => { signal = s; return new Promise<number>(() => undefined); }, 100, m.runtime);
    m.advance(100);
    await expect(running).resolves.toEqual({ timedOut: true });
    expect(signal?.aborted).toBe(true);
    expect(m.liveTimers()).toBe(0);
  });

  it('treats a result that settles after the deadline, before the timer ran, as too late', async () => {
    const m = manual();
    const running = withDeadline(async () => { m.jump(150); return 1; }, 100, m.runtime);
    await expect(running).resolves.toEqual({ timedOut: true });
  });

  it('ignores a late failure of the abandoned operation (no unhandled rejection)', async () => {
    const m = manual();
    let fail: (e: Error) => void = () => undefined;
    const running = withDeadline(() => new Promise<number>((_, reject) => { fail = reject; }), 100, m.runtime);
    m.advance(100);
    await running;
    fail(new Error('late'));
    await new Promise((r) => setImmediate(r));
  });

  it('propagates a synchronous failure and clears the timer', async () => {
    const m = manual();
    await expect(withDeadline(() => { throw new Error('boom'); }, 100, m.runtime)).rejects.toThrow('boom');
    expect(m.liveTimers()).toBe(0);
  });

  it('propagates a rejection that happens within the deadline', async () => {
    const m = manual();
    await expect(withDeadline(() => Promise.reject(new Error('nope')), 100, m.runtime)).rejects.toThrow('nope');
    expect(m.liveTimers()).toBe(0);
  });
});
