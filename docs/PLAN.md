# Verified state machines — MVP plan

## Goal

An XState-style TS library. The user writes one machine. The library runs it, and it proves invariants with TLC.
The TS interpreter and the TLA+ spec must give identical state graphs.

## Syntax (option A, with `setup`)

`setup()` fixes the context, event and effect types first, so the builders are fully typed (like XState v5).

```ts
const { machine, when, goto, set } = setup({
  context: { authorized: bool(), attempts: int(0, 3) },
  events: { AUTH: {}, PAY: { amount: oneOf(0, 10) } },
  effects: {
    charge: effect({ amount: int(0, { max: 10 }) }, { results: ["CHARGED", "DECLINED"] }),
  },
});

export const checkout = machine({
  context: { authorized: false, attempts: 0 }, // initial values, typed by setup()
  initial: "cart",
  states: {
    cart: {
      on: {
        AUTH: set({ authorized: true }),
        PAY: ({ ctx, event }) => [
          when(ctx.authorized.and(ctx.attempts.lt(3)))
            .goto("paying")
            .set({ attempts: ctx.attempts.add(1) })
            .run("charge", { amount: event.amount }),
        ],
      },
    },
    paying: { on: { CHARGED: goto("paid"), DECLINED: goto("cart") } },
    paid: { type: "final" },
  },
  invariants: {
    noPayWithoutAuth: ({ state, ctx }) => state.is("paid").implies(ctx.authorized),
  },
});

const actor = createActor(checkout, {
  effects: {
    charge: async ({ amount }) => ((await bank.charge(amount)).ok ? "CHARGED" : "DECLINED"),
  },
});
```

Transition functions run once, at definition time, with symbolic `ctx` and `event` proxies. They return IR, not values.
Plain JS operators on symbolic values (`ctx.attempts + 1`, `ctx.n < 3`) are type errors.
`if (ctx.authorized)` is NOT caught (objects are always truthy); a lint rule can catch it later.
Effect implementations must return a Promise: TS 7 widens literal results in `R | Promise<R>`.

## Decisions (defaults; change if needed)

| Topic                | Decision                                                                                                                            | Reason                                                                                                                                                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Branching            | Array of guarded transitions, first match wins                                                                                      | Same as XState. TLA+ emits transition i as `¬g1 ∧ … ∧ ¬g(i-1) ∧ g_i`, in that order: TLC evaluates `∧` left to right and stops early, like the interpreter's `find`, so a later guard is never evaluated (and cannot overflow) when an earlier one is true |
| Effect results       | Declared on the effect                                                                                                              | The model then knows which events the environment can send back                                                                                                                                                                                            |
| Result events        | Only the environment sends them, by resolving a pending effect                                                                      | Stops impossible traces such as `CHARGED` without `charge`                                                                                                                                                                                                 |
| Hierarchy / parallel | Not in MVP                                                                                                                          | Later: flatten to the same IR                                                                                                                                                                                                                              |
| Backend              | Emit TLA+ directly, run TLC                                                                                                         | Users never read the spec. TLC gives exhaustive checks, liveness, and `-dump dot` for graph equivalence. Quint/Apalache later.                                                                                                                             |
| Int overflow         | Assignment outside `min..max` is a verification error. All ints and intermediate results are 32-bit, like TLC; overflow is an error | Same as a TLA+ `TypeOK` invariant                                                                                                                                                                                                                          |
| Ignored events       | No state change, no graph edge                                                                                                      | Same as XState                                                                                                                                                                                                                                             |
| Deadlock             | A non-final state with no enabled event and no pending effect                                                                       |                                                                                                                                                                                                                                                            |

## Semantics (identical in interpreter and TLA+)

State = `{ value, ctx, pending }`. `pending` is a bounded bag of effect calls (`maxPending` on the machine, default 4; overflow is a `DomainError`, in the runtime and the checker alike). Snapshots are deeply frozen.

Every `DomainError` (value outside its type, int overflow, `maxPending` exceeded) stops the step before a new state exists.
The emitter must encode each one as a TLC `Assert` inside the action, with an explicit range check before each `+`/`-`, so TLC fails at the same step with the same trace. It must not rely on TLC's own overflow error or on a `TypeOK` invariant, which fail at a different point.

Canonical state (for M2 and M4): context keys in declaration order, effect args in parameter declaration order (the interpreter already builds them that way), `pending` sorted.

Next-state relation is the union of:

1. **External event** `e` with payload `p` from its finite domain: take the first transition in `states[value].on[e]` whose guard is true. Evaluate all updates against the old ctx. Set the target. Add the effects to `pending`.
2. **Effect result**: remove one pending call `c`, choose any `r` in `c.results`, and handle `r` as in step 1.

## IR

```ts
type Type =
  | { kind: "bool" }
  | { kind: "int"; min: number; max: number }
  | { kind: "enum"; values: string[] };
type Expr =
  | { kind: "lit"; value: boolean | number | string }
  | { kind: "ctx"; name: string }
  | { kind: "param"; name: string }
  | { kind: "state" }
  | { kind: "not"; arg: Expr }
  | {
      kind: "and" | "or" | "implies" | "eq" | "lt" | "lte" | "add" | "sub";
      left: Expr;
      right: Expr;
    };
type Transition = {
  guard: Expr;
  target?: string;
  updates: Record<string, Expr>;
  effects: { name: string; args: Record<string, Expr> }[];
};
type Machine = {
  context: Record<string, { type: Type; initial: Expr }>;
  events: Record<string, Record<string, Type>>;
  effects: Record<string, { params: Record<string, Type>; results: string[] }>;
  initial: string;
  states: Record<string, { final?: boolean; on: Record<string, Transition[]> }>;
  invariants: Record<string, Expr>;
};
```

## Modules

| File                 | Job                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------- |
| `src/ir.ts`          | IR types                                                                            |
| `src/dsl.ts`         | `setup`, builders, symbolic proxies, type inference                                 |
| `src/eval.ts`        | Evaluate `Expr`                                                                     |
| `src/interpreter.ts` | `initial`, `step`, `enabledEvents`                                                  |
| `src/actor.ts`       | `createActor`: mailbox, subscribers, effect runner                                  |
| `src/explore.ts`     | BFS state graph, invariants, deadlocks, unreachable states, shortest counterexample |
| `src/tla/emit.ts`    | IR → `.tla` + `.cfg`                                                                |
| `src/tla/run.ts`     | Run TLC, parse violations, parse DOT graph                                          |
| `src/tla/compare.ts` | Compare graphs by canonical state keys                                              |
| `src/cli.ts`         | `check <file.machine.ts>`                                                           |
| `examples/`          | `checkout.machine.ts` + copies with planted bugs                                    |

## Milestones

| #   | Work                               | Done when                                                                                                                                                                |
| --- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M1  | IR, DSL, types, interpreter, actor | Checkout example runs; misuse fails `tsc` (`@ts-expect-error` file)                                                                                                      |
| M2  | Explorer                           | Finds all planted bugs, with shortest traces                                                                                                                             |
| M3  | TLA+ emitter + TLC                 | TLC reports the same violations as M2                                                                                                                                    |
| M4  | Graph equivalence                  | Graphs are identical for all examples; a planted emitter bug is caught                                                                                                   |
| M5  | Later                              | Liveness + fairness, nested/parallel states, Quint/Apalache, TS-subset front end, React hook                                                                             |
| M5a | Result payloads                    | Result events carry a payload with a finite type, e.g. `results: { CHARGED: { total: int(0, 100) } }`. The checker tries every value.                                    |
| M5b | `opaque()` escape hatch            | `set({ risk: opaque(int(0, 3), (ctx) => scoreRisk(ctx)) })`: the runtime runs the function; the checker tries every value of the type. Sound, but can give false alarms. |

## Tests

Integration tests only: run each example through `check` and assert the reported result (pass, or which invariant failed).
No snapshot tests of the emitted TLA+.

## Tooling

TS with Vite+ (`vp`, `vp test`). TLC needs Java 17+ and `tla2tools.jar`.

## Known gaps (after M1)

| Gap                                                                                    | Effect                                                                                                                     | Possible fix                                                                                               |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `if (ctx.authorized)` / `ctx.ok && x` compile                                          | Objects are always truthy, so the true branch is always taken, silently. `+`, `<` etc. are caught by types and at runtime. | Lint rule: no symbolic values in `if`, `&&`, `\|\|`, `?:`                                                  |
| Bad target / unknown event errors land on the event key (`GO:`), not on `goto("nope")` | Message is still clear: `Tx<"nope"> is not assignable to Handler<"a">`                                                     | Pass state names into handlers, or a custom error type                                                     |
| An effect that throws stays pending forever                                            | The model assumes every effect returns a declared result, so runtime and model differ                                      | Require an error result (e.g. `onError: "DECLINED"`), or make `results` include a failure event by default |
| Effects must return a Promise                                                          | `R \| Promise<R>` widens literals in TS 7 async functions                                                                  | Recheck in later TS versions                                                                               |
| `run(name, args)` with a union of effect names                                         | `args` is not tied to the chosen name; a mismatch throws at `machine()` time, not at compile time                          | Accept a union of correlated `[name, args]` tuples                                                         |
