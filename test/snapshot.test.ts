import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { matchBenchmarks } from "../src/benchmarks.js";
import { buildOutputs } from "../src/build.js";
import type { Catalog } from "../src/catalog.js";
import { resolveSource } from "../src/collect.js";
import {
  type Snapshot,
  describeChanges,
  fromCatalog,
  fromSnapshot,
  hasChanges,
  loadPrevious,
  serialize,
  toSnapshot,
} from "../src/snapshot.js";
import { parseEpoch } from "../src/sources/epoch.js";
import { Warnings } from "../src/warnings.js";
import { BUILT_AT, FIXTURES, loadFixtureInputs } from "./helpers.js";

const text = (name: string) => readFileSync(path.join(FIXTURES, name), "utf8");

async function catalog(builtAt = BUILT_AT): Promise<Catalog> {
  const inputs = await loadFixtureInputs();
  const epoch = { ok: true as const, ...parseEpoch(text("epoch-eci.csv"), text("epoch-benchmarks.csv")), fetched_at: builtAt };
  const scores = matchBenchmarks(inputs.labs, { epoch, lmarena: { ok: false, error: "off" } }, undefined, new Warnings());
  return buildOutputs({ ...inputs, builtAt, scores }, new Warnings()).catalog;
}

const snapshot = async (builtAt?: string) => toSnapshot(fromCatalog(await catalog(builtAt)));

describe("snapshot", () => {
  it("gives the next build the same fallback data as the catalog did", async () => {
    const { built_at: _, ...direct } = fromCatalog(await catalog());
    const via = fromSnapshot(toSnapshot(direct));
    const key = (r: { provider: string; model: string }) => `${r.provider}/${r.model}`;
    const sortRecords = (p: typeof direct) => ({
      ...p,
      sources: p.sources.map((s) => ({ ...s, records: [...s.records].sort((a, b) => key(a).localeCompare(key(b))) })),
    });
    expect(Object.keys(via.scores).length).toBeGreaterThan(0);
    expect(sortRecords(via)).toEqual(sortRecords(direct));
  });

  it("keeps a stale source's stale_since", async () => {
    const previous = fromCatalog(await catalog());
    const spec = { id: "api:greenpt", kind: "api" as const, provider: "greenpt" };
    const stale = resolveSource(spec, { ok: false, skipped: false, error: "down" }, previous, new Warnings());
    const via = fromSnapshot(toSnapshot({ ...previous, sources: [stale] }));
    expect(via.sources[0]).toMatchObject({ status: "stale", stale_since: BUILT_AT });
    expect(via.sources[0]!.records.every((r) => r.stale_since === BUILT_AT)).toBe(true);
  });

  it("carries no per-value timestamps or derived prices", async () => {
    const text = serialize(await snapshot());
    expect(text).not.toMatch(/"at"|usd_per_unit|built_at/);
  });

  it("ignores a rebuild that only moves the fetch times", async () => {
    const [prev, next] = [await snapshot(), await snapshot("2026-10-23T05:00:00.000Z")];
    expect(serialize(prev)).not.toBe(serialize(next));
    expect(hasChanges(prev, next)).toBe(false);
  });

  it("describes added, removed and repriced records, status, rates and scores", async () => {
    const prev = await snapshot();
    const next: Snapshot = structuredClone(prev);
    const api = next.sources.find((s) => s.id === "api:greenpt")!;
    const [removed, repriced] = api.records.filter((r) => r.prices.input);
    api.records = api.records.filter((r) => r !== removed);
    repriced!.prices.input = "123";
    api.records.push({ ...structuredClone(repriced!), model: "brand-new" });
    api.status = "stale";
    next.exchange_rates = { ...next.exchange_rates, date: "2026-10-23" };
    const [id] = Object.keys(next.scores);
    next.scores[id!] = {};

    expect(hasChanges(prev, next)).toBe(true);
    const lines = describeChanges(prev, next);
    const key = (r: typeof removed) => `${r!.provider}/${r!.model}`;
    expect(lines).toContain("api:greenpt: ok -> stale");
    expect(lines).toContain(`+ api:greenpt ${repriced!.provider}/brand-new`);
    expect(lines).toContain(`- api:greenpt ${key(removed)}`);
    expect(lines.some((l) => l.startsWith(`~ api:greenpt ${key(repriced)} input:`) && l.includes("-> 123 "))).toBe(true);
    expect(lines.some((l) => l.startsWith("ECB rates of 2026-10-23"))).toBe(true);
    expect(lines).toContain("benchmark scores changed for 1 models");
  });

  it("loads a snapshot or a catalog as the previous build", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "snapshot-"));
    const c = await catalog();
    await writeFile(path.join(dir, "snapshot.json"), serialize(toSnapshot(fromCatalog(c))));
    await writeFile(path.join(dir, "catalog.json"), JSON.stringify(c));
    const fromSnap = await loadPrevious(path.join(dir, "snapshot.json"));
    const fromCat = await loadPrevious(path.join(dir, "catalog.json"));
    expect(fromSnap.previous?.exchange_rates).toEqual(c.exchange_rates);
    expect(fromCat.previous?.built_at).toBe(c.built_at);
    expect((await loadPrevious(path.join(dir, "missing.json"))).previous).toBeUndefined();
  });
});
