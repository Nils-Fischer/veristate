import { describe, expect, test } from "vite-plus/test";
import { checkout } from "../examples/checkout.ts";
import { bool, check, int, machine, oneOf } from "../src/index.ts";

const never = () => Promise.reject(new Error("the checker must not run call"));

test("passes the example and says what it assumed", () => {
  const result = check(checkout);

  expect(result).toMatchObject({
    status: "pass",
    notes: expect.arrayContaining(["PAY.amount: tested with 2 of 10000 values"]),
  });
});

describe("always", () => {
  test("finds the shortest way to break a rule", () => {
    const amount = int(0, 1);

    const shop = machine({
      events: { AUTH: {}, PAY: { amount } },
      initial: { state: "cart", authorized: false },
      states: {
        cart: {
          data: { authorized: bool() },
          on: {
            AUTH: (cart) => {
              cart.authorized = true;
            },
            PAY: (_, { amount }, to) => to.paying({ amount }), // forgot to check `authorized`
          },
        },
        paying: {
          data: { authorized: bool(), amount },
          run: { call: never, onSuccess: "paid", onError: "cart" },
        },
        paid: { data: { authorized: bool() } },
      },
      always: { noPayWithoutAuth: (s) => s.state !== "paid" || s.authorized },
    });

    expect(check(shop)).toMatchObject({
      status: "fail",
      rule: "noPayWithoutAuth",
      trace: ["PAY(amount: 0) → paying", "call succeeds → paid"],
    });
  });

  test("tries every value that call can return", () => {
    const size = oneOf("small", "large");

    const loader = machine({
      events: {},
      initial: { state: "loading" },
      states: {
        loading: {
          data: {},
          run: {
            result: { size },
            call: never,
            onSuccess: (_, { size }, to) => to.done({ size }),
            onError: "loading",
          },
        },
        done: { data: { size } },
      },
      always: { small: (s) => s.state !== "done" || s.size === "small" },
    });

    expect(check(loader)).toMatchObject({
      status: "fail",
      trace: ['call returns (size: "large") → done'],
    });
  });
});

describe("onSuccess", () => {
  /** Uploads three chunks, one by one. `last` is the count at which it stops. */
  const upload = (last: number) =>
    machine({
      events: {},
      initial: { state: "sending", sent: 0 },
      states: {
        sending: {
          data: { sent: int(0, 3) },
          run: {
            call: never,
            onSuccess: (data, _, to) => {
              data.sent += 1;

              return data.sent === last ? to.done() : to.sending();
            },
            onError: "failed",
          },
        },
        done: { data: { sent: int(0, 3) } },
        failed: { data: {} },
      },
      always: { sentAll: (s) => s.state !== "done" || s.sent === 3 },
      leadsTo: { ends: ["sending", ["done", "failed"]] },
    });

  test("is checked for real when it counts", () => {
    expect(check(upload(3)).status).toBe("pass");
    expect(check(upload(2))).toMatchObject({
      status: "fail",
      rule: "sentAll",
      trace: ["call succeeds → sending", "call succeeds → done"],
    });
    expect(check(upload(4))).toMatchObject({
      status: "fail",
      reason: "done.sent = 4 is outside its type",
    });
  });
});

describe("mistakes in handlers", () => {
  const counter = (step: (n: number) => number) =>
    machine({
      events: { ADD: {} },
      initial: { state: "on", n: 0 },
      states: {
        on: {
          data: { n: int(0, 2) },
          on: {
            ADD: (on) => {
              on.n = step(on.n);
            },
          },
        },
      },
    });

  test("finds a value outside its range", () => {
    expect(check(counter((n) => n + 1))).toMatchObject({
      status: "fail",
      reason: "on.n = 3 is outside its type",
      trace: ["ADD → on", "ADD → on", "ADD"],
    });
    expect(check(counter((n) => (n + 1) % 3)).status).toBe("pass");
  });

  test("finds a forgotten return", () => {
    const door = machine({
      events: { OPEN: {} },
      initial: { state: "closed" },
      states: {
        closed: {
          data: {},
          on: {
            OPEN: (_, __, to) => {
              to.open();
            },
          },
        },
        open: { data: {} },
      },
    });

    expect(check(door)).toMatchObject({
      status: "fail",
      reason: "closed.OPEN: to.open() was called but not returned",
    });
  });
});

describe("leadsTo", () => {
  /** Loads with retries. `limit` undefined: retries forever. */
  const loader = (limit: number | undefined) =>
    machine({
      events: {},
      initial: { state: "loading", tries: 0 },
      states: {
        loading: {
          data: { tries: int(0, 3) },
          run: {
            call: never,
            onSuccess: "ready",
            onError: (loading, to) => {
              if (limit === undefined) return to.loading();

              if (loading.tries >= limit) return to.failed();

              loading.tries += 1;

              return to.loading();
            },
          },
        },
        ready: { data: {} },
        failed: { data: {} },
      },
      leadsTo: { loads: ["loading", ["ready", "failed"]] },
    });

  test("fails if retries never end, and passes if they are limited", () => {
    expect(check(loader(undefined))).toMatchObject({
      status: "fail",
      rule: "loads",
      repeats: ["call fails → loading"],
    });
    expect(check(loader(3)).status).toBe("pass");
  });

  test("fails if events can restart the work forever, but not if they only change data", () => {
    const search = (restart: boolean) =>
      machine({
        events: { TYPE: {} },
        initial: { state: "searching", odd: false },
        states: {
          searching: {
            data: { odd: bool() },
            run: { call: never, onSuccess: "shown", onError: "shown" },
            on: {
              TYPE: (searching, _, to) => {
                searching.odd = !searching.odd;

                return restart ? to.searching() : undefined;
              },
            },
          },
          shown: { data: {} },
        },
        leadsTo: { shows: ["searching", ["shown"]] },
      });

    expect(check(search(true))).toMatchObject({ status: "fail", rule: "shows" });
    expect(check(search(false)).status).toBe("pass");
  });

  test("fails if the machine can rest before the goal", () => {
    const order = machine({
      events: { SHIP: {} },
      initial: { state: "paid" },
      states: { paid: { data: {}, on: { SHIP: "shipped" } }, shipped: { data: {} } },
      leadsTo: { ships: ["paid", ["shipped"]] },
    });

    expect(check(order)).toMatchObject({ status: "fail", rule: "ships", trace: [], repeats: [] });
  });
});

test("reports unreachable states, and stops at the state limit", () => {
  const big = machine({
    events: { ADD: {} },
    initial: { state: "on", n: 0 },
    states: {
      on: {
        data: { n: int(0, 100) },
        on: {
          ADD: (on) => {
            if (on.n < 100) on.n += 1;
          },
        },
      },
      lost: { data: {} },
    },
  });

  expect(check(big)).toMatchObject({ status: "pass", notes: ['"lost" is never reached'] });
  expect(check(big, { maxStates: 10 }).status).toBe("incomplete");
});
