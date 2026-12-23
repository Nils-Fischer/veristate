import { afterEach, expect, test, vi } from "vite-plus/test";
import { bank } from "../examples/bank.ts";
import { checkout } from "../examples/checkout.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

/** A bank with bad connections. `arrive` delivers a request, `reply` its answer. */
const slowBank = () => {
  const payments = new Map<string, "charged" | "void">();
  const requests = new Map<string, { arrive: () => void; reply: () => void }>();
  let lostVoids = 1;

  vi.useFakeTimers();
  vi.spyOn(bank, "charge").mockImplementation(
    (id) =>
      new Promise((resolve) => {
        requests.set(id, {
          arrive: () => void (payments.has(id) || payments.set(id, "charged")),
          reply: () => resolve({ ok: payments.get(id) === "charged", receipt: `r-${id}` }),
        });
      }),
  );
  vi.spyOn(bank, "void").mockImplementation(async (id) => {
    payments.set(id, "void");

    if (lostVoids-- > 0) throw new Error("the reply is lost");
  });

  return { payments, request: (id: string) => requests.get(id) };
};

const pay = async (payment: string) => {
  const running = checkout.start({ onFailure: () => {} });
  running.send("AUTH");
  running.send("PAY", { amount: 5, payment });
  await settle();

  return running;
};

test("cancelling one order leaves a paid order alone", async () => {
  const { payments, request } = slowBank();
  const first = await pay("one");
  const second = await pay("two");

  request("one")?.arrive();
  request("one")?.reply();
  request("two")?.arrive();
  await settle();
  second.send("CANCEL");
  await settle();

  expect(first.current).toMatchObject({ state: "paid", receipt: "r-one" });
  expect(second.current).toMatchObject({ state: "cart", attempts: 1 });
  expect(Object.fromEntries(payments)).toEqual({ one: "charged", two: "void" });
});

test("a payment that was cancelled or timed out costs nothing, whenever it arrives", async () => {
  for (const end of ["cancel", "timeout"]) {
    for (const arrives of ["before", "after"]) {
      const { payments, request } = slowBank();
      const running = await pay("one");

      if (arrives === "before") request("one")?.arrive();

      if (end === "cancel") running.send("CANCEL");
      else await vi.advanceTimersByTimeAsync(10_000);

      await settle();
      request("one")?.arrive();
      request("one")?.reply();
      await settle();
      expect(running.current).toMatchObject({ state: "cart", attempts: 1 });
      expect(payments.get("one")).toBe("void");
    }
  }
});
