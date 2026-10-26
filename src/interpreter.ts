// Pure step semantics. The actor and the explorer both use these functions,
// and the TLA+ emitter must encode the same rules.

import { DomainError } from "./errors.ts";
import { evaluate } from "./eval.ts";
import type { Env } from "./eval.ts";
import { dict, inDomain, own } from "./ir.ts";
import type { Machine, Transition, Value } from "./ir.ts";

export { DomainError };

export interface PendingEffect {
  readonly name: string;
  readonly args: Readonly<Record<string, Value>>;
}

/** Deeply frozen. Steps return new snapshots. */
export interface Snapshot {
  readonly value: string;
  readonly context: Readonly<Record<string, Value>>;
  /** Effects that ran but have not returned a result. A bag: order has no meaning. */
  readonly pending: readonly PendingEffect[];
}

export interface StepResult {
  readonly snapshot: Snapshot;
  /** Effects started by this step. */
  readonly effects: readonly PendingEffect[];
}

export function initialSnapshot(m: Machine): Snapshot {
  const context = dict<Value>();

  for (const [name, { initial }] of Object.entries(m.context)) context[name] = initial;

  return freeze(m.initial, context, []);
}

export function isResultEvent(m: Machine, type: string): boolean {
  return Object.values(m.effects).some((e) => e.results.includes(type));
}

/** Handle an external event. Returns null if no transition is enabled. */
export function send(
  m: Machine,
  snap: Snapshot,
  type: string,
  payload: Readonly<Record<string, Value>> = {},
): StepResult | null {
  checkEvent(m, type, payload);

  return deliver(m, snap, type, payload);
}

/** Throws a TypeError unless `type` is an external event and `payload` fits its params. */
export function checkEvent(
  m: Machine,
  type: string,
  payload: Readonly<Record<string, Value>>,
): void {
  const params = own(m.events, type);

  if (!params) {
    throw new TypeError(
      isResultEvent(m, type)
        ? `"${type}" is an effect result; only the effect can send it`
        : `Unknown event "${type}"`,
    );
  }

  for (const [name, paramType] of Object.entries(params)) {
    const value = own(payload, name);

    if (value === undefined || !inDomain(paramType, value)) {
      throw new TypeError(`Event "${type}": payload "${name}" = ${value} is not in its type`);
    }
  }
}

/** Remove pending effect `index` and handle its `result` event. The removal happens even if no transition is enabled. */
export function resolve(m: Machine, snap: Snapshot, index: number, result: string): StepResult {
  const call = snap.pending[index];

  if (!call) throw new RangeError(`No pending effect at index ${index}`);

  if (!own(m.effects, call.name)?.results.includes(result)) {
    throw new TypeError(`Effect "${call.name}" cannot return "${result}"`);
  }

  const rest = freeze(
    snap.value,
    snap.context,
    snap.pending.filter((_, i) => i !== index),
  );

  return deliver(m, rest, result, {}) ?? { snapshot: rest, effects: [] };
}

function deliver(
  m: Machine,
  snap: Snapshot,
  type: string,
  params: Readonly<Record<string, Value>>,
): StepResult | null {
  const node = own(m.states, snap.value);

  if (!node) throw new TypeError(`Unknown state "${snap.value}"`);

  const env: Env = { state: snap.value, ctx: snap.context, params };
  const t = own(node.on, type)?.find((t) => evaluate(t.guard, env) === true);

  return t ? apply(m, snap, t, env) : null;
}

function apply(m: Machine, snap: Snapshot, t: Transition, env: Env): StepResult {
  // All updates read the old context.
  const context = Object.assign(dict<Value>(), snap.context);

  for (const [name, expr] of Object.entries(t.updates)) {
    const value = evaluate(expr, env);

    if (!inDomain(own(m.context, name)!.type, value)) {
      throw new DomainError(
        `Context "${name}" = ${value} is outside its type (in state "${snap.value}")`,
      );
    }

    context[name] = value;
  }

  const effects = t.effects.map((call): PendingEffect => {
    const params = own(m.effects, call.name)!.params;
    const args = dict<Value>();

    // Declaration order, not call-site order, so equal calls have equal snapshots.
    for (const [name, type] of Object.entries(params)) {
      const value = evaluate(own(call.args, name)!, env);

      if (!inDomain(type, value)) {
        throw new DomainError(
          `Effect "${call.name}": arg "${name}" = ${value} is outside its type`,
        );
      }

      args[name] = value;
    }

    return Object.freeze({ name: call.name, args: plain(args) });
  });

  const pending = [...snap.pending, ...effects];

  if (pending.length > m.maxPending) {
    throw new DomainError(
      `${pending.length} pending effects exceed maxPending = ${m.maxPending} (in state "${snap.value}")`,
    );
  }

  return {
    snapshot: freeze(t.target ?? snap.value, context, pending),
    effects: Object.freeze(effects),
  };
}

function freeze(
  value: string,
  context: Readonly<Record<string, Value>>,
  pending: readonly PendingEffect[],
): Snapshot {
  return Object.freeze({
    value,
    context: plain(context),
    pending: Object.freeze([...pending]),
  });
}

/**
 * A frozen copy with Object.prototype, for snapshots that users see. Object.fromEntries
 * defines "__proto__" as an own property, so such keys stay safe.
 */
function plain(record: Readonly<Record<string, Value>>): Readonly<Record<string, Value>> {
  return Object.freeze(Object.fromEntries(Object.entries(record)));
}
