import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, test } from "vitest";
import { rank } from "../src/rank.js";
import type { AvailabilityEntry } from "../src/types.js";
import { expectValidAnswer, runBuiltCli, withTempDir, writeJson } from "./helpers.js";

function registryFile(dir: string, ratings: (number | null)[] = [7, 7, 7]) {
  const models = ratings.map((rating, i) => {
    const name = ["a", "b", "c"][i];
    return [
      name,
      {
        family: "family-a",
        ratings: { coding: 9 - i, ...(rating === null ? {} : { taste: rating }) },
        routes: [
          {
            harness: "test",
            modelId: name,
            hosted: true,
            meter: name,
            cost: 9 - i,
            responseSeconds: i === 0 ? 1 : 2,
          },
        ],
      },
    ];
  });
  return writeJson(dir, "registry.json", {
    format: 1,
    ratings: { coding: "Code.", taste: "Taste." },
    router: { rank: ["taste"] },
    meters: { a: {}, b: {}, c: {} },
    models: Object.fromEntries(models),
    tasks: {
      write: {
        description: "Write.",
        minimums: { low: { coding: 5 }, normal: { coding: 5 }, high: { coding: 10 } },
        rank: ["taste", "coding"],
      },
    },
    policy: {
      fixed: {
        task: "write",
        stakes: ["low"],
        routes: [{ route: "a@test" }, { route: "b@test" }],
        reason: "Keep this order.",
      },
    },
  });
}

function ok(meter: string, spendPriority: number): AvailabilityEntry {
  return { meter, status: "ok", spendPriority };
}
const readings = [ok("a", -100), ok("b", 0), ok("c", 100)];
const task = { task: "write" };

function order(registry: string, availability: AvailabilityEntry[], query: unknown = task) {
  return rank(query, { registry, availability })
    .routes.map((route) => route.model)
    .join("");
}

test("priority precedes cost and secondary ratings only within uninterrupted primary ties", async () => {
  await withTempDir((dir) => {
    const registry = registryFile(dir);
    expect(order(registry, readings)).toBe("cba");
    expect(order(registry, [ok("a", 1), ok("b", 1), ok("c", 1)])).toBe("abc");
    expect(order(registry, [])).toBe("abc");
    expect(order(registry, [ok("a", -1), ok("c", 1)])).toBe("abc");
    expect(order(registry, readings, { ...task, prefer: "speed" })).toBe("acb");
    expect(order(registryFile(dir, [7, 8, 7]), readings)).toBe("abc");
    expect(order(registryFile(dir, [7, 7, 8]), readings)).toBe("bac");
    expect(order(registryFile(dir, [null, null, null]), readings)).toBe("abc");
  });
});

test("priority reorders eligible alternatives behind a pin", async () => {
  await withTempDir((dir) => {
    expect(order(registryFile(dir), readings, { ...task, pin: "a@test" })).toBe("acb");
  });
});

test("pins, policies, below-floor routes, unnamed minimums and unknown tasks retain their order", async () => {
  await withTempDir((dir) => {
    const registry = registryFile(dir);
    expect(order(registry, readings, { ...task, pin: "b@test" })[0]).toBe("b");
    for (const query of [
      { ...task, stakes: "low" },
      { ...task, stakes: "high" },
      { minimums: { coding: 5 } },
      { task: "unknown" },
      { task: "unknown", minimums: { coding: 5 } },
    ]) {
      expect(order(registry, readings, query)).toBe("abc");
    }
  });
});

test("duplicate readings use the minimum, and any missing or invalid priority blocks movement", async () => {
  await withTempDir((dir) => {
    const registry = registryFile(dir);
    const duplicates = [ok("a", 1), ok("b", 2), ok("b", -0.5), ok("c", 0)];
    expect(order(registry, duplicates)).toBe("acb");
    expect(order(registry, duplicates.reverse())).toBe("acb");
    for (const extra of [
      { meter: "b", status: "ok" } as const,
      ...[101, -101, NaN, Infinity].map((value) => ok("b", value)),
    ]) {
      expect(order(registry, [extra, ...readings])).toBe("abc");
      expect(order(registry, [...readings, extra])).toBe("abc");
    }
    expect(
      order(registry, [...readings, { meter: "b", status: "projected", spendPriority: 100 }]),
    ).toBe("acb");
    expect(
      order(registry, [...readings, { meter: "b", status: "exhausted", spendPriority: 100 }]),
    ).toBe("ac");
  });
});

test("CLI drops expired readings, honors signed priorities and keeps status on invalid priority", async () => {
  await withTempDir((dir) => {
    const registry = registryFile(dir);
    const file = writeJson(dir, "availability.json", {
      format: 1,
      generatedAt: new Date().toISOString(),
      entries: [
        ok("a", -100),
        ok("b", 100),
        { meter: "b", status: "exhausted", resetsAt: "2000-01-01T00:00:00Z" },
        { meter: "c", status: "exhausted", spendPriority: "bad" },
      ],
    });
    const result = runBuiltCli([
      JSON.stringify(task),
      "--registry",
      registry,
      "--availability-file",
      file,
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    const answer: unknown = JSON.parse(result.stdout);
    expectValidAnswer(answer);
    expect(answer.routes.map((route) => route.model)).toEqual(["b", "a"]);
    expect(answer.removed).toMatchObject([
      { label: "c@test", reason: { code: "meter-exhausted" } },
    ]);
  });
});

test("format 1 accepts finite priorities in the inclusive range", async () => {
  const validate = new Ajv2020({ strictNumbers: true }).compile(
    (await import("../availability.schema.json")).default,
  );
  for (const value of [-101, -100, -0.5, 0, 100, 101, Infinity, NaN, "1"]) {
    expect(
      validate({
        format: 1,
        generatedAt: new Date().toISOString(),
        entries: [{ meter: "a", status: "ok", spendPriority: value }],
      }),
    ).toBe(typeof value === "number" && Math.abs(value) <= 100);
  }
});
