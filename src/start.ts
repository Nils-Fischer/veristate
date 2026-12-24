// Runs a machine: a queue of steps, the listeners, and the async `call` of each state.

import {
  type Data,
  type Definition,
  type RunNode,
  type Snapshot,
  type View,
  copy,
  fail,
  initial,
  nodeOf,
  readEvent,
  readResult,
  send,
  succeed,
  toError,
} from "./step.ts";

export interface StartOptions {
  /**
   * Gets each error of a `call`, a cleanup or a listener, and the state it belongs to.
   * Default: console.error.
   */
  onFailure?: (error: Error, state: string) => Promise<void> | void;
}

type Cleanup = () => Promise<void> | void;

type Listener = (view: View) => Promise<void> | void;

export function start(def: Definition, options: StartOptions = {}) {
  const listeners = new Set<Listener>();
  const queue: (() => Snapshot | undefined)[] = [];
  let draining = false;
  let stopped = false;
  let snap = initial(def);
  let leave: (() => void) | undefined;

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

    for (let next = queue.shift(); next; next = queue.shift()) {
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

  const commit = (next: Snapshot) => {
    snap = next;

    if (next.entered) launch();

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

  const launch = () => {
    const leaveOld = leave;
    leave = undefined;
    leaveOld?.();

    // An abort listener can call stop().
    if (stopped) return;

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
        await limit(Promise.resolve(cleanup()), run.timeout, `${view.state}: cleanup`);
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

    const recover = async (error: Error) => {
      if (isLeft()) return;

      phase = "failed";
      report(error, view.state);

      // Before the abort, so that cleanup from an abort listener runs after these.
      const cleaned = unwind();
      abort.abort();
      await cleaned;

      if (isLeft()) return;

      enqueue(() => (isLeft() ? undefined : fail(def, snap)));
    };

    const work = async () => {
      // An event in the same tick can still leave the state before `call` starts.
      await Promise.resolve();

      if (isLeft()) return;

      let result: Data;

      try {
        const pending = run.call(copy(view), { signal: abort.signal, undo });
        const raw = await limit(pending, run.timeout, `${view.state}: call`, abort.signal);
        result = readResult(def, view.state, raw);
      } catch (error) {
        return recover(toError(error));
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

      if (broken) await recover(broken);
    };

    void work();

    return () => {
      if (phase === "succeeded") return;

      phase = "left";
      void unwind();
      abort.abort();
    };
  };

  launch();

  return {
    get current() {
      return snap.view;
    },
    send(type: string, payload: Readonly<Data> = {}) {
      if (stopped) return;

      const event = readEvent(def, type, payload);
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
      leave?.();
      leave = undefined;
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
  work: Promise<T>,
  ms: number | undefined,
  what: string,
  signal?: AbortSignal,
): Promise<T> {
  if (ms === undefined || signal?.aborted) return work;

  let timer: ReturnType<typeof setTimeout> | undefined;

  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
    signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });

  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
