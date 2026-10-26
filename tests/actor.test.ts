import { expect, test, vi } from "vite-plus/test";
import { checkout } from "../examples/checkout.machine.ts";
import { createActor } from "../src/index.ts";

test("pays after auth when the bank accepts", async () => {
  const charged: number[] = [];

  const actor = createActor(checkout, {
    effects: {
      charge: async ({ amount }) => {
        charged.push(amount);

        return "CHARGED";
      },
    },
  });

  actor.send({ type: "PAY", amount: 10 });
  expect(actor.getSnapshot().value).toBe("cart"); // guard: not authorized

  actor.send({ type: "AUTH" });
  actor.send({ type: "PAY", amount: 10 });
  expect(actor.getSnapshot()).toMatchObject({ value: "paying", context: { attempts: 1 } });

  await vi.waitFor(() =>
    expect(actor.getSnapshot()).toMatchObject({ value: "paid", status: "done", pending: [] }),
  );
  expect(charged).toEqual([10]);
});

test("stops retrying after three declines", async () => {
  const actor = createActor(checkout, { effects: { charge: async () => "DECLINED" } });
  actor.send({ type: "AUTH" });

  for (let i = 1; i <= 4; i++) {
    actor.send({ type: "PAY", amount: 0 });
    await vi.waitFor(() => expect(actor.getSnapshot().value).toBe("cart"));
  }

  expect(actor.getSnapshot().context.attempts).toBe(3);
});

test("rejects result events sent from outside", () => {
  const actor = createActor(checkout, { effects: { charge: async () => "CHARGED" } });
  // @ts-expect-error result events are not external events
  expect(() => actor.send({ type: "CHARGED" })).toThrow(/effect result/);
});
