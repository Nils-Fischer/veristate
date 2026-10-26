import type { EffectDef, ValuesOf, VeriMachine } from "./dsl.ts";
import { checkEvent, initialSnapshot, resolve, send } from "./interpreter.ts";
import type { PendingEffect, Snapshot, StepResult } from "./interpreter.ts";
import { own } from "./ir.ts";
import type { Value } from "./ir.ts";

type EffectImpls<Eff> = {
  [K in keyof Eff]: Eff[K] extends EffectDef<infer P, infer R>
    ? (args: ValuesOf<P>) => Promise<R>
    : never;
};

export interface ActorOptions<Eff> {
  effects: EffectImpls<Eff>;
  /**
   * Called when an effect rejects or returns an undeclared result. The effect then stays
   * pending. Errors of the step that handles a result are reported like uncaught errors.
   * Default: console.error.
   */
  onEffectError?: (error: Error, effect: PendingEffect) => void;
}

export type EventOf<E> = {
  [K in keyof E & string]: { type: K } & ValuesOf<E[K]>;
}[keyof E & string];

/** Deeply frozen. */
export interface ActorSnapshot<S extends string, C, Eff> {
  readonly value: S;
  readonly context: Readonly<ValuesOf<C>>;
  readonly pending: readonly {
    readonly name: keyof Eff & string;
    readonly args: Readonly<Record<string, Value>>;
  }[];
  readonly status: "active" | "done";
}

export interface Actor<S extends string, C, E, Eff> {
  getSnapshot(): ActorSnapshot<S, C, Eff>;
  /**
   * Handle an event. Ignored if no transition is enabled. Throws a TypeError at once for an
   * unknown event or a bad payload. A send from inside a listener is queued and runs after all
   * listeners have seen the current step, so they see steps in order; errors of that queued
   * step (such as a DomainError) are reported like uncaught errors.
   */
  send(event: EventOf<E>): void;
  subscribe(listener: (snapshot: ActorSnapshot<S, C, Eff>) => void): () => void;
}

export function createActor<S extends string, C, E, Eff>(
  machine: VeriMachine<S, C, E, Eff>,
  ...[options]: keyof Eff extends never
    ? [options?: ActorOptions<Eff>]
    : [options: ActorOptions<Eff>]
): Actor<S, C, E, Eff> {
  const m = machine.ir;
  let snap: Snapshot = initialSnapshot(m);
  let current: ActorSnapshot<S, C, Eff>;
  const mailbox: (() => void)[] = [];
  let processing = false;
  const listeners = new Set<(s: ActorSnapshot<S, C, Eff>) => void>();

  // SAFETY: EffectImpls<Eff> maps each effect name to an impl that takes its declared args and
  // resolves to one of its declared results. The IR uses the same names, args and results.
  const impls = (options?.effects ?? {}) as Record<
    string,
    (args: Record<string, Value>) => Promise<string>
  >;

  const onError = options?.onEffectError ?? ((error) => console.error(error));

  // SAFETY: the interpreter only produces snapshots of `m`, which setup() built and validated
  // from the same S, C and Eff. `snap` and its nested data are frozen.
  const view = (): ActorSnapshot<S, C, Eff> =>
    Object.freeze({
      value: snap.value as S,
      context: snap.context as Readonly<ValuesOf<C>>,
      pending: snap.pending as ActorSnapshot<S, C, Eff>["pending"],
      status: own(m.states, snap.value)?.final ? "done" : "active",
    });

  current = view();

  // Runs one step at a time. Errors of the caller's own step reach the caller; errors of
  // queued steps are reported like uncaught errors.
  function process(step: () => void): void {
    if (processing) {
      mailbox.push(step);

      return;
    }

    processing = true;

    try {
      step();
    } finally {
      for (let next = mailbox.shift(); next; next = mailbox.shift()) {
        try {
          next();
        } catch (error) {
          report(toError(error));
        }
      }

      processing = false;
    }
  }

  function commit(result: StepResult): void {
    snap = result.snapshot;

    const published = view();

    current = published;

    // Start effects first, so a failing listener cannot stop them.
    for (const call of result.effects) start(call);

    for (const listener of listeners) {
      try {
        listener(published);
      } catch (error) {
        report(toError(error));
      }
    }
  }

  function start(call: PendingEffect): void {
    Promise.resolve()
      .then(() => impls[call.name]!(call.args))
      .then(
        (outcome) => {
          if (!own(m.effects, call.name)?.results.includes(outcome)) {
            onError(
              new TypeError(
                `Effect "${call.name}" returned "${outcome}", which it does not declare`,
              ),
              call,
            );

            return;
          }

          // Equal calls are interchangeable, so resolve the first match.
          const index = snap.pending.findIndex((p) => sameCall(p, call));

          // A failing step (such as a DomainError) is not an effect error.
          if (index >= 0) process(() => commit(resolve(m, snap, index, outcome)));
        },
        (error) => onError(toError(error), call),
      )
      .catch((error) => report(toError(error)));
  }

  return {
    getSnapshot: () => current,
    send(event) {
      // SAFETY: EventOf<E> is a type tag plus the payload values of that event.
      const { type, ...payload } = event as { type: string } & Record<string, Value>;

      checkEvent(m, type, payload);

      process(() => {
        const result = send(m, snap, type, payload);

        if (result) commit(result);
      });
    },
    subscribe(listener) {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
  };
}

function sameCall(a: PendingEffect, b: PendingEffect): boolean {
  return a.name === b.name && Object.entries(a.args).every(([k, v]) => own(b.args, k) === v);
}

/** Report without breaking the current step or other listeners. */
function report(error: Error): void {
  setTimeout(() => {
    throw error;
  });
}

/** Never throws, even for values whose String() conversion throws. */
function toError<T>(error: T): Error {
  if (error instanceof Error) return error;

  try {
    return new Error(String(error));
  } catch {
    return new Error("A non-Error value was thrown");
  }
}
