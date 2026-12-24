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
        result: { n, color: oneOf("red", "blue") },
        call: async (a) => ({ n: a.ok ? 1 : 0, color: "red" }),
        onSuccess: (a, result, to) => {
          result satisfies { n: number; color: "red" | "blue" };
          a.ok = result.color === "red";

          return a.ok ? to.b({ n: result.n }) : to.c();
        },
        onError: (a, to) => (a.ok ? to.a() : to.c()),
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
