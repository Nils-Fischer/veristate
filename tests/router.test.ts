import { expect, test, vi } from "vite-plus/test";
import { createApp, type Services } from "../examples/apps/router.ts";
import { bool, check, int, machine, match, nullable, oneOf, text } from "../src/index.ts";

/** Services that remember what the person has done, as a server would. */
const open = (changes: Partial<Services> = {}) => {
  const done = { onboarded: false, paid: false };

  const app = createApp({
    whatIsNext: async () => (!done.onboarded ? "onboarding" : !done.paid ? "paywall" : "home"),
    saveName: async () => void (done.onboarded = true),
    buy: async () => {
      done.paid = true;

      return "purchased";
    },
    isEntitled: async () => done.paid,
    signOut: async () => void (done.onboarded = false),
    ...changes,
  }).start();

  const states: string[] = [];
  app.subscribe((s) => void states.push(s.state));

  return { app, states, reach: (state: string) => vi.waitUntil(() => app.current.state === state) };
};

test("walks a person through the whole app and back to the start", async () => {
  const { app, states, reach } = open();

  await reach("onboarding.intro");
  app.send("NEXT");
  app.send("NAME", { name: "Ada" });
  expect(app.current).toEqual({ state: "onboarding.details", name: "Ada" });
  app.send("NEXT");
  await reach("paywall.offer");
  app.send("BUY");
  await reach("home.main");
  app.send("OPEN_SETTINGS");
  app.send("UPGRADE");
  expect(app.current.state).toBe("upgrade.offer");
  app.send("CLOSE");
  expect(app.current.state).toBe("home.settings");
  app.send("SIGN_OUT");
  await reach("onboarding.intro");
  expect(app.current).toEqual({ state: "onboarding.intro", name: null });

  // The end of a part and what comes next are one step, so nobody sees `onboarding.done`.
  expect(states).toEqual([
    "onboarding.intro",
    "onboarding.details",
    "onboarding.details",
    "onboarding.saving",
    "checking",
    "paywall.offer",
    "paywall.buying",
    "paywall.confirming",
    "home.main",
    "home.settings",
    "upgrade.offer",
    "home.settings",
    "home.signingOut",
    "onboarding.intro",
  ]);
});

test("ignores events of a machine that is not active, but not unknown ones", async () => {
  const { app, reach } = open();

  await reach("onboarding.intro");
  app.send("BUY");
  expect(app.current.state).toBe("onboarding.intro");

  // @ts-expect-error no machine has this event
  expect(() => app.send("NOPE")).toThrow("Unknown event");
});

test("checks the app as one machine", () => {
  const services: Services = {
    whatIsNext: async () => "home",
    saveName: async () => {},
    buy: async () => "purchased",
    isEntitled: async () => true,
    signOut: async () => {},
  };

  // 2 of its own, 9 of onboarding, twice 5 of the paywall and 3 of home: they add up.
  expect(check(createApp(services))).toMatchObject({ status: "pass", states: 24 });
});

const level = (inner: number) =>
  machine({
    events: { FINISH: { ok: bool() } },
    initial: { state: "open", inner },
    states: {
      open: {
        data: { inner: int(0, 9) },
        on: { FINISH: (_, { ok }, to) => to.closed({ ok }) },
      },
      closed: { data: { ok: bool() } },
    },
    always: { closedOk: (s) => s.state !== "closed" || s.ok },
    leadsTo: { closes: ["open", ["closed"]] },
  });

/** Three levels: menu → folder → file. */
const menu = () => {
  const folder = machine({
    machines: { file: level(1) },
    connect: { "file.closed": ({ ok }, to) => to.list({ opened: ok ? 1 : 0 }) },
    events: { OPEN: {}, CLOSE: {} },
    initial: { state: "list", opened: 0 },
    states: {
      list: {
        data: { opened: int(0, 3) },
        on: {
          OPEN: (data, _, to) => {
            if (data.opened >= 3) return;
            data.opened += 1;

            return to.file.open({ inner: 7 });
          },
          CLOSE: "closed",
        },
      },
      closed: { data: {} },
    },
  });

  return machine({
    machines: { folder },
    connect: { "folder.closed": "top" },
    events: { ENTER: {} },
    initial: { state: "top" },
    states: { top: { data: {}, on: { ENTER: "folder" } } },
  });
};

test("connects parts at each level, with the data of the final state", () => {
  const app = menu().start();

  app.send("ENTER");
  app.send("OPEN");
  expect(app.current).toEqual({ state: "folder.file.open", inner: 7 });
  app.send("FINISH", { ok: true });
  expect(app.current).toEqual({ state: "folder.list", opened: 1 });
  app.send("CLOSE");
  expect(app.current).toEqual({ state: "top" });
});

test("applies the rules of a part, also in its final state", () => {
  const result = check(menu());

  expect(result).toMatchObject({
    status: "fail",
    failures: [
      {
        rule: "folder.file.closedOk",
        trace: [
          "ENTER → folder.list",
          "OPEN → folder.file.open",
          "FINISH(ok: false) → folder.file.closed → folder.list",
        ],
      },
      // The person can leave the file open.
      { rule: "folder.file.closes", trace: ["ENTER → folder.list", "OPEN → folder.file.open"] },
    ],
  });
});

test("rejects names that could mean two things", () => {
  const base = { events: {}, initial: { state: "a" } } as const;

  expect(() =>
    machine({
      ...base,
      machines: { a: level(0) },
      connect: { "a.closed": null },
      states: { a: { data: {} } },
    }),
  ).toThrow("a state and of a machine");
  expect(() => machine({ ...base, states: { a: { data: {} }, "a.b": { data: {} } } })).toThrow(
    "cannot have a dot",
  );
});

test("forces the machine to connect every end of a part", () => {
  const base = { events: {}, initial: { state: "a" }, states: { a: { data: {} } } } as const;
  const machines = { part: level(0) };

  expect(() => machine({ ...base, machines })).toThrow('say where "part.closed" leads');
  expect(() =>
    machine({ ...base, machines, connect: { "part.closed": null, "part.open": "a" } }),
  ).toThrow('"part.open" is not a final state');
});

const user = text({ check: ["ada", "bob"] });

/** The app must hear about its session at all times, also while a part is active. */
const session = (signOutEverywhere = true) =>
  machine({
    machines: {
      login: machine({
        // Has the event too, so it can ignore it: the app does not get it.
        events: { SESSION: { user: nullable(user) }, LATER: {} },
        initial: { state: "waiting" },
        states: {
          waiting: {
            data: {},
            on: { SESSION: (_, { user }, to) => (user ? to.known({ id: user }) : undefined) },
          },
          known: { data: { id: user } },
        },
      }),
      shop: machine({
        events: { BUY: {} },
        initial: { state: "open" },
        states: {
          open: { data: {}, on: { BUY: "buying" } },
          buying: { data: {}, run: { call: async () => {}, onSuccess: "bought", onError: "open" } },
          bought: { data: {} },
        },
        leadsTo: { buyEnds: ["buying", ["bought", "open"]] },
      }),
    },
    data: { user: nullable(user) },
    events: { SESSION: { user: nullable(user) } },
    on: {
      SESSION: (data, event, to) => {
        if (event.user === data.user || (!event.user && !signOutEverywhere)) return;
        data.user = null;

        return event.user ? to.login.known({ id: event.user }) : to.login();
      },
    },
    connect: {
      "login.known": (data, to) => {
        data.user = data.id;

        return to.shop();
      },
      "shop.bought": null,
    },
    initial: { state: "login", user: null },
    states: {},
    always: {
      shopHasUser: (s) => !s.state.startsWith("shop.") || s.user !== null,
      shopNeedsUser: (s) => (s.state === "shop.open" ? s.user !== null : true),
    },
  });

test("handles an event in every part and keeps the data of the app", () => {
  const app = session().start();

  app.send("SESSION", { user: null });
  expect(app.current).toEqual({ state: "login.waiting", user: null });
  app.send("SESSION", { user: "ada" });
  app.send("BUY");
  expect(app.current).toEqual({ state: "shop.buying", user: "ada" });
  app.send("SESSION", { user: "ada" });
  expect(app.current.state).toBe("shop.buying");
  app.send("SESSION", { user: "bob" });
  expect(app.current).toEqual({ state: "shop.open", user: "bob" });
  app.send("SESSION", { user: null });
  expect(app.current).toEqual({ state: "login.waiting", user: null });
});

test("lets the app end the work of a part without breaking the rules of the part", () => {
  expect(check(session())).toMatchObject({ status: "pass" });
});

test("rejects a field that the app and a part both have", () => {
  const part = machine({
    events: {},
    initial: { state: "a", mode: "x" },
    states: { a: { data: { mode: oneOf("x") } } },
  });

  expect(() =>
    machine({
      machines: { part },
      connect: { "part.a": null },
      data: { mode: bool() },
      events: {},
      initial: { state: "part", mode: true },
      states: { a: { data: {} } },
    }),
  ).toThrow('"mode" is a field of the whole machine and of "part.a"');
});

/** The part answers PING only while it is active, and the app has a field that it must not see. */
const pinged = () => {
  const seen: unknown[] = [];

  const part = machine({
    events: { PING: { n: int(0, 1) }, END: {} },
    initial: { state: "open" },
    states: {
      open: {
        data: {},
        on: {
          PING: (data, _, to) => {
            seen.push({ ...data });

            return to.working();
          },
          END: "closed",
        },
      },
      working: {
        data: {},
        run: {
          call: async (data) => void seen.push({ ...data }),
          onSuccess: (data, _, to) => {
            seen.push({ ...data });

            return to.open();
          },
          onError: "open",
        },
      },
      closed: { data: {} },
    },
    always: {
      seesOnlyItsData: (s) => !("user" in s),
      startsFresh: (s, last) => s.state !== "closed" || last.PING?.n !== 1,
    },
  });

  const app = machine({
    machines: { part },
    connect: { "part.closed": "part" },
    data: { user: user },
    events: {},
    initial: { state: "part", user: "ada" },
    states: {},
  });

  return { app, seen };
};

test("keeps the data of the app out of a part, and gives it back", async () => {
  const { app, seen } = pinged();
  const running = app.start();

  running.send("PING", { n: 0 });
  await vi.waitUntil(() => running.current.state === "part.open");
  expect(seen).toEqual([{}, {}, {}]);
  expect(running.current).toEqual({ state: "part.open", user: "ada" });
});

test("lets the rules of a part see only its own data, and what came since it started", () => {
  const { app } = pinged();

  expect(check(app)).toMatchObject({
    status: "fail",
    failures: [
      {
        rule: "part.startsFresh",
        trace: [
          "PING(n: 1) → part.working",
          "call succeeds → part.open",
          "END → part.closed → part.open",
        ],
      },
    ],
  });
});

test("turns the states of an app into routes", async () => {
  const { app, reach } = open();

  const route = () =>
    match(app.current, {
      checking: () => "/loading",
      failed: () => "/error",
      onboarding: () => "/onboarding",
      "onboarding.details": ({ name }) => `/onboarding/${name}`,
      paywall: () => "/paywall",
      home: () => "/",
      upgrade: () => "/paywall",
    });

  expect(route()).toBe("/loading");
  await reach("onboarding.intro");
  expect(route()).toBe("/onboarding");
  app.send("NEXT");
  app.send("NAME", { name: "Ada" });
  expect(route()).toBe("/onboarding/Ada");
  app.send("NEXT");
  await reach("paywall.offer");
  expect(route()).toBe("/paywall");
});
