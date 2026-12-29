// The React hooks. Everything else in the library works without React.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { Machine, Running } from "./machine.ts";
import { prepare, type StartOptions } from "./start.ts";

/** A running machine, or anything else with a current value that tells when it changes. */
export interface Store<T> {
  readonly current: T;
  subscribe(listener: () => void): () => void;
}

/**
 * Runs a machine as long as the component is mounted. `create` must only make the machine: React
 * can call it more than once. New values of `create` and `options` have no effect.
 */
export function useMachine<S, E>(
  create: () => Machine<S, E>,
  options?: StartOptions,
): Running<S, E> {
  // React can render a component and then drop it, and StrictMode does so on purpose. So a render
  // only prepares the machine, and its first `call` waits for the effect.
  const [running] = useState(() => prepare(create().definition, options));

  // React cleans up an effect and runs it again: at once in StrictMode, later if `<Activity>` hides
  // the component for a while. So this only pauses the machine.
  useEffect(() => {
    running.begin();

    return () => running.pause();
  }, [running]);

  // `prepare` knows no state names. The definition is from `create`, so it has the types of S and E.
  const typed: any = running;

  return typed;
}

/** The current value of a running machine. Renders again on each change. */
export function useSnapshot<T>(store: Store<T>): T {
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const read = () => store.current;

  return useSyncExternalStore(subscribe, read, read);
}
