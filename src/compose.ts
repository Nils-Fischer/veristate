// Puts the states of the parts into the definition of the machine that uses them.
// So the runtime and the checker see one machine.

import type { Data, Fields } from "./fields.ts";
import {
  type Connection,
  type Deadline,
  type Definition,
  type Exit,
  exitTo,
  initial,
  isFinal,
  type Last,
  type Scope,
  type StateNode,
  type ToMap,
  type View,
} from "./step.ts";

type Rules = Pick<Definition, "deadlines" | "leadsTo">;

/** A definition as the user wrote it. */
export interface Given extends Rules {
  readonly events: Readonly<Record<string, Fields>>;
  readonly always?: Readonly<Record<string, (view: View, last: Readonly<Data>) => boolean>>;
  readonly data?: Fields;
  readonly on?: StateNode["on"];
  readonly states: Readonly<Record<string, Omit<StateNode, "owner">>>;
  readonly initial: View;
  readonly machines?: Readonly<Record<string, { readonly definition: Definition }>>;
  readonly connect?: Readonly<Record<string, Connection["next"] | null>>;
}

const join = (path: string, name: string) => (path && name ? `${path}.${name}` : path || name);

const mapEntries = <T, R>(
  record: Readonly<Record<string, T>> | undefined,
  change: (key: string, value: T) => [string, R],
): Record<string, R> =>
  Object.fromEntries(Object.entries(record ?? {}).map(([key, value]) => change(key, value)));

export function compose(given: Given): Definition {
  const made: string[] = [];
  const machines = Object.entries(given.machines ?? {});

  /** `routed` is false for the states of the machine that uses the exit. */
  const exit = (target: string, routed: boolean, start?: Readonly<Data>) => {
    return (data?: Readonly<Data>): Exit => {
      made[0] = target;

      return exitTo(target, start ? { ...start, ...data } : data, routed);
    };
  };

  /** What the handlers of the machine at `path` can go to. `def` has its own names. */
  const targets = (path: string, states: Given["states"], subs: typeof machines): ToMap => {
    const own = Object.keys(states).map((name) => [name, exit(join(path, name), false)] as const);

    const routes = subs.map(([name, { definition }]) => {
      const { state, ...data }: View = definition.initial;
      const route = exit(join(path, `${name}.${state}`), true, data);

      for (const [inner, { owner }] of Object.entries(definition.states)) {
        if (owner !== "") continue;

        // Not an assignment: a function has a read-only `name` already.
        Object.defineProperty(route, inner, {
          value: exit(join(path, `${name}.${inner}`), true),
          enumerable: true,
        });
      }

      return [name, route] as const;
    });

    return Object.fromEntries([...own, ...routes]);
  };

  const scopes: Record<string, Scope> = {};

  /** The handlers of a routed machine get new exits, which lead to the new names. */
  const addScopes = (path: string, part: Part, outer: readonly string[]) => {
    const { events, states, subs, on, data } = part;
    const shared = [...outer, ...Object.keys(data)];
    scopes[path] = { events, on, to: targets(path, states, subs), shared, hidden: outer };

    for (const [name, { definition }] of subs) {
      addScopes(join(path, name), definition.source, shared);
    }
  };

  const data = given.data ?? {};

  const source: Part = {
    events: given.events,
    on: given.on ?? {},
    data,
    states: given.states,
    subs: machines,
  };

  addScopes("", source, []);

  /** Every state holds the shared data too, so a step in a part keeps it. */
  const withShared = (name: string, fields: Fields): Fields => {
    const twice = Object.keys(fields).find((key) => Object.hasOwn(data, key));

    if (twice !== undefined) {
      throw new Error(`"${twice}" is a field of the whole machine and of "${name}"`);
    }

    return { ...data, ...fields };
  };

  const states: Record<string, StateNode> = mapEntries(given.states, (name, node) => [
    name,
    { ...node, data: withShared(name, node.data), owner: "" },
  ]);

  const deadlines = mapEntries(given.deadlines, (name, deadline): [string, Deadline] => [
    name,
    deadline,
  ]);

  /** Getters, so the checker knows which events the rules look at. */
  const lastOf = (last: Last): Readonly<Data> =>
    Object.defineProperties(
      {},
      mapEntries(given.events, (type) => [type, { get: () => last("", type), enumerable: true }]),
    );

  const always = mapEntries(given.always, (name, holds) => [
    name,
    (view: View, last: Last) => holds(view, lastOf(last)),
  ]);

  /** What a rule of a part sees: its own state names, and no data of this machine. */
  const inside = (path: string, { state, ...all }: View): View => ({
    ...Object.fromEntries(Object.entries(all).filter(([key]) => !Object.hasOwn(data, key))),
    state: state.slice(path.length + 1),
  });

  const leadsTo = mapEntries(given.leadsTo, (name, [from, goals]) => [
    name,
    [from, goals, ""] as const,
  ]);

  const connections: Record<string, Connection> = {};
  const ends = new Set<string>();

  for (const [name, next] of Object.entries(given.connect ?? {})) {
    if (next !== null) connections[name] = { owner: "", next };
  }

  for (const [path, { definition }] of machines) {
    for (const [name, { owner }] of Object.entries(definition.states)) {
      if (owner === "" && isFinal(definition, name)) ends.add(join(path, name));
    }

    const full = (name: string) => join(path, name);

    Object.assign(
      states,
      mapEntries(definition.states, (name, node) => [
        full(name),
        { ...node, data: withShared(full(name), node.data), owner: full(node.owner) },
      ]),
    );

    Object.assign(
      connections,
      mapEntries(definition.connections, (name, { owner, next }) => [
        full(name),
        { owner: full(owner), next },
      ]),
    );

    Object.assign(
      deadlines,
      mapEntries(definition.deadlines, (name, deadline) => [
        full(name),
        { ...deadline, states: deadline.states.map(full) },
      ]),
    );

    Object.assign(
      always,
      mapEntries(definition.always, (name, holds) => [
        full(name),
        (view: View, last: Last) =>
          !view.state.startsWith(`${path}.`) ||
          holds(inside(path, view), (owner, type) => last(full(owner), type)),
      ]),
    );

    Object.assign(
      leadsTo,
      mapEntries(definition.leadsTo, (name, [from, goals, owner = ""]) => [
        full(name),
        [full(from), goals.map(full), full(owner)] as const,
      ]),
    );
  }

  for (const end of ends) {
    if (given.connect?.[end] === undefined) {
      throw new Error(`connect: say where "${end}" leads, or null to stay there`);
    }
  }

  for (const name of Object.keys(given.connect ?? {})) {
    if (!ends.has(name)) throw new Error(`connect: "${name}" is not a final state of a part`);
  }

  // The machine can start in a part.
  const first = given.machines?.[given.initial.state]?.definition.initial;

  const definition: Definition = {
    source,
    connections,
    scopes,
    states,
    initial: first
      ? { ...given.initial, ...first, state: join(given.initial.state, first.state) }
      : given.initial,
    deadlines,
    always,
    leadsTo,
    made,
  };

  // Read now, so that later changes to a nested object of the caller do not get in.
  return { ...definition, initial: initial(definition).view };
}

/** What `compose` needs to use this machine in another one. */
export interface Part {
  readonly events: Readonly<Record<string, Fields>>;
  readonly on: Scope["on"];
  readonly data: Fields;
  readonly states: Given["states"];
  readonly subs: [name: string, machine: { readonly definition: Definition }][];
}
