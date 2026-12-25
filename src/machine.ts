// The DSL. Types do the work here; `machine()` itself only stores the definition.

import {
  type Data,
  type DataOf,
  type Field,
  type Fields,
  type Frozen,
  isNested,
  type ValueOf,
} from "./fields.ts";
import { type StartOptions, start } from "./start.ts";
import { type Definition, type Exit, exitTo, initial, type Reason } from "./step.ts";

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
    ? (data?: Partial<DataOf<S[T]>> & object) => Exit
    : (data: Show<Missing<F, S[T]> & Partial<DataOf<S[T]>>> & object) => Exit;
};

/** States that need no new data. */
type Direct<S, F> = { [T in keyof S]: {} extends Missing<F, S[T]> ? T : never }[keyof S];

type Handler<S, F, E> =
  | Direct<S, F>
  | ((data: DataOf<F>, event: DataOf<E>, to: To<S, F>) => Exit | void);

type OnSuccess<S, F, R> =
  | Direct<S, F>
  | ((data: DataOf<F>, result: DataOf<R>, to: To<S, F>) => Exit);

type OnError<S, F> = Direct<S, F> | ((data: DataOf<F>, reason: Reason, to: To<S, F>) => Exit);

/** The fields that all states of a group have. */
type Shared<S, G extends keyof S> = { [K in Extract<keyof S[G], string>]: S[G][K] };

type OnTimeout<S, G extends keyof S, F = Shared<S, G>> =
  | Direct<Omit<S, G>, F>
  | ((data: DataOf<F>, to: To<Omit<S, G>, F>) => Exit);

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
  [K in keyof S]: Show<{ readonly state: K } & Frozen<DataOf<S[K]>>>;
}[keyof S];

type FieldsAt<S, K> = K extends keyof S ? S[K] : never;

/** The declared result. Without `result`, `onSuccess` gets an empty object. */
type ResultAt<R, K extends keyof R> = R[K] extends Fields ? R[K] : {};

/** Rejects a wrong `result`, such as `{ ok: bool }` without the call. */
type OnlyFields<T> = T extends Fields ? unknown : Fields;

/** Without `result`, nobody reads what `call` returns, so it can be anything. */
type AnyUnlessDeclared<T> = T extends Fields ? never : unknown;

export interface MachineConfig<S, E, R, D> {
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
         * `result`, or if `onSuccess` throws. `reason` is "timeout" if `call` exceeded `timeout`,
         * else "error". Must be synchronous and pure. Going to the same state runs `call` again.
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
        result?: R[K] & OnlyFields<R[K]>;
        /** Outside code. The checker never runs it. */
        call: (
          data: Frozen<DataOf<FieldsAt<S, K>>>,
          tools: RunTools,
        ) => Promise<Frozen<DataOf<NoInfer<ResultAt<R, K>>>> | AnyUnlessDeclared<NoInfer<R[K]>>>;
        /** Where to go with the result. Works like an event handler, but must return `to.x()`. */
        onSuccess: OnSuccess<S, FieldsAt<S, K>, NoInfer<ResultAt<R, K>>>;
      };
    };
  };
  initial: { [K in keyof S]: Show<{ state: K } & DataOf<S[K]>> }[keyof S];
  /**
   * Time limits over one or more states. The clock starts when the machine enters one of
   * `states`, runs on while it moves between them, and stops when it leaves them.
   */
  deadlines?: {
    [N in keyof D]: {
      states: readonly (D[N] & keyof S)[];
      /** Milliseconds, at most 2,147,483,647 (24 days). */
      ms: number;
      /** Where to go when the time is over. Must leave `states`. Aborts a running `call`. */
      onTimeout: OnTimeout<S, NoInfer<D[N]> & keyof S>;
    };
  };
  /** Rules that must be true in every reachable state. */
  always?: Record<string, (snapshot: SnapshotOf<S>) => boolean>;
  /**
   * `[from, [...goals]]`: each time the machine is in `from`, it must later reach a goal.
   * `from` cannot be a goal.
   */
  leadsTo?: Record<string, readonly [NoInfer<keyof S>, readonly NoInfer<keyof S>[]]>;
}

/** All keys, also if `T` is one of several shapes. There, `keyof` gives only the shared ones. */
type KeysOf<T> = T extends unknown ? keyof T : never;

/** One entry per event, so a union of event names cannot hide a missing payload. */
type SendArgs<E> = {
  [K in keyof E]: [KeysOf<E[K]>] extends [never]
    ? [type: K]
    : [type: K, payload: DataOf<E[K]> & object];
}[keyof E];

export interface Running<S, E> {
  readonly current: SnapshotOf<S>;
  /**
   * Throws if the event or the handler is wrong. An event that a listener sends waits for its
   * turn, so errors of its handler go to `onFailure`.
   */
  // Not a method: TypeScript would accept a machine that lacks some of the events.
  readonly send: (...event: SendArgs<E>) => void;
  /** Calls `listener` after each change. Returns a function that stops it. */
  subscribe(listener: (snapshot: SnapshotOf<S>) => Promise<void> | void): () => void;
  /** Aborts the running `call`, runs its `undo`, and ignores later events. Enters no state. */
  stop(): void;
}

/** `Machine` alone is any machine, for example to check a list of them. */
export interface Machine<S = Record<string, Fields>, E = {}> {
  readonly definition: Definition;
  start(options?: StartOptions): Running<S, E>;
}

/** Above this, setTimeout fires at once. */
const MAX_TIMEOUT = 2 ** 31 - 1;

export function machine<
  const S extends Record<string, Fields>,
  const E extends Record<string, Fields>,
  const R extends Record<string, unknown>,
  const D extends Record<string, string>,
>(config: MachineConfig<S, E, R, D>): Machine<S, E> {
  onlyPlainKeys("events", config.events);
  onlyPlainKeys("states", config.states);
  onlyPlainKeys("deadlines", config.deadlines);
  onlyPlainKeys("always", config.always);
  onlyPlainKeys("leadsTo", config.leadsTo);

  for (const [name, fields] of Object.entries(config.events)) onlyPlainFields(name, fields);

  for (const [name, node] of Object.entries(config.states)) {
    onlyPlainFields(`${name}.data`, node.data);
    onlyPlainKeys(`${name}.on`, node.on);
    onlyPlainFields(`${name}.run.result`, node.run?.result ?? {});
    onlyTimes(`${name}.run.timeout`, node.run?.timeout);

    // JavaScript turns the key -1 into "-1", so a number, such as from an enum, never equals its name.
    if (String(Number(name)) === name)
      throw new Error(`State "${name}": a name cannot be a number`);

    if (Object.hasOwn(node.data, "state")) {
      throw new Error(`State "${name}": a field cannot be named "state"`);
    }
  }

  const made: Definition["made"] = [];

  const to: Definition["to"] = Object.fromEntries(
    Object.keys(config.states).map((name) => [
      name,
      (data?: Readonly<Data>) => {
        made[0] = name;

        return exitTo(name, data);
      },
    ]),
  );

  // The types above are for users. Inside, state names and data types are erased with `any`:
  // the snapshots are built from this same definition, so they have the types of S.
  const erased: any = config;
  const given: Definition = { ...erased, to, made };

  for (const [name, { ms, states }] of Object.entries(given.deadlines ?? {})) {
    onlyTimes(`deadlines.${name}.ms`, ms);
    onlyStates(`deadlines.${name}`, states, given.states);

    if (states.length === 0) throw new Error(`deadlines.${name}: has no states`);
  }

  for (const [rule, [from, goals]] of Object.entries(given.leadsTo ?? {})) {
    onlyStates(`leadsTo.${rule}`, [from, ...goals], given.states);

    if (goals.includes(from)) throw new Error(`leadsTo.${rule}: "${from}" cannot be its own goal`);
  }

  onlyStates("initial.state", [given.initial.state], given.states);

  // Read now, so that later changes to a nested object of the caller do not get in.
  const definition: Definition = { ...given, initial: initial(given).view };

  return {
    definition,
    start(options) {
      const running: any = start(definition, options);

      return running;
    },
  };
}

function onlyStates<T>(where: string, names: readonly string[], states: Record<string, T>) {
  for (const name of names) {
    if (!Object.keys(states).includes(name)) {
      throw new Error(`${where}: there is no state with the name ${JSON.stringify(name)}`);
    }
  }
}

function onlyTimes(where: string, ms: number | undefined) {
  if (ms !== undefined && !(ms > 0 && ms <= MAX_TIMEOUT)) {
    throw new RangeError(`${where}: ${ms} is not from 1 to ${MAX_TIMEOUT} ms`);
  }
}

function onlyPlainFields(where: string, field: Field) {
  if (!isNested(field)) {
    if (field.kind === "nullable") onlyPlainFields(where, field.of);

    return;
  }

  onlyPlainKeys(where, field);

  for (const [key, inner] of Object.entries(field)) onlyPlainFields(`${where}.${key}`, inner);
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
