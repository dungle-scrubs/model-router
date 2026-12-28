import { describe, expect, test } from "vitest";
import { rank } from "../src/rank.js";
import type { AvailabilityEntry } from "../src/types.js";
import {
  expectActionable,
  expectValidAnswer,
  fixturePath,
  withTempDir,
  writeJson,
} from "./helpers.js";

const FULL = fixturePath("full.json");

describe("rank availability usability", () => {
  test("unknown status neither covers a meter nor changes its route", () => {
    const answer = rank(
      { minimums: { coding: 5 } },
      {
        registry: FULL,
        availability: [{ meter: "meter-a", status: "unknown" }] as unknown as AvailabilityEntry[],
      },
    );
    expectValidAnswer(answer);
    expect(answer.routes.find((r) => r.label === "model-a@harness-x")?.availability).toBe(
      "unknown",
    );
    expect(answer.warnings.filter((w) => w.code === "meter-no-reading")).toEqual([
      expect.objectContaining({
        field: "$.entries",
        message: 'the meter "meter-a" is used by routes but has no availability entry',
      }),
    ]);
    const noReading = answer.warnings.find((w) => w.code === "meter-no-reading");
    expect(noReading).toBeDefined();
    expectActionable(noReading);
  });

  test.each([
    { meter: "meter-zzz", status: "bogus" },
    Object.assign(Object.create({ status: "ok" }), { meter: "meter-zzz" }),
    { meter: "", status: "ok" },
    { meter: 7, status: "ok" },
    { meter: ["meter-zzz"], status: "ok" },
  ])("unusable entry %j gives no undeclared warning", (entry) => {
    const answer = rank(
      { minimums: { coding: 5 } },
      { registry: FULL, availability: [entry] as unknown as AvailabilityEntry[] },
    );
    expectValidAnswer(answer);
    expect(answer.warnings.map((w) => w.code)).not.toContain("meter-undeclared");
    expect(answer.warnings.map((w) => w.code)).toContain("meter-no-reading");
  });

  test("a usable undeclared entry names the meter with the entries field", () => {
    const answer = rank(
      { minimums: { coding: 5 } },
      { registry: FULL, availability: [{ meter: "meter-zzz", status: "ok" }] },
    );
    expectValidAnswer(answer);
    expect(answer.warnings.find((w) => w.code === "meter-undeclared")).toMatchObject({
      field: "$.entries",
      message: 'the meter "meter-zzz" is not declared in the registry\'s meters section',
    });
    const undeclared = answer.warnings.find((w) => w.code === "meter-undeclared");
    expect(undeclared).toBeDefined();
    expectActionable(undeclared);
  });

  test("all-exhausted removes the pinned route and reports the pin unused", async () => {
    await withTempDir(async (dir) => {
      const registry = writeJson(dir, "registry.json", {
        format: 1,
        ratings: { coding: "Code." },
        router: { rank: ["coding"] },
        meters: { "meter-a": {} },
        models: {
          "model-a": {
            family: "family-a",
            ratings: { coding: 7 },
            routes: [
              { harness: "harness-x", modelId: "model-id-a", hosted: true, meter: "meter-a" },
            ],
          },
        },
      });
      const answer = rank(
        { minimums: { coding: 5 }, pin: "model-a@harness-x" },
        { registry, availability: [{ meter: "meter-a", status: "exhausted" }] },
      );
      expectValidAnswer(answer);
      expect(answer.routes).toEqual([]);
      expect(answer.removed.map((r) => r.label)).toEqual(["model-a@harness-x"]);
      expect(answer.removed.map((r) => r.reason.code)).toEqual(["meter-exhausted"]);
      expect(answer.pin).toEqual({
        label: "model-a@harness-x",
        reason: "meter-exhausted",
        used: false,
      });
      expect(answer.warnings.map((w) => w.code)).toContain("availability-exhausted-all");
      const pinWarning = answer.warnings.find((w) => w.code === "pin-unused");
      expect(pinWarning).toBeDefined();
      expect(pinWarning?.field).toBe("$.pin");
      expect(pinWarning?.message).toContain("model-a@harness-x");
      expectActionable(pinWarning);
    });
  });
});
