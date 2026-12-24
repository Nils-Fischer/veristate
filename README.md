# veristate

State machines in TypeScript that run your app and check their own rules.

You write one machine. `start()` runs it. `veristate check` visits every state it can reach and
shows the steps that break a rule.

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
- `onError` is required. It gets `(data, to)`, and works like `onSuccess`. The machine uses it if
  `call` throws, exceeds `timeout` or returns something that does not fit `result`, and also if
  `onSuccess` throws.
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
    onError: (data, to) => {
      if (data.tries >= 3) return to.failed();
      data.tries += 1;
      return to.sending();
    },
  },
},
```

`result` has one shape. If a rejected login has no token, return `""` for it.

## Fields

| Field                      | Runtime allows             | Checker tries                 |
| -------------------------- | -------------------------- | ----------------------------- |
| `bool()`                   | `true`, `false`            | both                          |
| `int(min, max, { check })` | whole numbers in the range | `check`, or the whole range¹  |
| `oneOf("a", "b")`          | these strings              | all of them                   |
| `text({ check })`          | any string                 | `check`, or `""` and `"text"` |

A field cannot be named `state`, or have a name that every object has, such as `constructor`.

¹ A range with more than 1,000 values needs `check` if an event or a `result` can give the value.

## What PASS means

Every state that the machine can reach with the tested values follows the rules.

- `always`: the rule is true in each state.
- `leadsTo: { name: ["from", ["goal"]] }`: the machine cannot rest or loop forever between `from`
  and a goal. Events may never come, and may also come forever.

PASS does not cover:

- **Untested values.** The output lists each field that was only sampled.
- **The code inside `call`.** The checker never runs it. It tries every result that `result` allows.
  Test `call` in the usual way.
- **A `call` or cleanup that never ends**, if there is no `timeout`. The output says so.
- **A listener that answers every change with a new event.** It can keep `call` from starting.

Exit codes: 0 all pass, 1 a rule fails, 2 the check could not finish.

## Development

```shell
vp install
vp check
vp test
vp pack
```
