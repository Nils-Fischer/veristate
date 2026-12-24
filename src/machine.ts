// The DSL. Types do the work here; `machine()` itself only stores the definition.

import type { DataOf, Fields, Value, ValueOf } from "./fields.ts";
import { type StartOptions, start } from "./start.ts";
import { type Definition, type Exit, exitTo } from "./step.ts";

type Show<T> = { [K in keyof T]: T[K] } & {};

/** Fields of target `T` that `F` does not already have with a fitting type. */
type Missing<F, T> = {
  [
    K in keyof T as K extends keyof F ? (ValueOf<F[K]> extends ValueOf<T[K]> ? never : K) : K
  ]: ValueOf<T[K]>;
};

/** Handlers can go to any state. Data that both states have carries over. */
export type To<S, F> = {
  readonly [T in keyof S]: {} extends Missing<F, S[T]>
    ? (data?: Partial<DataOf<S[T]>>) => Exit
    : (data: Show<Missing<F, S[T]> & Partial<DataOf<S[T]>>>) => Exit;
};

/** States that need no new data. */
type Direct<S, F> = { [T in keyof S]: {} extends Missing<F, S[T]> ? T : never }[keyof S];

type Handler<S, F, E> =
  | Direct<S, F>
  | ((data: DataOf<F>, event: DataOf<E>, to: To<S, F>) => Exit | void);

type OnSuccess<S, F, R> =
  | Direct<S, F>
  | ((data: DataOf<F>, result: DataOf<R>, to: To<S, F>) => Exit);

type OnError<S, F> = Direct<S, F> | ((data: DataOf<F>, to: To<S, F>) => Exit);

export interface RunTools {
  /** Aborted if `call` fails, exceeds `timeout`, or the state is left before `call` ends. */
  readonly signal: AbortSignal;
  /**
   * Registers cleanup for work that `call` has done. It runs, last one first, if the result
   * does not count: `call` failed, timed out, or the state was left. Cleanup that is registered
   * after that runs too, in the order it comes, but `onError` does not wait for it.
   */
  readonly undo: (cleanup: () => Promise<void> | void) => void;
}

/** A state name with its data. Checking `state` tells TypeScript which data exists. */
export type SnapshotOf<S> = {
  [K in keyof S]: Show<{ readonly state: K } & Readonly<DataOf<S[K]>>>;
}[keyof S];

type FieldsAt<S, K> = K extends keyof S ? S[K] : never;

/** The declared result. Without `result`, `onSuccess` gets an empty object. */
type ResultAt<R, K extends keyof R> = R[K] extends Fields ? R[K] : {};

/** Without `result`, nobody reads what `call` returns, so it can be anything. */
type AnyUnlessDeclared<T> = T extends Fields ? never : unknown;

export interface MachineConfig<S, E, R> {
  /** What the outside can send, with its payload. */
  events: E;
  /** A state with neither `on` nor `run` is final. */
  states: {
    [K in keyof S]: {
      data: S[K];
      /** What to do with each event. Change `data` directly. Return `to.x()` to move. */
      on?: { [Q in keyof E]?: Handler<S, S[K], E[Q]> };
      run?: {
        /**
         * Where to go if `call` throws, times out, or returns something that does not fit
         * `result`, or if `onSuccess` throws. The checker runs this, so it must be synchronous and pure. Going to the same
         * state runs `call` again.
         */
        onError: OnError<S, S[K]>;
        /** Milliseconds, for `call` and for each cleanup. At most 2,147,483,647 (24 days). */
        timeout?: number;
        call: unknown;
        onSuccess: unknown;
      };
    };
  } & {
    [K in keyof R]: {
      /** Async work. Starts when the state is entered. */
      run?: {
        /**
         * The fields of the result that `onSuccess` uses. The runtime checks them, and the checker
         * tries their values. Leave it out if `onSuccess` needs no result.
         */
        result?: R[K];
        /** Outside code. The checker never runs it. */
        call: (
          data: Readonly<DataOf<FieldsAt<S, K>>>,
          tools: RunTools,
        ) => Promise<Readonly<DataOf<NoInfer<ResultAt<R, K>>>> | AnyUnlessDeclared<NoInfer<R[K]>>>;
        /** Where to go with the result. Works like an event handler, but must return `to.x()`. */
        onSuccess: OnSuccess<S, FieldsAt<S, K>, NoInfer<ResultAt<R, K>>>;
      };
    };
  };
  initial: { [K in keyof S]: Show<{ state: K } & DataOf<S[K]>> }[keyof S];
  /** Rules that must be true in every reachable state. */
  always?: Record<string, (snapshot: SnapshotOf<S>) => boolean>;
  /** `[from, [...goals]]`: each time the machine is in `from`, it must later reach a goal. */
  leadsTo?: Record<string, readonly [NoInfer<keyof S>, readonly NoInfer<keyof S>[]]>;
}

/** One entry per event, so a union of event names cannot hide a missing payload. */
type SendArgs<E> = {
  [K in keyof E]: {} extends E[K] ? [type: K] : [type: K, payload: DataOf<E[K]>];
}[keyof E];

export interface Running<S, E> {
  readonly current: SnapshotOf<S>;
  /**
   * Throws if the event or the handler is wrong. An event that a listener sends waits for its
   * turn, so errors of its handler go to `onFailure`.
   */
  send(...event: SendArgs<E>): void;
  /** Calls `listener` after each change. Returns a function that stops it. */
  subscribe(listener: (snapshot: SnapshotOf<S>) => Promise<void> | void): () => void;
  /** Aborts the running `call`, runs its `undo`, and ignores later events. Enters no state. */
  stop(): void;
}

export interface Machine<S = Record<string, Fields>, E = Record<string, Fields>> {
  readonly definition: Definition;
  start(options?: StartOptions): Running<S, E>;
}

/** Above this, setTimeout fires at once. */
const MAX_TIMEOUT = 2 ** 31 - 1;

export function machine<
  const S extends Record<string, Fields>,
  const E extends Record<string, Fields>,
  const R extends Record<string, unknown>,
>(config: MachineConfig<S, E, R>): Machine<S, E> {
  onlyPlainKeys("events", config.events);
  onlyPlainKeys("states", config.states);
  onlyPlainKeys("always", config.always);
  onlyPlainKeys("leadsTo", config.leadsTo);

  for (const [name, fields] of Object.entries(config.events)) onlyPlainKeys(name, fields);

  for (const [name, node] of Object.entries(config.states)) {
    onlyPlainKeys(`${name}.data`, node.data);
    onlyPlainKeys(`${name}.on`, node.on);
    onlyPlainKeys(`${name}.run.result`, node.run?.result);

    const timeout = node.run?.timeout;

    if (timeout !== undefined && !(timeout > 0 && timeout <= MAX_TIMEOUT)) {
      throw new RangeError(`${name}.run.timeout: ${timeout} is not from 1 to ${MAX_TIMEOUT} ms`);
    }

    if (Object.hasOwn(node.data, "state")) {
      throw new Error(`State "${name}": a field cannot be named "state"`);
    }
  }

  const made: Definition["made"] = [];

  const to: Definition["to"] = Object.fromEntries(
    Object.keys(config.states).map((name) => [
      name,
      (data?: Readonly<Record<string, Value>>) => (made[0] = exitTo(name, data)),
    ]),
  );

  // The types above are for users. Inside, state names and data types are erased with `any`:
  // the snapshots are built from this same definition, so they have the types of S.
  const erased: any = config;
  const definition: Definition = { ...erased, to, made };

  return {
    definition,
    start(options) {
      const running: any = start(definition, options);

      return running;
    },
  };
}

/**
 * The checker lists keys, but the runtime looks them up. Both must see the same ones. So names that
 * every object has, such as "constructor", are not allowed.
 */
function onlyPlainKeys<T>(where: string, config: T) {
  const value = Object(config);
  const listed = new Set<string | symbol>(Object.keys(value));

  const hidden = Reflect.ownKeys(value).find((key) => !listed.has(key) || key in Object.prototype);

  // `{ __proto__: x }` sets the prototype instead of a key.
  const parent = Object.getPrototypeOf(value);

  if (parent !== null && Object.getPrototypeOf(parent) !== null) {
    throw new TypeError(`${where}: must be a plain object, without "__proto__"`);
  }

  if (hidden !== undefined) {
    throw new TypeError(`${where}: "${String(hidden)}" is not allowed as a name`);
  }
}
