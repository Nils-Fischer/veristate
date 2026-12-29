// Turns a snapshot into a value, with one function for each state or group of states.

interface AnySnapshot {
  readonly state: string;
}

/** "a" and "a.b" for "a.b.c". */
type GroupsOf<T> = T extends `${infer First}.${infer Rest}`
  ? First | `${First}.${GroupsOf<Rest>}`
  : never;

type KeyOf<S extends AnySnapshot> = S["state"] | GroupsOf<S["state"]>;

/** `P` and all states below it. */
type Under<P> = P extends string ? P | `${P}.${string}` : never;

/** The keys of `K` that cover the state `T` and are more specific than `P`. */
type Better<T, P, K> = K extends Exclude<Under<P>, P> ? (T extends Under<K> ? K : never) : never;

/** The snapshots that the case `P` gets. */
type At<S extends AnySnapshot, P, K> = S extends unknown ? InState<S, S["state"], P, K> : never;

type InState<S extends AnySnapshot, T, P, K> =
  T extends Under<P>
    ? [Better<T, P, K>] extends [never]
      ? Narrow<S, T>
      : never
    : P extends T
      ? Narrow<S, Under<P>>
      : never;

type Narrow<S extends AnySnapshot, T> = S["state"] extends T ? S : S & { readonly state: T };

type Uncovered<T, K> = T extends Under<K> ? never : T;

/** A machine of unknown type has states such as `string`. Only a group can cover all of those. */
type Open<T> = T extends string ? ({} extends Record<T, 0> ? T : never) : never;

type OnlyKnown<T> = [Open<T>] extends [never] ? unknown : never;

/** Lists the primitives, so that TypeScript keeps a result such as "/home" and not `string`. */
type Result = string | number | bigint | boolean | symbol | null | undefined | void | object;

/**
 * Calls the function for the current state and returns its result. A key is a state, or a group:
 * "home" covers "home.main" and "home.settings.name". The most specific key wins. TypeScript
 * rejects a call that leaves out a state.
 */
export function match<S extends AnySnapshot, K extends KeyOf<S>, R extends Result>(
  snapshot: S,
  cases: { [P in K]: (snapshot: At<S, P, K>) => R } & {
    [T in Uncovered<S["state"], K>]: (snapshot: Extract<S, { state: T }>) => R;
  } & OnlyKnown<K | Uncovered<S["state"], K>>,
): R {
  // The types above are for users. The keys are checked there, so look them up without types.
  const erased: any = cases;

  for (let key = snapshot.state; ; key = key.slice(0, key.lastIndexOf("."))) {
    if (Object.hasOwn(erased, key)) return erased[key](snapshot);

    if (!key.includes(".")) throw new Error(`match: there is no case for "${snapshot.state}"`);
  }
}
