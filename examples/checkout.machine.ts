import { bool, effect, int, oneOf, setup } from "../src/index.ts";

const { machine, when, goto, set } = setup({
  context: { authorized: bool(), attempts: int(0, 3) },
  events: { AUTH: {}, PAY: { amount: oneOf(0, 10) } },
  effects: { charge: effect({ amount: int(0, 10) }, { results: ["CHARGED", "DECLINED"] }) },
});

export const checkout = machine({
  context: { authorized: false, attempts: 0 },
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
