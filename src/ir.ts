// The intermediate representation. The DSL builds it; the interpreter and the TLA+ emitter read it.

export type Value = boolean | number | string;

export type ValueType =
  | { kind: "bool" }
  | { kind: "int"; min: number; max: number; values?: readonly number[] }
  | { kind: "enum"; values: readonly string[] };

export type BinaryOp = "and" | "or" | "implies" | "eq" | "lt" | "lte" | "add" | "sub";

export type Expr =
  | { kind: "lit"; value: Value }
  | { kind: "ctx"; name: string }
  | { kind: "param"; name: string }
  | { kind: "state" }
  | { kind: "not"; arg: Expr }
  | { kind: BinaryOp; left: Expr; right: Expr };

export interface EffectCall {
  name: string;
  args: Record<string, Expr>;
}

export interface Transition {
  guard: Expr;
  target?: string;
  updates: Record<string, Expr>;
  effects: EffectCall[];
}

export interface StateNode {
  final: boolean;
  on: Record<string, Transition[]>;
}

export interface Machine {
  context: Record<string, { type: ValueType; initial: Value }>;
  events: Record<string, Record<string, ValueType>>;
  effects: Record<string, { params: Record<string, ValueType>; results: readonly string[] }>;
  initial: string;
  states: Record<string, StateNode>;
  invariants: Record<string, Expr>;
  /** Most effects that can be pending at once. More is a bound violation. */
  maxPending: number;
}

/** TLC integers are 32-bit. Every int value and every intermediate result must fit. */
export const INT_MIN = -(2 ** 31);

export const INT_MAX = 2 ** 31 - 1;

export const TRUE: Expr = { kind: "lit", value: true };

/** All values of a finite type, in a fixed order. */
export function domain(type: ValueType): readonly Value[] {
  switch (type.kind) {
    case "bool":
      return [false, true];
    case "enum":
      return type.values;
    case "int": {
      if (type.values) return type.values;
      const out: number[] = [];

      for (let i = type.min; i <= type.max; i++) out.push(i);

      return out;
    }
  }
}

export const isBool = (v: Value): v is boolean => v === true || v === false;

// Number.isInteger and String() do not coerce, so both checks are exact for Value.
export const isInt = (v: Value): v is number => Number.isInteger(v);

export const isStr = (v: Value): v is string => String(v) === v;

/**
 * An empty dictionary without a prototype. Writes of user keys such as "__proto__" then
 * create own properties instead of changing the prototype.
 */
export function dict<T>(): Record<string, T> {
  // SAFETY: an object without a prototype is a valid empty Record.
  return Object.create(null) as Record<string, T>;
}

/** Freezes plain data and everything it contains. */
export function deepFreeze<T>(value: T): T {
  // Object(x) === x only for objects, so primitives return here.
  if (Object(value) !== value) return value;

  // SAFETY: the check above proves `value` is an object.
  for (const child of Object.values(value as object)) deepFreeze(child);

  return Object.freeze(value);
}

/** Own-property lookup, so keys such as "toString" do not hit Object.prototype. */
export function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function inDomain(type: ValueType, value: Value): boolean {
  switch (type.kind) {
    case "bool":
      return isBool(value);
    case "enum":
      return isStr(value) && type.values.includes(value);
    case "int":
      return (
        isInt(value) &&
        value >= type.min &&
        value <= type.max &&
        (!type.values || type.values.includes(value))
      );
  }
}
