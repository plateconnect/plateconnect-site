"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import { db, functions } from "@/lib/firebase";
import { httpsCallable } from "firebase/functions";
import {
  collection,
  query,
  orderBy,
  onSnapshot,
  Timestamp,
  limit,
  doc,
  getCountFromServer,
  getDocs,
  startAfter,
  where,
  type QueryConstraint,
  type DocumentData,
  type QueryDocumentSnapshot,
} from "firebase/firestore";
import Sidebar from "@/components/Sidebar";
import {
  APP_TIME_ZONE,
  zonedDayKey,
  zonedTimeKey,
  currentWeekStartKey,
  zonedDayStart,
  shiftDayKey,
  formatDateShort,
  formatTimeShort,
  formatElapsed,
} from "@/lib/appTime";
import {
  DEFAULT_LOOK_ALIKES,
  EMPTY_DIRECTORY,
  LOOK_ALIKES_DOC,
  groupVisits,
  matchPlates,
  normalizePlate,
  parseLookAlikes,
  type PlateDirectory,
} from "@/lib/visits";

// `arrivals` is append-only and grows ~990 documents a day, so reading all of
// it on every page view gets steadily more expensive forever. Load a couple of
// days by default and let the user pull more on demand.
//
// The live listener stays at this size: Firestore rejects a listener whose
// limit() exceeds 10,000, so anything older is paged in with getDocs instead.
const ARRIVALS_INITIAL_ROWS = 2000;

interface Notice {
  id: string;
  arrival_time: Timestamp;
  ward_names: string[];
  owner_id: string;
  license_plate?: string;
  image_url?: string;
  ward_ids?: string[];
  person_type?: string;
  person_name?: string;
  entrance_location?: string;
  status?: string;
  departure_time?: Timestamp;
  departure_location?: string;
  departure_image_url?: string;
  // Filled in by src/lib/visits.ts; none of these are stored in Firestore.
  departure_id?: string;
  /** Every detection merged into this row, oldest first. */
  reads?: Notice[];
  vehicle?: string;
  matched_owner?: string;
  /** Registered plate, only when `license_plate` is a look-alike misread of it. */
  matched_plate?: string;
}

interface PersonInfo {
  name: string;
  account_type: string;
  wardIds?: string[];
}

/**
 * Normalised plates a users/{uid} document lists, from BOTH `vehicles` and the
 * legacy licensePlateNumbers. Archived users and students own none.
 *
 * Both, unlike syncPlateIndex (which prefers `vehicles`): the Users page used
 * to write only licensePlateNumbers, so a plate corrected there before that
 * was fixed lives only in the legacy field. This is just the dashboard's
 * fallback for arrivals the gate could not match, so reading both lets those
 * rows resolve before the record is re-saved.
 */
function ownedPlates(d: DocumentData): string[] {
  if (d.status && d.status !== "active") return [];
  if (d.account_type === "student") return [];
  const vehicles: unknown[] = Array.isArray(d.vehicles) ? d.vehicles : [];
  const legacy: unknown[] = Array.isArray(d.licensePlateNumbers) ? d.licensePlateNumbers : [];
  const raw = [...vehicles.map((v) => (v as { plate?: unknown } | null)?.plate), ...legacy];
  return [
    ...new Set(
      raw
        .filter((p): p is string => typeof p === "string" && p.length > 0)
        .map(normalizePlate)
        .filter(Boolean),
    ),
  ];
}

/**
 * Who to show for an arrival, and under which role.
 *
 * Resolved against the live `users` collection first, then falling back to the
 * person_name/person_type denormalised onto the arrival by firebase_send.py.
 *
 * The live lookup is what keeps these columns in step with user management: a
 * rename or a role correction shows up immediately, and rows written by a
 * pipeline that predates those denormalised fields still resolve. The stored
 * copy remains the fallback so arrivals whose user has since been deleted keep
 * showing who it was at the time, rather than going blank.
 *
 * A guardian arrival is about the students being collected, so ward names win;
 * faculty and staff have no wards, hence the fall back to their own name.
 */
function personFor(n: Notice, users: Map<string, PersonInfo>): PersonInfo {
  // No owner on the arrival means the pipeline found no match for the plate
  // when it was detected — typically because the plate was added or corrected
  // afterwards, or misread. matchPlates() resolves it against who owns that
  // plate *now* (exactly, or by one look-alike swap, which the table stars),
  // and never when two people could own it.
  const ownerId = n.owner_id || n.matched_owner;
  const live = ownerId ? users.get(ownerId) : undefined;

  const wardIds =
    n.ward_ids && n.ward_ids.length > 0 ? n.ward_ids : !n.owner_id ? live?.wardIds ?? [] : [];
  const liveWardNames = wardIds
    .map((id) => users.get(id)?.name)
    .filter((v): v is string => Boolean(v));

  const name =
    liveWardNames.length > 0
      ? liveWardNames.join(", ")
      : n.ward_names.length > 0
        ? n.ward_names.join(", ")
        : live?.name || n.person_name || "—";

  return {
    name,
    account_type: live?.account_type || n.person_type || "unknown",
  };
}

/**
 * Rows for the table or an export: grouped into visits, or one per detection.
 * Either way each detection is first matched to a registered car.
 */
function prepareRows(
  raw: Notice[],
  plates: PlateDirectory,
  lookAlikes: string[],
  group: boolean,
): Notice[] {
  const matched: Notice[] = matchPlates(raw, plates, lookAlikes);
  return group ? groupVisits<Notice>(matched, zonedDayKey) : matched;
}

/** The detections behind a row, oldest first. */
function readsOf(n: Notice): Notice[] {
  return n.reads ?? [n];
}

/** Every location a row touches, from the first sighting to the last. */
function locationsOf(n: Notice): string[] {
  return [
    ...new Set(
      readsOf(n)
        .map((r) => r.entrance_location)
        .filter((l): l is string => Boolean(l)),
    ),
  ];
}

/**
 * Which status filters a row answers to.
 *
 * A merged row is stamped `status: "left"` but represents a car that arrived
 * *and* left, so it belongs in both buckets. Matching the bare field meant the
 * "Arrived" filter hid every car that had since driven out — i.e. almost all
 * of them by the end of a day.
 */
function statusesOf(n: Notice): string[] {
  const status = (n.status || "").toLowerCase();
  if (n.departure_time) return ["arrived", "left"];
  return status ? [status] : [];
}

type ExportScope = "current-filter" | "today" | "this-week" | "all";
type ExportFormat = "csv-sheets" | "csv-excel" | "xlsx" | "json" | "txt";

const EXPORT_FORMATS: Record<
  ExportFormat,
  { label: string; description: string; ext: string; mime: string; delimiter: string; bom: boolean }
> = {
  "csv-sheets": {
    label: "CSV (for Google Sheets)",
    description: "Comma-separated, plain UTF-8.",
    ext: "csv",
    mime: "text/csv",
    delimiter: ",",
    bom: false,
  },
  "csv-excel": {
    label: "CSV (for Excel)",
    description: "Comma-separated, UTF-8 with BOM so Excel on Windows shows symbols like \u201C\u2014\u201D correctly.",
    ext: "csv",
    mime: "text/csv",
    delimiter: ",",
    bom: true,
  },
  xlsx: {
    label: "XLSX (Excel workbook)",
    description: "Native Excel file. No encoding issues, with a frozen header row and column widths.",
    ext: "xlsx",
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    delimiter: "",
    bom: false,
  },
  json: {
    label: "JSON",
    description: "Array of records keyed by column name, for scripts and other systems.",
    ext: "json",
    mime: "application/json",
    delimiter: "",
    bom: false,
  },
  txt: {
    label: "TXT",
    description: "Tab-separated plain text, UTF-8.",
    ext: "txt",
    mime: "text/plain",
    delimiter: "\t",
    bom: false,
  },
};

function docToNotice(id: string, data: DocumentData): Notice {
  return {
    id,
    arrival_time: data.arrival_time,
    ward_names: data.ward_names || [],
    owner_id: data.owner_id,
    license_plate: data.licensePlate,
    image_url: data.image_url,
    ward_ids: data.ward_ids,
    person_type: data.person_type,
    person_name: data.person_name,
    entrance_location: data.entrance_location,
    status: data.status,
  };
}

interface FetchOptions {
  /** Only arrivals at or after this time. */
  since?: Date;
  /** Continue after this document (older than it). */
  after?: QueryDocumentSnapshot;
  /** Stop after this many documents. Default: no limit. */
  max?: number;
  /** Receives each page as it arrives so callers can show progress. */
  onPage?: (page: Notice[]) => void;
}

/**
 * Read arrivals (newest first) in pages. Returns the rows and the last
 * document read, to continue from. The cursor is a document, not its
 * timestamp: several arrivals can share a timestamp, and a timestamp cursor
 * would skip any that straddle a page boundary.
 */
async function fetchArrivals(
  opts: FetchOptions = {},
): Promise<{ rows: Notice[]; last?: QueryDocumentSnapshot }> {
  if (!db) return { rows: [] };
  const { since, max = Infinity, onPage } = opts;
  const PAGE = 5000; // well under Firestore's 10,000 query limit
  const rows: Notice[] = [];
  const base: QueryConstraint[] = [];
  if (since) base.push(where("arrival_time", ">=", Timestamp.fromDate(since)));
  base.push(orderBy("arrival_time", "desc"));
  let cursor = opts.after;
  while (rows.length < max) {
    const size = Math.min(PAGE, max - rows.length);
    const constraints = [...base];
    if (cursor) constraints.push(startAfter(cursor));
    constraints.push(limit(size));
    const snap = await getDocs(query(collection(db, "arrivals"), ...constraints));
    if (snap.empty) break;
    const page = snap.docs.map((d) => docToNotice(d.id, d.data()));
    rows.push(...page);
    onPage?.(page);
    cursor = snap.docs[snap.docs.length - 1];
    if (snap.size < size) break;
  }
  return { rows, last: cursor };
}

function statusLabel(status?: string) {
  const key = (status || "").toLowerCase();
  if (key === "arrived") return "Arrived";
  if (key === "left") return "Left";
  return "Not set";
}

async function exportRows(
  rows: Notice[],
  scope: ExportScope,
  format: ExportFormat,
  users: Map<string, PersonInfo>,
) {
  const fmt = EXPORT_FORMATS[format];
  const headers = [
    "Type",
    "Name",
    "License Plate",
    "Status",
    "Arrival Date",
    "Arrival Time",
    "Arrival Location",
    "Arrival Image URL",
    "Departure Date",
    "Departure Time",
    "Departure Location",
    "Departure Image URL",
    "Elapsed",
    // Added at the end so existing column positions do not move.
    "Departure License Plate",
    "Matched Registered Plate",
    "Other Sightings",
  ];
  const records: string[][] = rows.map((n) => {
    const arrival = n.arrival_time.toDate();
    const departure = n.departure_time?.toDate();
    const person = personFor(n, users);
    const reads = readsOf(n);
    const departureRead = reads.find((r) => r.id === n.departure_id);
    const matched = [...new Set(reads.map((r) => r.matched_plate).filter(Boolean))];
    // Everything the arrival and departure columns do not already show.
    const others = reads
      .filter((r) => r.id !== reads[0].id && r.id !== n.departure_id)
      .map((r) => {
        const at = r.arrival_time.toDate();
        return [
          at.toLocaleDateString([], { timeZone: APP_TIME_ZONE }),
          at.toLocaleTimeString([], { timeZone: APP_TIME_ZONE }),
          r.entrance_location ?? "",
          r.license_plate ?? "",
        ].join(" ");
      });
    return [
      person.account_type,
      person.name,
      n.license_plate ?? "",
      statusLabel(n.status),
      arrival.toLocaleDateString([], { timeZone: APP_TIME_ZONE }),
      arrival.toLocaleTimeString([], { timeZone: APP_TIME_ZONE }),
      n.entrance_location ?? "",
      n.image_url ?? "",
      departure ? departure.toLocaleDateString([], { timeZone: APP_TIME_ZONE }) : "",
      departure ? departure.toLocaleTimeString([], { timeZone: APP_TIME_ZONE }) : "",
      departure ? n.departure_location ?? "" : "",
      departure ? n.departure_image_url ?? "" : "",
      departure ? formatElapsed(arrival.getTime(), departure.getTime()) : "",
      departureRead?.license_plate ?? "",
      matched.join("; "),
      others.join("; "),
    ].map(String);
  });

  let blob: Blob;
  if (format === "xlsx") {
    // Loaded on demand: exceljs is large and only needed for this format.
    const ExcelJS = (await import("exceljs")).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Notices", { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = headers.map((h, i) => ({
      header: h,
      key: String(i),
      width: Math.min(
        50,
        Math.max(h.length + 2, ...records.slice(0, 500).map((r) => r[i].length + 2)),
      ),
    }));
    ws.getRow(1).font = { bold: true };
    // Plain strings: keeps plates like "0123" and locale-formatted dates as shown.
    records.forEach((r) => ws.addRow(r));
    const buf = await wb.xlsx.writeBuffer();
    blob = new Blob([buf], { type: fmt.mime });
  } else if (format === "json") {
    const objects = records.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i]])));
    blob = new Blob([JSON.stringify(objects, null, 2)], { type: `${fmt.mime};charset=utf-8;` });
  } else {
    const lines = records.map((r) =>
      r
        .map((v) =>
          fmt.delimiter === ","
            ? `"${v.replace(/"/g, '""')}"`
            : v.replace(/[\t\r\n]+/g, " "),
        )
        .join(fmt.delimiter),
    );
    const text = [headers.join(fmt.delimiter), ...lines].join("\n");
    // Excel on Windows assumes ANSI (Windows-1252) unless the file starts with a
    // UTF-8 BOM, which turns "\u2014" into "\u00e2\u20ac\u201d". Google Sheets does not need it.
    blob = new Blob([fmt.bom ? "\uFEFF" + text : text], {
      type: `${fmt.mime};charset=utf-8;`,
    });
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `notices-${scope}-${zonedDayKey(new Date())}.${fmt.ext}`;
  a.click();
  URL.revokeObjectURL(url);
}

// Mirrors ACCOUNT_TYPES on the users page. faculty/admin/staff were missing,
// so the roles that make up most of the roster could not be filtered for.
const PERSON_TYPE_OPTIONS = [
  { value: "student", label: "Student" },
  { value: "parent", label: "Parent" },
  { value: "guardian", label: "Guardian" },
  { value: "teacher", label: "Teacher" },
  { value: "faculty", label: "Faculty" },
  { value: "admin", label: "Admin" },
  { value: "staff", label: "Staff" },
  { value: "unknown", label: "Unknown" },
];

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100, 200];
const DEFAULT_PAGE_SIZE = 50;

/** Rows with no location at all get this pseudo-option. */
const NO_LOCATION = "N/A";

/**
 * Build the location filter from the locations actually present.
 *
 * This was a hardcoded ["main entrance", "side entrance", "N/A"] and the
 * cameras are called "axis ms exit", "axis ms entrance1", "axis ms loop",
 * "hs entrance" and "hs exit" — so every option matched nothing and any
 * selection emptied the table. Deriving it means renaming a camera in PlateCap
 * can never silently break the filter again.
 *
 * Departure locations are included, otherwise the exits — which is where the
 * folded half of a merged row lives — would still be unselectable.
 */
function locationOptions(rows: Notice[]): { value: string; label: string }[] {
  const seen = new Set<string>();
  let hasBlank = false;
  for (const n of rows) {
    const locs = locationsOf(n);
    if (locs.length === 0) hasBlank = true;
    for (const loc of locs) seen.add(loc);
  }
  const options = [...seen]
    .sort((a, b) => a.localeCompare(b))
    .map((value) => ({ value, label: value }));
  if (hasBlank) options.push({ value: NO_LOCATION, label: NO_LOCATION });
  return options;
}

const PERSON_TYPE_STYLES: Record<string, { bg: string; text: string; dot: string }> = {
  student:  { bg: "bg-blue-50",   text: "text-blue-700",   dot: "bg-blue-400" },
  parent:   { bg: "bg-purple-50", text: "text-purple-700", dot: "bg-purple-400" },
  guardian: { bg: "bg-purple-50", text: "text-purple-700", dot: "bg-purple-400" },
  teacher:  { bg: "bg-teal-50",   text: "text-teal-700",   dot: "bg-teal-400" },
  faculty:  { bg: "bg-teal-50",   text: "text-teal-700",   dot: "bg-teal-400" },
  admin:    { bg: "bg-pink-50",   text: "text-pink-700",   dot: "bg-pink-400" },
  staff:    { bg: "bg-slate-100", text: "text-slate-600",  dot: "bg-slate-400" },
  unknown:  { bg: "bg-gray-100",  text: "text-gray-500",   dot: "bg-gray-300" },
};

function PersonTypeBadge({ type }: { type?: string }) {
  const key = (type || "unknown").toLowerCase();
  const style = PERSON_TYPE_STYLES[key] ?? PERSON_TYPE_STYLES.unknown;
  return (
    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold capitalize ${style.bg} ${style.text}`}>
      <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${style.dot}`} />
      {key}
    </span>
  );
}

function StatusBadge({ status }: { status?: string }) {
  const key = (status || "").toLowerCase();
  if (key === "arrived") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-50 text-yellow-700 border border-yellow-100">
        <span className="w-1.5 h-1.5 rounded-full bg-yellow-500" />Arrived
      </span>
    );
  }
  if (key === "left") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-green-50 text-green-700 border border-green-100">
        <span className="w-1.5 h-1.5 rounded-full bg-green-500" />Left
      </span>
    );
  }
  if (key === "seen") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700 border border-blue-100">
        <span className="w-1.5 h-1.5 rounded-full bg-blue-400" />Seen
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-500 border border-gray-200">
      <span className="w-1.5 h-1.5 rounded-full bg-gray-300" />Not set
    </span>
  );
}

function TimeRangeCell({ arrival, departure }: { arrival: Date; departure?: Date }) {
  const [showElapsed, setShowElapsed] = useState(false);
  const dateStr = formatDateShort(arrival);
  const startStr = formatTimeShort(arrival);

  if (!departure) {
    return <span className="text-sm text-gray-900 whitespace-nowrap">{dateStr} {startStr}</span>;
  }

  const endStr = formatTimeShort(departure);
  const elapsed = formatElapsed(arrival.getTime(), departure.getTime());

  return (
    <span className="text-sm text-gray-900 whitespace-nowrap inline-flex items-center gap-1">
      {dateStr} {startStr}
      <span className="relative inline-flex">
        <button
          type="button"
          onMouseEnter={() => setShowElapsed(true)}
          onMouseLeave={() => setShowElapsed(false)}
          onClick={() => setShowElapsed((v) => !v)}
          className="px-0.5 text-gray-400 hover:text-blue-600 transition"
        >
          -
        </button>
        {showElapsed && (
          <span className="absolute z-10 bottom-full left-1/2 -translate-x-1/2 mb-1 whitespace-nowrap rounded bg-gray-900 px-1.5 py-0.5 text-[10px] font-medium text-white">
            {elapsed}
          </span>
        )}
      </span>
      {endStr}
    </span>
  );
}

/* Grouped-view cell classes: the whole entry highlights as one block on hover,
   ENTRY_EDGE closes an entry, INNER_EDGE separates left/arrived within one. */
const CELL = "px-3 transition-colors group-hover/entry:bg-gray-50";
const ENTRY_EDGE = "border-b border-gray-100";
const INNER_EDGE = "border-b border-gray-50";

/** The camera's reading, starred when it was matched to a different registered plate. */
function PlateCell({ plate, matched }: { plate?: string; matched?: string }) {
  if (!plate) return <span className="text-xs text-gray-300">—</span>;
  const note = matched ? `Read as ${plate}, matched to registered plate ${matched}` : "";
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap">
      <span className="font-mono text-xs font-bold bg-gray-100 px-2.5 py-1 rounded tracking-wide">
        {plate}
      </span>
      {matched && (
        <span role="img" aria-label={note} title={note} className="text-sm leading-none text-yellow-400 cursor-help">
          ★
        </span>
      )}
    </span>
  );
}

/**
 * One grouped entry: a line per detection, latest on top, with the cells that
 * describe the whole visit spanning all of them. The plate spans too unless the
 * cameras read it differently, in which case each line keeps its own reading.
 */
function VisitRows({ visit, person, edge }: { visit: Notice; person: PersonInfo; edge: string }) {
  const lines = [...readsOf(visit)].reverse();
  const samePlate = lines.every((r) => r.license_plate === visit.license_plate);
  const arrivalDate = visit.arrival_time.toDate();
  const departureDate = visit.departure_time?.toDate();
  const span = `${CELL} py-2.5 align-middle ${edge}`;

  const statusFor = (read: Notice) => {
    if (lines.length === 1) return visit.status;
    if (read.id === visit.departure_id) return "left";
    // The first sighting keeps its own status; anything between or after is a repeat.
    return read.id === lines[lines.length - 1].id ? read.status : "seen";
  };

  return (
    <tbody className="group/entry">
      {lines.map((read, i) => {
        const first = i === 0;
        const last = i === lines.length - 1;
        const padding =
          lines.length === 1 ? "py-2.5" : `${first ? "pt-3" : "pt-1.5"} ${last ? "pb-3" : "pb-1.5"}`;
        const cell = `${CELL} ${padding} ${last ? edge : INNER_EDGE}`;
        return (
          <tr key={read.id}>
            <td className={cell}><StatusBadge status={statusFor(read)} /></td>
            {first && (
              <td rowSpan={lines.length} className={span}>
                <PersonTypeBadge type={person.account_type} />
              </td>
            )}
            {first && (
              <td rowSpan={lines.length} className={span}>
                <span className="text-sm font-medium text-gray-900">{person.name}</span>
              </td>
            )}
            <td className={`${cell} whitespace-nowrap`}><StampCell date={read.arrival_time.toDate()} /></td>
            {first && (
              <td rowSpan={lines.length} className={span}>
                {departureDate ? (
                  <span className="text-sm font-semibold text-gray-700 whitespace-nowrap">
                    {formatElapsed(arrivalDate.getTime(), departureDate.getTime())}
                  </span>
                ) : (
                  <span className="text-xs text-gray-300">—</span>
                )}
              </td>
            )}
            {samePlate ? (
              first && (
                <td rowSpan={lines.length} className={span}>
                  <PlateCell plate={visit.license_plate} matched={visit.matched_plate} />
                </td>
              )
            ) : (
              <td className={cell}>
                <PlateCell plate={read.license_plate} matched={read.matched_plate} />
              </td>
            )}
            <td className={cell}><LocationCell location={read.entrance_location} /></td>
            <td className={cell}><ImageCell url={read.image_url} /></td>
          </tr>
        );
      })}
    </tbody>
  );
}

function LocationCell({ location }: { location?: string }) {
  if (!location) return <span className="text-xs text-gray-300">—</span>;
  return <span className="text-xs text-gray-600">{location}</span>;
}

function ImageCell({ url }: { url?: string }) {
  const [busy, setBusy] = useState(false);
  if (!url) return <span className="text-xs text-gray-300">—</span>;

  // Stored links are signed URLs that Google expires after 7 days, so ask the
  // getImageUrl function for a fresh one on every click. The tab is opened
  // synchronously first, otherwise the popup blocker eats the async open.
  const open = async () => {
    if (busy) return;
    if (!functions) {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    const tab = window.open("", "_blank");
    setBusy(true);
    try {
      const res = await httpsCallable<{ url: string }, { url: string }>(
        functions,
        "getImageUrl",
      )({ url });
      if (tab) {
        tab.opener = null;
        tab.location.href = res.data.url;
      }
    } catch (err) {
      tab?.close();
      const e = err as { code?: string; message?: string };
      console.error("getImageUrl failed", err);
      alert(
        (e.code ?? "").endsWith("not-found")
          ? "This image no longer exists in storage."
          : `Couldn't load the image: ${e.message ?? "unknown error"}`,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      onClick={open}
      disabled={busy}
      className="text-sm text-blue-600 hover:text-blue-700 hover:underline disabled:opacity-50"
    >
      {busy ? "Loading…" : "View image"}
    </button>
  );
}

function StampCell({ date }: { date: Date }) {
  return (
    <span className="text-sm text-gray-900 whitespace-nowrap">
      {formatDateShort(date)} {formatTimeShort(date)}
    </span>
  );
}

/**
 * Page number box. Keeps a free-text draft while typing so the field can be
 * cleared mid-edit, then commits on Enter or blur, clamped into range. An
 * out-of-range or non-numeric entry reverts rather than jumping somewhere odd.
 */
function PageJump({
  page,
  totalPages,
  onJump,
}: {
  page: number;
  totalPages: number;
  onJump: (next: number) => void;
}) {
  const [draft, setDraft] = useState(String(page));

  useEffect(() => {
    setDraft(String(page));
  }, [page]);

  const commit = () => {
    const parsed = Number.parseInt(draft, 10);
    if (!Number.isFinite(parsed)) {
      setDraft(String(page));
      return;
    }
    const clamped = Math.min(totalPages, Math.max(1, parsed));
    setDraft(String(clamped));
    if (clamped !== page) onJump(clamped);
  };

  return (
    <span className="flex items-center gap-1.5 px-1 text-xs text-gray-500">
      <input
        type="text"
        inputMode="numeric"
        value={draft}
        onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ""))}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit();
            e.currentTarget.blur();
          }
        }}
        aria-label={`Page number, 1 to ${totalPages}`}
        className="w-12 px-2 py-1 text-center text-xs text-gray-700 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
      />
      <span className="whitespace-nowrap">/ {totalPages}</span>
    </span>
  );
}

function MultiSelectPills({
  label,
  options,
  selected,
  onChange,
}: {
  label: string;
  options: { value: string; label: string }[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const toggle = (val: string) =>
    onChange(selected.includes(val) ? selected.filter((v) => v !== val) : [...selected, val]);
  return (
    <div>
      <label className="block text-xs font-medium text-gray-500 mb-2">{label}</label>
      <div className="flex flex-wrap gap-1.5">
        {options.map((opt) => {
          const active = selected.includes(opt.value);
          return (
            <button
              key={opt.value}
              onClick={() => toggle(opt.value)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition select-none ${
                active
                  ? "bg-blue-600 border-blue-600 text-white"
                  : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50 hover:border-gray-300"
              }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default function AdminDashboardPage() {
  const { user, isAdmin, loading } = useAuth();
  const router = useRouter();
  // `liveNotices` is the real-time window (newest ARRIVALS_INITIAL_ROWS rows). "Load all"
  // pages the rest in separately as `bulkNotices`; `notices` is the merge.
  const [liveNotices, setLiveNotices] = useState<Notice[]>([]);
  const [bulkNotices, setBulkNotices] = useState<Notice[]>([]);
  const [bulkLoading, setBulkLoading] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [lastSyncTime, setLastSyncTime] = useState<Date | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [currentPage, setCurrentPage] = useState(1);

  // Where the next "Load more" continues from: the oldest document loaded so
  // far, whether by the live listener or by an earlier page-in.
  // "Load" menu on the Loaded card. Counts are fetched when the menu opens, not
  // on page load, since each is a handful of billed reads.
  const LOAD_RANGE_DAYS = [7, 14, 30] as const;
  const [loadMenuOpen, setLoadMenuOpen] = useState(false);
  const [rangeCounts, setRangeCounts] = useState<Record<number, number | null>>({});
  const rangeCountsAt = useRef(0);
  const cursorRef = useRef<QueryDocumentSnapshot | undefined>(undefined);
  const pagedRef = useRef(false);
  const [totalArrivals, setTotalArrivals] = useState<number | null>(null);
  // Raw document count for the current week, from a server-side count so the
  // card is right before any of the week is loaded.
  const [weekCount, setWeekCount] = useState<number | null>(null);
  const [userMap, setUserMap] = useState<Map<string, PersonInfo>>(new Map());
  const [plates, setPlates] = useState<PlateDirectory>(EMPTY_DIRECTORY);
  // Which characters count as look-alikes, from Settings.
  const [lookAlikes, setLookAlikes] = useState<string[]>(DEFAULT_LOOK_ALIKES);

  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [selectedLocations, setSelectedLocations] = useState<string[]>([]);
  const [selectedPersonTypes, setSelectedPersonTypes] = useState<string[]>([]);
  const [groupPairs, setGroupPairs] = useState(true);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportScope, setExportScope] = useState<ExportScope>("current-filter");
  const [exportFormat, setExportFormat] = useState<ExportFormat>("csv-excel");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  useEffect(() => {
    if (!loading && (!user || !isAdmin)) router.push("/login");
  }, [user, isAdmin, loading, router]);

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!user || !db) return;
    // Bounded on purpose. This used to be an unbounded onSnapshot over the
    // whole `arrivals` collection, so every visit read all 12,700+ documents,
    // and the cost grew with the log forever (~990 new arrivals a day).
    //
    // Paginated rather than fixed: a hard cap silently hid older rows, which
    // looked like data loss. The user now controls how far back to load, so
    // history is always reachable and the reads are only spent when asked for.
    const q = query(
      collection(db, "arrivals"),
      orderBy("arrival_time", "desc"),
      limit(ARRIVALS_INITIAL_ROWS),
    );
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        setLiveNotices(snapshot.docs.map((doc) => docToNotice(doc.id, doc.data())));
        // Track the oldest live row until older rows start being paged in;
        // after that the cursor belongs to the paging.
        if (!pagedRef.current) cursorRef.current = snapshot.docs[snapshot.docs.length - 1];
        setLastSyncTime(new Date());
      },
      (err) => console.error("arrivals listener failed", err),
    );
    return () => unsubscribe();
  }, [user]);

  // Live user directory for resolving names and roles on arrivals. ~105
  // documents against 2000 arrivals, so a ~5% read increase, and it keeps the
  // Type and Name columns in step with user management.
  useEffect(() => {
    if (!user || !db) return;
    const unsubscribe = onSnapshot(collection(db, "users"), (snapshot) => {
      const map = new Map<string, PersonInfo>();
      const owners = new Map<string, string | null>();
      const byOwner = new Map<string, string[]>();
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        map.set(docSnap.id, {
          name: d.name || "",
          account_type: d.account_type || "",
          wardIds: Array.isArray(d.wardIds) ? d.wardIds : [],
        });
        const owned = ownedPlates(d);
        byOwner.set(docSnap.id, owned);
        for (const plate of owned) {
          const prev = owners.get(plate);
          owners.set(plate, prev === undefined || prev === docSnap.id ? docSnap.id : null);
        }
      });
      setUserMap(map);
      setPlates({ owners, byOwner });
    });
    return () => unsubscribe();
  }, [user]);

  // The look-alike groups saved on the Settings page. Until something is saved
  // (or if it cannot be read) the built-in groups apply.
  useEffect(() => {
    if (!user || !db) return;
    const unsubscribe = onSnapshot(
      doc(db, ...LOOK_ALIKES_DOC),
      (snap) => setLookAlikes(snap.exists() ? parseLookAlikes(snap.data()) : DEFAULT_LOOK_ALIKES),
      () => setLookAlikes(DEFAULT_LOOK_ALIKES),
    );
    return () => unsubscribe();
  }, [user]);

  // Total document count, so "showing X of Y" is honest about what is hidden.
  // A count aggregation bills ~1 read per 1000 matched documents, so this is a
  // dozen reads rather than the 12,000 a full fetch would cost.
  useEffect(() => {
    if (!user || !db) return;
    let cancelled = false;
    getCountFromServer(collection(db, "arrivals"))
      .then((snap) => {
        if (!cancelled) setTotalArrivals(snap.data().count);
      })
      .catch(() => {
        if (!cancelled) setTotalArrivals(null);
      });
    return () => {
      cancelled = true;
    };
  }, [user]);

  // Arrivals this week, counted on the server. An aggregation count bills about
  // one read per 1,000 matching documents (~7 for a week), so it is cheap enough
  // to refresh every few minutes and the card stays correct without loading rows.
  useEffect(() => {
    if (!user || !db) return;
    const firestore = db;
    let cancelled = false;
    const refresh = () => {
      const start = zonedDayStart(currentWeekStartKey());
      getCountFromServer(
        query(collection(firestore, "arrivals"), where("arrival_time", ">=", Timestamp.fromDate(start))),
      )
        .then((snap) => {
          if (!cancelled) setWeekCount(snap.data().count);
        })
        .catch(() => {
          if (!cancelled) setWeekCount(null);
        });
    };
    refresh();
    const id = setInterval(refresh, 5 * 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [user]);

  const notices = useMemo(() => {
    if (bulkNotices.length === 0) return liveNotices;
    // Live rows win over the bulk copy of the same document.
    const byId = new Map<string, Notice>();
    for (const n of bulkNotices) byId.set(n.id, n);
    for (const n of liveNotices) byId.set(n.id, n);
    return [...byId.values()].sort(
      (a, b) => b.arrival_time.toMillis() - a.arrival_time.toMillis(),
    );
  }, [liveNotices, bulkNotices]);

  // The toggle has to gate the grouping itself, not just the layout.
  //
  // This used to call groupArrivals() unconditionally and only switch which
  // table body rendered. The flat layout draws entrance_location and image_url
  // only, so every folded pair showed the *entrance's* name, timestamp and
  // photo while the departure half was never drawn at all — turning "group
  // pairs" off, the obvious way to ask for one row per detection, was itself
  // what made exit detections disappear. Exits are the only ones that can be
  // affected: grouping folds the `left` document into its visit, and only exit
  // cameras emit that status.
  const groupedNotices = useMemo(
    () => prepareRows(notices, plates, lookAlikes, groupPairs),
    [notices, plates, lookAlikes, groupPairs],
  );

  const stats = useMemo(() => {
    const todayKey = zonedDayKey(new Date());
    const weekStartKey = currentWeekStartKey();
    const today = groupedNotices.filter((n) => zonedDayKey(n.arrival_time.toDate()) === todayKey);
    const thisWeek = groupedNotices.filter((n) => zonedDayKey(n.arrival_time.toDate()) >= weekStartKey);
    return {
      todayTotal: today.length,
      todayArrived: today.filter((n) => (n.status || "").toLowerCase() === "arrived").length,
      todayLeft: today.filter((n) => (n.status || "").toLowerCase() === "left").length,
      weekTotal: thisWeek.length,
      allTime: groupedNotices.length,
    };
  }, [groupedNotices]);

  // The whole week is in memory once everything is loaded or the oldest loaded
  // row predates the start of the week.
  const weekLoaded = useMemo(() => {
    if (totalArrivals !== null && notices.length >= totalArrivals) return true;
    const oldest = notices[notices.length - 1];
    return oldest !== undefined && oldest.arrival_time.toDate() <= zonedDayStart(currentWeekStartKey());
  }, [notices, totalArrivals]);

  // Day keys for the clickable stat cards. zonedDayKey returns "YYYY-MM-DD",
  // the same shape the date inputs and the range filter already use, so these
  // drive the existing filter rather than adding a parallel one.
  const todayKey = zonedDayKey(new Date());
  const weekStartKey = currentWeekStartKey();

  /** Apply a date range from a stat card, or clear it if already applied. */
  const applyRange = (start: string, end: string) => {
    if (startDate === start && endDate === end) {
      setStartDate("");
      setEndDate("");
    } else {
      setStartDate(start);
      setEndDate(end);
    }
  };

  const syncLabel = useMemo(() => {
    if (!lastSyncTime) return null;
    const diffSec = Math.floor((now.getTime() - lastSyncTime.getTime()) / 1000);
    if (diffSec < 5) return "Live";
    if (diffSec < 60) return `${diffSec}s ago`;
    return `${Math.floor(diffSec / 60)}m ago`;
  }, [lastSyncTime, now]);

  const filteredNotices = useMemo(() => {
    let filtered = groupedNotices;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      filtered = filtered.filter(
        (n) =>
          n.ward_names.some((name) => name.toLowerCase().includes(q)) ||
          (n.person_name && n.person_name.toLowerCase().includes(q)) ||
          // The name on screen, which for a matched row comes from the registry.
          personFor(n, userMap).name.toLowerCase().includes(q) ||
          // Any camera's reading, or the registered plate it was matched to.
          readsOf(n).some((r) =>
            [r.license_plate, r.matched_plate].some((p) => p?.toLowerCase().includes(q)),
          )
      );
    }
    if (startDate || endDate) {
      filtered = filtered.filter((n) => {
        const d = zonedDayKey(n.arrival_time.toDate());
        if (startDate && d < startDate) return false;
        if (endDate && d > endDate) return false;
        return true;
      });
    }
    if (startTime || endTime) {
      // Any sighting in a visit counts. Keying on the arrival alone dropped a
      // car that left inside the window but drove in hours before it.
      const inWindow = (d: Date) => {
        const t = zonedTimeKey(d);
        if (startTime && t < startTime) return false;
        if (endTime && t > endTime) return false;
        return true;
      };
      filtered = filtered.filter((n) =>
        readsOf(n).some((r) => inWindow(r.arrival_time.toDate())),
      );
    }
    if (selectedPersonTypes.length > 0) {
      filtered = filtered.filter((n) =>
        selectedPersonTypes.includes(personFor(n, userMap).account_type.toLowerCase())
      );
    }
    if (selectedLocations.length > 0) {
      // Match the exit as well as the entrance. A merged row carries its exit
      // in departure_location, so checking entrance_location alone hid every
      // paired car from a filter on the exit it actually drove through.
      const wanted = new Set(selectedLocations.map((s) => s.toLowerCase()));
      filtered = filtered.filter((n) => {
        const locs = locationsOf(n);
        if (locs.length === 0) return wanted.has(NO_LOCATION.toLowerCase());
        return locs.some((loc) => wanted.has(loc.toLowerCase()));
      });
    }
    if (statusFilter === "arrived" || statusFilter === "left") {
      filtered = filtered.filter((n) => statusesOf(n).includes(statusFilter));
    } else if (statusFilter === "not-set") {
      filtered = filtered.filter((n) => statusesOf(n).length === 0);
    }
    return filtered;
    // userMap matters: the person-type filter resolves through it, so the list
    // has to recompute once the user directory arrives.
  }, [groupedNotices, searchQuery, startDate, endDate, startTime, endTime, selectedLocations, selectedPersonTypes, statusFilter, userMap]);

  const personOf = (n: Notice) => personFor(n, userMap);

  // Derived from the loaded rows, not the filtered ones — otherwise selecting
  // one location would drop every other option out of the list and you could
  // never widen the selection again.
  const locationFilterOptions = useMemo(
    () => locationOptions(groupedNotices),
    [groupedNotices],
  );

  // More documents exist than are currently loaded.
  const remainingArrivals =
    totalArrivals !== null ? Math.max(0, totalArrivals - notices.length) : 0;

  const totalPages = Math.max(1, Math.ceil(filteredNotices.length / pageSize));
  const pagedNotices = filteredNotices.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, startDate, endDate, startTime, endTime, selectedLocations, selectedPersonTypes, statusFilter, pageSize]);

  // Filters can shrink the result set under the current page — follow it back in range.
  useEffect(() => {
    setCurrentPage((p) => Math.min(p, totalPages));
  }, [totalPages]);

  const activeFilterCount = [
    startDate || endDate,
    startTime || endTime,
    selectedLocations.length > 0,
    selectedPersonTypes.length > 0,
    statusFilter !== "all",
    !groupPairs,
  ].filter(Boolean).length;

  const resetFilters = () => {
    setStartDate(""); setEndDate("");
    setStartTime(""); setEndTime("");
    setSelectedLocations([]);
    setSelectedPersonTypes([]);
    setStatusFilter("all");
    setSearchQuery("");
    setGroupPairs(true);
    setPageSize(DEFAULT_PAGE_SIZE);
  };

  // Everything is loaded when the listener has caught up with the total count.
  const allLoaded = totalArrivals !== null && notices.length >= totalArrivals;

  /**
   * Rows to export. "Current filter" can only see what is loaded. The other
   * scopes fetch whatever the loaded window does not cover, so "Everything"
   * really is everything rather than just the rows currently on screen.
   */
  const getExportRows = async (scope: ExportScope): Promise<Notice[]> => {
    if (scope === "current-filter") return filteredNotices;

    const dayKeyOf = (n: Notice) => zonedDayKey(n.arrival_time.toDate());
    const group = (raw: Notice[]) => prepareRows(raw, plates, lookAlikes, groupPairs);

    if (scope === "all") {
      return allLoaded ? groupedNotices : group((await fetchArrivals()).rows);
    }

    // today / this-week: reuse the loaded rows if they reach back far enough.
    // The lookback is generous so the zone offset and an arrival/departure pair
    // straddling the boundary are still included.
    const days = scope === "today" ? 2 : 8;
    const since = new Date(Date.now() - days * 86_400_000);
    const oldest = notices.length ? notices[notices.length - 1].arrival_time.toDate() : null;
    const covered = allLoaded || (oldest !== null && oldest <= since);
    const grouped = covered ? groupedNotices : group((await fetchArrivals({ since })).rows);
    const startKey = scope === "today" ? zonedDayKey(new Date()) : currentWeekStartKey();
    return grouped.filter((n) => dayKeyOf(n) >= startKey);
  };

  const handleExport = async () => {
    setExporting(true);
    setExportError(null);
    try {
      await exportRows(await getExportRows(exportScope), exportScope, exportFormat, userMap);
      setExportModalOpen(false);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : "Export failed.");
    } finally {
      setExporting(false);
    }
  };

  /**
   * Page in older records after what is already loaded. `max` omitted means no
   * count limit; `since` stops at that time. Continues from the oldest loaded
   * document, so nothing already in memory is read again.
   */
  const loadOlder = async (max?: number, since?: Date) => {
    if (bulkLoading) return;
    setBulkLoading(true);
    setBulkError(null);
    pagedRef.current = true;
    try {
      // Appended page by page so the Loaded count climbs while it works.
      const { last } = await fetchArrivals({
        after: cursorRef.current,
        max,
        since,
        onPage: (page) => setBulkNotices((prev) => [...prev, ...page]),
      });
      if (last) cursorRef.current = last;
    } catch (err) {
      console.error("load older failed", err);
      setBulkError(err instanceof Error ? err.message : "Could not load records.");
    } finally {
      setBulkLoading(false);
    }
  };

  const loadWeek = () => {
    if (weekLoaded) return;
    void loadOlder(undefined, zonedDayStart(weekStartKey));
  };

  /** Start of the day `days` days before today, in school time. */
  const rangeStart = (days: number) =>
    zonedDayStart(shiftDayKey(zonedDayKey(new Date()), -days));

  const openLoadMenu = () => {
    const opening = !loadMenuOpen;
    setLoadMenuOpen(opening);
    if (!opening || !db || Date.now() - rangeCountsAt.current < 5 * 60_000) return;
    rangeCountsAt.current = Date.now();
    const firestore = db;
    for (const days of LOAD_RANGE_DAYS) {
      getCountFromServer(
        query(
          collection(firestore, "arrivals"),
          where("arrival_time", ">=", Timestamp.fromDate(rangeStart(days))),
        ),
      )
        .then((snap) => setRangeCounts((prev) => ({ ...prev, [days]: snap.data().count })))
        .catch(() => setRangeCounts((prev) => ({ ...prev, [days]: null })));
    }
  };

  /** Load the past `days` days, or everything when `days` is null. */
  const loadRange = (days: number | null) => {
    const count = days === null ? totalArrivals : rangeCounts[days];
    if (
      count != null &&
      count > 20_000 &&
      !window.confirm(
        `Load ${count.toLocaleString()} records? This reads every one (billed Firestore reads) and may take a while.`,
      )
    ) {
      return;
    }
    setLoadMenuOpen(false);
    void loadOlder(undefined, days === null ? undefined : rangeStart(days));
  };

  const oldestLoadedMs = notices.length
    ? notices[notices.length - 1].arrival_time.toMillis()
    : null;
  const rangeLoaded = (days: number) =>
    allLoaded || (oldestLoadedMs !== null && oldestLoadedMs <= rangeStart(days).getTime());

  const exportOptions = [
    {
      value: "current-filter" as const,
      label: "Current filter",
      description: "Export only the records visible with your current filters.",
    },
    {
      value: "today" as const,
      label: "Today's notices",
      description: "Export all notices from today.",
    },
    {
      value: "this-week" as const,
      label: "This week",
      description: "Export notices from the current week.",
    },
    {
      value: "all" as const,
      label: "Everything",
      description: "Export every notice in the database.",
    },
  ];

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="flex items-center gap-3">
          <div className="w-5 h-5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
          <span className="text-gray-500">Loading...</span>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 flex">
      <Sidebar />

      <div className="flex-1 overflow-auto">
        {/* Header */}
        <div className="sticky top-0 z-10 bg-white border-b border-gray-200">
          <div className="px-8 py-5 flex items-center justify-between">
            <div>
              <h1 className="text-2xl font-bold text-gray-900">Admin Dashboard</h1>
              <p className="text-sm text-gray-500 mt-0.5">Arrival history and analytics</p>
            </div>
            {syncLabel && (
              <div className="flex items-center gap-2 text-xs text-gray-400 bg-gray-50 px-3 py-1.5 rounded-full">
                <span className={`w-1.5 h-1.5 rounded-full ${syncLabel === "Live" ? "bg-green-500 animate-pulse" : "bg-gray-400"}`} />
                {syncLabel}
              </div>
            )}
          </div>
        </div>

        <div className="px-8 py-6 space-y-6">
          {/* Stats Row */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            {[
              {
                label: "Today", value: stats.todayTotal, icon: (
                  <svg className="w-4 h-4 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
                ), iconBg: "bg-blue-50",
                sub: <div className="flex items-center gap-3 mt-2"><span className="text-xs text-yellow-600 bg-yellow-50 px-2 py-0.5 rounded-full">{stats.todayArrived} arrived</span><span className="text-xs text-green-600 bg-green-50 px-2 py-0.5 rounded-full">{stats.todayLeft} left</span></div>,
                color: "text-gray-900",
                range: { start: todayKey, end: todayKey },
              },
              {
                label: "This Week", value: weekLoaded ? stats.weekTotal : (weekCount ?? stats.weekTotal), icon: (
                  <svg className="w-4 h-4 text-indigo-600" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" /></svg>
                ), iconBg: "bg-indigo-50",
                sub: <div className="text-xs text-gray-400 mt-2">{weekLoaded ? "arrivals" : "detections \u00b7 click to load"}</div>,
                color: "text-gray-900",
                range: { start: weekStartKey, end: todayKey },
              },
              {
                // Was "All Time". The table now loads a bounded window, and at
                // ~900 arrivals/day the row cap is usually reached before the
                // day window is, so this counts what is actually loaded rather
                // than claiming a span it may not cover.
                label: "Loaded", value: stats.allTime, icon: (
                  <svg className="w-4 h-4 text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4" /></svg>
                ), iconBg: "bg-gray-100",
                // The card counts displayed ROWS (arrived/left pairs merged into
                // one), while the total counts raw documents, so the two are not
                // the same unit — the gap is the merged pairs.
                sub: (
                  <div className="mt-2 space-y-2">
                    <div className="text-xs text-gray-400">
                      out of {totalArrivals !== null ? totalArrivals.toLocaleString() : "…"} total records
                    </div>
                    {bulkLoading && (
                      <div className="text-xs text-blue-600">
                        Loading records… {notices.length.toLocaleString()} of{" "}
                        {totalArrivals !== null ? totalArrivals.toLocaleString() : "…"}
                      </div>
                    )}
                    {bulkError && (
                      <div className="text-xs text-red-600">Load failed: {bulkError}</div>
                    )}
                    {remainingArrivals > 0 && !bulkLoading && (
                      <div className="relative">
                        <button
                          type="button"
                          onClick={openLoadMenu}
                          aria-haspopup="menu"
                          aria-expanded={loadMenuOpen}
                          className="px-2.5 py-1 rounded-lg text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 transition"
                        >
                          Load records &#9662;
                        </button>
                        {loadMenuOpen && (
                          <>
                            <button
                              type="button"
                              aria-label="Close menu"
                              className="fixed inset-0 z-10 cursor-default"
                              onClick={() => setLoadMenuOpen(false)}
                            />
                            <div role="menu" className="absolute left-0 top-full mt-1 z-20 w-56 rounded-lg border border-gray-200 bg-white py-1 shadow-lg">
                              {LOAD_RANGE_DAYS.map((days) => {
                                const done = rangeLoaded(days);
                                const count = rangeCounts[days];
                                return (
                                  <button
                                    key={days}
                                    type="button"
                                    role="menuitem"
                                    disabled={done}
                                    onClick={() => loadRange(days)}
                                    className="flex w-full items-center justify-between px-3 py-2 text-left text-xs text-gray-700 hover:bg-gray-50 disabled:text-gray-400 disabled:hover:bg-white"
                                  >
                                    <span>Past {days} days</span>
                                    <span className="text-gray-400">
                                      {done ? "loaded" : count === undefined ? "…" : count === null ? "" : count.toLocaleString()}
                                    </span>
                                  </button>
                                );
                              })}
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => loadRange(null)}
                                className="flex w-full items-center justify-between border-t border-gray-100 px-3 py-2 text-left text-xs font-medium text-gray-900 hover:bg-gray-50"
                              >
                                <span>Load all</span>
                                <span className="text-gray-400">{totalArrivals !== null ? totalArrivals.toLocaleString() : "…"}</span>
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                ),
                color: "text-gray-900",
                range: undefined,
              },
              {
                label: "Awaiting Pickup", value: stats.todayArrived, icon: (
                  <svg className="w-4 h-4 text-yellow-600" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                ), iconBg: "bg-yellow-50",
                sub: <div className="text-xs text-gray-400 mt-2">on campus</div>,
                color: "text-yellow-600",
                range: undefined,
              },
            ].map((s) => {
              const active = s.range
                ? startDate === s.range.start && endDate === s.range.end
                : false;
              const body = (
                <>
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-medium text-gray-400 uppercase tracking-wider">{s.label}</span>
                    <span className={`w-8 h-8 rounded-lg ${s.iconBg} flex items-center justify-center`}>{s.icon}</span>
                  </div>
                  <div className={`text-3xl font-bold ${s.color}`}>{s.value}</div>
                  {s.sub}
                </>
              );

              // Cards with a date range double as filter buttons; the rest stay
              // plain so nothing looks clickable when it isn't.
              if (!s.range) {
                return (
                  <div key={s.label} className="bg-white rounded-xl border border-gray-200 p-5">
                    {body}
                  </div>
                );
              }

              const range = s.range;
              return (
                <button
                  key={s.label}
                  type="button"
                  aria-pressed={active}
                  title={active
                    ? `Showing ${s.label.toLowerCase()} only — click to clear`
                    : `Filter the table to ${s.label.toLowerCase()}`}
                  onClick={() => {
                    applyRange(range.start, range.end);
                    // Applying (not clearing) the week filter also pulls in the week.
                    if (s.label === "This Week" && !active) loadWeek();
                  }}
                  className={`bg-white rounded-xl border p-5 text-left w-full transition cursor-pointer ${
                    active
                      ? "border-blue-500 ring-2 ring-blue-100"
                      : "border-gray-200 hover:border-gray-300 hover:shadow-sm"
                  }`}
                >
                  {body}
                  {active && (
                    <div className="mt-2 text-xs font-medium text-blue-600">
                      Filtering table &middot; click to clear
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {/* Search + Filter Bar */}
          <div className="bg-white rounded-xl border border-gray-200">
            <div className="p-3 flex items-center gap-2.5">
              <div className="relative flex-1">
                <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <input type="text" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="Search by name or plate..." className="w-full pl-10 pr-4 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent" />
              </div>
              <button
                onClick={() => setFiltersOpen(!filtersOpen)}
                className={`flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border transition ${filtersOpen || activeFilterCount > 0 ? "bg-blue-50 border-blue-200 text-blue-700" : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"}`}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" /></svg>
                Filters
                {activeFilterCount > 0 && <span className="w-5 h-5 rounded-full bg-blue-600 text-white text-xs flex items-center justify-center">{activeFilterCount}</span>}
              </button>
              <button onClick={() => setExportModalOpen(true)} className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 transition">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                Export
              </button>
            </div>

            {filtersOpen && (
              <div className="px-4 pb-4 pt-1 border-t border-gray-100 max-h-[60vh] overflow-y-auto">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-5 mt-4">
                  <div>
                    <label className="block text-xs font-medium text-gray-500 mb-2">Date Range</label>
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400 w-6 shrink-0">From</span>
                        <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="flex-1 min-w-0 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500" />
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400 w-6 shrink-0">To</span>
                        <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="flex-1 min-w-0 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500" />
                      </div>
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-500 mb-2">Time Range</label>
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400 w-6 shrink-0">From</span>
                        <input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} className="flex-1 min-w-0 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500" />
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400 w-6 shrink-0">To</span>
                        <input type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} className="flex-1 min-w-0 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500" />
                      </div>
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-500 mb-2">Status</label>
                    <div className="flex gap-1.5">
                      {[{ value: "all", label: "All" }, { value: "arrived", label: "Arrived" }, { value: "left", label: "Left" }, { value: "not-set", label: "Not set" }].map((opt) => (
                        <button key={opt.value} onClick={() => setStatusFilter(opt.value)} className={`flex-1 px-2 py-2 text-xs font-medium rounded-lg border transition ${statusFilter === opt.value ? "bg-gray-900 border-gray-900 text-white" : "bg-white border-gray-200 text-gray-500 hover:bg-gray-50"}`}>{opt.label}</button>
                      ))}
                    </div>
                  </div>
                </div>
                <div className="border-t border-gray-100 my-4" />
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  <MultiSelectPills label="Person Type" options={PERSON_TYPE_OPTIONS} selected={selectedPersonTypes} onChange={setSelectedPersonTypes} />
                  <MultiSelectPills label="Detection Location" options={locationFilterOptions} selected={selectedLocations} onChange={setSelectedLocations} />
                </div>
                <div className="border-t border-gray-100 my-4" />
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  <div>
                    <label className="block text-xs font-medium text-gray-500 mb-2">Display</label>
                    <label className="inline-flex items-start gap-2.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={groupPairs}
                        onChange={(e) => setGroupPairs(e.target.checked)}
                        className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span>
                        <span className="block text-sm font-medium text-gray-900">Group</span>
                        <span className="block text-xs text-gray-500">
                          Combine each car&rsquo;s arrival, repeat sightings and departure into one row, with elapsed time.
                        </span>
                      </span>
                    </label>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-500 mb-2">Notices per page</label>
                    <div className="flex gap-1.5">
                      {PAGE_SIZE_OPTIONS.map((size) => (
                        <button
                          key={size}
                          onClick={() => setPageSize(size)}
                          className={`flex-1 px-2 py-2 text-xs font-medium rounded-lg border transition ${
                            pageSize === size
                              ? "bg-gray-900 border-gray-900 text-white"
                              : "bg-white border-gray-200 text-gray-500 hover:bg-gray-50"
                          }`}
                        >
                          {size}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                {activeFilterCount > 0 && (
                  <div className="mt-4 flex justify-end">
                    <button onClick={resetFilters} className="text-xs text-gray-500 hover:text-gray-700 transition">Clear all filters</button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Results Table */}
          <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-gray-200 bg-gray-50">
                    <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-600 uppercase tracking-wider">Status</th>
                    <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-600 uppercase tracking-wider">Type</th>
                    <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-600 uppercase tracking-wider">Name</th>
                    <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-600 uppercase tracking-wider whitespace-nowrap">Time</th>
                    {groupPairs && (
                      <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-600 uppercase tracking-wider whitespace-nowrap">Elapsed</th>
                    )}
                    <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-600 uppercase tracking-wider whitespace-nowrap">License Plate</th>
                    <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-600 uppercase tracking-wider">Location</th>
                    <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-600 uppercase tracking-wider">Image</th>
                  </tr>
                </thead>
                {groupPairs ? (
                  pagedNotices.map((notice, idx) => (
                    <VisitRows
                      key={notice.id}
                      visit={notice}
                      person={personOf(notice)}
                      edge={idx === pagedNotices.length - 1 ? "" : ENTRY_EDGE}
                    />
                  ))
                ) : (
                  <tbody className="divide-y divide-gray-50">
                    {pagedNotices.map((notice) => {
                      const arrivalDate = notice.arrival_time.toDate();
                      const departureDate = notice.departure_time?.toDate();
                      return (
                        <tr key={notice.id} className="hover:bg-gray-50 transition-colors">
                          <td className="px-3 py-2.5">
                            <StatusBadge status={notice.status} />
                          </td>
                          <td className="px-3 py-2.5">
                            <PersonTypeBadge type={personOf(notice).account_type} />
                          </td>
                          <td className="px-3 py-2.5">
                            <span className="text-sm font-medium text-gray-900">{personOf(notice).name}</span>
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <TimeRangeCell arrival={arrivalDate} departure={departureDate} />
                          </td>
                          <td className="px-3 py-2.5">
                            <PlateCell plate={notice.license_plate} matched={notice.matched_plate} />
                          </td>
                          <td className="px-3 py-2.5">
                            <LocationCell location={notice.entrance_location} />
                          </td>
                          <td className="px-3 py-2.5">
                            <ImageCell url={notice.image_url} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                )}
              </table>
            </div>

            {filteredNotices.length === 0 && (
              <div className="py-16 text-center">
                <svg className="w-12 h-12 mx-auto text-gray-200 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                </svg>
                <p className="text-sm text-gray-400">No records match your filters.</p>
                {activeFilterCount > 0 && (
                  <button onClick={resetFilters} className="mt-2 text-xs text-blue-600 hover:text-blue-700">Clear filters</button>
                )}
              </div>
            )}

            {filteredNotices.length > pageSize && (
              <div className="px-4 py-2.5 border-t border-gray-100 flex items-center justify-between">
                <span className="text-xs text-gray-400">
                  {(currentPage - 1) * pageSize + 1}–{Math.min(currentPage * pageSize, filteredNotices.length)} of {filteredNotices.length}
                </span>
                <div className="flex items-center gap-1">
                  <button onClick={() => setCurrentPage((p) => Math.max(1, p - 1))} disabled={currentPage === 1} className="px-3 py-1.5 rounded-lg text-xs font-medium text-gray-600 hover:bg-gray-100 disabled:opacity-30 disabled:cursor-not-allowed transition">Previous</button>
                  <PageJump page={currentPage} totalPages={totalPages} onJump={setCurrentPage} />
                  <button onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))} disabled={currentPage === totalPages} className="px-3 py-1.5 rounded-lg text-xs font-medium text-gray-600 hover:bg-gray-100 disabled:opacity-30 disabled:cursor-not-allowed transition">Next</button>
                </div>
              </div>
            )}

          </div>
        </div>
      </div>

      {exportModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4 py-6">
          {/* Capped at the viewport: header and buttons stay put and the
              options scroll, so Export is always reachable on short screens. */}
          <div className="flex max-h-full w-full max-w-md flex-col rounded-2xl border border-gray-200 bg-white shadow-xl">
            <div className="shrink-0 border-b border-gray-100 px-5 py-4">
              <h2 className="text-lg font-semibold text-gray-900">Export notices</h2>
              <p className="mt-1 text-sm text-gray-500">Choose what and in which format to export.</p>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-5 py-4">
              {exportOptions.map((option) => {
                const checked = exportScope === option.value;
                return (
                  <label
                    key={option.value}
                    className={`flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-3 transition ${checked ? "border-blue-200 bg-blue-50" : "border-gray-200 bg-white hover:bg-gray-50"}`}
                  >
                    <input
                      type="radio"
                      name="export-scope"
                      value={option.value}
                      checked={checked}
                      onChange={() => setExportScope(option.value)}
                      className="mt-0.5 h-4 w-4 border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                    <div>
                      <div className="text-sm font-medium text-gray-900">{option.label}</div>
                      <div className="mt-0.5 text-xs text-gray-500">{option.description}</div>
                    </div>
                  </label>
                );
              })}

              {exportScope === "current-filter" && !allLoaded && (
                <p className="text-xs text-amber-600">
                  Only the {notices.length.toLocaleString()} loaded records are searched. Load all records first, or pick
                  &ldquo;Everything&rdquo;, to include older ones.
                </p>
              )}
              {exportScope === "all" && !allLoaded && (
                <p className="text-xs text-gray-500">
                  Fetches every record from the database
                  {totalArrivals !== null ? ` (${totalArrivals.toLocaleString()})` : ""}. This may take a moment and
                  counts as Firestore reads.
                </p>
              )}

              <div className="pt-3">
                <h3 className="mb-2 text-sm font-semibold text-gray-900">File type</h3>
                <div className="space-y-2">
                  {(Object.keys(EXPORT_FORMATS) as ExportFormat[]).map((key) => {
                    const f = EXPORT_FORMATS[key];
                    const checked = exportFormat === key;
                    return (
                      <label
                        key={key}
                        className={`flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-3 transition ${checked ? "border-blue-200 bg-blue-50" : "border-gray-200 bg-white hover:bg-gray-50"}`}
                      >
                        <input
                          type="radio"
                          name="export-format"
                          value={key}
                          checked={checked}
                          onChange={() => setExportFormat(key)}
                          className="mt-0.5 h-4 w-4 border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <div>
                          <div className="text-sm font-medium text-gray-900">{f.label}</div>
                          <div className="mt-0.5 text-xs text-gray-500">{f.description}</div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              {exportError && <p className="text-xs text-red-600">{exportError}</p>}
            </div>

            <div className="flex shrink-0 justify-end gap-2 border-t border-gray-100 px-5 py-4">
              <button
                onClick={() => setExportModalOpen(false)}
                disabled={exporting}
                className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-600 transition hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                onClick={handleExport}
                disabled={exporting}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:opacity-60"
              >
                {exporting ? "Exporting…" : "Export"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
