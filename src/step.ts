// What one step does. The runtime and the checker both use these functions, so they cannot
// disagree about a transition.

import {
  copyData,
  type Data,
  type Fields,
  freeze,
  isObject,
  readFields,
  readObject,
} from "./fields.ts";

/** Why a `call` did not succeed. */
export type Reason = "timeout" | "error";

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
  readonly result?: Fields;
  readonly onSuccess: string | ((data: Data, result: Data, to: ToMap) => Exit);
  readonly onError: string | ((data: Data, reason: Reason, to: ToMap) => Exit);
  readonly timeout?: number;
  readonly call: (
    data: Readonly<Data>,
    tools: { signal: AbortSignal; undo: (cleanup: () => Promise<void> | void) => void },
  ) => Promise<Readonly<Data>>;
}

export interface StateNode {
  readonly data: Fields;
  readonly on?: Readonly<
    Record<string, string | ((data: Data, event: Data, to: ToMap) => Exit | void)>
  >;
  readonly run?: RunNode;
}

export interface Deadline {
  readonly states: readonly string[];
  readonly ms: number;
  readonly onTimeout: string | ((data: Data, to: ToMap) => Exit);
}

export interface Definition {
  readonly events: Readonly<Record<string, Fields>>;
  readonly states: Readonly<Record<string, StateNode>>;
  readonly initial: Readonly<Data> & { readonly state: string };
  readonly deadlines?: Readonly<Record<string, Deadline>>;
  readonly always?: Readonly<Record<string, (snapshot: View) => boolean>>;
  readonly leadsTo?: Readonly<Record<string, readonly [string, readonly string[]]>>;
  readonly to: ToMap;
  /** The target of the last exit that `to` made. Finds a forgotten `return`. */
  readonly made: string[];
}

/** What users see: the state name and its data, frozen at every depth. */
export type View = Readonly<Data> & { readonly state: string };

export interface Snapshot {
  readonly view: View;
  /** True while the state's `call` has not ended. */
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
  // Both have the fields in the declared order, so equal data gives equal text.
  const changed = JSON.stringify(next.view) !== JSON.stringify(snap.view);

  return changed ? { view: next.view, running: snap.running, entered: false } : undefined;
}

/** Checks an event and returns its payload with only the declared fields. */
export function readEvent(def: Definition, type: string, payload: Readonly<Data>): Data {
  const fields = Object.hasOwn(def.events, type) ? def.events[type] : undefined;

  if (!fields) throw new TypeError(`Unknown event "${type}"`);

  return readObject(fields, payload, type);
}

/** Checks what `call` returned. It is outside code, so the result can be anything. */
export function readResult(def: Definition, state: string, result: Readonly<Data>): Data {
  const fields = nodeOf(def, state).run?.result ?? {};

  // Without an object, the error names the first missing field.
  return readObject(fields, isObject(result) ? result : {}, `${state}.result`);
}

/** Applies `onSuccess`. */
export function succeed(def: Definition, snap: Snapshot, result: Data): Snapshot {
  const { onSuccess } = runOf(def, snap);

  const handler = isHandler(onSuccess)
    ? (data: Data) => onSuccess(data, result, def.to)
    : onSuccess;

  return finish(def, snap, `${snap.view.state}.onSuccess`, handler);
}

/** Applies `onError`. */
export function fail(def: Definition, snap: Snapshot, reason: Reason): Snapshot {
  const { onError } = runOf(def, snap);
  const handler = isHandler(onError) ? (data: Data) => onError(data, reason, def.to) : onError;

  return finish(def, snap, `${snap.view.state}.onError`, handler);
}

/** The deadlines whose clock runs in this state. */
export function deadlinesIn(def: Definition, state: string): [name: string, deadline: Deadline][] {
  return Object.entries(def.deadlines ?? {}).filter(([, { states }]) => states.includes(state));
}

/** Applies `onTimeout` of a deadline. */
export function expire(def: Definition, snap: Snapshot, name: string, deadline: Deadline) {
  const { states, onTimeout } = deadline;
  const handler = isHandler(onTimeout) ? (data: Data) => onTimeout(data, def.to) : onTimeout;
  const next = finish(def, snap, `${name}.onTimeout`, handler);

  // The clock has ended, so nothing would limit the time in this state any more.
  if (states.includes(next.view.state)) {
    throw new TypeError(`${name}.onTimeout: "${next.view.state}" is in the same deadline`);
  }

  return next;
}

function runOf(def: Definition, { view }: Snapshot): RunNode {
  const { run } = nodeOf(def, view.state);

  if (!run) throw new Error(`${view.state}: has no run`);

  return run;
}

/** Unlike an event handler, these must say where to go: nothing else would. */
function finish(
  def: Definition,
  { view }: Snapshot,
  where: string,
  handler: string | ((data: Data) => Exit),
): Snapshot {
  if (!isHandler(handler)) return enter(def, handler, view);

  const draft = copy(view);
  const exit = decide(def, where, () => handler(draft));

  if (!exit) throw new TypeError(`${where}: must return to.someState()`);

  return enter(def, exit.target, draft, exit.data);
}

/** The data without the state name. Handlers write to it, so one that throws changes nothing. */
export function copy(view: View): Data {
  const { state: _, ...data }: Readonly<Data> = view;

  return copyData(data);
}

function decide(def: Definition, where: string, handler: () => Exit | void): Exit | undefined {
  def.made.length = 0;

  const result = handler();
  const [forgotten] = def.made;

  if (isExit(result)) return result;

  if (result !== undefined) {
    throw new TypeError(`${where}: must be synchronous and return to.someState() or nothing`);
  }

  if (forgotten) throw new TypeError(`${where}: to.${forgotten}() was called but not returned`);

  return undefined;
}

function enter(
  def: Definition,
  state: string,
  source: Readonly<Data>,
  extra?: Readonly<Data>,
): Snapshot {
  const node = nodeOf(def, state);

  // A string has fields too, such as `length`.
  if (extra !== undefined && !isObject(extra)) {
    throw new TypeError(`to.${state}(): the data must be an object`);
  }

  // Plain reads, because the fields of a class such as URL or Response are not its own keys.
  const pick = (key: string) => {
    const value = extra?.[key];

    // Not `??`: null from outside is a wrong value, not a missing one.
    return value === undefined ? source[key] : value;
  };

  const data = readFields(node.data, pick, state);

  return {
    view: freeze({ state, ...data }),
    // Not `!== undefined`: JavaScript can say `run: enabled && {...}`.
    running: Boolean(node.run),
    entered: true,
  };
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
