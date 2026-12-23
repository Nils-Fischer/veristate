// What one step does. The runtime and the checker both use these functions, so they cannot
// disagree about a transition.

import { carries, type Field, type Fields, fits, type Value } from "./fields.ts";

export type Data = Record<string, Value>;

/** Shared by all copies of this module: the CLI can load a machine that uses another copy. */
const EXIT = Symbol.for("veristate.exit");

/** Made by `to.x()`. Tells the machine where to go. */
export interface Exit {
  readonly [EXIT]: true;
  readonly target: string;
  readonly data: Readonly<Data> | undefined;
}

export function exitTo(target: string, data?: Readonly<Data>): Exit {
  return { [EXIT]: true, target, data };
}

function isExit(value: Exit | void): value is Exit {
  return Object(value)[EXIT] === true;
}

type ToMap = Readonly<Record<string, (data?: Readonly<Data>) => Exit>>;

export interface RunNode {
  readonly to: readonly string[];
  readonly onError: string | ((data: Data, to: ToMap) => Exit);
  readonly timeout?: number;
  readonly call: (
    data: Readonly<Data>,
    to: ToMap,
    tools: { signal: AbortSignal; undo: (cleanup: () => Promise<void> | void) => void },
  ) => Promise<Exit>;
}

export interface StateNode {
  readonly data: Fields;
  readonly on?: Readonly<
    Record<string, string | ((data: Data, event: Data, to: ToMap) => Exit | void)>
  >;
  readonly run?: RunNode;
}

export interface Definition {
  readonly events: Readonly<Record<string, Fields>>;
  readonly states: Readonly<Record<string, StateNode>>;
  readonly initial: Readonly<Data> & { readonly state: string };
  readonly always?: Readonly<Record<string, (snapshot: View) => boolean>>;
  readonly leadsTo?: Readonly<Record<string, readonly [string, readonly string[]]>>;
  readonly to: ToMap;
  /** The last exit that `to` made. Finds a forgotten `return`. */
  readonly made: Exit[];
}

/** What users see: the state name and its data, frozen. */
export type View = Readonly<Data> & { readonly state: string };

export interface Snapshot {
  readonly view: View;
  /** True while the state's `call` has not decided. */
  readonly running: boolean;
  /** False if the step stayed in the state and only changed data. */
  readonly entered: boolean;
}

export function nodeOf(def: Definition, state: string): StateNode {
  const node = Object.hasOwn(def.states, state) ? def.states[state] : undefined;

  if (!node) throw new Error(`Unknown state "${state}"`);

  return node;
}

export function initial(def: Definition): Snapshot {
  return enter(def, def.initial.state, def.initial);
}

/** Handles an outside event. Returns undefined if nothing changes. Throws on a bad event. */
export function send(
  def: Definition,
  snap: Snapshot,
  type: string,
  payload: Readonly<Data>,
): Snapshot | undefined {
  const event = readEvent(def, type, payload);
  const { state } = snap.view;
  const { on } = nodeOf(def, state);
  const handler = on && Object.hasOwn(on, type) ? on[type] : undefined;

  if (handler === undefined) return undefined;

  if (!isHandler(handler)) return enter(def, handler, snap.view);

  const draft = copy(snap.view);
  const exit = decide(def, `${state}.${type}`, () => handler(draft, event, def.to));

  if (exit) return enter(def, exit.target, draft, exit.data);

  const next = enter(def, state, draft);
  const changed = Object.keys(next.view).some((key) => next.view[key] !== snap.view[key]);

  return changed ? { view: next.view, running: snap.running, entered: false } : undefined;
}

/** Checks an event and returns its payload with only the declared fields. */
export function readEvent(def: Definition, type: string, payload: Readonly<Data>): Data {
  const fields = Object.hasOwn(def.events, type) ? def.events[type] : undefined;

  if (!fields) throw new TypeError(`Unknown event "${type}"`);

  return read(fields, (key) => payload[key], type);
}

/** Fields that `call` must add to go from `state` to `target`. */
export function missing(def: Definition, state: string, target: string): [string, Field][] {
  const from = nodeOf(def, state).data;

  return Object.entries(nodeOf(def, target).data).filter(
    ([key, field]) => !carries(Object.hasOwn(from, key) ? from[key] : undefined, field),
  );
}

/** Applies what `call` returned. Throws if it does not conform to the machine. */
export function settle(def: Definition, snap: Snapshot, exit: Exit): Snapshot {
  const { state } = snap.view;
  const { run } = nodeOf(def, state);

  // `call` is outside code: its result can be anything, whatever its type says.
  if (!isExit(exit)) throw new TypeError(`${state}: call must return to.someState()`);

  // Read once, so that what is checked is also what is used.
  const { target, data = {} } = exit;

  if (!run?.to.includes(target)) {
    throw new TypeError(`${state}: call went to "${target}", which is not in run.to`);
  }

  const needed = new Set(missing(def, state, target).map(([key]) => key));
  const { data: fields } = nodeOf(def, target);

  const fixed = Object.keys(fields).find((key) => !needed.has(key) && data[key] !== undefined);

  // Fields that the target does not have are ignored, as in events: replies often have more.
  if (fixed !== undefined) {
    throw new TypeError(`${state}: call cannot change "${fixed}", which carries over`);
  }

  const added = [...needed].map((key): [string, Value] => {
    const value = data[key];

    if (value === undefined) {
      throw new TypeError(`${state}: call must give "${key}" to go to "${target}"`);
    }

    return [key, value];
  });

  return enter(def, target, snap.view, Object.fromEntries(added));
}

/** Applies `onError`. */
export function fail(def: Definition, snap: Snapshot): Snapshot {
  const { state } = snap.view;
  const onError = nodeOf(def, state).run?.onError;

  if (onError === undefined) throw new Error(`${state}: has no onError`);

  if (!isHandler(onError)) return enter(def, onError, snap.view);

  const draft = copy(snap.view);
  const exit = decide(def, `${state}.onError`, () => onError(draft, def.to));

  if (!exit) throw new TypeError(`${state}.onError: must return to.someState()`);

  return enter(def, exit.target, draft, exit.data);
}

/** The data without the state name. Handlers write to it, so one that throws changes nothing. */
export function copy(view: View): Data {
  const { state: _, ...data }: Data = view;

  return data;
}

function decide(def: Definition, where: string, handler: () => Exit | void): Exit | undefined {
  def.made.length = 0;

  const result = handler();
  const [forgotten] = def.made;

  if (isExit(result)) return result;

  if (result !== undefined) {
    throw new TypeError(`${where}: must be synchronous and return to.someState() or nothing`);
  }

  if (forgotten)
    throw new TypeError(`${where}: to.${forgotten.target}() was called but not returned`);

  return undefined;
}

function enter(
  def: Definition,
  state: string,
  source: Readonly<Data>,
  extra?: Readonly<Data>,
): Snapshot {
  const node = nodeOf(def, state);

  // Plain reads, because the fields of a class such as URL or Response are not its own keys.
  const pick = (key: string) => {
    const value = extra?.[key];

    // Not `??`: null from outside is a wrong value, not a missing one.
    return value === undefined ? source[key] : value;
  };

  const data = read(node.data, pick, state);

  return {
    view: Object.freeze({ state, ...data }),
    running: node.run !== undefined,
    entered: true,
  };
}

function read(fields: Fields, get: (key: string) => Value | undefined, where: string): Data {
  const values = Object.entries(fields).map(([key, field]): [string, Value] => {
    const value = get(key);

    if (value === undefined || !fits(field, value)) {
      throw new RangeError(`${where}.${key} = ${String(value)} is outside its type`);
    }

    // -0 and 0 must be one state.
    return [key, value === 0 ? 0 : value];
  });

  return Object.fromEntries(values);
}

/** Anything can be thrown, even a value that has no string form. */
export function toError<E>(error: E): Error {
  try {
    if (error instanceof Error) return error;

    return new Error(String(error));
  } catch {
    return new Error("Something without a message was thrown");
  }
}

function isHandler<F extends (...args: never[]) => Exit | void>(handler: string | F): handler is F {
  return handler instanceof Function;
}
