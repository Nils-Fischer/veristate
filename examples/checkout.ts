import { bool, int, machine, text } from "../src/index.ts";
import { bank } from "./bank.ts";

const amount = int(1, 10_000, { check: [1, 10_000] });

const cart = { authorized: bool(), attempts: int(0, 3) };

/** Names one payment at the bank. The sender makes it, for example with crypto.randomUUID(). */
const payment = text();

export const checkout = machine({
  events: { AUTH: {}, PAY: { amount, payment }, CANCEL: {} },
  initial: { state: "cart", authorized: false, attempts: 0 },
  states: {
    cart: {
      data: cart,
      on: {
        AUTH: (cart) => {
          cart.authorized = true;
        },
        PAY: (cart, { amount, payment }, to) => {
          if (!cart.authorized || cart.attempts >= 3) return;

          cart.attempts += 1;

          return to.paying({ amount, payment });
        },
      },
    },
    paying: {
      data: { ...cart, amount, payment },
      run: {
        to: ["paid", "cart"],
        timeout: 10_000,
        call: async ({ payment, amount }, to, { signal }) => {
          const charge = await bank.charge(payment, amount, signal);

          return charge.ok ? to.paid({ receipt: charge.receipt }) : to.cart();
        },
        onError: (_, to) => to.voiding({ tries: 0 }),
      },
      on: { CANCEL: (_, __, to) => to.voiding({ tries: 0 }) },
    },
    // We do not know if the charge went through. Void it, so that a late one costs nothing.
    voiding: {
      data: { ...cart, payment, tries: int(0, 3) },
      run: {
        to: ["cart"],
        timeout: 10_000,
        call: async ({ payment }, to, { signal }) => {
          await bank.void(payment, signal);

          return to.cart();
        },
        onError: (data, to) => {
          if (data.tries >= 3) return to.needsSupport();

          data.tries += 1;

          return to.voiding();
        },
      },
    },
    needsSupport: { data: { payment } },
    paid: { data: { authorized: bool(), receipt: text() } },
  },
  always: {
    noPayWithoutAuth: (s) => s.state !== "paid" || s.authorized,
  },
  leadsTo: {
    paymentSettles: ["paying", ["paid", "cart", "needsSupport"]],
  },
});
