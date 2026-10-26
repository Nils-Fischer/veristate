// The user-facing DSL. Transition functions run once, at definition time, with symbolic
// values. They return IR, not runtime values.

import { INT_MAX, INT_MIN, TRUE, deepFreeze, dict, own } from "./ir.ts";
import type { BinaryOp, EffectCall, Expr, Machine, StateNode, Transition, Value } from "./ir.ts";
import { validate } from "./validate.ts";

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

const isInt32 = (n: number) => Number.isInteger(n) && n >= INT_MIN && n <= INT_MAX;

export function int(min: number, max: number): IntType {
  if (!isInt32(min) || !isInt32(max) || min > max) {
    throw new RangeError(`int(${min}, ${max}): bounds must be 32-bit integers with min <= max`);
  }

  return { kind: "int", min, max };
}

/** An int that can only take the listed values. Use it to keep event payload domains small. */
export function oneOf(...values: number[]): IntType {
  if (values.length === 0 || !values.every(isInt32)) {
    throw new RangeError("oneOf(): give at least one 32-bit integer");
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
export type AllEvents<E, Eff> = E & { [R in ResultsOf<Eff>]: Record<never, never> };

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
  const out = dict<Sym>();

  for (const [name, type] of Object.entries(params)) {
    const ir: Expr = { kind: ref, name };
    out[name] =
      type.kind === "bool"
        ? new BoolExpr(ir)
        : type.kind === "int"
          ? new IntExpr(ir)
          : new EnumExpr(ir);
  }

  // SAFETY: `out` has one symbol per param, and its class matches the param type.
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
    const ir = Object.assign(dict<Expr>(), this.def.updates);

    // SAFETY: Updates<C> maps each context field to a symbol or a literal value.
    for (const [name, value] of Object.entries(updates as Record<string, Sym | Value>))
      ir[name] = toIr(value);

    return new Tx({ ...this.def, updates: ir });
  }

  run<K extends keyof Eff & string>(name: K, args: ArgsOf<Eff[K]>): Tx<S, C, Eff> {
    const ir = dict<Expr>();

    // SAFETY: ArgsOf<D> maps each effect param to a symbol or a literal value.
    for (const [param, value] of Object.entries(args as Record<string, Sym | Value>))
      ir[param] = toIr(value);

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
  /** Most effects that can be pending at once. More is a bound violation. Default: 4. */
  maxPending?: number;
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
  // SAFETY: each type parameter defaults to {} when its declaration is omitted.
  const contextTypes = (decl.context ?? {}) as C;
  // SAFETY: as above.
  const eventTypes = (decl.events ?? {}) as E;
  // SAFETY: as above.
  const effectDefs = (decl.effects ?? {}) as Eff;

  const resultEvents = new Set<string>();

  for (const [name, def] of Object.entries(effectDefs)) {
    for (const result of def.results) {
      if (Object.hasOwn(eventTypes, result)) {
        throw new Error(`Effect "${name}": result "${result}" is also declared as an event`);
      }

      resultEvents.add(result);
    }
  }

  const allEvents = new Map<string, Params>(Object.entries(eventTypes));

  for (const result of resultEvents) allEvents.set(result, {});

  const empty = (): Tx<never, C, Eff> => new Tx({ guard: TRUE, updates: {}, effects: [] });

  function machine<const S extends string>(
    config: MachineConfig<S, C, AllEvents<E, Eff>, Eff>,
  ): VeriMachine<S, C, E, Eff> {
    const states = dict<StateNode>();

    // SAFETY: MachineConfig types `states` as one StateConfig per state name.
    for (const [name, node] of Object.entries(config.states) as [
      string,
      StateConfig<S, C, any, Eff>,
    ][]) {
      if (node.type === "final") {
        states[name] = { final: true, on: dict() };
        continue;
      }

      const on = dict<Transition[]>();

      for (const [event, handler] of Object.entries(node.on ?? {})) {
        const params = allEvents.get(event);

        if (!params) throw new Error(`State "${name}": unknown event "${event}"`);

        if (handler === undefined) continue;

        const result = isTxList(handler)
          ? handler
          : handler({ ctx: symbols(contextTypes, "ctx"), event: symbols(params, "param") });

        const list: readonly Tx<string, C, Eff>[] = Array.isArray(result) ? result : [result];

        on[event] = list.map((tx) => tx.def);
      }

      states[name] = { final: false, on };
    }

    const invariants = dict<Expr>();

    for (const [name, fn] of Object.entries(config.invariants ?? {})) {
      invariants[name] = fn({ state: new StateExpr<S>(), ctx: symbols(contextTypes, "ctx") }).ir;
    }

    const context: Machine["context"] = dict();
    // SAFETY: ValuesOf<C> holds one value per context field.
    const initialValues = config.context as Record<string, Value>;

    for (const [name, type] of Object.entries(contextTypes)) {
      // A missing value stays undefined here, and validate() rejects it.
      context[name] = { type, initial: own(initialValues, name)! };
    }

    const effects: Machine["effects"] = dict();

    for (const [name, def] of Object.entries(effectDefs)) {
      effects[name] = { params: def.params, results: def.results };
    }

    // A deep copy, so later changes to the user's declarations cannot reach validated IR.
    const ir: Machine = deepFreeze(
      structuredClone({
        context,
        events: eventTypes,
        effects,
        initial: config.initial,
        states,
        invariants,
        maxPending: config.maxPending ?? 4,
      }),
    );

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

// Anything else is a handler function. Unlike `instanceof Function`, this also accepts
// functions from other realms.
function isTxList<S extends string, C, Eff>(
  handler: TxList<S, C, Eff> | ((args: never) => TxList<S, C, Eff>),
): handler is TxList<S, C, Eff> {
  return handler instanceof Tx || Array.isArray(handler);
}
