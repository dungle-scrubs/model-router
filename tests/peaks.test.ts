import { describe, expect, test } from "vitest";
import { runCli } from "../src/cli-run.js";
import { rank } from "../src/rank.js";
import type { AvailabilityEntry, RankOptions } from "../src/types.js";
import {
  captureStream,
  errorMatching,
  expectActionable,
  expectValidAnswer,
  withTempDir,
  writeJson,
} from "./helpers.js";

const weekdays = ["mon", "tue", "wed", "thu", "fri"];
const all = [...weekdays, "sat", "sun"];
const goPeak = {
  factor: 2,
  windows: [
    { days: weekdays, from: "01:00", to: "04:00" },
    { days: weekdays, from: "06:00", to: "10:00" },
  ],
};
// 2026-12-28 is a Monday.
const peak = new Date("2026-12-28T08:00:00Z");
const offPeak = new Date("2026-12-28T12:00:00Z");

/** Routes a, b and c in clearing order, and d below the coding floor. A low
 * stakes query follows a policy that names a before b. */
function registry(peaks: unknown, meters: Record<string, unknown> = { a: {}, b: {} }) {
  const model = (coding: number, cost: number, meter?: string) => ({
    family: "family-a",
    ratings: { coding },
    routes: [{ cost, harness: "test", hosted: true, modelId: "m", ...(meter ? { meter } : {}) }],
  });
  return {
    format: 1,
    meters,
    models: { a: model(7, 9, "a"), b: model(7, 8, "b"), c: model(7, 7), d: model(3, 9) },
    ...(peaks === undefined ? {} : { peaks }),
    policy: {
      fixed: {
        reason: "Keep this order.",
        routes: [{ route: "a@test" }, { route: "b@test" }],
        stakes: ["low"],
        task: "write",
      },
    },
    ratings: { coding: "Code." },
    router: { rank: ["coding"] },
    tasks: {
      write: {
        description: "Write.",
        minimums: { high: { coding: 5 }, low: { coding: 5 }, normal: { coding: 5 } },
        rank: ["coding"],
      },
    },
  };
}

async function answerFor(
  value: unknown,
  options: Pick<RankOptions, "availability" | "now">,
  query: Record<string, unknown> = {},
) {
  let answer: ReturnType<typeof rank> | undefined;
  await withTempDir((dir) => {
    answer = rank(
      { task: "write", ...query },
      { config: {}, registry: writeJson(dir, "registry.json", value), ...options },
    );
  });
  expectValidAnswer(answer);
  return answer;
}

const order = (answer: { routes: readonly { model: string }[] }): string =>
  answer.routes.map((route) => route.model).join("");

describe("ranking at peak", () => {
  test("a route at peak goes behind the routes that are as suitable, with the end time", async () => {
    const value = registry({ "a@test": goPeak });
    expect(order(await answerFor(value, { now: offPeak }))).toBe("abcd");
    const answer = await answerFor(value, { now: peak });
    expect(order(answer)).toBe("bcad");
    const reasons = answer.routes[2]?.reasons ?? [];
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatchObject({
      code: "route-peak",
      message: "usage of the route counts 2 times until 2026-12-28T10:00:00.000Z",
    });
    expectActionable(reasons[0]);
  });

  test("a peak moves a policy route too", async () => {
    const value = registry({ "a@test": goPeak });
    const answer = await answerFor(value, { now: peak }, { stakes: "low" });
    expect(order(answer)).toBe("bcad");
    expect(answer.routes[2]).toMatchObject({ placedBy: "policy", policy: "fixed" });
  });

  test("a route that clears the floor stays above one that does not", async () => {
    const three = { "a@test": goPeak, "b@test": goPeak, "c@test": goPeak };
    expect(order(await answerFor(registry(three), { now: peak }))).toBe("abcd");
    const below = await answerFor(registry({ "d@test": goPeak }), { now: peak });
    expect(order(below)).toBe("abcd");
    expect(below.routes[3]?.reasons.map((reason) => reason.code)).toEqual([
      "floor-not-met",
      "route-peak",
    ]);
  });

  test("the group below the floor has its own order", async () => {
    const value = registry({ "d@test": goPeak });
    const models = { ...value.models, e: { ...value.models.d } };
    expect(order(await answerFor({ ...value, models }, { now: offPeak }))).toBe("abcde");
    expect(order(await answerFor({ ...value, models }, { now: peak }))).toBe("abced");
  });

  test("a spend-to-zero route ranks as if off peak beside one that is moved back", async () => {
    const peaks = { "a@test": goPeak, "b@test": goPeak };
    const value = registry(peaks, { a: {}, b: { spendToZero: true } });
    expect(order(await answerFor(value, { now: peak }))).toBe("bcad");
  });

  test("a pin and a spend-to-zero meter are not moved back and say why", async () => {
    const value = registry({ "c@test": goPeak });
    const pinned = await answerFor(value, { now: peak }, { pin: "c@test" });
    expect(order(pinned)).toBe("cabd");
    expect(pinned.routes[0]?.reasons[0]).toMatchObject({
      code: "route-peak-kept",
      message: expect.stringContaining("the query pins it"),
    });
    const spend = registry({ "a@test": goPeak }, { a: { spendToZero: true }, b: {} });
    const kept = await answerFor(spend, { now: peak });
    expect(order(kept)).toBe("abcd");
    expect(kept.routes[0]?.reasons[0]).toMatchObject({
      code: "route-peak-kept",
      message: expect.stringContaining("spend-to-zero"),
    });
  });

  test("a route projected to run out lands below a route at peak", async () => {
    const availability: AvailabilityEntry[] = [
      { meter: "a", status: "ok" },
      { meter: "b", status: "projected" },
    ];
    const value = registry({ "a@test": goPeak });
    expect(order(await answerFor(value, { availability, now: peak }))).toBe("cadb");
  });

  test("without a clock, or without the section, nothing changes", async () => {
    expect(order(await answerFor(registry({ "a@test": goPeak }), {}))).toBe("abcd");
    expect(order(await answerFor(registry(undefined), { now: peak }))).toBe("abcd");
  });
});

describe("window edges, in UTC", () => {
  const cases: [string, string, boolean][] = [
    ["the first minute is inside", "2026-12-28T06:00:00Z", true],
    ["the millisecond before is outside", "2026-12-28T05:59:59.999Z", false],
    ["the last millisecond is inside", "2026-12-28T09:59:59.999Z", true],
    ["the end is outside", "2026-12-28T10:00:00Z", false],
    ["Friday is a listed day", "2027-01-01T08:00:00Z", true],
    ["Saturday is not", "2027-01-02T08:00:00Z", false],
    ["Sunday is not", "2027-01-03T08:00:00Z", false],
    ["an offset is converted, Monday 06:30 UTC", "2026-12-28T13:30:00+07:00", true],
    ["an offset is converted, Sunday 23:30 UTC", "2026-12-28T06:30:00+07:00", false],
  ];
  test.each(cases)("%s", async (_name, now, atPeak) => {
    const answer = await answerFor(registry({ "a@test": goPeak }), { now: new Date(now) });
    expect(order(answer)).toBe(atPeak ? "bcad" : "abcd");
  });

  const ends: [string, [string[], string, string][], string, string][] = [
    ["24:00 is the next midnight", [[["mon"], "20:00", "24:00"]], "23:00", "2026-12-29T00:00"],
    [
      "windows either side of midnight are one peak",
      [
        [["mon"], "22:00", "24:00"],
        [["tue"], "00:00", "02:00"],
      ],
      "23:00",
      "2026-12-29T02:00",
    ],
    [
      "a window that starts later extends the peak",
      [
        [["mon"], "08:00", "10:00"],
        [["mon"], "06:00", "09:00"],
      ],
      "07:00",
      "2026-12-28T10:00",
    ],
    [
      "a gap ends the peak",
      [
        [["mon"], "06:00", "09:00"],
        [["mon"], "09:01", "10:00"],
      ],
      "07:00",
      "2026-12-28T09:00",
    ],
    [
      "all week but the last minute",
      [
        [all.filter((day) => day !== "sun"), "00:00", "24:00"],
        [["sun"], "00:00", "23:59"],
      ],
      "00:00",
      "2027-01-03T23:59",
    ],
  ];
  test.each(ends)("%s", async (_name, rows, time, end) => {
    const windows = rows.map(([days, from, to]) => ({ days, from, to }));
    const answer = await answerFor(registry({ "a@test": { factor: 1.5, windows } }), {
      now: new Date(`2026-12-28T${time}:00Z`),
    });
    expect(answer.routes[2]?.reasons[0]?.message).toBe(
      `usage of the route counts 1.5 times until ${end}:00.000Z`,
    );
  });
});

describe("validation", () => {
  const entry = (patch: Record<string, unknown>) => ({ "a@test": { ...goPeak, ...patch } });
  const windowOf = (patch: Record<string, unknown>) =>
    entry({ windows: [{ days: ["mon"], from: "01:00", to: "04:00", ...patch }] });
  const cases: [string, unknown, string][] = [
    ["section", [], "peaks-section-not-object"],
    ["unknown route", { "z@test": goPeak }, "peaks-route-unknown"],
    ["entry", { "a@test": 2 }, "peaks-entry-not-object"],
    ["entry field", entry({ zone: "UTC" }), "peaks-field-unknown"],
    ["factor of one", entry({ factor: 1 }), "peaks-factor-invalid"],
    ["factor as text", entry({ factor: "2" }), "peaks-factor-invalid"],
    ["no windows", entry({ windows: [] }), "peaks-windows-invalid"],
    ["windows missing", { "a@test": { factor: 2 } }, "peaks-windows-invalid"],
    ["whole week", windowOf({ days: all, from: "00:00", to: "24:00" }), "peaks-windows-never-end"],
    [
      "whole week in pieces",
      entry({
        windows: [
          { days: all, from: "11:00", to: "24:00" },
          { days: all, from: "00:00", to: "12:00" },
        ],
      }),
      "peaks-windows-never-end",
    ],
    ["window", entry({ windows: ["01:00"] }), "peaks-window-not-object"],
    ["window field", windowOf({ zone: "UTC" }), "peaks-window-field-unknown"],
    ["no days", windowOf({ days: [] }), "peaks-window-days-invalid"],
    ["days as text", windowOf({ days: "mon" }), "peaks-window-days-invalid"],
    ["one bad day", windowOf({ days: ["mon", "Monday"] }), "peaks-window-days-invalid"],
    ["loose time", windowOf({ from: "1:00" }), "peaks-window-times-invalid"],
    ["time as number", windowOf({ to: 4 }), "peaks-window-times-invalid"],
    ["past midnight", windowOf({ to: "24:01" }), "peaks-window-times-invalid"],
    ["from 24:00", windowOf({ from: "24:00", to: "24:00" }), "peaks-window-times-invalid"],
    ["backwards", windowOf({ from: "22:00" }), "peaks-window-times-invalid"],
    ["empty window", windowOf({ to: "01:00" }), "peaks-window-times-invalid"],
  ];
  test.each(cases)("%s is refused", async (_name, peaks, code) => {
    await withTempDir((dir) => {
      const path = writeJson(dir, "registry.json", registry(peaks));
      let caught: unknown;
      try {
        rank({ task: "write" }, { config: {}, registry: path });
      } catch (error) {
        caught = error;
      }
      expect(caught).toEqual(
        errorMatching({
          code: "registry-sections-invalid",
          problems: [expect.objectContaining({ code })],
        }),
      );
    });
  });
});

describe("the CLI", () => {
  test("applies peak hours by its own clock, and check reads the section", async () => {
    await withTempDir(async (dir) => {
      const path = writeJson(dir, "registry.json", registry({ "a@test": goPeak }));
      const bad = writeJson(dir, "bad.json", registry({ "z@test": goPeak }));
      const config = writeJson(dir, "config.json", {});
      const run = async (args: string[], now: Date) => {
        const stdout = captureStream();
        const stderr = captureStream();
        const code = await runCli([...args, "--config", config], {
          now: () => now,
          stderr: stderr.stream,
          stdout: stdout.stream,
        });
        return { code, stderr: stderr.text(), stdout: stdout.text() };
      };
      const query = JSON.stringify({ task: "write" });
      for (const [now, expected] of [
        [peak, "bcad"],
        [offPeak, "abcd"],
      ] as const) {
        const result = await run([query, "--registry", path], now);
        expect(result.code).toBe(0);
        expect(order(JSON.parse(result.stdout))).toBe(expected);
      }
      expect((await run(["check", "--registry", path], peak)).code).toBe(0);
      const refused = await run(["check", "--registry", bad], peak);
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain("z@test");
    });
  });
});
