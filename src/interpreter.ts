// Pure step semantics. The actor and the explorer both use these functions,
// and the TLA+ emitter must encode the same rules.

import { evaluate } from "./eval.ts";
import { inDomain } from "./ir.ts";
import type { Machine, Transition, Value } from "./ir.ts";

export interface PendingEffect {
  name: string;
  args: Record<string, Value>;
}

export interface Snapshot {
  value: string;
  context: Record<string, Value>;
  /** Effects that ran but have not returned a result. A bag: order has no meaning. */
  pending: PendingEffect[];
}

export interface StepResult {
  snapshot: Snapshot;
  /** Effects started by this step. */
  effects: PendingEffect[];
}

/** A step put a value outside its declared type. The checker reports this as a violation. */
export class DomainError extends Error {}

export function initialSnapshot(m: Machine): Snapshot {
  const context: Record<string, Value> = {};
  for (const [name, { initial }] of Object.entries(m.context)) context[name] = initial;
  return { value: m.initial, context, pending: [] };
}

export function isResultEvent(m: Machine, type: string): boolean {
  return Object.values(m.effects).some((e) => e.results.includes(type));
}

/** Handle an external event. Returns null if no transition is enabled. */
export function send(
  m: Machine,
  snap: Snapshot,
  type: string,
  payload: Record<string, Value> = {},
): StepResult | null {
  const params = m.events[type];
  if (!params) {
    throw new TypeError(
      isResultEvent(m, type)
        ? `"${type}" is an effect result; only the effect can send it`
        : `Unknown event "${type}"`,
    );
  }
  for (const [name, type_] of Object.entries(params)) {
    if (!inDomain(type_, payload[name]!)) {
      throw new TypeError(
        `Event "${type}": payload "${name}" = ${payload[name]} is not in its type`,
      );
    }
  }
  return deliver(m, snap, type, payload);
}

/** Remove pending effect `index` and handle its `result` event. The removal happens even if no transition is enabled. */
export function resolve(m: Machine, snap: Snapshot, index: number, result: string): StepResult {
  const call = snap.pending[index];
  if (!call) throw new RangeError(`No pending effect at index ${index}`);
  if (!m.effects[call.name]!.results.includes(result)) {
    throw new TypeError(`Effect "${call.name}" cannot return "${result}"`);
  }
  const pending = snap.pending.filter((_, i) => i !== index);
  const rest = { ...snap, pending };
  return deliver(m, rest, result, {}) ?? { snapshot: rest, effects: [] };
}

function deliver(
  m: Machine,
  snap: Snapshot,
  type: string,
  params: Record<string, Value>,
): StepResult | null {
  const node = m.states[snap.value]!;
  const env = { state: snap.value, ctx: snap.context, params };
  const t = node.on[type]?.find((t) => evaluate(t.guard, env) === true);
  return t ? apply(m, snap, t, env) : null;
}

function apply(
  m: Machine,
  snap: Snapshot,
  t: Transition,
  env: Parameters<typeof evaluate>[1],
): StepResult {
  // All updates read the old context.
  const context = { ...snap.context };
  for (const [name, expr] of Object.entries(t.updates)) {
    const value = evaluate(expr, env);
    if (!inDomain(m.context[name]!.type, value)) {
      throw new DomainError(
        `Context "${name}" = ${value} is outside its type (in state "${snap.value}")`,
      );
    }
    context[name] = value;
  }
  const effects: PendingEffect[] = t.effects.map((call) => {
    const args: Record<string, Value> = {};
    for (const [name, expr] of Object.entries(call.args)) {
      const value = evaluate(expr, env);
      if (!inDomain(m.effects[call.name]!.params[name]!, value)) {
        throw new DomainError(
          `Effect "${call.name}": arg "${name}" = ${value} is outside its type`,
        );
      }
      args[name] = value;
    }
    return { name: call.name, args };
  });
  return {
    snapshot: { value: t.target ?? snap.value, context, pending: [...snap.pending, ...effects] },
    effects,
  };
}
