import type { Expr, Value } from "./ir.ts";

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
      return env.ctx[e.name]!;
    case "param":
      return env.params[e.name]!;
    case "state":
      return env.state;
    case "not":
      return !evaluate(e.arg, env);
    case "and":
      return Boolean(evaluate(e.left, env)) && Boolean(evaluate(e.right, env));
    case "or":
      return Boolean(evaluate(e.left, env)) || Boolean(evaluate(e.right, env));
    case "implies":
      return !evaluate(e.left, env) || Boolean(evaluate(e.right, env));
    case "eq":
      return evaluate(e.left, env) === evaluate(e.right, env);
    case "lt":
      return (evaluate(e.left, env) as number) < (evaluate(e.right, env) as number);
    case "lte":
      return (evaluate(e.left, env) as number) <= (evaluate(e.right, env) as number);
    case "add":
      return (evaluate(e.left, env) as number) + (evaluate(e.right, env) as number);
    case "sub":
      return (evaluate(e.left, env) as number) - (evaluate(e.right, env) as number);
  }
}
