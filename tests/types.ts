// Compile-time checks: each @ts-expect-error must fail to type-check. Checked by `vp check`.
import { bool, effect, int, setup } from "../src/index.ts";

const { machine, when, goto } = setup({
  context: { ok: bool(), n: int(0, 3) },
  events: { GO: { by: int(0, 1) } },
  effects: { ping: effect({ n: int(0, 3) }, { results: ["PONG"] }) },
});

const base = { context: { ok: false, n: 0 }, initial: "a" } as const;

machine({
  ...base,
  states: {
    a: {
      on: {
        GO: ({ ctx, event }) => [
          // @ts-expect-error JS operators on symbolic values
          when(ctx.n < 3).goto("b"),
          // @ts-expect-error unknown context field
          goto("b").set({ missing: 1 }),
          // @ts-expect-error wrong value type
          goto("b").set({ ok: 1 }),
          // @ts-expect-error unknown effect
          goto("b").run("pong", { n: 1 }),
          // @ts-expect-error missing effect arg
          goto("b").run("ping", {}),
          // @ts-expect-error unknown payload field
          goto("b").set({ n: event.amount }),
          when(ctx.ok.and(ctx.n.add(event.by).lte(3)))
            .goto("b")
            .set({ n: ctx.n.add(event.by) })
            .run("ping", { n: ctx.n }),
        ],
      },
    },
    b: { on: { PONG: goto("a") } },
  },
});

machine({
  ...base,
  states: {
    a: {
      on: {
        // @ts-expect-error unknown target
        GO: goto("nope"),
      },
    },
  },
});

machine({
  ...base,
  states: {
    a: {
      on: {
        // @ts-expect-error unknown event
        STOP: goto("a"),
      },
    },
  },
});

machine({
  ...base,
  // @ts-expect-error unknown initial state
  initial: "z",
  states: { a: {} },
});

machine({
  // @ts-expect-error wrong context value type
  context: { ok: 1, n: 0 },
  initial: "a",
  states: { a: {} },
});
