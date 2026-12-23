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
        to: ["paid", "cart"],
        timeout: 10_000,
        call: async ({ amount }, to, { signal, undo }) => {
          const charge = await bank.charge(amount, signal);
          if (!charge.ok) return to.cart();
          undo(() => bank.refund(charge.id));
          return to.paid({ receipt: charge.id });
        },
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
  2. call returns paid(receipt: "") → paid
```

You can also call `check(checkout)` in a test. Do that, or check the compiled JavaScript, if the file
uses TypeScript syntax that Node cannot load, such as `enum`.

`examples/checkout.ts` has a safer version, for a bank that can lose its reply.

## Handlers

A handler gets a copy of the state's data. Change it directly. Return `to.x()` to move, or nothing
to stay. `"x"` is short for `(_, __, to) => to.x()`. Handlers must be synchronous and pure.

## `run`

`run` holds the async work of a state. It starts when the state is entered.

- `call` is a black box. It must end in one of the states in `to`, and can only add the data that
  this state still needs.
- `onError` is required. The machine uses it if `call` throws, exceeds `timeout`, or returns
  something invalid. It can change the data, and can go to the same state to try again.
- `signal` is aborted if the state is left before `call` decides, or if `call` fails. A late result
  is ignored.
- `undo(cleanup)` registers cleanup that can use the local variables of `call`. It runs only if
  `call` does not decide the next state: it failed, or the state was left. The machine waits for
  the cleanup registered so far before it uses `onError`. `timeout` also limits how long it waits for
  each cleanup, but cannot stop the cleanup itself.

`undo` only covers what `call` knows about. It cannot refund a charge if the reply is lost. It also
undoes a result that arrives after the timeout, so the `onError` state must not rely on that result.
If the work may have had an effect, go to a state that settles it, such as `voiding` in
`examples/checkout.ts`.

`stop()` aborts the running `call` and runs its `undo`, but enters no state. If the process ends, not
even `undo` runs. So the machine cannot settle that work: do it on a server.

Handle an error inside `call` if nobody needs to know about it, such as one quick retry of a read.
Use a state if the user should see it, or if the work may have had an effect.

Data that carries over must fit the new state. If `n` can be 5 in a state, and `call` can go to a
state with `n: int(0, 3)`, the check fails, because `call` cannot change `n`.

## Fields

| Field                      | Runtime allows             | Checker tries                 |
| -------------------------- | -------------------------- | ----------------------------- |
| `bool()`                   | `true`, `false`            | both                          |
| `int(min, max, { check })` | whole numbers in the range | `check`, or the whole range¹  |
| `oneOf("a", "b")`          | these strings              | all of them                   |
| `text({ check })`          | any string                 | `check`, or `""` and `"text"` |

A field cannot be named `state`, or have a name that every object has, such as `constructor`.

¹ A range with more than 1,000 values needs `check` if an event or a `call` can give the value.

## What PASS means

Every state that the machine can reach with the tested values follows the rules.

- `always`: the rule is true in each state.
- `leadsTo: { name: ["from", ["goal"]] }`: the machine cannot rest or loop forever between `from`
  and a goal. Events may never come, and may also come forever.

PASS does not cover:

- **Untested values.** The output lists each field that was only sampled.
- **The decisions inside `call`.** The checker never runs it. It tries every result that `to`
  allows. Test `call` in the usual way.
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
