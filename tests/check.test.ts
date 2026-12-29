import { describe, expect, test } from "vite-plus/test";
import { checkout } from "../examples/checkout.ts";
import { bool, check, int, machine, nullable, oneOf, text } from "../src/index.ts";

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
      failures: [
        { rule: "noPayWithoutAuth", trace: ["PAY(amount: 0) → paying", "call succeeds → paid"] },
      ],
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
      failures: [{ trace: ['call returns (size: "large") → done'] }],
    });
  });
});

test("reports every broken rule once, with its shortest trace", () => {
  const light = machine({
    events: { NEXT: {}, DIM: {} },
    initial: { state: "red", level: 2 },
    states: {
      red: {
        data: { level: int(0, 2) },
        on: {
          NEXT: "green",
          DIM: (red) => {
            red.level -= 1;
          },
        },
      },
      green: { data: { level: int(0, 2) }, on: { NEXT: "red" } },
    },
    always: {
      bright: (s) => s.level > 1,
      neverGreen: (s) => s.state !== "green",
      known: (s) => s.level < 3,
    },
    leadsTo: { stops: ["green", ["red"]] },
  });

  expect(check(light)).toMatchObject({
    status: "fail",
    complete: true,
    failures: [
      { rule: "neverGreen", trace: ["NEXT → green"] },
      { rule: "bright", trace: ["DIM → red"] },
      { rule: "no errors", trace: ["DIM → red", "DIM → red", "DIM"] },
      { rule: "stops", trace: ["NEXT → green"] },
    ],
  });
  expect(check(light, { maxStates: 2 })).toMatchObject({
    status: "fail",
    complete: false,
    failures: [{ rule: "neverGreen" }],
  });
});

test("tries a timeout only if there is one", () => {
  const loader = (timeout: { timeout?: number }) =>
    machine({
      events: {},
      initial: { state: "loading" },
      states: {
        loading: {
          data: {},
          run: {
            ...timeout,
            call: never,
            onSuccess: "ready",
            onError: (_, reason, to) => (reason === "timeout" ? to.slow() : to.failed()),
          },
        },
        ready: { data: {} },
        slow: { data: {} },
        failed: { data: {} },
      },
      always: { fast: (s) => s.state !== "slow" },
    });

  expect(check(loader({}))).toMatchObject({ status: "pass" });
  expect(check(loader({ timeout: 5 }))).toMatchObject({
    failures: [{ rule: "fast", trace: ["call times out → slow"] }],
  });
});

test("tries null and every nested value, and says what it sampled", () => {
  const place = { name: text({ check: ["Seoul"] }), size: { rooms: int(1, 2) } };

  const search = (guarded: boolean) =>
    machine({
      events: { PICK: { place: nullable(place) }, GROW: {} },
      initial: { state: "open", place: null },
      states: {
        open: {
          data: { place: nullable(place) },
          on: {
            PICK: (data, { place }) => {
              data.place = place;
            },
            GROW: (data) => {
              if (data.place && (!guarded || data.place.size.rooms < 2)) data.place.size.rooms += 1;
            },
          },
        },
      },
    });

  expect(check(search(true))).toEqual({
    status: "pass",
    states: 3,
    notes: ["PICK.place.name: tested with 1 sample strings"],
  });
  expect(check(search(false))).toMatchObject({
    failures: [
      {
        reason: "open.place.size.rooms = 3 is outside its type",
        trace: ['PICK(place: {"name":"Seoul","size":{"rooms":2}}) → open', "GROW"],
      },
    ],
  });
});

describe("deadlines", () => {
  /** Two clients that must agree. They can disagree forever. `limited`: which states have a limit. */
  const agree = (limited: ("asking" | "waiting")[], leaves = true) =>
    machine({
      events: { READY: {} },
      initial: { state: "asking" },
      states: {
        asking: { data: {}, run: { call: never, onSuccess: "waiting", onError: "asking" } },
        waiting: { data: {}, on: { READY: "asking" } },
        failed: { data: {} },
      },
      deadlines: { start: { states: limited, ms: 100, onTimeout: "failed" } },
      always: { neverFails: (s) => leaves || s.state !== "failed" },
      leadsTo: { ends: ["asking", ["failed"]] },
    });

  test("end every loop and every rest inside them", () => {
    expect(check(agree(["asking", "waiting"]))).toMatchObject({ status: "pass" });
  });

  test("do not end what is outside them", () => {
    // Each state is left in time, again and again.
    for (const limited of ["asking", "waiting"] as const) {
      expect(check(agree([limited]))).toMatchObject({
        failures: [
          { rule: "ends", trace: [], repeats: ["call succeeds → waiting", "READY → asking"] },
        ],
      });
    }
  });

  test("can be over in any of their states", () => {
    expect(check(agree(["waiting"], false))).toMatchObject({
      failures: [
        { rule: "neverFails", trace: ["call succeeds → waiting", 'deadline "start" → failed'] },
        { rule: "ends" },
      ],
    });
  });

  test("show a loop that leaves each of them in time", () => {
    const relay = machine({
      events: { PASS: {}, SPIN: {} },
      initial: { state: "a" },
      states: {
        a: { data: {}, on: { SPIN: "a", PASS: "b" } },
        b: { data: {}, on: { PASS: "a" } },
        end: { data: {} },
      },
      deadlines: {
        first: { states: ["a"], ms: 1, onTimeout: "end" },
        second: { states: ["b"], ms: 1, onTimeout: "end" },
      },
      leadsTo: { ends: ["a", ["end"]] },
    });

    expect(check(relay)).toMatchObject({
      failures: [{ rule: "ends", repeats: expect.arrayContaining(["PASS → b", "PASS → a"]) }],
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
      failures: [{ rule: "sentAll", trace: ["call succeeds → sending", "call succeeds → done"] }],
    });
    expect(check(upload(4))).toMatchObject({
      status: "fail",
      failures: [{ reason: "done.sent = 4 is outside its type" }],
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
      failures: [
        { reason: "on.n = 3 is outside its type", trace: ["ADD → on", "ADD → on", "ADD"] },
      ],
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
      failures: [{ reason: "closed.OPEN: to.open() was called but not returned" }],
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
            onError: (loading, _, to) => {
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
      failures: [{ rule: "loads", repeats: ["call fails → loading"] }],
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

    expect(check(search(true))).toMatchObject({ status: "fail", failures: [{ rule: "shows" }] });
    expect(check(search(false)).status).toBe("pass");
  });

  test("fails if the machine can rest before the goal", () => {
    const order = machine({
      events: { SHIP: {} },
      initial: { state: "paid" },
      states: { paid: { data: {}, on: { SHIP: "shipped" } }, shipped: { data: {} } },
      leadsTo: { ships: ["paid", ["shipped"]] },
    });

    expect(check(order)).toMatchObject({
      status: "fail",
      failures: [{ rule: "ships", trace: [], repeats: [] }],
    });
  });
});

test("does not pass a rule that it cannot check", () => {
  const light = (rules: { always?: object; leadsTo?: object }) =>
    machine({
      events: {},
      initial: { state: "red" },
      states: { red: { data: {} }, green: { data: {} } },
      // What JavaScript can pass.
      ...Object(rules),
    });

  expect(check(light({ always: { never: async () => false } }))).toMatchObject({
    failures: [{ rule: "never", reason: "the rule must return true or false" }],
  });

  for (const from of ["gren", 1, undefined]) {
    expect(() => light({ leadsTo: { ends: [from, ["green"]] } })).toThrow("there is no state");
  }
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

/** Waits for a session, and signs in if there is none. The reports also come while it works. */
const auth = ({ remembers = true, forgets = true }) => {
  const known = { session: oneOf("unknown", "missing", "active") };

  return machine({
    events: { SESSION: known },
    data: known,
    on: {
      SESSION: (data, { session }) => {
        if (remembers) data.session = session;
      },
    },
    initial: { state: "waiting", session: "unknown" },
    states: {
      waiting: {
        data: {},
        on: {
          SESSION: (data, { session }, to) => {
            data.session = session;

            return session === "active"
              ? to.open()
              : session === "missing"
                ? to.signingIn()
                : undefined;
          },
        },
      },
      signingIn: {
        data: {},
        run: {
          timeout: 1_000,
          call: async () => {},
          onSuccess: (data, _, to) => {
            if (forgets && data.session === "missing") data.session = "unknown";

            return data.session === "active"
              ? to.open()
              : data.session === "missing"
                ? to.signingIn()
                : to.waiting();
          },
          onError: "failed",
        },
      },
      failed: { data: {} },
      open: { data: {} },
    },
    always: {
      neverWaitsForWhatCame: (s, last) =>
        s.state !== "waiting" || last.SESSION?.session !== "active",
    },
  });
};

test("finds news that the machine did not store", () => {
  expect(check(auth({}))).toMatchObject({ status: "pass", notes: [] });
  expect(check(auth({ remembers: false }))).toMatchObject({
    status: "fail",
    failures: [
      {
        rule: "neverWaitsForWhatCame",
        trace: [
          'SESSION(session: "missing") → signingIn',
          'SESSION(session: "active") → signingIn',
          "call succeeds → waiting",
        ],
      },
    ],
  });
});

test("notes a loop that no event or deadline slows down", () => {
  expect(check(auth({ forgets: false }))).toMatchObject({
    status: "pass",
    notes: ["signingIn → signingIn: can repeat forever without an event or a deadline"],
  });
});
