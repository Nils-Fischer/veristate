import type { EffectDef, ValuesOf, VeriMachine } from "./dsl.ts";
import { initialSnapshot, resolve, send } from "./interpreter.ts";
import type { PendingEffect, Snapshot, StepResult } from "./interpreter.ts";
import type { Value } from "./ir.ts";

type EffectImpls<Eff> = {
  [K in keyof Eff]: Eff[K] extends EffectDef<infer P, infer R>
    ? (args: ValuesOf<P>) => Promise<R>
    : never;
};

export interface ActorOptions<Eff> {
  effects: EffectImpls<Eff>;
  /** Called when an effect throws. The effect then stays pending. Default: console.error. */
  onEffectError?: (error: unknown, effect: PendingEffect) => void;
}

export type EventOf<E> = {
  [K in keyof E & string]: { type: K } & ValuesOf<E[K]>;
}[keyof E & string];

export interface ActorSnapshot<S extends string, C, Eff> {
  value: S;
  context: ValuesOf<C>;
  pending: { name: keyof Eff & string; args: Record<string, Value> }[];
  status: "active" | "done";
}

export interface Actor<S extends string, C, E, Eff> {
  getSnapshot(): ActorSnapshot<S, C, Eff>;
  /** Handle an event now. Ignored if no transition is enabled. */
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
  const listeners = new Set<(s: ActorSnapshot<S, C, Eff>) => void>();
  const impls = (options?.effects ?? {}) as Record<
    string,
    (args: Record<string, Value>) => unknown
  >;
  const onError = options?.onEffectError ?? ((error) => console.error(error));

  const view = (): ActorSnapshot<S, C, Eff> => ({
    value: snap.value as S,
    context: snap.context as ValuesOf<C>,
    pending: snap.pending as ActorSnapshot<S, C, Eff>["pending"],
    status: m.states[snap.value]!.final ? "done" : "active",
  });

  function commit(result: StepResult): void {
    snap = result.snapshot;
    const current = view();
    for (const listener of listeners) listener(current);
    for (const call of result.effects) start(call);
  }

  function start(call: PendingEffect): void {
    Promise.resolve()
      .then(() => impls[call.name]!(call.args))
      .then((outcome) => {
        // Equal calls are interchangeable, so resolve the first match.
        const index = snap.pending.findIndex((p) => sameCall(p, call));
        if (index >= 0) commit(resolve(m, snap, index, outcome as string));
      })
      .catch((error: unknown) => onError(error, call));
  }

  return {
    getSnapshot: view,
    send(event) {
      const { type, ...payload } = event as { type: string } & Record<string, Value>;
      const result = send(m, snap, type, payload);
      if (result) commit(result);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function sameCall(a: PendingEffect, b: PendingEffect): boolean {
  return a.name === b.name && Object.entries(a.args).every(([k, v]) => b.args[k] === v);
}
