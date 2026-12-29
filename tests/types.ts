// Each @ts-expect-error must fail to compile. `vp check` verifies this file.
import {
  bool,
  type Fields,
  int,
  type Machine,
  machine,
  match,
  nullable,
  oneOf,
  text,
} from "../src/index.ts";

const n = int(0, 1);

const c = { data: {} };

const b = { data: { ok: bool(), n } };

const base = { events: { GO: { n }, STOP: {} }, initial: { state: "a", ok: true } } as const;

const good = machine({
  ...base,
  states: {
    a: {
      data: { ok: bool() },
      on: {
        GO: (a, event, to) => {
          a.ok = !a.ok;

          return to.b({ n: event.n });
        },
        STOP: "c",
      },
      run: {
        result: { n, color: oneOf("red", "blue") },
        call: async (a) => ({ n: a.ok ? 1 : 0, color: "red" }),
        onSuccess: (a, result, to) => {
          result satisfies { n: number; color: "red" | "blue" };
          a.ok = result.color === "red";

          return a.ok ? to.b({ n: result.n }) : to.c();
        },
        onError: (a, reason, to) => {
          reason satisfies "timeout" | "error";

          return a.ok ? to.a() : to.c();
        },
      },
    },
    b,
    c,
  },
  always: { fine: (s) => s.state !== "b" || s.n < 2 },
  leadsTo: { ends: ["a", ["c"]] },
});

[good] satisfies Machine[];

const running = good.start();

running.send("GO", { n: 1 });

running.send("STOP");

if (running.current.state === "b") running.current.n satisfies number;

// @ts-expect-error the payload is missing
running.send("GO");

// @ts-expect-error unknown event
running.send("NOPE");

// @ts-expect-error it lacks an event
good satisfies Machine<Record<string, Fields>, { GO: { n: typeof n }; STOP: {}; MORE: {} }>;

const wide: Fields = { n };

const map = machine({
  events: { MOVE: wide },
  initial: { state: "map" },
  states: { map: { data: {} } },
}).start();

map.send("MOVE", { n: 1 });

// @ts-expect-error the payload is missing
map.send("MOVE");

const login = (byEmail: boolean) =>
  machine({
    events: { SIGN_IN: byEmail ? { email: text() } : { phone: text() } },
    initial: { state: "form" },
    states: { form: { data: {} } },
  }).start();

login(true).send("SIGN_IN", { email: "a@b.com" });

// @ts-expect-error the payload is missing
login(true).send("SIGN_IN");

const either = (name: "GO" | "STOP") => {
  // @ts-expect-error GO needs a payload
  running.send(name);
};

void either;

// @ts-expect-error not every state has `n`
void running.current.n;

machine({
  ...base,
  states: {
    a: {
      data: { ok: bool() },
      on: {
        GO: (a, _, to) => {
          // @ts-expect-error `a` has no field `n`
          a.n = 1;
          // @ts-expect-error wrong value type
          a.ok = 1;
          // @ts-expect-error unknown state
          void to.nope();
          // @ts-expect-error not an object
          void to.c("text");

          // @ts-expect-error not an object
          void to.b("text");

          // @ts-expect-error `b` needs `n`
          return to.b();
        },
        // @ts-expect-error `b` needs data, so the short form is not allowed
        STOP: "b",
      },
    },
    b,
    c,
  },
});

machine({
  ...base,
  // @ts-expect-error unknown event
  states: { a: { data: { ok: bool() }, on: { NOPE: "c" } }, b, c },
});

machine({
  ...base,
  states: {
    a: {
      data: { ok: bool() },
      run: {
        result: { n },
        // @ts-expect-error `n` is a number
        call: async () => ({ n: "1" }),
        onSuccess: (a, result, to) => {
          // @ts-expect-error not in `result`
          void result.other;
          // @ts-expect-error `a` has no field `n`
          a.n = 1;
          // @ts-expect-error `b` needs `n`
          void to.b();

          return to.b(result);
        },
        onError: "c",
      },
    },
    b,
    c,
  },
});

machine({
  ...base,
  states: {
    a: {
      data: { ok: bool() },
      run: {
        // @ts-expect-error `bool` must be called
        result: { ok: bool },
        call: async () => ({ ok: true }),
        onSuccess: "c",
        onError: "c",
      },
    },
    b,
    c,
  },
});

machine({
  ...base,
  states: {
    a: {
      data: { ok: bool() },
      run: {
        // More fields than declared are fine: replies often have them.
        result: { n },
        call: async () => {
          const reply = { n: 1, more: true };

          return reply;
        },
        // @ts-expect-error `b` needs `n`, so the short form is not allowed
        onSuccess: "b",
        onError: "c",
      },
    },
    b,
    c,
  },
});

machine({
  ...base,
  states: {
    a: {
      data: { ok: bool() },
      run: {
        call: async () => ({ n: 1 }),
        onSuccess: (_, result, to) => {
          // @ts-expect-error there is no `result` declaration
          void result.n;

          return to.c();
        },
        onError: "c",
      },
    },
    b,
    c,
  },
});

machine({
  ...base,
  states: {
    a: {
      data: { ok: bool() },
      run: {
        call: async () => {},
        // @ts-expect-error one path returns nothing
        onSuccess: (a, _, to) => {
          if (a.ok) return to.c();
        },
        onError: "c",
      },
    },
    b,
    c,
  },
});

machine({
  ...base,
  states: {
    a: {
      data: { ok: bool() },
      // @ts-expect-error onError is required
      run: { call: async () => {}, onSuccess: "c" },
    },
    b,
    c,
  },
});

machine({
  events: { SET: { color: oneOf("red", "blue") } },
  // @ts-expect-error "green" is not a color
  initial: { state: "on", color: "green" },
  states: { on: { data: { color: oneOf("red", "blue") } } },
});

const colors: string[] = ["red"];

// @ts-expect-error TypeScript cannot know these strings
oneOf(...colors);

const place = { name: text(), size: { rooms: n } };

const nested = machine({
  events: { PICK: { place: nullable(place) } },
  initial: { state: "a", place: null },
  states: {
    a: {
      data: { place: nullable(place) },
      on: {
        PICK: (a, event, to) => {
          a.place = event.place;
          // @ts-expect-error it can be null
          a.place.size.rooms = 1;

          if (!a.place) return;

          a.place.size.rooms = 1;
          // @ts-expect-error wrong value type
          a.place.name = 1;
          // @ts-expect-error `b` needs a place, and TypeScript cannot carry over `null`
          void to.b();

          return to.b({ place: a.place });
        },
      },
    },
    b: { data: { place } },
  },
  always: { named: (s) => s.state !== "b" || s.place.name !== "" },
}).start();

nested.send("PICK", { place: { name: "x", size: { rooms: 1 } } });

// @ts-expect-error `size` is missing
nested.send("PICK", { place: { name: "x" } });

if (nested.current.state === "b") {
  // @ts-expect-error snapshots are read-only
  nested.current.place.name = "y";
}

const groups = {
  events: { STOP: {} },
  initial: { state: "a", ok: true, n: 0 },
  states: { a: { data: { ok: bool(), n } }, b: { data: { ok: bool() } }, c },
} as const;

machine({
  ...groups,
  deadlines: {
    short: { states: ["a"], ms: 1, onTimeout: "b" },
    long: {
      states: ["a", "b"],
      ms: 2,
      onTimeout: (data, to) => {
        data.ok = false;
        // @ts-expect-error only `a` has `n`
        data.n = 1;
        // @ts-expect-error it must leave its states
        void to.a();

        return to.c();
      },
    },
  },
});

machine({
  ...groups,
  // @ts-expect-error it must leave its states
  deadlines: { start: { states: ["a", "b"], ms: 1, onTimeout: "b" } },
});

machine({
  ...groups,
  // @ts-expect-error unknown state
  deadlines: { start: { states: ["a", "nope"], ms: 1, onTimeout: "c" } },
});

const item = machine({
  events: { RENAME: { name: text() }, GO: {} },
  initial: { state: "view", n: 0 },
  states: { view: { data: { n } }, edit: { data: { name: text() } } },
});

const router = machine({
  machines: { item },
  connect: {
    "item.view": (data, to) => to.a({ n: data.n }),
    "item.edit": (data, to) => {
      data.name satisfies string;

      // @ts-expect-error `a` needs `n`
      return to.a();
    },
    // @ts-expect-error unknown state
    "item.nope": "b",
  },
  events: { GO: { n } },
  initial: { state: "a", n: 0 },
  states: {
    a: {
      data: { n },
      on: {
        GO: (a, _, to) => {
          void to.item();
          void to.item.edit({ name: "x" });
          // @ts-expect-error data does not carry over to another machine
          void to.item.view();
          // @ts-expect-error unknown state
          void to.item.nope();
          // @ts-expect-error unknown machine
          void to.other();

          return a.n ? to.item.view({ n: 1 }) : to.a();
        },
      },
    },
    b: { data: {}, on: { GO: "item" } },
  },
  always: {
    fine: (s) => s.state !== "item.edit" || s.name !== "",
    heard: (_, last) => {
      last.GO?.n satisfies number | undefined;

      // @ts-expect-error an event of a part
      return last.RENAME === undefined;
    },
  },
  // @ts-expect-error unknown state
  leadsTo: { ends: ["a", ["item.nope"]] },
}).start();

router.send("RENAME", { name: "x" });

// Both machines have it, with their own payload.
router.send("GO", { n: 1 });

router.send("GO");

// @ts-expect-error unknown event
router.send("NOPE");

if (router.current.state === "item.edit") router.current.name satisfies string;

// @ts-expect-error a state of a part needs its full name
void (router.current.state === "edit");

const shared = machine({
  machines: { item },
  connect: { "item.view": "a", "item.edit": null },
  data: { user: text() },
  events: { SET: { user: text() } },
  on: {
    SET: (data, { user }, to) => {
      data.user = user;
      // @ts-expect-error only the data of the whole machine
      void data.n;
      // @ts-expect-error `b` needs `n`
      void to.b();

      return to.a();
    },
  },
  initial: { state: "item", user: "x" },
  states: {
    a: {
      data: {},
      on: {
        SET: (a, _, to) => {
          a.user satisfies string;

          return to.b({ n: 1 });
        },
      },
    },
    b: { data: { n } },
  },
}).start();

shared.current.user satisfies string;

machine({
  events: {},
  data: { user: text() },
  // @ts-expect-error `user` is missing
  initial: { state: "a" },
  states: { a: { data: {} } },
});

const same = <T>(value: T) => value;

const onlyParts = same(
  machine({
    machines: { item },
    connect: { "item.view": null, "item.edit": null },
    events: {},
    initial: { state: "item" },
    states: {},
  }),
).start();

// @ts-expect-error a machine without own states still knows its states
void (onlyParts.current.state === "nope");

type Screen =
  | { readonly state: "home" }
  | { readonly state: "shop.offer"; readonly price: number }
  | { readonly state: "shop.pay.card"; readonly card: string }
  | { readonly state: "shop.pay.done" };

declare const screen: Screen;

// The result keeps its exact strings. Each function gets the snapshots that no better key covers.
match(screen, {
  home: () => "/",
  shop: (s) => {
    s satisfies { state: "shop.offer"; price: number };

    return "/shop";
  },
  "shop.pay": (s) => {
    s satisfies { state: "shop.pay.done" };

    return "/pay";
  },
  "shop.pay.card": (s) => (s.card ? "/card" : null),
}) satisfies "/" | "/shop" | "/pay" | "/card" | null;

// @ts-expect-error "shop.pay.done" is missing
match(screen, { home: () => 1, "shop.offer": () => 1, "shop.pay.card": () => 1 });

// @ts-expect-error there is no such state
match(screen, { home: () => 1, shop: () => 1, "shop.pai": () => 1 });

match(screen, {
  home: () => "",
  shop: () => "",
  // @ts-expect-error another key covers the card
  "shop.pay": (s) => s.card,
  "shop.pay.card": () => "",
});

declare const twoInOne: { state: "a.x" | "a.y"; data: string };

match(twoInOne, {
  a: (s) => {
    s.state satisfies "a.y";

    return s.data;
  },
  "a.x": (s) => {
    s.state satisfies "a.x";

    return s.data;
  },
});

declare const unknownState: { state: string };

// @ts-expect-error nobody can list all strings
match(unknownState, {});

declare const openPart: { state: "home" } | { state: `item.${string}`; id: number };

match(openPart, {
  home: () => 0,
  item: (s) => s.id,
  "item.one": (s) => {
    // @ts-expect-error it can also be "item.one.more"
    s.state satisfies "item.one";

    return s.id;
  },
});

// @ts-expect-error "item.two" is possible
match(openPart, { home: () => 0, "item.one": () => 1 });

const anyCases: Record<string, () => number> = {};

// @ts-expect-error nobody knows which cases these are
match(unknownState, anyCases);
