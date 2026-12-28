import type { LoadedRegistry } from "@dungle-scrubs/model-registry";
import type { AnswerRoute, Coded, PeakDay, PeakEntry, PeakWindow, RouterProblem } from "./types.js";

/** Indexed by `Date.prototype.getUTCDay`. */
const DAYS: readonly PeakDay[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const PEAK_FIELDS: readonly string[] = ["factor", "windows"];
const WINDOW_FIELDS: readonly string[] = ["days", "from", "to"];
const TIME = /^(?:([01]\d|2[0-3]):([0-5]\d)|24:00)$/;
const MINUTE_MS = 60_000;
const DAY_MINUTES = 1440;
const DAY_MS = DAY_MINUTES * MINUTE_MS;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPeakDay(value: unknown): value is PeakDay {
  return (DAYS as readonly unknown[]).includes(value);
}

/** Minutes after 00:00 UTC, or undefined when the value is not HH:MM. */
function parseTime(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = TIME.exec(value);
  if (match === null) return undefined;
  if (value === "24:00") return DAY_MINUTES;
  return Number(match[1]) * 60 + Number(match[2]);
}

function validateWindow(
  raw: unknown,
  label: string,
  field: string,
  problems: RouterProblem[],
): PeakWindow | undefined {
  if (!isPlainObject(raw)) {
    problems.push({
      code: "peaks-window-not-object",
      field,
      message: `a peak window of "${label}" must be a JSON object`,
      fix: 'Write the window as { "days": ["mon"], "from": "01:00", "to": "04:00" }, in UTC.',
    });
    return undefined;
  }
  for (const name of Object.keys(raw)) {
    if (WINDOW_FIELDS.includes(name)) continue;
    problems.push({
      code: "peaks-window-field-unknown",
      field: `${field}[${JSON.stringify(name)}]`,
      message: `the field "${name}" is not part of a peak window`,
      fix: 'Remove the field; a peak window accepts only "days", "from" and "to".',
    });
  }
  const days = Array.isArray(raw.days) ? raw.days.filter(isPeakDay) : [];
  const daysValid = Array.isArray(raw.days) && days.length > 0 && days.length === raw.days.length;
  if (!daysValid) {
    problems.push({
      code: "peaks-window-days-invalid",
      field: `${field}["days"]`,
      message: `the days of a peak window of "${label}" must be a non-empty array of UTC weekdays`,
      fix: "Set days to a non-empty list of mon, tue, wed, thu, fri, sat or sun.",
    });
  }
  const from = parseTime(raw.from);
  const to = parseTime(raw.to);
  if (from === undefined || to === undefined || from >= to) {
    problems.push({
      code: "peaks-window-times-invalid",
      field,
      message: `a peak window of "${label}" must run from one HH:MM time to a later one on the same UTC day`,
      fix: 'Set "from" and a later "to" as HH:MM in UTC; "to" can be 24:00. Split a window that crosses midnight in two.',
    });
    return undefined;
  }
  return daysValid ? { days, from, to } : undefined;
}

/**
 * Read the registry's optional `peaks` section: route label to the hours
 * when usage of that route counts for more. It is a top-level section, not
 * a `router` field, because a router that predates it rejects an unknown
 * `router` field and ignores an unknown section.
 */
export function validatePeaks(
  raw: unknown,
  loaded: LoadedRegistry,
  problems: RouterProblem[],
): Readonly<Record<string, PeakEntry>> {
  const peaks = Object.create(null) as Record<string, PeakEntry>;
  if (raw === undefined) return peaks;
  if (!isPlainObject(raw)) {
    problems.push({
      code: "peaks-section-not-object",
      field: '$["peaks"]',
      message: "the peaks section must be a JSON object",
      fix: 'Replace the peaks section with an object such as "peaks": { "<route label>": { ... } }.',
    });
    return peaks;
  }
  for (const [label, entry] of Object.entries(raw)) {
    const field = `$["peaks"][${JSON.stringify(label)}]`;
    if (!Object.hasOwn(loaded.routes, label)) {
      problems.push({
        code: "peaks-route-unknown",
        field,
        message: `the label "${label}" is not declared by any route`,
        fix: `Add the route "${label}" to the models section, or remove it from peaks.`,
      });
    }
    if (!isPlainObject(entry)) {
      problems.push({
        code: "peaks-entry-not-object",
        field,
        message: `the peak entry of "${label}" must be a JSON object`,
        fix: `Replace the peak entry of "${label}" with an object that has factor and windows.`,
      });
      continue;
    }
    for (const name of Object.keys(entry)) {
      if (PEAK_FIELDS.includes(name)) continue;
      problems.push({
        code: "peaks-field-unknown",
        field: `${field}[${JSON.stringify(name)}]`,
        message: `the field "${name}" is not part of a peak entry`,
        fix: 'Remove the field; a peak entry accepts only "factor" and "windows".',
      });
    }
    const { factor, windows: rawWindows } = entry;
    const factorValid = typeof factor === "number" && Number.isFinite(factor) && factor > 1;
    if (!factorValid) {
      problems.push({
        code: "peaks-factor-invalid",
        field: `${field}["factor"]`,
        message: `the peak factor of "${label}" must be a number above 1`,
        fix: "Set factor to how many times usage counts at peak, such as 2.",
      });
    }
    if (!Array.isArray(rawWindows) || rawWindows.length === 0) {
      problems.push({
        code: "peaks-windows-invalid",
        field: `${field}["windows"]`,
        message: `the peak windows of "${label}" must be a non-empty array`,
        fix: `Add at least one peak window to "${label}", or remove its peak entry.`,
      });
      continue;
    }
    const windows: PeakWindow[] = [];
    rawWindows.forEach((window: unknown, index) => {
      const parsed = validateWindow(window, label, `${field}["windows"][${index}]`, problems);
      if (parsed !== undefined) windows.push(parsed);
    });
    if (!factorValid) continue;
    peaks[label] = { factor, windows };
    if (peakEnd(peaks[label], 0) === Number.POSITIVE_INFINITY) {
      problems.push({
        code: "peaks-windows-never-end",
        field: `${field}["windows"]`,
        message: `the peak windows of "${label}" cover the whole week, so the peak never ends`,
        fix: `Leave a time outside the windows of "${label}", or remove its peak entry.`,
      });
    }
  }
  return peaks;
}

/** The latest end among the windows that hold `ms`, or undefined off peak.
 * A window holds its first minute and not its last. */
function windowEnd(entry: PeakEntry, ms: number): number | undefined {
  const midnight = Math.floor(ms / DAY_MS) * DAY_MS;
  const day = DAYS[new Date(ms).getUTCDay()];
  let end: number | undefined;
  for (const window of entry.windows) {
    if (day === undefined || !window.days.includes(day)) continue;
    const to = midnight + window.to * MINUTE_MS;
    if (ms < midnight + window.from * MINUTE_MS || ms >= to) continue;
    end = Math.max(end ?? to, to);
  }
  return end;
}

/** When the peak that holds `ms` ends, or undefined off peak. Windows that
 * overlap or touch are one peak: a caller told to wait must not wake inside
 * the next window. Infinity means the windows cover the whole week, which
 * `validatePeaks` refuses. */
function peakEnd(entry: PeakEntry, ms: number): number | undefined {
  let end: number | undefined;
  for (;;) {
    const next = windowEnd(entry, end ?? ms);
    if (next === undefined) return end;
    if (next - ms >= 7 * DAY_MS) return Number.POSITIVE_INFINITY;
    end = next;
  }
}

function peakReason(entry: PeakEntry, end: number, exemption: string | undefined): Coded {
  const place = exemption === undefined ? "" : `; the route is not moved back because ${exemption}`;
  return {
    code: exemption === undefined ? "route-peak" : "route-peak-kept",
    fix: "Wait until the peak ends if the work can wait.",
    message: `usage of the route counts ${entry.factor} times until ${new Date(end).toISOString()}${place}`,
  };
}

/**
 * Move each route at peak behind the routes that are as suitable and not at
 * peak. A route below a floor never passes one that clears it, whatever the
 * hour. The pin stays first because the caller chose it, and a route on a
 * spend-to-zero meter ranks as if off peak because its quota is there to
 * spend. Both still carry a reason. Order is otherwise unchanged.
 */
export function applyPeaks(
  routes: readonly AnswerRoute[],
  peaks: Readonly<Record<string, PeakEntry>>,
  now: Date,
  spendToZero: readonly string[],
): readonly AnswerRoute[] {
  const first: AnswerRoute[] = [];
  const suitable: AnswerRoute[] = [];
  const suitablePeak: AnswerRoute[] = [];
  const below: AnswerRoute[] = [];
  const belowPeak: AnswerRoute[] = [];
  for (const route of routes) {
    const entry = peaks[route.label];
    const end = entry === undefined ? undefined : peakEnd(entry, now.getTime());
    let placed = route;
    let demoted = false;
    if (entry !== undefined && end !== undefined) {
      const exemption =
        route.placedBy === "pin"
          ? "the query pins it"
          : route.meter !== undefined && spendToZero.includes(route.meter)
            ? "its meter is spend-to-zero"
            : undefined;
      demoted = exemption === undefined;
      placed = { ...route, reasons: [...route.reasons, peakReason(entry, end, exemption)] };
    }
    if (route.placedBy === "pin") first.push(placed);
    else if (route.floor === "below") (demoted ? belowPeak : below).push(placed);
    else (demoted ? suitablePeak : suitable).push(placed);
  }
  return [...first, ...suitable, ...suitablePeak, ...below, ...belowPeak];
}
