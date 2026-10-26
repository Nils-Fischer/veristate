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
}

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

export function inDomain(type: ValueType, value: Value): boolean {
  switch (type.kind) {
    case "bool":
      return typeof value === "boolean";
    case "enum":
      return typeof value === "string" && type.values.includes(value);
    case "int":
      return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= type.min &&
        value <= type.max &&
        (!type.values || type.values.includes(value))
      );
  }
}
