// Checks a Machine IR before use. The DSL types catch most of this; this check also covers
// IR that bypassed them, such as an expression captured in one event and reused in another.

import { INT_MAX, INT_MIN, inDomain, isBool, isInt, isStr, own } from "./ir.ts";
import type { Expr, Machine, ValueType } from "./ir.ts";

/** Expression types. Enum values and state names are both strings. */
type Kind = "bool" | "int" | "str";

interface Scope {
  machine: Machine;
  params: Record<string, ValueType>;
  where: string;
}

const NO_PARAMS: Record<string, ValueType> = {};

export function validate(m: Machine): void {
  if (!own(m.states, m.initial)) throw new Error(`Initial state "${m.initial}" does not exist`);

  if (!Number.isInteger(m.maxPending) || m.maxPending < 0) {
    throw new Error(`maxPending must be a non-negative integer, got ${m.maxPending}`);
  }

  const types = [
    ...Object.values(m.context).map((c) => c.type),
    ...Object.values(m.events).flatMap((p) => Object.values(p)),
    ...Object.values(m.effects).flatMap((e) => Object.values(e.params)),
  ];

  for (const type of types) checkType(type);

  for (const [event, params] of Object.entries(m.events)) {
    // Actors take events as { type, ...payload }, so a param named "type" could never be sent.
    if (Object.hasOwn(params, "type"))
      throw new Error(`Event "${event}": a param cannot be named "type"`);
  }

  for (const [name, { type, initial }] of Object.entries(m.context)) {
    if (!inDomain(type, initial)) {
      throw new Error(`Context "${name}": initial value ${initial} is not in its type`);
    }
  }

  for (const [state, node] of Object.entries(m.states)) {
    for (const [event, list] of Object.entries(node.on)) {
      const params = own(m.events, event) ?? (isResult(m, event) ? NO_PARAMS : undefined);
      const where = `State "${state}", event "${event}"`;

      if (!params) throw new Error(`${where}: unknown event`);

      const scope: Scope = { machine: m, params, where };

      for (const t of list) {
        expect(t.guard, "bool", scope, "guard");

        if (t.target !== undefined && !own(m.states, t.target)) {
          throw new Error(`${where}: target "${t.target}" does not exist`);
        }

        for (const [field, expr] of Object.entries(t.updates)) {
          const def = own(m.context, field);

          if (!def) throw new Error(`${where}: unknown context field "${field}"`);

          expectType(expr, def.type, scope, `context field "${field}"`);
        }

        for (const call of t.effects) {
          const def = own(m.effects, call.name);

          if (!def) throw new Error(`${where}: unknown effect "${call.name}"`);

          const wanted = Object.keys(def.params);

          const exact =
            Object.keys(call.args).length === wanted.length &&
            wanted.every((key) => Object.hasOwn(call.args, key));

          if (!exact) {
            throw new Error(`${where}: effect "${call.name}" needs args {${wanted.join()}}`);
          }

          for (const [arg, expr] of Object.entries(call.args)) {
            expectType(expr, own(def.params, arg)!, scope, `effect "${call.name}" arg "${arg}"`);
          }
        }
      }
    }
  }

  for (const [name, expr] of Object.entries(m.invariants)) {
    expect(
      expr,
      "bool",
      { machine: m, params: NO_PARAMS, where: `Invariant "${name}"` },
      "formula",
    );
  }
}

const isInt32 = (n: number) => Number.isInteger(n) && n >= INT_MIN && n <= INT_MAX;

function checkType(type: ValueType): void {
  switch (type.kind) {
    case "bool":
      return;
    case "enum":
      // for...of visits holes in sparse arrays; every() would skip them.
      if (type.values.length === 0) throw new Error("enum type needs at least one value");

      for (const v of type.values) {
        if (!isStr(v)) throw new Error("enum values must all be strings");
      }

      return;
    case "int": {
      const { min, max, values } = type;

      if (!isInt32(min) || !isInt32(max) || min > max) {
        throw new Error(`int(${min}, ${max}): bounds must be 32-bit integers with min <= max`);
      }

      if (!values) return;

      if (values.length === 0) throw new Error(`int(${min}, ${max}): explicit values are empty`);

      for (const v of values) {
        if (!isInt32(v) || v < min || v > max) {
          throw new Error(`int(${min}, ${max}): explicit value ${v} is not in the bounds`);
        }
      }
    }
  }
}

function isResult(m: Machine, event: string): boolean {
  return Object.values(m.effects).some((e) => e.results.includes(event));
}

function kindOfType(type: ValueType): Kind {
  return type.kind === "enum" ? "str" : type.kind;
}

function expect(e: Expr, kind: Kind, s: Scope, what: string): void {
  const actual = kindOf(e, s);

  if (actual !== kind) throw new Error(`${s.where}: ${what} must be ${kind}, got ${actual}`);
}

/** Like expect(), and a literal must also be in the type. */
function expectType(e: Expr, type: ValueType, s: Scope, what: string): void {
  expect(e, kindOfType(type), s, what);

  if (e.kind === "lit" && !inDomain(type, e.value)) {
    throw new Error(`${s.where}: ${what} = ${e.value} is not in its type`);
  }
}

function kindOf(e: Expr, s: Scope): Kind {
  switch (e.kind) {
    case "lit":
      if (isBool(e.value)) return "bool";

      if (isStr(e.value)) return "str";

      if (isInt(e.value) && e.value >= INT_MIN && e.value <= INT_MAX) return "int";
      throw new Error(`${s.where}: literal ${e.value} is not a 32-bit integer`);
    case "ctx": {
      const def = own(s.machine.context, e.name);

      if (!def) throw new Error(`${s.where}: unknown context field "${e.name}"`);

      return kindOfType(def.type);
    }

    case "param": {
      const type = own(s.params, e.name);

      if (!type) throw new Error(`${s.where}: this event has no param "${e.name}"`);

      return kindOfType(type);
    }

    case "state":
      return "str";
    case "not":
      expect(e.arg, "bool", s, "operand of not");

      return "bool";
    case "and":
    case "or":
    case "implies":
      expect(e.left, "bool", s, `left operand of ${e.kind}`);
      expect(e.right, "bool", s, `right operand of ${e.kind}`);

      return "bool";
    case "lt":
    case "lte":
    case "add":
    case "sub":
      expect(e.left, "int", s, `left operand of ${e.kind}`);
      expect(e.right, "int", s, `right operand of ${e.kind}`);

      return e.kind === "add" || e.kind === "sub" ? "int" : "bool";
    case "eq": {
      const left = kindOf(e.left, s);

      expect(e.right, left, s, "right operand of eq");
      checkMember(e.left, e.right, s);
      checkMember(e.right, e.left, s);

      return "bool";
    }
  }
}

/**
 * In `x == "lit"`, the string literal must be a possible value of x (a state name or an enum
 * value). Int literals outside x's range are allowed: such comparisons are valid, only constant.
 */
function checkMember(side: Expr, other: Expr, s: Scope): void {
  if (other.kind !== "lit" || !isStr(other.value)) return;

  if (side.kind === "state" && !own(s.machine.states, String(other.value))) {
    throw new Error(`${s.where}: "${other.value}" is not a state`);
  }

  const type =
    side.kind === "ctx"
      ? own(s.machine.context, side.name)?.type
      : side.kind === "param"
        ? own(s.params, side.name)
        : undefined;

  if (type && !inDomain(type, other.value)) {
    throw new Error(`${s.where}: ${other.value} is not a possible value here`);
  }
}
