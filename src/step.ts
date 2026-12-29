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

import type { Part } from "./compose.ts";

/** Why a `call` did not succeed. */
export type Reason = "timeout" | "error";

/** Shared by all copies of this module: the CLI can load a machine that uses another copy. */
const EXIT = Symbol.for("veristate.exit");

/** Made by `to.x()`. Tells the machine where to go. */
export interface Exit {
  readonly [EXIT]: true;
  readonly target: string;
  readonly data: Readonly<Data> | undefined;
  /** True if the target is in a part. It gets no data from the state before it. */
  readonly routed: boolean;
}

export function exitTo(target: string, data?: Readonly<Data>, routed = false): Exit {
  return { [EXIT]: true, target, data, routed };
}

function isExit(value: Exit | void): value is Exit {
  return Object(value)[EXIT] === true;
}

export type ToMap = Readonly<Record<string, (data?: Readonly<Data>) => Exit>>;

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
  /** The path of the machine that has this state, such as "home". "" is the top one. */
  readonly owner: string;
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

/** Where to go from a final state of a part. `owner` is the machine that connects it. */
export interface Connection {
  readonly owner: string;
  readonly next: string | ((data: Data, to: ToMap) => Exit);
}

/** What the handlers of one machine can see. */
export interface Scope {
  readonly events: Readonly<Record<string, Fields>>;
  /** For every state of the machine and its parts. */
  readonly on: NonNullable<StateNode["on"]>;
  readonly to: ToMap;
  /** The fields that this machine and the ones around it have in every state. */
  readonly shared: readonly string[];
  /** Those of the machines around it. Its handlers do not get them. */
  readonly hidden: readonly string[];
}

/** The last payload of an event that came while its machine was active. */
export type Last = (owner: string, type: string) => Readonly<Data> | undefined;

/** The states of parts are in here too, with names such as "home.settings". */
export interface Definition {
  /** To use this machine in another one. */
  readonly source: Part;
  /** By the path of the machine. */
  readonly scopes: Readonly<Record<string, Scope>>;
  readonly states: Readonly<Record<string, StateNode>>;
  /** By the name of the final state. */
  readonly connections: Readonly<Record<string, Connection>>;
  readonly initial: Readonly<Data> & { readonly state: string };
  readonly deadlines?: Readonly<Record<string, Deadline>>;
  readonly always?: Readonly<Record<string, (snapshot: View, last: Last) => boolean>>;
  /** The last item is the machine that has the rule. */
  readonly leadsTo?: Readonly<Record<string, readonly [string, readonly string[], owner?: string]>>;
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
  /** Connected final states that this step went through. */
  readonly through: readonly View[];
}

export function nodeOf(def: Definition, state: string): StateNode {
  const node = Object.hasOwn(def.states, state) ? def.states[state] : undefined;

  if (!node) throw new Error(`Unknown state "${state}"`);

  return node;
}

export function initial(def: Definition): Snapshot {
  return enter(def, def.initial.state, def.initial, undefined);
}

export function scopeOf(def: Definition, { owner }: { readonly owner: string }): Scope {
  const scope = def.scopes[owner];

  if (!scope) throw new Error(`Unknown machine "${owner}"`);

  return scope;
}

/** Nothing can happen in a final state. */
export function isFinal(def: Definition, state: string): boolean {
  const { on, run } = nodeOf(def, state);

  return !on && !run && deadlinesIn(def, state).length === 0;
}

/** The machine that gets an event: the innermost active one that declares it. */
export function receiverOf(def: Definition, state: string, type: string): string | undefined {
  let { owner } = nodeOf(def, state);

  for (;;) {
    if (Object.hasOwn(scopeOf(def, { owner }).events, type)) return owner;

    if (owner === "") return undefined;

    // Names have no dots, so this is the machine around it.
    owner = owner.slice(0, Math.max(owner.lastIndexOf("."), 0));
  }
}

/** The handler for an event, and if it is one for every state of its machine. */
export function handlerOf(def: Definition, state: string, type: string) {
  const owner = receiverOf(def, state, type);

  if (owner === undefined) return undefined;

  const node = nodeOf(def, state);
  const own = owner === node.owner && node.on && Object.hasOwn(node.on, type) && node.on[type];

  if (own) return { owner, handler: own, wide: false };

  const { on } = scopeOf(def, { owner });
  const handler = Object.hasOwn(on, type) ? on[type] : undefined;

  return handler === undefined ? undefined : { owner, handler, wide: true };
}

/** Handles an outside event. Returns undefined if nothing changes. Throws on a bad event. */
export function send(
  def: Definition,
  snap: Snapshot,
  type: string,
  payload: Readonly<Data>,
): Snapshot | undefined {
  const { state } = snap.view;
  const event = readEvent(def, state, type, payload);

  // Only a machine that is not active knows it.
  if (!event) return undefined;

  const found = handlerOf(def, state, type);

  if (!found) return undefined;

  const { handler, wide } = found;
  const scope = scopeOf(def, found);
  const { to } = scope;
  const draft = visible(scope, snap.view);

  const exit = decide(def, `${state}.${type}`, () =>
    isHandler(handler) ? handler(draft, event, to) : go(to, handler),
  );

  const data = withHidden(scope, snap.view, draft);

  if (exit) return follow(def, wide ? pickShared(scope, data) : data, exit, scope);

  const next = enter(def, state, data, undefined);
  // Both have the fields in the declared order, so equal data gives equal text.
  const changed = JSON.stringify(next.view) !== JSON.stringify(snap.view);

  return changed ? { ...next, running: snap.running, entered: false } : undefined;
}

/**
 * Checks an event and returns its payload with only the declared fields. Returns undefined if only
 * a machine that is not active knows the event.
 */
export function readEvent(
  def: Definition,
  state: string,
  type: string,
  payload: Readonly<Data>,
): Data | undefined {
  const owner = receiverOf(def, state, type);
  const fields = owner === undefined ? undefined : scopeOf(def, { owner }).events[type];

  if (!fields) {
    if (Object.values(def.scopes).some((scope) => Object.hasOwn(scope.events, type))) return;

    throw new TypeError(`Unknown event "${type}"`);
  }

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
    ? (data: Data, to: ToMap) => onSuccess(data, result, to)
    : onSuccess;

  return finish(def, snap, `${snap.view.state}.onSuccess`, handler);
}

/** Applies `onError`. */
export function fail(def: Definition, snap: Snapshot, reason: Reason): Snapshot {
  const { onError } = runOf(def, snap);

  const handler = isHandler(onError)
    ? (data: Data, to: ToMap) => onError(data, reason, to)
    : onError;

  return finish(def, snap, `${snap.view.state}.onError`, handler);
}

/** The deadlines whose clock runs in this state. */
export function deadlinesIn(def: Definition, state: string): [name: string, deadline: Deadline][] {
  return Object.entries(def.deadlines ?? {}).filter(([, { states }]) => states.includes(state));
}

/** Applies `onTimeout` of a deadline. */
export function expire(def: Definition, snap: Snapshot, name: string, deadline: Deadline) {
  const { states, onTimeout } = deadline;
  const next = finish(def, snap, `${name}.onTimeout`, onTimeout);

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
  snap: Snapshot,
  where: string,
  handler: string | ((data: Data, to: ToMap) => Exit),
): Snapshot {
  const scope = scopeOf(def, nodeOf(def, snap.view.state));
  const { to } = scope;
  const draft = visible(scope, snap.view);

  const exit = decide(def, where, () =>
    isHandler(handler) ? handler(draft, to) : go(to, handler),
  );

  if (!exit) throw new TypeError(`${where}: must return to.someState()`);

  return follow(def, withHidden(scope, snap.view, draft), exit, scope);
}

/** `"x"` is short for `to.x()`. */
function go(to: ToMap, name: string): Exit {
  const make = Object.hasOwn(to, name) ? to[name] : undefined;

  if (!make) throw new Error(`Unknown state "${name}"`);

  return make();
}

/** Between a machine and its parts, only the data that every state has carries over. */
function follow(def: Definition, draft: Data, { target, data, routed }: Exit, scope: Scope) {
  return enter(def, target, routed ? pickShared(scope, draft) : draft, data);
}

function pickShared({ shared }: Scope, draft: Data): Data {
  return Object.fromEntries(Object.entries(draft).filter(([key]) => shared.includes(key)));
}

/** What the handlers of a machine and its `call` get. */
export function visible({ hidden }: Scope, view: View): Data {
  return Object.fromEntries(Object.entries(copy(view)).filter(([key]) => !hidden.includes(key)));
}

/** A step in a part keeps the data of the machines around it. */
function withHidden({ hidden }: Scope, view: View, draft: Data): Data {
  const kept = Object.entries(copy(view)).filter(([key]) => hidden.includes(key));

  return { ...draft, ...Object.fromEntries(kept) };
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
  extra: Readonly<Data> | undefined,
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
  const view = freeze({ state, ...data });
  const connection = Object.hasOwn(def.connections, state) ? def.connections[state] : undefined;

  // The end of a part. The machine around it says what comes next.
  if (connection) {
    const { next } = connection;
    const scope = scopeOf(def, connection);
    const { to } = scope;
    const draft = visible(scope, view);

    const exit = decide(def, `connect.${state}`, () =>
      isHandler(next) ? next(draft, to) : go(to, next),
    );

    if (!exit) throw new TypeError(`connect.${state}: must return to.someState()`);

    const after = follow(def, pickShared(scope, withHidden(scope, view, draft)), exit, scope);

    return { ...after, through: [view, ...after.through] };
  }

  return {
    view,
    // Not `!== undefined`: JavaScript can say `run: enabled && {...}`.
    running: Boolean(node.run),
    entered: true,
    through: [],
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
