import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  BENCHMARKS,
  BENCHMARK_SOURCES,
  type BenchmarkSource,
  type Fields,
  type Scores,
  fieldSchema,
  scoreSchema,
} from "./benchmarks.js";
import { type Catalog, type SourceState, catalogSchema, sourceStateSchema } from "./catalog.js";
import { fetchJson } from "./http.js";
import { modelRecordSchema } from "./model.js";
import type { Rates } from "./money.js";

/**
 * What a build falls back to when a source fails: the last fetched records, rates and benchmark
 * scores. Built from the committed snapshot, or from a published catalog.
 */
export interface Previous {
  built_at?: string;
  exchange_rates: Rates;
  sources: SourceState[];
  /** Per canonical id (`<lab>/<slug>`). */
  scores: Record<string, Scores>;
  benchmarks: Fields;
}

const timing = z.object({ fetched_at: z.string().optional(), stale_since: z.string().optional() });

/**
 * The build's fetched inputs, committed as data/snapshot.json so their changes show in git. Timestamps
 * are kept once per source rather than on every value, and nothing derived (USD prices, provenance,
 * repo YAML) is in it, so a rebuild with the same data changes only those few timestamps.
 */
export const snapshotSchema = z.object({
  schema_version: z.literal(1),
  exchange_rates: catalogSchema.shape.exchange_rates,
  sources: z.array(
    sourceStateSchema.extend({ records: z.array(modelRecordSchema.omit({ fetched_at: true, stale_since: true })) }),
  ),
  benchmark_sources: z.partialRecord(z.enum(BENCHMARK_SOURCES), timing),
  scores: z.record(z.string(), z.partialRecord(z.enum(BENCHMARKS), scoreSchema.omit({ at: true, stale_since: true }))),
  benchmarks: z.partialRecord(z.enum(BENCHMARKS), fieldSchema.omit({ at: true, stale_since: true })),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export function fromCatalog(catalog: Catalog): Previous {
  const scores: Record<string, Scores> = {};
  for (const [lab, l] of Object.entries(catalog.labs)) {
    for (const [slug, m] of Object.entries(l.models)) if (m.scores) scores[`${lab}/${slug}`] = m.scores;
  }
  return { built_at: catalog.built_at, exchange_rates: catalog.exchange_rates, sources: catalog.sources, scores, benchmarks: catalog.benchmarks };
}

const byModel = <T extends { provider: string; model: string }>(a: T, b: T) =>
  a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model);

/**
 * Every record, score and field of one source shares its source's fetch time, so it's stored once.
 * Parsing puts keys in schema order, so the same data always serializes the same way.
 */
export function toSnapshot(previous: Previous): Snapshot {
  const benchmarkSources: Snapshot["benchmark_sources"] = {};
  const time = (source: BenchmarkSource, t: { at: string; stale_since?: string }) => {
    benchmarkSources[source] ??= { fetched_at: t.at, ...(t.stale_since && { stale_since: t.stale_since }) };
  };
  for (const f of Object.values(previous.benchmarks)) time(f.source, f);
  for (const s of Object.values(previous.scores).flatMap((x) => Object.values(x))) time(s.source, s);

  return snapshotSchema.parse({
    schema_version: 1,
    exchange_rates: previous.exchange_rates,
    sources: previous.sources.map((s) => ({
      ...s,
      records: s.records.map(({ fetched_at: _f, stale_since: _s, ...r }) => r).sort(byModel),
    })),
    benchmark_sources: benchmarkSources,
    scores: Object.fromEntries(
      Object.entries(previous.scores).map(([id, s]) => [
        id,
        Object.fromEntries(Object.entries(s).map(([b, { at: _a, stale_since: _s, ...score }]) => [b, score])),
      ]),
    ),
    benchmarks: Object.fromEntries(
      Object.entries(previous.benchmarks).map(([b, { at: _a, stale_since: _s, ...field }]) => [b, field]),
    ),
  });
}

export function fromSnapshot(snapshot: Snapshot): Previous {
  const timeOf = (source: BenchmarkSource) => {
    const t = snapshot.benchmark_sources[source];
    return { at: t?.fetched_at ?? "", ...(t?.stale_since && { stale_since: t.stale_since }) };
  };
  return {
    exchange_rates: snapshot.exchange_rates,
    sources: snapshot.sources.map((s) => ({
      ...s,
      records: s.records.map((r) => ({
        ...r,
        fetched_at: s.fetched_at ?? "",
        ...(s.stale_since && { stale_since: s.stale_since }),
      })),
    })),
    scores: Object.fromEntries(
      Object.entries(snapshot.scores).map(([id, s]) => [
        id,
        Object.fromEntries(Object.entries(s).map(([b, score]) => [b, { ...score, ...timeOf(score.source) }])),
      ]),
    ),
    benchmarks: Object.fromEntries(
      Object.entries(snapshot.benchmarks).map(([b, field]) => [b, { ...field, ...timeOf(field.source) }]),
    ),
  };
}

/**
 * The previous build's inputs, from a snapshot or a catalog, by path or URL. Undefined on the first
 * run or if it can't be read.
 */
export async function loadPrevious(from: string): Promise<{ previous?: Previous; note: string }> {
  let raw: unknown;
  try {
    raw = /^https?:\/\//.test(from) ? await fetchJson(from) : JSON.parse(await readFile(from, "utf8"));
  } catch (err) {
    return { note: `no previous build at ${from} (${err instanceof Error ? err.message : String(err)}); no fallback` };
  }
  const snapshot = snapshotSchema.safeParse(raw);
  if (snapshot.success) return { previous: fromSnapshot(snapshot.data), note: `previous snapshot at ${from}` };
  const catalog = catalogSchema.safeParse(raw);
  if (catalog.success) return { previous: fromCatalog(catalog.data), note: `previous catalog at ${from} built at ${catalog.data.built_at}` };
  return { note: `${from} is neither a snapshot nor a catalog in the current schema; no fallback` };
}

/** Changed on every fetch; a snapshot that differs only in these isn't worth a commit. */
const TIMESTAMP_KEYS = new Set(["fetched_at"]);
const MAX_LINES = 60;

function withoutTimestamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimestamps);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).flatMap(([k, v]) => (TIMESTAMP_KEYS.has(k) ? [] : [[k, withoutTimestamps(v)]])),
    );
  }
  return value;
}

export function hasChanges(prev: Snapshot | undefined, next: Snapshot): boolean {
  return !prev || JSON.stringify(withoutTimestamps(prev)) !== JSON.stringify(withoutTimestamps(next));
}

type SnapshotRecord = Snapshot["sources"][number]["records"][number];

function priceText(r: SnapshotRecord, key: string): string {
  const amount = r.prices[key as keyof SnapshotRecord["prices"]];
  return amount ? `${amount} ${r.currency}/${r.unit}` : "none";
}

/** One line per change worth reading in `git log`; the diff has the details. */
export function describeChanges(prev: Snapshot | undefined, next: Snapshot): string[] {
  if (!prev) return [`first snapshot: ${next.sources.reduce((n, s) => n + s.records.length, 0)} records`];
  const lines: string[] = [];

  for (const source of next.sources) {
    const old = prev.sources.find((s) => s.id === source.id);
    if (old && old.status !== source.status) lines.push(`${source.id}: ${old.status} -> ${source.status}`);
    const key = (r: SnapshotRecord) => `${r.provider}/${r.model}`;
    const before = new Map(old?.records.map((r) => [key(r), r]));
    const after = new Map(source.records.map((r) => [key(r), r]));
    for (const [k, r] of after) {
      const o = before.get(k);
      if (!o) {
        lines.push(`+ ${source.id} ${k}`);
        continue;
      }
      const priced = [...new Set([...Object.keys(o.prices), ...Object.keys(r.prices)])].filter(
        (p) => priceText(o, p) !== priceText(r, p),
      );
      for (const p of priced) lines.push(`~ ${source.id} ${k} ${p}: ${priceText(o, p)} -> ${priceText(r, p)}`);
      if (!priced.length && JSON.stringify(o) !== JSON.stringify(r)) lines.push(`~ ${source.id} ${k}: details`);
    }
    for (const k of before.keys()) if (!after.has(k)) lines.push(`- ${source.id} ${k}`);
  }

  if (prev.exchange_rates.date !== next.exchange_rates.date) {
    const { USD, CHF } = next.exchange_rates.rates;
    lines.push(`ECB rates of ${next.exchange_rates.date}: EUR/USD ${USD}, EUR/CHF ${CHF}`);
  }
  const rescored = Object.keys({ ...prev.scores, ...next.scores }).filter(
    (id) => JSON.stringify(prev.scores[id]) !== JSON.stringify(next.scores[id]),
  );
  if (rescored.length) lines.push(`benchmark scores changed for ${rescored.length} models`);
  if (JSON.stringify(prev.benchmarks) !== JSON.stringify(next.benchmarks)) lines.push("benchmark reference models changed");

  if (lines.length > MAX_LINES) return [...lines.slice(0, MAX_LINES), `... and ${lines.length - MAX_LINES} more`];
  return lines.length ? lines : ["fetch status details changed"];
}

export const serialize = (snapshot: Snapshot) => `${JSON.stringify(snapshot, null, 2)}\n`;

/**
 * `tsx src/snapshot.ts <built snapshot> <committed snapshot>`: copies the built snapshot over the
 * committed one when it changed beyond fetch times, and prints a commit message. Prints nothing otherwise.
 */
async function main(): Promise<void> {
  const [builtPath, committedPath] = process.argv.slice(2);
  if (!builtPath || !committedPath) throw new Error("usage: snapshot <built snapshot.json> <committed snapshot.json>");
  const next = snapshotSchema.parse(JSON.parse(await readFile(builtPath, "utf8")));
  const prev = await readFile(committedPath, "utf8").then(
    (raw) => snapshotSchema.safeParse(JSON.parse(raw)).data,
    () => undefined,
  );
  if (!hasChanges(prev, next)) return;
  await writeFile(committedPath, serialize(next));
  console.log(`chore(data): refresh the data snapshot\n\n${describeChanges(prev, next).join("\n")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
