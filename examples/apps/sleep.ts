/** Waits, but ends at once when the state is left. */
export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();

    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    };

    const timer = setTimeout(end, ms);
    signal.addEventListener("abort", end);
  });
