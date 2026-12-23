// Stands in for a real payment API. `id` names one payment, and is never used again.
export const bank = {
  async charge(_id: string, amount: number, _signal: AbortSignal) {
    return { ok: amount < 5000, receipt: `charge-${amount}` };
  },
  /**
   * Makes sure that this payment costs nothing. Safe to repeat, and safe if the charge never
   * arrived or arrives later: the bank remembers the id.
   */
  async void(_id: string, _signal: AbortSignal) {},
};
