// Evaluates IR. validate() type-checks every expression first, so the guards below only
// fire on IR that bypassed validation.

import { INT_MAX, INT_MIN, isBool, isInt, own } from "./ir.ts";
import type { Expr, Value } from "./ir.ts";
import { DomainError } from "./errors.ts";

export interface Env {
  state: string;
  ctx: Record<string, Value>;
  params: Record<string, Value>;
}

export function evaluate(e: Expr, env: Env): Value {
  switch (e.kind) {
    case "lit":
      return e.value;
    case "ctx":
      return lookup(env.ctx, e.name, "context field");
    case "param":
      return lookup(env.params, e.name, "event param");
    case "state":
      return env.state;
    case "not":
      return !bool(e.arg, env);
    case "and":
      return bool(e.left, env) && bool(e.right, env);
    case "or":
      return bool(e.left, env) || bool(e.right, env);
    case "implies":
      return !bool(e.left, env) || bool(e.right, env);
    case "eq":
      return evaluate(e.left, env) === evaluate(e.right, env);
    case "lt":
      return int(e.left, env) < int(e.right, env);
    case "lte":
      return int(e.left, env) <= int(e.right, env);
    case "add":
      return checked(int(e.left, env) + int(e.right, env));
    case "sub":
      return checked(int(e.left, env) - int(e.right, env));
  }
}

function lookup(record: Record<string, Value>, name: string, what: string): Value {
  const value = own(record, name);

  if (value === undefined) throw new TypeError(`Unknown ${what} "${name}"`);

  return value;
}

function bool(e: Expr, env: Env): boolean {
  const value = evaluate(e, env);

  if (!isBool(value)) throw new TypeError(`Expected a boolean, got ${value}`);

  return value;
}

function int(e: Expr, env: Env): number {
  const value = evaluate(e, env);

  if (!isInt(value)) throw new TypeError(`Expected an integer, got ${value}`);

  return value;
}

// Inputs are 32-bit, so JS computes the exact result; reject it if TLC would overflow.
function checked(n: number): number {
  if (n < INT_MIN || n > INT_MAX) throw new DomainError(`Integer overflow: ${n}`);

  return n;
}
