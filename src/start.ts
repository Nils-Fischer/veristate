// Runs a machine: a queue of steps, the listeners, and the async `call` of each state.

import type { Data } from "./fields.ts";
import {
  type Deadline,
  type Definition,
  type Reason,
  type RunNode,
  type Snapshot,
  type View,
  deadlinesIn,
  expire,
  fail,
  initial,
  nodeOf,
  readEvent,
  readResult,
  scopeOf,
  send,
  succeed,
  toError,
  visible,
} from "./step.ts";

export interface StartOptions {
  /**
   * Gets each error of a `call`, a cleanup or a listener, and the state it belongs to.
   * Default: console.error.
   */
  onFailure?: (error: Error, state: string) => Promise<void> | void;
}

type Cleanup = () => Promise<void> | void;

interface Clock {
  readonly timer: ReturnType<typeof setTimeout>;
  /** Infinity after the time was over: it starts again when the machine leaves the states. */
  end: number;
  readonly deadline: Deadline;
}

type Listener = (view: View) => Promise<void> | void;

export function start(def: Definition, options?: StartOptions) {
  const running = prepare(def, options);
  running.begin();

  return running;
}

/** A machine that takes events, but does no work until `begin`: no `call` and no clock runs. */
export function prepare(def: Definition, options: StartOptions = {}) {
  const listeners = new Set<Listener>();
  const queue: (() => Snapshot | undefined)[] = [];
  let draining = false;
  let begun = false;
  /** What `onError` gets if `pause` cuts the `call` off. Nothing before the `call` starts. */
  let unsettled: Reason | undefined;
  let stopped = false;
  let snap = initial(def);
  let leave: (() => void) | undefined;
  const clocks = new Map<string, Clock>();

  const report = (error: Error, state = snap.view.state) => {
    if (!options.onFailure) return console.error(error);

    const { onFailure } = options;

    observe(
      () => onFailure(error, state),
      (broken) => console.error(error, broken),
    );
  };

  /** Steps run one at a time, so a listener that sends does not reorder what others see. */
  const enqueue = (step: () => Snapshot | undefined) => {
    queue.push(step);

    if (draining) return;

    draining = true;

    for (let next = takeStep(); next; next = takeStep()) {
      try {
        const result = stopped ? undefined : next();

        // The step itself can call stop().
        if (result && !stopped) commit(result);
      } catch (error) {
        report(toError(error));
      }
    }

    draining = false;
  };

  /**
   * A deadline that is over comes first. Its timer can be late: code that never waits, such as a
   * `call` that fails at once and is tried again, holds up all timers.
   */
  const takeStep = () => {
    const [first] = [...clocks].sort(([, a], [, b]) => a.end - b.end);

    if (!first || performance.now() < first[1].end) return queue.shift();

    return () => timeUp(...first);
  };

  const timeUp = (name: string, clock: Clock) => {
    if (clocks.get(name) !== clock || clock.end === Infinity) return undefined;

    clock.end = Infinity;

    return expire(def, snap, name, clock.deadline);
  };

  const commit = (next: Snapshot) => {
    snap = next;

    if (next.entered) {
      unsettled = undefined;

      if (begun) launch();
    }

    // A copy: a listener can subscribe or unsubscribe during the loop.
    for (const listener of new Set(listeners)) {
      if (listeners.has(listener)) {
        observe(
          () => listener(next.view),
          (error) => report(error, next.view.state),
        );
      }
    }
  };

  /** A clock runs on while the machine moves between the states of its deadline. */
  const setClocks = () => {
    const deadlines = new Map(deadlinesIn(def, snap.view.state));

    for (const [name, clock] of clocks) {
      if (deadlines.has(name)) continue;

      clearTimeout(clock.timer);
      clocks.delete(name);
    }

    for (const [name, deadline] of deadlines) {
      if (!clocks.has(name)) clocks.set(name, startClock(name, deadline));
    }
  };

  const startClock = (name: string, deadline: Deadline) => {
    const clock: Clock = {
      timer: setTimeout(() => enqueue(() => timeUp(name, clock)), deadline.ms),
      end: performance.now() + deadline.ms,
      deadline,
    };

    return clock;
  };

  const launch = () => {
    // First, because an abort listener can take time, and the machine is in the new state already.
    setClocks();

    const leaveOld = leave;
    leave = undefined;
    leaveOld?.();

    // An abort listener can stop or pause the machine, and also begin it again.
    if (stopped || !begun || leave) return;

    const { run } = nodeOf(def, snap.view.state);

    if (run) leave = execute(run, snap.view);
  };

  /** Starts `call`. Returns the function to use when the state is left. */
  const execute = (run: RunNode, view: View) => {
    const abort = new AbortController();
    const cleanups: Cleanup[] = [];
    let phase: "active" | "failed" | "succeeded" | "left" = "active";

    const cleanUp = async (cleanup: Cleanup) => {
      try {
        await limit(cleanup, run.timeout, `${view.state}: cleanup`);
      } catch (error) {
        report(toError(error), view.state);
      }
    };

    // One after the other. A cleanup that comes later gets its own turn, so it cannot hold up
    // the recovery that waits for this one.
    let unwinding = Promise.resolve();

    const unwind = () => {
      const batch = cleanups.splice(0).reverse();

      unwinding = unwinding.then(async () => {
        for (const cleanup of batch) await cleanUp(cleanup);
      });

      return unwinding;
    };

    const undo = (cleanup: Cleanup) => {
      if (phase === "succeeded") return;

      cleanups.push(cleanup);

      // `call` can still be busy after it lost its say. Then the work must be undone at once.
      if (phase !== "active") void unwind();
    };

    const isLeft = () => phase === "left";

    const recover = async (error: Error, reason: Reason) => {
      if (isLeft()) return;

      phase = "failed";
      unsettled = reason;

      // First, so that cleanup from `onFailure` or an abort listener runs after these.
      const cleaned = unwind();
      report(error, view.state);
      abort.abort();
      await cleaned;

      if (isLeft()) return;

      enqueue(() => (isLeft() ? undefined : fail(def, snap, reason)));
    };

    const work = async () => {
      // An event in the same tick can still leave the state before `call` starts.
      await Promise.resolve();

      // A deadline can be over by now. Its step must come first, or `call` starts for nothing.
      enqueue(() => undefined);

      if (isLeft()) return;

      let result: Data;
      let late = false;
      unsettled = "error";

      try {
        const raw = await limit(
          () =>
            run.call(visible(scopeOf(def, nodeOf(def, view.state)), view), {
              signal: abort.signal,
              undo,
            }),
          run.timeout,
          `${view.state}: call`,
          { signal: abort.signal, onLate: () => (late = true) },
        );

        if (isLeft()) return;

        result = readResult(def, view.state, raw);
      } catch (error) {
        return recover(toError(error), late ? "timeout" : "error");
      }

      let broken: Error | undefined;

      enqueue(() => {
        if (isLeft()) return undefined;

        try {
          const next = succeed(def, snap, result);
          phase = "succeeded";

          return next;
        } catch (error) {
          // A bug in `onSuccess`. The work did not count, so undo it and recover.
          broken = toError(error);

          return undefined;
        }
      });

      if (broken) await recover(broken, "error");
    };

    void work();

    return () => {
      if (phase === "succeeded") return;

      phase = "left";
      void unwind();
      abort.abort();
    };
  };

  const halt = () => {
    for (const { timer } of clocks.values()) clearTimeout(timer);

    clocks.clear();

    const leaveOld = leave;
    leave = undefined;
    leaveOld?.();
  };

  return {
    begin() {
      if (begun || stopped) return;

      begun = true;

      // `pause` cut the `call` off, so nobody knows what it did. That is what `onError` is for.
      if (!unsettled) return launch();

      // A step that waits in the queue can still leave the state first.
      enqueue(() => (begun && unsettled ? fail(def, snap, unsettled) : undefined));
    },
    /** Aborts the running `call` and stops the clocks. Keeps the state and the listeners. */
    pause() {
      begun = false;
      halt();
    },
    get current() {
      return snap.view;
    },
    send(type: string, payload: Readonly<Data> = {}) {
      if (stopped) return;

      // Not `??` later: another machine can be active when the step runs, and it checks again.
      const event = readEvent(def, snap.view.state, type, payload) ?? payload;
      let returned = false;
      let failed: Error | undefined;

      enqueue(() => {
        try {
          return send(def, snap, type, event);
        } catch (error) {
          // Sent by a listener: this runs after `send` returned, so nobody can catch it.
          if (returned) throw error;

          failed = toError(error);

          return undefined;
        }
      });
      returned = true;

      if (failed) throw failed;
    },
    subscribe(listener: Listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    stop() {
      stopped = true;
      halt();
      listeners.clear();
    },
  };
}

/** Runs a callback that only observes. Its errors must not stop the machine. */
function observe(callback: () => Promise<void> | void, onError: (error: Error) => void) {
  const failed = <E>(error: E) => onError(toError(error));

  try {
    const result = callback();

    if (result) Promise.resolve(result).catch(failed);
  } catch (error) {
    failed(error);
  }
}

/** `signal` stops the clock, so that a call nobody waits for does not keep the process alive. */
async function limit<T>(
  work: () => Promise<T> | T,
  ms: number | undefined,
  what: string,
  { signal, onLate }: { signal?: AbortSignal; onLate?: () => void } = {},
): Promise<T> {
  if (ms === undefined) return work();

  const end = performance.now() + ms;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tooLate = (cause?: Error) => {
    onLate?.();

    return new Error(`${what} took longer than ${ms} ms`, { cause });
  };

  // Code that never waits holds up the timer, so look at the time when the work ends.
  const inTime = async () => {
    let result: T;

    try {
      result = await work();
    } catch (error) {
      throw performance.now() > end ? tooLate(toError(error)) : error;
    }

    if (performance.now() > end) throw tooLate();

    return result;
  };

  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(tooLate()), ms);
    signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });

  try {
    return await Promise.race([inTime(), late]);
  } finally {
    clearTimeout(timer);
  }
}
