import { expect, test, vi } from "vite-plus/test";
import { bool, check, int, machine, nullable, num, type RunTools, text } from "../src/index.ts";

interface Reply {
  ok: boolean;
  id: string;
}

type Charge = (amount: number, tools: RunTools) => Promise<Reply>;

const amount = int(1, 100);

/** A small shop. `charge` stands for the outside world. */
const shop = (charge: Charge, timeout?: number) =>
  machine({
    events: { PAY: { amount }, CANCEL: {} },
    initial: { state: "cart", tries: 0 },
    states: {
      cart: {
        data: { tries: int(0, 5) },
        on: {
          PAY: (cart, { amount }, to) => {
            cart.tries += 1;

            return to.paying({ amount });
          },
        },
      },
      paying: {
        data: { tries: int(0, 5), amount },
        run: {
          result: { ok: bool(), id: text() },
          ...(timeout === undefined ? undefined : { timeout }),
          call: ({ amount }, tools) => charge(amount, tools),
          onSuccess: (_, { ok, id }, to) => (ok ? to.paid({ receipt: id }) : to.cart()),
          onError: "unconfirmed",
        },
        on: { CANCEL: "cart" },
      },
      unconfirmed: { data: { tries: int(0, 5) } },
      paid: { data: { receipt: text() } },
    },
  });

/** Starts the shop and records the states and errors. */
const open = (charge: Charge, timeout?: number) => {
  const states: string[] = [];
  const errors: string[] = [];

  const running = shop(charge, timeout).start({
    onFailure: (error) => void errors.push(error.message),
  });

  running.subscribe((s) => void states.push(s.state));

  return { running, states, errors };
};

test("runs call and gives its result to onSuccess", async () => {
  const { running, states } = open(async (amount) => ({ ok: true, id: `r${amount}` }));

  running.send("PAY", { amount: 5 });
  expect(running.current).toEqual({ state: "paying", tries: 1, amount: 5 });
  await vi.waitFor(() => expect(running.current).toEqual({ state: "paid", receipt: "r5" }));
  expect(states).toEqual(["paying", "paid"]);
});

test("goes to onError if call throws, returns wrong data, or takes too long", async () => {
  const thrown = open(() => Promise.reject(new Error("offline")));
  // The bank breaks its own contract: the id is a number.
  const wrong = open(async () => JSON.parse('{ "ok": true, "id": 7 }'));
  const empty = open(async () => JSON.parse("null"));
  const slow = open(() => new Promise(() => {}), 20);
  const all = [thrown, wrong, empty, slow];

  for (const { running } of all) running.send("PAY", { amount: 5 });

  for (const { running } of all) {
    await vi.waitFor(() => expect(running.current).toEqual({ state: "unconfirmed", tries: 1 }));
  }

  expect(thrown.errors).toEqual(["offline"]);
  expect(wrong.errors).toEqual(["paying.result.id = 7 is outside its type"]);
  expect(empty.errors).toEqual(["paying.result.ok = undefined is outside its type"]);
  expect(slow.errors).toEqual(["paying: call took longer than 20 ms"]);
});

test("cleans up with the local data of call, before onError", async () => {
  const log: string[] = [];

  const { running, states } = open(async (amount, { undo }) => {
    const hold = `hold-${amount}`;
    undo(async () => {
      await Promise.resolve();
      log.push(`release ${hold} in ${running.current.state}`);
    });
    undo(() => void log.push("close connection"));
    throw new Error("offline");
  });

  running.send("PAY", { amount: 5 });
  await vi.waitFor(() => expect(states).toEqual(["paying", "unconfirmed"]));
  expect(log).toEqual(["close connection", "release hold-5 in paying"]);
});

test("runs one cleanup at a time, and does not wait forever for one that hangs", async () => {
  const log: string[] = [];

  const { running, errors } = open((_, { undo }) => {
    undo(() => void log.push("last"));
    undo(async () => {
      log.push("slow starts");
      await new Promise((resolve) => setTimeout(resolve, 100));
      log.push("slow ends");
    });
    undo(() => new Promise(() => {}));

    return Promise.reject(new Error("offline"));
  }, 200);

  running.send("PAY", { amount: 5 });
  await vi.waitFor(() => expect(log).toContain("slow starts"), { interval: 1 });
  running.send("CANCEL");
  await vi.waitFor(() => expect(log).toEqual(["slow starts", "slow ends", "last"]));
  expect(errors).toEqual(["offline", "paying: cleanup took longer than 200 ms"]);
});

test("refunds a charge that succeeds after CANCEL, and keeps one that led to paid", async () => {
  const refunds: string[] = [];
  const replies: (() => void)[] = [];

  const charge: Charge = async (_, { undo }) => {
    await new Promise<void>((resolve) => replies.push(resolve));
    undo(() => void refunds.push("refund"));

    return { ok: true, id: "r" };
  };

  const { running } = open(charge);

  running.send("PAY", { amount: 5 });
  await vi.waitFor(() => expect(replies).toHaveLength(1));
  running.send("CANCEL");
  replies[0]?.();
  await vi.waitFor(() => expect(refunds).toEqual(["refund"]));
  expect(running.current).toEqual({ state: "cart", tries: 1 });

  running.send("PAY", { amount: 5 });
  await vi.waitFor(() => expect(replies).toHaveLength(2));
  replies[1]?.();
  await vi.waitFor(() => expect(running.current.state).toBe("paid"));
  expect(refunds).toEqual(["refund"]);
});

test("does not start call if the state is left in the same tick", async () => {
  const charge = vi.fn<Charge>(async () => ({ ok: true, id: "r" }));
  const { running } = open(charge);

  running.send("PAY", { amount: 5 });
  running.send("CANCEL");
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(charge).not.toHaveBeenCalled();
});

test("enters the same state again to retry, with updated data", async () => {
  let calls = 0;

  const loader = machine({
    events: {},
    initial: { state: "loading", tries: 0 },
    states: {
      loading: {
        data: { tries: int(0, 3) },
        run: {
          call: async () => {
            calls += 1;

            if (calls < 3) throw new Error("offline");
          },
          onSuccess: "ready",
          onError: (loading, _, to) => {
            loading.tries += 1;

            return to.loading();
          },
        },
      },
      ready: { data: { tries: int(0, 3) } },
    },
  });

  const running = loader.start({ onFailure: () => {} });

  await vi.waitFor(() => expect(running.current).toEqual({ state: "ready", tries: 2 }));
});

test("onSuccess replaces data, and a result it cannot store goes to undo and onError", async () => {
  const undone: number[] = [];
  let added = 2;

  const counter = machine({
    events: { NEXT: {} },
    initial: { state: "adding", total: 1 },
    states: {
      adding: {
        data: { total: int(0, 5) },
        run: {
          result: { added: int(0, 9) },
          call: async (_, { undo }) => {
            const taken = added;
            undo(() => void undone.push(taken));

            return { added: taken };
          },
          onSuccess: (data, { added }, to) => {
            data.total += added;

            return to.resting();
          },
          onError: "failed",
        },
      },
      resting: { data: { total: int(0, 5) }, on: { NEXT: "adding" } },
      failed: { data: { total: int(0, 5) } },
    },
  });

  const errors: string[] = [];
  const running = counter.start({ onFailure: (error) => void errors.push(error.message) });

  await vi.waitFor(() => expect(running.current).toEqual({ state: "resting", total: 3 }));
  expect(undone).toEqual([]);

  added = 9;
  running.send("NEXT");
  await vi.waitFor(() => expect(running.current).toEqual({ state: "failed", total: 3 }));
  expect(undone).toEqual([9]);
  expect(errors).toEqual(["resting.total = 12 is outside its type"]);
});

test("keeps data that an event changes while call runs", async () => {
  let reply = () => {};

  const upload = machine({
    events: { RENAME: { name: text() } },
    initial: { state: "sending", name: "old" },
    states: {
      sending: {
        data: { name: text() },
        run: {
          result: { status: int(100, 599) },
          call: async () => {
            await new Promise<void>((resolve) => (reply = resolve));

            return new Response(null, { status: 201 });
          },
          onSuccess: (_, { status }, to) => to.sent({ status }),
          onError: "sending",
        },
        on: {
          RENAME: (sending, { name }) => {
            sending.name = name;
          },
        },
      },
      sent: { data: { name: text(), status: int(100, 599) } },
    },
  });

  const running = upload.start();

  await Promise.resolve();
  running.send("RENAME", { name: "new" });
  reply();
  await vi.waitFor(() => {
    expect(running.current).toEqual({ state: "sent", name: "new", status: 201 });
  });
});

test("rejects events outside their type and leaves the state unchanged", () => {
  const { running } = open(async () => ({ ok: true, id: "r" }));

  expect(() => running.send("PAY", { amount: 101 })).toThrow(
    "PAY.amount = 101 is outside its type",
  );
  expect(running.current).toEqual({ state: "cart", tries: 0 });
});

test("shows every listener the same order, even if one of them sends", () => {
  const { running, states } = open(async () => ({ ok: true, id: "r" }));
  const second: string[] = [];

  running.subscribe((s) => {
    if (s.state === "paying") running.send("CANCEL");
  });
  running.subscribe((s) => void second.push(s.state));
  running.send("PAY", { amount: 5 });
  expect(states).toEqual(["paying", "cart"]);
  expect(second).toEqual(["paying", "cart"]);
});

test("stop aborts the work and undoes it", async () => {
  const log: string[] = [];

  const { running } = open((_, { signal, undo }) => {
    undo(() => void log.push("undone"));

    return new Promise(() => signal.addEventListener("abort", () => log.push("aborted")));
  });

  running.send("PAY", { amount: 5 });
  await Promise.resolve();
  await Promise.resolve();
  running.stop();
  await vi.waitFor(() => expect(log).toEqual(["aborted", "undone"]));
});

test("tells onError if the time was over", async () => {
  const loader = (call: () => Promise<void>) =>
    machine({
      events: {},
      initial: { state: "loading" },
      states: {
        loading: {
          data: {},
          run: {
            timeout: 20,
            call,
            onSuccess: "ready",
            onError: (_, reason, to) => to.failed({ reason }),
          },
        },
        ready: { data: {} },
        failed: { data: { reason: text() } },
      },
    }).start({ onFailure: () => {} });

  const slow = loader(() => new Promise(() => {}));
  const broken = loader(() => Promise.reject(new DOMException("no reply", "TimeoutError")));

  await vi.waitFor(() => expect(slow.current).toEqual({ state: "failed", reason: "timeout" }));
  await vi.waitFor(() => expect(broken.current).toEqual({ state: "failed", reason: "error" }));
});

test("handlers change nested data directly, and nobody else sees or changes it", async () => {
  const place = { name: text(), at: { lat: num(), lng: num() } };

  const map = machine({
    events: { PICK: { place: nullable(place) }, NORTH: {}, SAVE: {} },
    initial: { state: "open", place: null },
    states: {
      open: {
        data: { place: nullable(place) },
        on: {
          PICK: (data, { place }) => {
            data.place = place;
          },
          NORTH: ({ place }) => {
            if (place) place.at.lat += 0.5;
          },
          SAVE: "saving",
        },
      },
      saving: {
        data: { place: nullable(place) },
        run: {
          result: { place: nullable(place) },
          call: async () => JSON.parse('{ "place": { "name": "Busan", "at": { "lat": "35" } } }'),
          onSuccess: "open",
          onError: "open",
        },
      },
    },
  });

  const errors: string[] = [];
  const running = map.start({ onFailure: (error) => void errors.push(error.message) });
  const seoul = { name: "Seoul", at: { lat: 37.5, lng: 127 }, extra: 1 };
  let changes = 0;

  running.subscribe(() => void (changes += 1));
  running.send("PICK", { place: seoul });

  const before = running.current;

  running.send("PICK", { place: { ...seoul, at: { ...seoul.at } } });
  expect(changes).toBe(1);

  seoul.at.lat = 0;
  running.send("NORTH");
  expect(before).toEqual({
    state: "open",
    place: { name: "Seoul", at: { lat: 37.5, lng: 127 } },
  });
  expect(running.current).toMatchObject({ place: { at: { lat: 38 } } });
  expect(Object.isFrozen(Object(running.current).place.at)).toBe(true);
  expect(() =>
    running.send("PICK", { place: { name: "", at: { lat: Number.NaN, lng: 0 } } }),
  ).toThrow("PICK.place.at.lat = NaN is outside its type");

  running.send("SAVE");
  await vi.waitFor(() =>
    expect(errors).toEqual(["saving.result.place.at.lat = 35 is outside its type"]),
  );
  running.send("PICK", { place: null });
  await vi.waitFor(() => expect(running.current).toEqual({ state: "open", place: null }));
});

test("a deadline runs on between its states, starts again after they are left, and aborts", async () => {
  vi.useFakeTimers();

  try {
    const log: string[] = [];

    const start = machine({
      events: { LEAVE: {}, ENTER: {} },
      initial: { state: "asking", tries: 0 },
      states: {
        asking: {
          data: { tries: int(0, 9) },
          run: {
            call: async (_, { undo, signal }) => {
              undo(() => void log.push("undone"));
              signal.addEventListener("abort", () => log.push("aborted"));
              await new Promise((resolve) => setTimeout(resolve, 30));
            },
            onSuccess: "waiting",
            onError: "asking",
          },
          on: { LEAVE: "resting" },
        },
        waiting: {
          data: { tries: int(0, 9) },
          run: {
            call: () => new Promise<void>((resolve) => void setTimeout(resolve, 30)),
            onSuccess: (data, _, to) => {
              data.tries += 1;

              return to.asking();
            },
            onError: "asking",
          },
        },
        resting: { data: { tries: int(0, 9) }, on: { ENTER: "asking" } },
        late: { data: { tries: int(0, 9) } },
      },
      deadlines: {
        agree: {
          states: ["asking", "waiting"],
          ms: 80,
          onTimeout: (data, to) => {
            data.tries += 5;

            return to.late();
          },
        },
      },
    });

    const running = start.start();

    await vi.advanceTimersByTimeAsync(70);
    expect(running.current).toEqual({ state: "asking", tries: 1 });
    running.send("LEAVE");
    await vi.advanceTimersByTimeAsync(1000);
    expect(running.current.state).toBe("resting");
    log.length = 0;
    running.send("ENTER");
    await vi.advanceTimersByTimeAsync(79);
    expect(running.current).toEqual({ state: "asking", tries: 2 });
    await vi.advanceTimersByTimeAsync(1);
    expect(running.current).toEqual({ state: "late", tries: 7 });
    expect(log).toEqual(["aborted", "undone"]);

    vi.clearAllTimers();
    start.start().stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("a deadline ends retries that never wait, although they hold up all timers", async () => {
  const loader = machine({
    events: {},
    initial: { state: "loading" },
    states: {
      loading: {
        data: {},
        run: {
          call: () => Promise.reject(new Error("offline")),
          onSuccess: "ready",
          onError: "loading",
        },
      },
      ready: { data: {} },
      late: { data: {} },
    },
    deadlines: { load: { states: ["loading"], ms: 20, onTimeout: "late" } },
    leadsTo: { ends: ["loading", ["ready", "late"]] },
  });

  expect(check(loader).status).toBe("pass");

  const running = loader.start({ onFailure: () => {} });

  await vi.waitFor(() => expect(running.current.state).toBe("late"));
});

test("a call does not start if its deadline is over", async () => {
  const charge = vi.fn(async () => {});

  const running = machine({
    events: {},
    initial: { state: "paying" },
    states: {
      paying: { data: {}, run: { call: charge, onSuccess: "paid", onError: "late" } },
      paid: { data: {} },
      late: { data: {} },
    },
    deadlines: { pay: { states: ["paying"], ms: 5, onTimeout: "late" } },
  }).start();

  const end = performance.now() + 10;

  while (performance.now() < end); // The app is busy.

  await vi.waitFor(() => expect(running.current.state).toBe("late"));
  expect(charge).not.toHaveBeenCalled();
});
