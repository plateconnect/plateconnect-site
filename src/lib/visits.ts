/**
 * Turns raw camera detections (`arrivals` documents) into visits: one row per
 * car per stay, from the first time it was seen to the time it left.
 *
 * Nothing here rewrites a detection. `license_plate` is always what the camera
 * read; a look-alike match is recorded next to it, in `matched_plate`.
 *
 * Kept free of Firebase and React so it can be run against an exported log.
 */

export interface Stamp {
  toDate(): Date;
  toMillis(): number;
}

export interface Detection {
  id: string;
  arrival_time: Stamp;
  license_plate?: string;
  owner_id?: string;
  status?: string;
  entrance_location?: string;
  image_url?: string;
}

/** Added to every detection by `matchPlates`. */
export interface PlateMatch {
  /** The plate this detection is grouped under. */
  vehicle: string;
  /** Who it belongs to, when the stored owner or the registry says. */
  matched_owner?: string;
  /** The registered plate, only when the camera's reading differs from it. */
  matched_plate?: string;
}

export type Matched<T> = T & Partial<PlateMatch>;

/** A table row: the first detection's fields, plus the rest of the stay. */
export type Visit<T> = Matched<T> & {
  /** Every detection in the stay, oldest first. */
  reads?: Matched<T>[];
  departure_id?: string;
  departure_time?: T extends { arrival_time: infer S } ? S : Stamp;
  departure_location?: string;
  departure_image_url?: string;
};

export interface PlateDirectory {
  /** Normalised plate to owning uid, or null when more than one person lists it. */
  owners: Map<string, string | null>;
  /** Uid to that person's plates, in the order their record lists them. */
  byOwner: Map<string, string[]>;
}

export const EMPTY_DIRECTORY: PlateDirectory = { owners: new Map(), byOwner: new Map() };

/**
 * Cameras a car drives past on its way through, not ones it enters by. A
 * sighting there joins whatever visit is already open, however old, and never
 * starts a second one. Matched on the location name set in PlateCap, so a
 * rename there has to be repeated here. To be replaced by a status of its own
 * ("pickup"/"dismissal") once the pipeline sends one.
 */
const PASS_THROUGH_LOCATIONS = new Set(["playground"]);

/**
 * A second sighting at an entrance (or exit) this soon after the last one is the
 * same visit. Any longer and a new entrance sighting means the car came back and
 * its earlier departure was missed.
 */
export const REPEAT_WINDOW_MS = 30 * 60_000;

/**
 * Characters the plate reader swaps for one another on this school's cameras.
 * Each string is a set that can stand in for one another. Measured on the Nov
 * 2026 logs; the Georgia plate's peach graphic sits behind the 3rd and 4th
 * characters and causes most of them. Editable on the Settings page, which
 * saves to LOOK_ALIKES_DOC; these are used until something is saved there.
 */
export const DEFAULT_LOOK_ALIKES = ["1IT7", "7Z", "PR", "CQ", "0ODQ"];

/** Where the Settings page keeps the groups: collection, then document id. */
export const LOOK_ALIKES_DOC = ["settings", "lookAlikeCharacters"] as const;

export const MAX_LOOK_ALIKE_GROUPS = 30;
export const MAX_LOOK_ALIKE_GROUP_LENGTH = 12;

/** One group as typed: upper case, letters and digits only, each once. */
export function cleanLookAlikeGroup(text: string): string {
  return [...new Set(normalizePlate(text))].slice(0, MAX_LOOK_ALIKE_GROUP_LENGTH).join("");
}

/**
 * A list of groups as it should be saved: cleaned, with anything under two
 * characters (nothing to swap) and repeats dropped.
 */
export function cleanLookAlikeGroups(groups: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of groups) {
    const clean = cleanLookAlikeGroup(g);
    const key = [...clean].sort().join("");
    if (clean.length < 2 || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.slice(0, MAX_LOOK_ALIKE_GROUPS);
}

/**
 * Groups from a stored settings document. Anything unusable falls back to the
 * defaults, while a saved empty list is respected as "match nothing".
 */
export function parseLookAlikes(data: unknown): string[] {
  const groups = (data as { groups?: unknown } | null | undefined)?.groups;
  if (!Array.isArray(groups)) return DEFAULT_LOOK_ALIKES;
  return cleanLookAlikeGroups(groups.filter((g): g is string => typeof g === "string"));
}

/** Shorter plates are too easy to turn into someone else's with one swap. */
const MIN_LOOK_ALIKE_LENGTH = 5;

/** Must match normalizePlate() in functions/plates.js. */
export function normalizePlate(plate: string): string {
  return plate.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Every plate that differs from `plate` by exactly one look-alike swap. */
function lookAlikes(plate: string, groups: string[]): Set<string> {
  const out = new Set<string>();
  if (plate.length < MIN_LOOK_ALIKE_LENGTH) return out;
  for (let i = 0; i < plate.length; i++) {
    for (const group of groups) {
      if (!group.includes(plate[i])) continue;
      for (const c of group) {
        if (c !== plate[i]) out.add(plate.slice(0, i) + c + plate.slice(i + 1));
      }
    }
  }
  return out;
}

/** The one person a misread could belong to, or nothing if it could be several. */
function lookAlikeOwner(
  plate: string,
  directory: PlateDirectory,
  groups: string[],
): string | undefined {
  const found = new Set<string | null>();
  for (const candidate of lookAlikes(plate, groups)) {
    const owner = directory.owners.get(candidate);
    if (owner !== undefined) found.add(owner);
  }
  if (found.size !== 1) return undefined;
  return [...found][0] ?? undefined;
}

/**
 * Work out which car each detection is.
 *
 * The owner stored by the gate wins, then an exact registry match. Only a plate
 * nobody lists at all is tried against look-alikes, so a reading is never moved
 * from the person who registered it to somebody else.
 */
export function matchPlates<T extends Detection>(
  detections: T[],
  directory: PlateDirectory,
  groups: string[] = DEFAULT_LOOK_ALIKES,
): Matched<T>[] {
  return detections.map((d) => {
    const read = normalizePlate(d.license_plate ?? "");
    if (!read) return d;
    const owner =
      d.owner_id ||
      (directory.owners.has(read)
        ? (directory.owners.get(read) ?? undefined)
        : lookAlikeOwner(read, directory, groups));
    if (!owner) return { ...d, vehicle: read };

    // The first of the owner's plates this could be. With a misread variant
    // registered alongside the real plate, both collapse onto the one listed first.
    const variants = lookAlikes(read, groups);
    const vehicle =
      directory.byOwner.get(owner)?.find((p) => p === read || variants.has(p)) ?? read;
    return {
      ...d,
      vehicle,
      matched_owner: owner,
      matched_plate: vehicle === read ? undefined : vehicle,
    };
  });
}

function statusOf(d: Detection): string {
  return (d.status || "").toLowerCase();
}

function isPassThrough(d: Detection): boolean {
  return PASS_THROUGH_LOCATIONS.has((d.entrance_location ?? "").trim().toLowerCase());
}

/**
 * Pair each car's arrivals and departures, per day.
 *
 * - A departure closes the most recently opened visit, unless it repeats the
 *   departure just before it.
 * - A pass-through sighting joins the open visit.
 * - A repeat sighting within REPEAT_WINDOW_MS joins the visit it repeats.
 * - Anything else stands alone.
 */
export function groupVisits<T extends Detection>(
  detections: Matched<T>[],
  dayKeyOf: (date: Date) => string,
): Visit<T>[] {
  const byCar = new Map<string, Matched<T>[]>();
  const rows: Visit<T>[] = [];

  for (const d of detections) {
    const status = statusOf(d);
    if (!d.vehicle || (status !== "arrived" && status !== "left")) {
      rows.push(d as Visit<T>);
      continue;
    }
    const key = `${d.vehicle}_${dayKeyOf(d.arrival_time.toDate())}`;
    const group = byCar.get(key);
    if (group) group.push(d);
    else byCar.set(key, [d]);
  }

  for (const group of byCar.values()) {
    const sorted = [...group].sort((a, b) => a.arrival_time.toMillis() - b.arrival_time.toMillis());
    const visits: { reads: Matched<T>[]; departure?: Matched<T> }[] = [];
    const open: typeof visits = [];
    // The visit that most recently departed, until the car is seen arriving again.
    let closed: (typeof visits)[number] | undefined;

    const soonAfter = (d: Matched<T>, visit: (typeof visits)[number]) =>
      d.arrival_time.toMillis() - visit.reads[visit.reads.length - 1].arrival_time.toMillis() <=
      REPEAT_WINDOW_MS;

    for (const d of sorted) {
      if (statusOf(d) === "left") {
        // Checked first: the same exit seen twice must not close an older visit.
        if (closed && soonAfter(d, closed)) {
          closed.reads.push(d);
          continue;
        }
        const visit = open.pop();
        if (visit) {
          visit.reads.push(d);
          visit.departure = d;
          closed = visit;
        } else {
          closed = { reads: [d] };
          visits.push(closed);
        }
        continue;
      }
      const visit = open[open.length - 1];
      if (visit && (isPassThrough(d) || soonAfter(d, visit))) {
        visit.reads.push(d);
      } else {
        const next = { reads: [d] };
        visits.push(next);
        open.push(next);
      }
      closed = undefined;
    }

    for (const { reads, departure } of visits) {
      const row = { ...reads[0], reads } as unknown as Visit<T>;
      if (departure) {
        Object.assign(row, {
          status: "left",
          departure_id: departure.id,
          departure_time: departure.arrival_time,
          departure_location: departure.entrance_location,
          departure_image_url: departure.image_url,
        });
      }
      rows.push(row);
    }
  }

  return rows.sort((a, b) => latestEventMillis(b) - latestEventMillis(a));
}

/**
 * When a row last had activity.
 *
 * A merged row keeps the *arrival's* timestamp, so sorting on `arrival_time`
 * filed a car that had just driven out under the time it drove in that morning.
 * A car seen leaving at 15:30 that arrived at 08:00 landed hundreds of rows
 * down, nowhere near the top where you would look for it right after watching
 * it happen.
 *
 * Sort key only. `arrival_time` stays the displayed timestamp, and the
 * date/stat filters still bucket a visit by when it started.
 */
function latestEventMillis<T extends Detection>(row: Visit<T>): number {
  const last = row.reads?.[row.reads.length - 1] ?? row;
  return last.arrival_time.toMillis();
}
