// The user-facing DSL. Transition functions run once, at definition time, with symbolic
// values. They return IR, not runtime values.

import { TRUE, inDomain } from "./ir.ts";
import type { BinaryOp, EffectCall, Expr, Machine, StateNode, Transition, Value } from "./ir.ts";

// ---------- Type descriptors ----------

export interface BoolType {
  kind: "bool";
}
export interface IntType {
  kind: "int";
  min: number;
  max: number;
  values?: readonly number[];
}
export interface EnumType<V extends string = string> {
  kind: "enum";
  values: readonly V[];
}
export type AnyType = BoolType | IntType | EnumType;

export const bool = (): BoolType => ({ kind: "bool" });

export function int(min: number, max: number): IntType {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) {
    throw new RangeError(`int(${min}, ${max}): bounds must be integers with min <= max`);
  }
  return { kind: "int", min, max };
}

/** An int that can only take the listed values. Use it to keep event payload domains small. */
export function oneOf(...values: number[]): IntType {
  if (values.length === 0 || !values.every(Number.isInteger)) {
    throw new RangeError("oneOf(): give at least one integer");
  }
  return { kind: "int", min: Math.min(...values), max: Math.max(...values), values };
}

export function enumOf<const V extends string>(...values: V[]): EnumType<V> {
  if (values.length === 0) throw new RangeError("enumOf(): give at least one value");
  return { kind: "enum", values };
}

export interface EffectDef<P extends Params = Params, R extends string = string> {
  kind: "effect";
  params: P;
  results: readonly R[];
}

export function effect<const P extends Params, const R extends string>(
  params: P,
  options: { results: readonly R[] },
): EffectDef<P, R> {
  if (options.results.length === 0) throw new RangeError("effect(): give at least one result");
  return { kind: "effect", params, results: options.results };
}

type Params = Record<string, AnyType>;
type Effects = Record<string, EffectDef>;

export type ValueOf<T> = T extends BoolType
  ? boolean
  : T extends IntType
    ? number
    : T extends EnumType<infer V>
      ? V
      : never;
export type ValuesOf<P> = { [K in keyof P]: ValueOf<P[K]> };

type ExprOf<T> = T extends BoolType
  ? BoolExpr
  : T extends IntType
    ? IntExpr
    : T extends EnumType<infer V>
      ? EnumExpr<V>
      : never;
type LikeOf<T> = ExprOf<T> | ValueOf<T>;
type SymbolsOf<P> = { readonly [K in keyof P]: ExprOf<P[K]> };

export type ResultsOf<Eff> = {
  [K in keyof Eff]: Eff[K] extends EffectDef<Params, infer R> ? R : never;
}[keyof Eff];

/** External events plus result events (which carry no payload). */
export type AllEvents<E, Eff> = E & { [R in ResultsOf<Eff>]: {} };

// ---------- Symbolic expressions ----------

function bin(kind: BinaryOp, left: Expr, right: Expr): Expr {
  return { kind, left, right };
}

function toIr(x: Sym | Value): Expr {
  return x instanceof Sym ? x.ir : { kind: "lit", value: x };
}

abstract class Sym {
  constructor(readonly ir: Expr) {}

  // Catches `+`, `<`, template strings and similar on symbolic values. `if (x)` cannot be caught.
  [Symbol.toPrimitive](): never {
    throw new TypeError(
      "veristate: JS operators do not work on symbolic values. Use methods such as .add(), .lt(), .and().",
    );
  }
}

type BoolLike = BoolExpr | boolean;
type IntLike = IntExpr | number;

export class BoolExpr extends Sym {
  declare private readonly brand: "bool";
  and(other: BoolLike): BoolExpr {
    return new BoolExpr(bin("and", this.ir, toIr(other)));
  }
  or(other: BoolLike): BoolExpr {
    return new BoolExpr(bin("or", this.ir, toIr(other)));
  }
  implies(other: BoolLike): BoolExpr {
    return new BoolExpr(bin("implies", this.ir, toIr(other)));
  }
  not(): BoolExpr {
    return new BoolExpr({ kind: "not", arg: this.ir });
  }
  eq(other: BoolLike): BoolExpr {
    return new BoolExpr(bin("eq", this.ir, toIr(other)));
  }
}

export class IntExpr extends Sym {
  declare private readonly brand: "int";
  add(other: IntLike): IntExpr {
    return new IntExpr(bin("add", this.ir, toIr(other)));
  }
  sub(other: IntLike): IntExpr {
    return new IntExpr(bin("sub", this.ir, toIr(other)));
  }
  eq(other: IntLike): BoolExpr {
    return new BoolExpr(bin("eq", this.ir, toIr(other)));
  }
  neq(other: IntLike): BoolExpr {
    return this.eq(other).not();
  }
  lt(other: IntLike): BoolExpr {
    return new BoolExpr(bin("lt", this.ir, toIr(other)));
  }
  lte(other: IntLike): BoolExpr {
    return new BoolExpr(bin("lte", this.ir, toIr(other)));
  }
  gt(other: IntLike): BoolExpr {
    return new BoolExpr(bin("lt", toIr(other), this.ir));
  }
  gte(other: IntLike): BoolExpr {
    return new BoolExpr(bin("lte", toIr(other), this.ir));
  }
}

export class EnumExpr<V extends string> extends Sym {
  declare private readonly brand: V;
  eq(other: V | EnumExpr<V>): BoolExpr {
    return new BoolExpr(bin("eq", this.ir, toIr(other)));
  }
  neq(other: V | EnumExpr<V>): BoolExpr {
    return this.eq(other).not();
  }
}

export class StateExpr<S extends string> {
  is(state: S): BoolExpr {
    return new BoolExpr(bin("eq", { kind: "state" }, { kind: "lit", value: state }));
  }
}

function symbols<P extends Params>(params: P, ref: "ctx" | "param"): SymbolsOf<P> {
  const out: Record<string, Sym> = {};
  for (const [name, type] of Object.entries(params)) {
    const ir: Expr = { kind: ref, name };
    out[name] =
      type.kind === "bool"
        ? new BoolExpr(ir)
        : type.kind === "int"
          ? new IntExpr(ir)
          : new EnumExpr(ir);
  }
  return out as SymbolsOf<P>;
}

// ---------- Transition builder ----------

type Updates<C> = { [K in keyof C]?: LikeOf<C[K]> };
type ArgsOf<D> = D extends EffectDef<infer P> ? { [K in keyof P]: LikeOf<P[K]> } : never;

/** An immutable transition. `S` collects the target names, so `machine()` can check them. */
export class Tx<S extends string, C, Eff> {
  declare readonly targets?: S;
  declare private readonly types?: [C, Eff];

  constructor(readonly def: Transition) {}

  goto<const T extends string>(target: T): Tx<S | T, C, Eff> {
    return new Tx({ ...this.def, target });
  }

  set(updates: Updates<C>): Tx<S, C, Eff> {
    const ir: Record<string, Expr> = { ...this.def.updates };
    for (const [name, value] of Object.entries(updates)) ir[name] = toIr(value as Sym | Value);
    return new Tx({ ...this.def, updates: ir });
  }

  run<K extends keyof Eff & string>(name: K, args: ArgsOf<Eff[K]>): Tx<S, C, Eff> {
    const ir: Record<string, Expr> = {};
    for (const [param, value] of Object.entries(args as object))
      ir[param] = toIr(value as Sym | Value);
    const call: EffectCall = { name, args: ir };
    return new Tx({ ...this.def, effects: [...this.def.effects, call] });
  }
}

type TxList<S extends string, C, Eff> = Tx<S, C, Eff> | readonly Tx<S, C, Eff>[];

type Handler<S extends string, C, P, Eff> =
  | TxList<S, C, Eff>
  | ((args: { ctx: SymbolsOf<C>; event: SymbolsOf<P> }) => TxList<S, C, Eff>);

type StateConfig<S extends string, C, Ev, Eff> =
  | { type: "final" }
  | { type?: "normal"; on?: { [E in keyof Ev]?: Handler<S, C, Ev[E], Eff> } };

export interface MachineConfig<S extends string, C, Ev, Eff> {
  context: ValuesOf<C>;
  initial: NoInfer<S>;
  states: { [K in S]: StateConfig<NoInfer<S>, C, Ev, Eff> };
  invariants?: Record<
    string,
    (args: { state: StateExpr<NoInfer<S>>; ctx: SymbolsOf<C> }) => BoolExpr
  >;
}

export interface VeriMachine<S extends string, C, E, Eff> {
  readonly ir: Machine;
  /** Type-only. Carries the machine's types to `createActor`. */
  readonly types?: { states: S; context: C; events: E; effects: Eff };
}

// ---------- setup ----------

export function setup<
  const C extends Params = {},
  const E extends Record<string, Params> = {},
  const Eff extends Effects = {},
>(decl: { context?: C; events?: E; effects?: Eff }) {
  const contextTypes = (decl.context ?? {}) as C;
  const eventTypes = (decl.events ?? {}) as E;
  const effectDefs = (decl.effects ?? {}) as Eff;

  const resultEvents = new Set<string>();
  for (const [name, def] of Object.entries(effectDefs)) {
    for (const result of def.results) {
      if (result in eventTypes) {
        throw new Error(`Effect "${name}": result "${result}" is also declared as an event`);
      }
      resultEvents.add(result);
    }
  }
  const allEvents: Record<string, Params> = { ...eventTypes };
  for (const result of resultEvents) allEvents[result] = {};

  const empty = (): Tx<never, C, Eff> => new Tx({ guard: TRUE, updates: {}, effects: [] });

  function machine<const S extends string>(
    config: MachineConfig<S, C, AllEvents<E, Eff>, Eff>,
  ): VeriMachine<S, C, E, Eff> {
    const states: Record<string, StateNode> = {};
    for (const [name, node] of Object.entries(config.states) as [
      string,
      StateConfig<S, C, any, Eff>,
    ][]) {
      if (node.type === "final") {
        states[name] = { final: true, on: {} };
        continue;
      }
      const on: Record<string, Transition[]> = {};
      for (const [event, handler] of Object.entries(node.on ?? {})) {
        const params = allEvents[event];
        if (!params) throw new Error(`State "${name}": unknown event "${event}"`);
        const result =
          typeof handler === "function"
            ? handler({ ctx: symbols(contextTypes, "ctx"), event: symbols(params, "param") })
            : handler;
        const list = (Array.isArray(result) ? result : [result]) as Tx<string, C, Eff>[];
        on[event] = list.map((tx) => tx.def);
      }
      states[name] = { final: false, on };
    }

    const invariants: Record<string, Expr> = {};
    for (const [name, fn] of Object.entries(config.invariants ?? {})) {
      invariants[name] = fn({ state: new StateExpr<S>(), ctx: symbols(contextTypes, "ctx") }).ir;
    }

    const context: Machine["context"] = {};
    for (const [name, type] of Object.entries(contextTypes)) {
      context[name] = { type, initial: (config.context as Record<string, Value>)[name]! };
    }

    const effects: Machine["effects"] = {};
    for (const [name, def] of Object.entries(effectDefs)) {
      effects[name] = { params: def.params, results: def.results };
    }

    const ir: Machine = {
      context,
      events: eventTypes,
      effects,
      initial: config.initial,
      states,
      invariants,
    };
    validate(ir);
    return { ir };
  }

  return {
    machine,
    when: (guard: BoolLike) =>
      new Tx<never, C, Eff>({ guard: toIr(guard), updates: {}, effects: [] }),
    goto: <const T extends string>(target: T) => empty().goto(target),
    set: (updates: Updates<C>) => empty().set(updates),
    run: <K extends keyof Eff & string>(name: K, args: ArgsOf<Eff[K]>) => empty().run(name, args),
  };
}

// Types catch most of these. This check also covers callers that bypass the types.
function validate(m: Machine): void {
  if (!(m.initial in m.states)) throw new Error(`Initial state "${m.initial}" does not exist`);
  for (const [name, { type, initial }] of Object.entries(m.context)) {
    if (!inDomain(type, initial))
      throw new Error(`Context "${name}": initial value ${initial} is not in its type`);
  }
  for (const [state, node] of Object.entries(m.states)) {
    for (const [event, list] of Object.entries(node.on)) {
      for (const t of list) {
        const where = `State "${state}", event "${event}"`;
        if (t.target !== undefined && !(t.target in m.states)) {
          throw new Error(`${where}: target "${t.target}" does not exist`);
        }
        for (const key of Object.keys(t.updates)) {
          if (!(key in m.context)) throw new Error(`${where}: unknown context field "${key}"`);
        }
        for (const call of t.effects) {
          const def = m.effects[call.name];
          if (!def) throw new Error(`${where}: unknown effect "${call.name}"`);
          const given = Object.keys(call.args).sort().join();
          const wanted = Object.keys(def.params).sort().join();
          if (given !== wanted)
            throw new Error(`${where}: effect "${call.name}" needs args {${wanted}}`);
        }
      }
    }
  }
}
