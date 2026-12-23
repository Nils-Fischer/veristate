// Each @ts-expect-error must fail to compile. `vp check` verifies this file.
import { bool, int, machine, oneOf } from "../src/index.ts";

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
        to: ["b", "c"],
        onError: (a, to) => (a.ok ? to.a() : to.c()),
        call: async (a, to) => (a.ok ? to.b({ n: 1 }) : to.c()),
      },
    },
    b,
    c,
  },
  always: { fine: (s) => s.state !== "b" || s.n < 2 },
  leadsTo: { ends: ["a", ["c"]] },
});

const running = good.start();

running.send("GO", { n: 1 });

running.send("STOP");

if (running.current.state === "b") running.current.n satisfies number;

// @ts-expect-error the payload is missing
running.send("GO");

// @ts-expect-error unknown event
running.send("NOPE");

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
        to: ["b"],
        onError: "c",
        call: async (_, to) => {
          // @ts-expect-error `c` is not in `to`
          void to.c();
          // @ts-expect-error `call` cannot change data that the state already has
          void to.b({ n: 1, ok: false });

          const reply = { n: 1, ok: false };
          // @ts-expect-error the same, through a variable
          void to.b(reply);

          return to.b({ n: 1 });
        },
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
        to: ["c"],
        onError: "c",
        // @ts-expect-error one path returns nothing
        call: async (a, to) => {
          if (a.ok) return to.c();
        },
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
      run: { to: ["c"], call: async (_, to) => to.c() },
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
