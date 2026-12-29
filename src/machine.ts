// The DSL. Types do the work here; `machine()` itself only stores the definition.

import {
  type DataOf,
  type Field,
  type Fields,
  type Frozen,
  isNested,
  type ValueOf,
} from "./fields.ts";
import { compose, type Given } from "./compose.ts";
import { type StartOptions, start } from "./start.ts";
import type { Definition, Exit, Reason } from "./step.ts";

type Show<T> = { [K in keyof T]: T[K] } & {};

/** Fields of target `T` that `F` does not already have with a fitting type. */
type Missing<F, T> = {
  [
    K in keyof T as K extends keyof F ? (ValueOf<F[K]> extends ValueOf<T[K]> ? never : K) : K
  ]: ValueOf<T[K]>;
};

type AnyMachine = Machine<any, any>;

type StatesOf<M> = M extends Machine<infer S, any> ? S : never;

type EventsOf<M> = M extends Machine<any, infer E> ? E : never;

type Name<T> = Extract<keyof T, string>;

/** The states of parts, with names such as "home.settings". */
type Routed<M> = {
  [
    K in { [N in Name<M>]: `${N}.${Name<StatesOf<M[N]>>}` }[Name<M>]
  ]: K extends `${infer N}.${infer T}` ? FieldsAt<StatesOf<FieldsAt<M, N>>, T> : never;
};

type All<S, M, G> = With<Show<S & Routed<M>>, G>;

/** Adds the fields that every state has. */
type With<S, G> = {} extends G ? S : { [K in keyof S]: S[K] & G };

/** `to.home()` starts the machine at its initial state. `to.home.settings()` enters that state. */
type Routes<M> = {
  readonly [N in keyof M]: (() => Exit) & {
    // The states of machines that `M[N]` routes to have a dot. Only `M[N]` can go there.
    readonly [T in Exclude<keyof StatesOf<M[N]>, `${string}.${string}`>]: {} extends DataOf<
      StatesOf<M[N]>[T]
    >
      ? () => Exit
      : (data: Show<DataOf<StatesOf<M[N]>[T]>> & object) => Exit;
  };
};

/** Handlers can go to any state. Data that both states have carries over, but not to a part. */
export type To<S, F, M = {}> = Routes<M> & {
  readonly [T in keyof S]: {} extends Missing<F, S[T]>
    ? (data?: Partial<DataOf<S[T]>> & object) => Exit
    : (data: Show<Missing<F, S[T]> & Partial<DataOf<S[T]>>> & object) => Exit;
};

/** States that need no new data. */
type Direct<S, F, M = {}> =
  | keyof M
  | { [T in keyof S]: {} extends Missing<F, S[T]> ? T : never }[keyof S];

type Handler<S, F, E, M> =
  | Direct<S, F, M>
  | ((data: DataOf<F>, event: DataOf<E>, to: To<S, F, M>) => Exit | void);

type OnSuccess<S, F, R, M> =
  | Direct<S, F, M>
  | ((data: DataOf<F>, result: DataOf<R>, to: To<S, F, M>) => Exit);

type OnError<S, F, M> =
  | Direct<S, F, M>
  | ((data: DataOf<F>, reason: Reason, to: To<S, F, M>) => Exit);

/** The fields that all states of a group have. */
type Shared<S, G extends keyof S> = { [K in Extract<keyof S[G], string>]: S[G][K] };

type OnTimeout<S, G extends keyof S, M, F = Shared<S, G>> =
  | Direct<Omit<S, G>, F, M>
  | ((data: DataOf<F>, to: To<Omit<S, G>, F, M>) => Exit);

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

/** Like NoInfer, but `keyof` can see through it. */
type Known<T> = [T][T extends unknown ? 0 : never];

export interface MachineConfig<S, E, R, D, M, G> {
  /** Machines that are part of this one. `to.home()` starts the part with that name. */
  machines?: M;
  /**
   * Where each final state of the parts leads. `null` stays there. All of them must be listed.
   */
  connect?: {
    [K in keyof Routed<NoInfer<M>>]?:
      | null
      | Direct<With<Known<S>, Known<G>>, Known<G>, NoInfer<M>>
      | ((
          data: DataOf<Routed<NoInfer<M>>[K] & Known<G>>,
          to: To<With<Known<S>, Known<G>>, Known<G>, NoInfer<M>>,
        ) => Exit);
  };
  /** What the outside can send, with its payload. */
  events: E;
  /** Fields that every state has, also the states of parts. Parts cannot see them. */
  data?: G;
  /**
   * Handles an event in every state, also while a part is active. An event goes to the innermost
   * machine that declares it, and there to the state first.
   */
  on?: {
    [Q in keyof E]?: Handler<With<S, Known<G>>, Known<G>, E[Q], NoInfer<M>>;
  };
  /** A state with neither `on` nor `run` is final. */
  states: {
    [K in keyof S]: {
      data: S[K];
      /** What to do with each event. Change `data` directly. Return `to.x()` to move. */
      on?: { [Q in keyof E]?: Handler<With<S, Known<G>>, S[K] & Known<G>, E[Q], NoInfer<M>> };
      run?: {
        /**
         * Where to go if `call` throws, times out, or returns something that does not fit
         * `result`, or if `onSuccess` throws. `reason` is "timeout" if `call` exceeded `timeout`,
         * else "error". Must be synchronous and pure. Going to the same state runs `call` again.
         */
        onError: OnError<With<S, Known<G>>, S[K] & Known<G>, NoInfer<M>>;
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
          data: Frozen<DataOf<FieldsAt<S, K> & Known<G>>>,
          tools: RunTools,
        ) => Promise<Frozen<DataOf<NoInfer<ResultAt<R, K>>>> | AnyUnlessDeclared<NoInfer<R[K]>>>;
        /** Where to go with the result. Works like an event handler, but must return `to.x()`. */
        onSuccess: OnSuccess<
          With<S, Known<G>>,
          FieldsAt<S, K> & Known<G>,
          NoInfer<ResultAt<R, K>>,
          NoInfer<M>
        >;
      };
    };
  };
  /** The first state, or a part to start in. */
  initial:
    | { [K in keyof S]: Show<{ state: K } & DataOf<S[K] & Known<G>>> }[keyof S]
    | StartIn<NoInfer<M>, Known<G>>;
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
      onTimeout: OnTimeout<With<S, Known<G>>, NoInfer<D[N]> & keyof S, NoInfer<M>>;
    };
  };
  /**
   * Rules that must be true in every reachable state. `last` has the last payload of each event of
   * this machine, also if nothing handled it. A part starts without one each time.
   */
  always?: Record<
    string,
    (snapshot: SnapshotOf<All<S, NoInfer<M>, Known<G>>>, last: LastOf<Known<E>>) => boolean
  >;
  /**
   * `[from, [...goals]]`: each time the machine is in `from`, it must later reach a goal.
   * `from` cannot be a goal.
   */
  leadsTo?: Record<
    string,
    readonly [NoInfer<keyof All<S, M, Known<G>>>, readonly NoInfer<keyof All<S, M, Known<G>>>[]]
  >;
}

type LastOf<E> = { readonly [Q in keyof E]?: Show<Frozen<DataOf<E[Q]>>> };

type StartIn<M, G> = { [N in keyof M]: Show<{ state: N } & DataOf<G>> }[keyof M];

/** All keys, also if `T` is one of several shapes. There, `keyof` gives only the shared ones. */
type KeysOf<T> = T extends unknown ? keyof T : never;

/** `E` is a union if there are parts. */
type SendArgs<E> = E extends unknown ? SendArgsOf<E> : never;

/** One entry per event, so a union of event names cannot hide a missing payload. */
type SendArgsOf<E> = {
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
  const S extends Record<string, Fields> = {},
  const E extends Record<string, Fields> = {},
  const R extends Record<string, unknown> = {},
  const D extends Record<string, string> = {},
  const M extends Record<string, AnyMachine> = {},
  const G extends Fields = {},
>(config: MachineConfig<S, E, R, D, M, G>): Machine<All<S, M, G>, E | EventsOf<M[keyof M]>> {
  onlyPlainKeys("machines", config.machines);
  onlyPlainKeys("connect", config.connect);
  onlyPlainKeys("on", config.on);
  onlyPlainFields("data", config.data ?? {});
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

  for (const name of [...Object.keys(config.states), ...Object.keys(config.machines ?? {})]) {
    if (name.includes(".")) throw new Error(`"${name}": a name cannot have a dot`);
  }

  for (const name of Object.keys(config.machines ?? {})) {
    if (Object.hasOwn(config.states, name)) {
      throw new Error(`"${name}" is the name of a state and of a machine`);
    }
  }

  // The types above are for users. Inside, state names and data types are erased with `any`:
  // the snapshots are built from this same definition, so they have the types of S.
  const erased: any = config;
  const given: Given = erased;

  onlyStates("initial.state", [given.initial.state], { ...given.states, ...given.machines });

  const definition = compose(given);

  for (const [name, { ms, states }] of Object.entries(given.deadlines ?? {})) {
    onlyTimes(`deadlines.${name}.ms`, ms);
    onlyStates(`deadlines.${name}`, states, given.states);

    if (states.length === 0) throw new Error(`deadlines.${name}: has no states`);
  }

  for (const [rule, [from, goals]] of Object.entries(given.leadsTo ?? {})) {
    onlyStates(`leadsTo.${rule}`, [from, ...goals], definition.states);

    if (goals.includes(from)) throw new Error(`leadsTo.${rule}: "${from}" cannot be its own goal`);
  }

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
