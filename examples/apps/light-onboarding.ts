// Onboarding with a sleep schedule, permissions and a city as fallback.
import { bool, type DataOf, int, machine, nullable, num, oneOf, text } from "../../src/index.ts";

const minutes = int(0, 1439, { check: [0, 420, 1439] });

const place = { latitude: num({ check: [37.57] }), longitude: num({ check: [126.98] }) };

const at = nullable(place);

const city = nullable({ name: text({ check: ["Seoul"] }), at: place });

const answers = { wake: minutes, bed: minutes, bedtimeSet: bool(), city };

const search = { candidate: city, notFound: bool() };

type Permission = "granted" | "denied" | "undetermined";

export interface LightPorts {
  location(): Promise<{ status: Permission }>;
  notifications(): Promise<void>;
  health(): Promise<void>;
  findCity(query: string): Promise<{ at: { latitude: number; longitude: number } | null }>;
}

export const defaultBed = (wake: number) => (wake + 1440 - 480) % 1440;

export const lightOnboarding = (ports: LightPorts) =>
  machine({
    events: {
      NEXT: {},
      BACK: {},
      SET_WAKE: { minutes },
      SET_BED: { minutes },
      SEARCH: { query: text({ check: ["Seoul", "Atlantis"] }) },
      CONFIRM: {},
      SKIP: {},
    },
    initial: { state: "intro", wake: 420, bed: 1380, bedtimeSet: false, city: null },
    states: {
      intro: { data: answers, on: { NEXT: "sleepSchedule" } },
      sleepSchedule: {
        data: answers,
        on: {
          BACK: "intro",
          NEXT: "location",
          SET_WAKE: (data, { minutes }) => {
            data.wake = minutes;

            if (!data.bedtimeSet) data.bed = defaultBed(minutes);
          },
          SET_BED: (data, { minutes }) => {
            data.bed = minutes;
            data.bedtimeSet = true;
          },
        },
      },
      location: { data: answers, on: { BACK: "sleepSchedule", NEXT: "requestingLocation" } },
      requestingLocation: {
        data: answers,
        run: {
          result: { status: oneOf("granted", "denied", "undetermined") },
          call: () => ports.location(),
          onSuccess: (_, { status }, to) =>
            status === "granted"
              ? to.notifications()
              : to.city({ candidate: null, notFound: false }),
          onError: (_, __, to) => to.city({ candidate: null, notFound: false }),
        },
      },
      city: {
        data: { ...answers, ...search },
        on: {
          SEARCH: (_, { query }, to) => to.searchingCity({ query }),
          CONFIRM: (data, _, to) => {
            if (!data.candidate) return;

            data.city = data.candidate;

            return to.notifications();
          },
          SKIP: "notifications",
        },
      },
      searchingCity: {
        data: { ...answers, query: text({ check: ["Seoul", "Atlantis"] }) },
        run: {
          result: { at },
          call: ({ query }) => ports.findCity(query),
          onSuccess: ({ query }, { at }, to) =>
            to.city({ candidate: at && { name: query, at }, notFound: !at }),
          onError: (_, __, to) => to.city({ candidate: null, notFound: true }),
        },
      },
      notifications: { data: answers, on: { NEXT: "requestingNotifications" } },
      requestingNotifications: {
        data: answers,
        run: { call: () => ports.notifications(), onSuccess: "health", onError: "health" },
      },
      health: { data: answers, on: { NEXT: "requestingHealth" } },
      requestingHealth: {
        data: answers,
        run: { call: () => ports.health(), onSuccess: "done", onError: "done" },
      },
      done: { data: answers },
    },
    always: {
      bedtimeFollowsWakeTime: (s) => s.bedtimeSet || s.bed === defaultBed(s.wake),
    },
  });

export type LightAnswers = DataOf<typeof answers>;
