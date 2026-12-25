// Three step-by-step onboardings.
import { int, machine, oneOf, text } from "../../src/index.ts";

export const permissionOnboarding = machine({
  events: { NEXT: {}, BACK: {} },
  initial: { state: "share" },
  states: {
    share: { data: {}, on: { NEXT: "location" } },
    location: { data: {}, on: { NEXT: "notifications", BACK: "share" } },
    notifications: { data: {}, on: { NEXT: "done", BACK: "location" } },
    done: { data: {} },
  },
});

/** How many districts and sources the filter has. */
const filter = { areas: int(0, 2), sources: int(0, 2) };

const edit = (data: { areas: number; sources: number }, event: typeof data) => {
  data.areas = event.areas;
  data.sources = event.sources;
};

export const filterOnboarding = machine({
  events: { NEXT: {}, BACK: {}, FILTER: filter },
  initial: { state: "welcome", areas: 0, sources: 2 },
  states: {
    welcome: { data: filter, on: { NEXT: "city", FILTER: edit } },
    city: { data: filter, on: { NEXT: "districts", BACK: "welcome", FILTER: edit } },
    districts: {
      data: filter,
      on: {
        NEXT: (data, _, to) => (data.areas > 0 ? to.price() : undefined),
        BACK: "city",
        FILTER: edit,
      },
    },
    price: { data: filter, on: { NEXT: "sources", BACK: "districts", FILTER: edit } },
    sources: {
      data: filter,
      on: {
        NEXT: (data, _, to) => (data.sources > 0 ? to.rooms() : undefined),
        BACK: "price",
        FILTER: edit,
      },
    },
    rooms: { data: filter, on: { NEXT: "providers", BACK: "sources", FILTER: edit } },
    providers: {
      data: filter,
      on: {
        NEXT: (data, _, to) => (data.sources > 0 && data.areas > 0 ? to.done() : undefined),
        BACK: "rooms",
        FILTER: edit,
      },
    },
    done: { data: filter },
  },
  always: { filterCanFindHomes: (s) => s.state !== "done" || (s.areas > 0 && s.sources > 0) },
});

const name = text({ check: ["Kim"] });

const age = oneOf("under-18", "18-24", "25-34", "35-44", "45-54", "55-plus");

const phoneMinutes = int(0, 1440, { check: [30, 240] });

const pushups = int(0, 500, { check: [0, 20] });

const sleepHours = int(0, 24, { check: [6, 8] });

const wakeMinutes = int(0, 1439, { check: [420] });

const aged = { name, age };

const timed = { ...aged, phoneMinutes };

const strong = { ...timed, pushups };

const rested = { ...strong, sleepHours };

const answers = { ...rested, wakeMinutes };

/** Each state has only the answers given so far, so `done` cannot miss one. */
export const alarmOnboarding = machine({
  events: {
    CONTINUE: {},
    BACK: {},
    NAME: { name },
    AGE: { age },
    PHONE: { phoneMinutes },
    PUSHUPS: { pushups },
    SLEEP: { sleepHours },
    WAKE: { wakeMinutes },
    OPEN_CAMERA: {},
    CAMERA_DENIED: {},
    TARGET_REACHED: {},
    SKIP: {},
    HOLD_COMPLETE: {},
  },
  initial: { state: "hook" },
  states: {
    hook: { data: {}, on: { CONTINUE: "name" } },
    name: { data: {}, on: { NAME: (_, event, to) => to.age(event), BACK: "hook" } },
    age: { data: { name }, on: { AGE: (_, event, to) => to.phoneTime(event), BACK: "name" } },
    phoneTime: { data: aged, on: { PHONE: (_, event, to) => to.timeCost(event), BACK: "age" } },
    timeCost: { data: timed, on: { CONTINUE: "whyMovement" } },
    whyMovement: { data: timed, on: { CONTINUE: "pushupCount", BACK: "timeCost" } },
    pushupCount: {
      data: timed,
      on: { PUSHUPS: (_, event, to) => to.sleep(event), BACK: "whyMovement" },
    },
    sleep: {
      data: strong,
      on: { SLEEP: (_, event, to) => to.wakeTime(event), BACK: "pushupCount" },
    },
    wakeTime: { data: rested, on: { WAKE: (_, event, to) => to.tryIt(event), BACK: "sleep" } },
    tryIt: { data: answers, on: { OPEN_CAMERA: "tryItActive", SKIP: "plan" } },
    tryItActive: {
      data: answers,
      on: { TARGET_REACHED: "tryItDone", CAMERA_DENIED: "tryItFallback", SKIP: "plan" },
    },
    tryItDone: { data: answers, on: { CONTINUE: "plan" } },
    tryItFallback: { data: answers, on: { CONTINUE: "plan" } },
    plan: { data: answers, on: { CONTINUE: "pledge" } },
    pledge: { data: answers, on: { HOLD_COMPLETE: "done" } },
    done: { data: answers },
  },
});
