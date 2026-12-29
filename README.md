# veristate

State machines in TypeScript that run your app and check their own rules.

You write one machine. `start()` runs it. `veristate check` visits every state it can reach and
shows the steps that break a rule.

```shell
npm install veristate
```

## Example

```ts
import { bool, int, machine, text } from "veristate";
import { bank } from "./bank.ts"; // your payment API

const amount = int(1, 10_000, { check: [1, 10_000] });
const cart = { authorized: bool(), attempts: int(0, 3) };

export const checkout = machine({
  events: { AUTH: {}, PAY: { amount }, CANCEL: {} },
  initial: { state: "cart", authorized: false, attempts: 0 },
  states: {
    cart: {
      data: cart,
      on: {
        AUTH: (cart) => {
          cart.authorized = true; // no return: stay in this state
        },
        PAY: (cart, { amount }, to) => {
          if (!cart.authorized || cart.attempts >= 3) return;
          cart.attempts += 1;
          return to.paying({ amount }); // `authorized` and `attempts` carry over
        },
      },
    },
    paying: {
      data: { ...cart, amount },
      run: {
        result: { ok: bool(), receipt: text() },
        timeout: 10_000,
        call: ({ amount }, { signal }) => bank.charge(amount, signal),
        onSuccess: (_, { ok, receipt }, to) => (ok ? to.paid({ receipt }) : to.cart()),
        onError: "needsSupport",
      },
      on: { CANCEL: "cart" },
    },
    needsSupport: { data: cart },
    paid: { data: { authorized: bool(), receipt: text() } },
  },
  always: {
    noPayWithoutAuth: (s) => s.state !== "paid" || s.authorized,
  },
  leadsTo: {
    paymentSettles: ["paying", ["paid", "cart", "needsSupport"]],
  },
});
```

Run it:

```ts
const running = checkout.start();
running.subscribe((s) => console.log(s));
running.send("AUTH");
running.send("PAY", { amount: 5 });
```

Check it:

```shell
npx veristate check checkout.ts
```

If you forget `!cart.authorized`, you get:

```
FAIL checkout: noPayWithoutAuth
  the rule is false
  1. PAY(amount: 1) → paying
  2. call returns (ok: true, receipt: "") → paid
```

You can also call `check(checkout)` in a test. Do that, or check the compiled JavaScript, if the file
uses TypeScript syntax that Node cannot load, such as `enum`.

`examples/checkout.ts` has a safer version, for a bank that can lose its reply.

## React

`veristate/react` has two hooks. They need React 19 or later. The rest of the library does not need React.

```tsx
import { match } from "veristate";
import { useMachine, useSnapshot } from "veristate/react";

function Checkout() {
  const running = useMachine(() => createCheckout(services));
  const snapshot = useSnapshot(running);

  return match(snapshot, {
    cart: () => <Cart onPay={(amount) => running.send("PAY", { amount })} />,
    paying: ({ amount }) => <Spinner label={`Paying ${amount}`} />,
    needsSupport: () => <Support />,
    paid: ({ receipt }) => <Receipt id={receipt} />,
  });
}
```

- `useMachine(create, options?)` runs the machine as long as the component is mounted. The first
  `call` waits until then, so StrictMode and server rendering do no work twice. React can call
  `create` more than once, so it must only make the machine. New values of `create` and `options`
  have no effect.
- While `<Activity>` hides the component, the machine is paused: it keeps its state and takes
  events, but no `call` or deadline runs. If that cuts a `call` off, the machine uses `onError` when
  the component shows again, because the work may have had an effect. Deadlines start again.
- `useSnapshot(running)` returns the current snapshot and renders again on each change.

To use one machine in many components, put `running` in a context of your own.

## One result for each state

`match` turns a snapshot into a value, such as a route, a label or an element. It needs no React.

```ts
const route = match(app.current, {
  onboarding: () => "/onboarding", // all states of this part
  "home.settings": () => "/settings",
  home: () => "/", // the other states of `home`
});
```

A key is a state or a group: the start of a state name, up to a dot. The most specific key wins. Each
function gets the snapshots that its key covers, with their data. If you leave out a state,
TypeScript reports it. So a key for a group also takes the states that you add to it later: list the
states if you want to hear about new ones.

## Other frameworks

A running machine has `current` and `subscribe`. That is all that a framework needs:

```ts
// Svelte
const snapshot = readable(running.current, (set) => {
  set(running.current);
  return running.subscribe(set);
});

// Vue
const snapshot = shallowRef(running.current);
onScopeDispose(running.subscribe((next) => void (snapshot.value = next)));

// Solid
const [snapshot, setSnapshot] = createSignal(running.current);
onCleanup(running.subscribe((next) => void setSnapshot(() => next)));
```

Call `running.stop()` when the component goes away, if the component started the machine.

## Handlers

A handler gets a copy of the state's data. Change it directly. Return `to.x()` to move, or nothing
to stay. `"x"` is short for `(_, __, to) => to.x()`. Handlers must be synchronous and pure.

## `run`

`run` holds the async work of a state. It starts when the state is entered.

- `call` is a normal async function. It gets the data and returns a result. It knows nothing about
  states, and the checker never runs it.
- `result` declares the fields of the result that `onSuccess` uses. The runtime checks them, because
  outside data can be wrong. The checker tries their values. Other fields are ignored. Leave
  `result` out if `onSuccess` needs nothing from `call`.
- `onSuccess` works like an event handler: `(data, result, to)`. It can change the data, but must
  return `to.x()`. Going to the same state runs `call` again.
- `onError` is required. It gets `(data, reason, to)`, and works like `onSuccess`. The machine uses
  it if `call` throws, exceeds `timeout` or returns something that does not fit `result`, and also
  if `onSuccess` throws. `reason` is `"timeout"` if `call` exceeded `timeout`, else `"error"`. Put a
  failure that you expect, such as "cancelled", in `result`.
- `timeout` counts until the machine sees the result. If other code blocks the app at that moment, a
  result that came in time can be too late.
- `signal` is aborted if the state is left before `call` ends, or if `call` fails. A late result is
  ignored.
- `undo(cleanup)` registers cleanup, such as `undo(() => file.close())`, that can use the local
  variables of `call`. It runs only if the result does not count: `call` failed, or the state was
  left. The machine waits for the cleanup registered so far before it uses `onError`. `timeout` also
  limits how long it waits for each cleanup, but cannot stop the cleanup itself.

`undo` only covers what `call` knows about. It cannot refund a charge if the reply is lost. It also
undoes a result that arrives after the timeout, so the `onError` state must not rely on that result.
If the work may have had an effect, go to a state that settles it, such as `voiding` in
`examples/checkout.ts`.

`stop()` aborts the running `call` and runs its `undo`, but enters no state. If the process ends, not
even `undo` runs. So the machine cannot settle that work: do it on a server.

Handle an error inside `call` if nobody needs to know about it, such as one quick retry of a read.
Use a state if the user should see it, or if the work may have had an effect.

For example, this sends a file in 5 parts, and tries each part again up to 3 times:

```ts
sending: {
  data: { sent: int(0, 5), tries: int(0, 3) },
  run: {
    timeout: 10_000,
    call: ({ sent }, { signal }) => sendPart(sent, signal),
    onSuccess: (data, _, to) => {
      data.sent += 1;
      data.tries = 0;
      return data.sent === 5 ? to.done() : to.sending();
    },
    onError: (data, _, to) => {
      if (data.tries >= 3) return to.failed();
      data.tries += 1;
      return to.sending();
    },
  },
},
```

`result` has one shape. If a rejected login has no token, return `""` for it.

## News during a call

A state that does not handle an event drops it. So if the session arrives while `call` runs, and the
machine then waits for the session, it waits for something that already came.

Store what you hear in the data. When the work ends, decide from the data:

```ts
import { machine, oneOf } from "veristate";

type Session = "unknown" | "missing" | "active";

const known = { session: oneOf("unknown", "missing", "active") };

const remember = (data: { session: Session }, event: { session: Session }) => {
  data.session = event.session;
};

export const auth = machine({
  events: { SESSION: known, RETRY: {} },
  data: known, // every state has it
  on: { SESSION: remember }, // every state without its own handler uses it
  initial: { state: "waiting", session: "unknown" },
  states: {
    // Only waits: store the news and act on it.
    waiting: {
      data: {},
      on: {
        SESSION: (data, event, to) => {
          remember(data, event);
          if (data.session === "active") return to.open();
          if (data.session === "missing") return to.signingIn();
        },
      },
    },
    // Works: only store the news.
    signingIn: {
      data: {},
      run: {
        timeout: 10_000,
        call: () => signIn(),
        // The work is done: what do we know by now?
        onSuccess: (data, _, to) => {
          if (data.session === "active") return to.open();
          data.session = "unknown"; // "missing" is from before the sign-in
          return to.waiting();
        },
        onError: "failed",
      },
    },
    failed: { data: {}, on: { RETRY: "signingIn" } },
    open: { data: {} },
  },
  always: {
    neverWaitsForWhatCame: (s, last) => s.state !== "waiting" || last.SESSION?.session !== "active",
  },
});
```

- **A state that only waits acts on the news. A state that works stores it**, and looks at it in
  `onSuccess`, and in `onError` if it matters there. Act during a call only if you want to stop that
  call: leaving the state aborts it.
- **Forget what the work makes old.** Without the reset to `"unknown"`, a "missing" from before the
  sign-in would count after it.
- **Send every change once, from any state.** The sender does not need to know what the machine is
  doing. A sender that waits for the right state, such as a React effect with a list of states, is a
  sign that the machine forgets something.
- **State the rule with `last`**, as `neverWaitsForWhatCame` does. It has the last payload of each
  event that was sent, also if the machine dropped it. A rule about `s.session` cannot find news that
  the machine never stored.

Each stored field, and each event that a rule reads from `last`, gives the checker more states. Store
the few values you decide on, not whole objects.

## Machines in a machine

A machine can use other machines as parts. Define a part first. It knows nothing about the machine
around it:

```ts
const onboarding = machine({
  events: { NEXT: {} },
  initial: { state: "intro" },
  states: { intro: { data: {}, on: { NEXT: "done" } }, done: { data: {} } },
});

const app = machine({
  machines: { onboarding, home },
  connect: {
    "onboarding.done": "home", // starts `home`
    "home.signedOut": (data, to) => to.onboarding.intro(),
    "home.closed": null, // stay there
  },
  data: { user: nullable(text()) },
  events: { SESSION: { user: nullable(text()) } },
  on: {
    SESSION: (data, { user }, to) => {
      data.user = user;
      if (!user) return to.onboarding();
    },
  },
  initial: { state: "onboarding", user: null },
  states: {},
});
```

It is one machine: one state at a time, one `send`, one check. The states of a part have names such
as `onboarding.intro`.

- `connect` says where each final state of a part leads. If you leave one out, `machine()` throws.
  The step into the final state and the step out of it are one, so nobody sees that state.
- `to.home()` starts the part. `to.home.settings()` enters one of its states.
- `data` holds fields that every state has, also those of the parts. A part does not get them. Other
  data does not carry over between a machine and its parts: pass it, as in `to.home.main({ id })`.
- `on` handles an event in every state. An event goes to the innermost active machine that declares
  it, and there to the handler of the state first. If that machine does not handle it, it is
  dropped: the machines around it do not get it.
- The rules of a part hold in each machine that uses it. If a machine around it ends its work with an
  `on` handler, its `leadsTo` rules stop there.
- The same machine can be used twice, under two names.

`examples/apps/router.ts` is a whole app from parts.

## Deadlines

`timeout` limits one `call`. A deadline limits the time in one or more states:

```ts
deadlines: {
  start: {
    states: ["signingIn", "waiting", "loading"],
    ms: 15_000,
    onTimeout: (data, to) => to.failed(), // or "failed"
  },
},
```

The clock starts when the machine enters one of `states`. It runs on while the machine moves between
them, also if it enters the same one again, and stops when it leaves them. `onTimeout` must leave
them. Like an event, it aborts a running `call` and does not wait for `undo`.

With one state, this is a plain timer: "show the message for 3 seconds".

The checker has no clock. It assumes that the time can be over in any of `states`, and that nothing
stays in them forever.

## Fields

| Field                      | Runtime allows             | Checker tries                 |
| -------------------------- | -------------------------- | ----------------------------- |
| `bool()`                   | `true`, `false`            | both                          |
| `int(min, max, { check })` | whole numbers in the range | `check`, or the whole range¹  |
| `oneOf("a", "b")`          | these strings              | all of them                   |
| `text({ check })`          | any string                 | `check`, or `""` and `"text"` |
| `num({ check })`           | any finite number          | `check`, or `0` and `1.5`     |
| `nullable(field)`          | `null`, or the field       | `null`, and all of the field  |
| `{ a: field, b: field }`   | an object                  | every combination             |

Objects can be nested. Handlers change them directly at every depth:

```ts
data: { city: nullable({ name: text(), at: { lat: num(), lng: num() } }) },
// in a handler
if (data.city) data.city.at.lat += 0.5;
data.city = null;
```

A state name cannot be a number. A field of a state cannot be named `state`. No name can be one that
every object has, such as `constructor`.

¹ A range with more than 1,000 values needs `check` if an event or a `result` can give the value.

## What PASS means

Every state that the machine can reach with the tested values follows the rules. If not, you get one
failure for each broken rule, with the shortest steps to it. A handler that throws breaks the rule
"no errors". Fix that one first: the checker cannot go on from that step, so it can miss what comes
after it.

- `always`: the rule is true in each state. Its second argument, `last`, has the last payload of each
  event of this machine, such as `last.PAY?.amount`. A part starts without one each time.
- `leadsTo: { name: ["from", ["goal"]] }`: the machine cannot rest or loop forever between `from`
  and a goal. Events may never come, and may also come forever.
  `from` cannot be a goal.

PASS does not cover:

- **Untested values.** The output lists each field that was only sampled.
- **The code inside `call`.** The checker never runs it. It tries every result that `result` allows.
  Test `call` in the usual way.
- **A `call` or cleanup that never ends**, if there is no `timeout` or deadline. The output says so.
- **A loop of calls that no event or deadline slows down**, such as sign in, refetch, sign in. The
  output shows it as a note, because a machine that waits inside `call` may want it.
- **A listener that answers every change with a new event.** It can keep `call` from starting.

Exit codes: 0 all pass, 1 a rule fails, 2 the check could not finish.

## Development

```shell
vp install
vp check
vp test
vp pack
```
