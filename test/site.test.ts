import { describe, expect, it } from "vitest";
import { buildOutputs } from "../src/build.js";
import { type ProviderFacts, providerFactsSchema } from "../src/facts.js";
import { Warnings } from "../src/warnings.js";
import { isStale } from "../site/src/lib/facts.js";
import { fromUsd, money, tokens } from "../site/src/lib/format.js";
import { groupModels, toOffer } from "../site/src/lib/models.js";
import { belowRelease } from "../site/src/lib/quantization.js";
import { defaultWeights, isLimited, score } from "../site/src/lib/scores.js";
import { loadFixtureInputs } from "./helpers.js";

const claim = <T>(value: T) => ({ value, source: "https://example.com", checked: "2026-10-22" });

const facts = (patch: Partial<Record<string, unknown>> = {}): ProviderFacts =>
  providerFactsSchema.parse({ name: "X", website: "https://example.com", ...patch });

describe("scores", () => {
  it("counts unknown facts as 0 and reports coverage", () => {
    const s = score("privacy", facts({ privacy: { training: claim("never") } }), defaultWeights())!;
    expect(s.value).toBe(20);
    expect(s.coverage).toBe(0.2);
    expect(isLimited(s)).toBe(true);
  });

  it("gives full marks to a provider with every privacy fact at its best", () => {
    const f = facts({
      privacy: {
        training: claim("never"),
        retention: claim({ days: 0 }),
        zero_data_retention: claim("default"),
        dpa: claim({ available: true, subprocessors_url: "https://example.com/sub" }),
      },
      jurisdiction: {
        legal_entity: claim({ name: "X SA", country: "CH" }),
        parent_company: claim({ name: "X SA", country: "CH", us_cloud_act: false }),
        regions: claim([{ country: "CH" }]),
        hosting: claim([{ name: "X SA", country: "CH", us_cloud_act: false }]),
        certifications: claim(["ISO 27701"]),
      },
    });
    const s = score("privacy", f, defaultWeights())!;
    expect(s).toMatchObject({ value: 100, coverage: 1 });
    expect(isLimited(s)).toBe(false);
  });

  it("penalizes a US parent and certificate-only energy, and follows custom weights", () => {
    const f = facts({
      jurisdiction: { parent_company: claim({ name: "Big Inc", country: "US", us_cloud_act: true }) },
      sustainability: { renewable_energy: claim({ share: 100, backing: "certificates" }) },
    });
    expect(score("privacy", f, defaultWeights())!.value).toBe(0);
    expect(score("eco", f, defaultWeights())!.value).toBe(21); // 35 × 0.6 of 100
    expect(score("eco", f, { ...defaultWeights(), renewable: 100, pue: 0, heat: 0, co2: 0, env_cert: 0 })!.value).toBe(60);
  });

  const part = (kind: "privacy" | "eco", patch: Partial<Record<string, unknown>>, id: string) =>
    score(kind, facts(patch), defaultWeights())!.parts.find((p) => p.criterion.id === id)?.rating?.value;

  it("rates unstated energy backing below certificates", () => {
    const renewable = (backing: string) =>
      part("eco", { sustainability: { renewable_energy: claim({ share: 100, backing }) } }, "renewable")!;
    expect(renewable("unknown")).toBeLessThan(renewable("certificates"));
  });

  it("rates CLOUD Act exposure from the parent and the hosting companies", () => {
    const eu = { parent_company: claim({ name: "X SA", country: "FR", us_cloud_act: false }) };
    const host = (us: boolean) => claim([{ name: "H", country: us ? "US" : "FR", us_cloud_act: us }]);
    expect(part("privacy", { jurisdiction: { ...eu, hosting: host(false) } }, "cloud_act")).toBe(1);
    expect(part("privacy", { jurisdiction: { ...eu, hosting: host(true) } }, "cloud_act")).toBe(0.3);
    expect(part("privacy", { jurisdiction: eu }, "cloud_act")).toBe(0.5);
  });

  it("rates the DPA by how you get it", () => {
    const step = (access: string, cost?: string) => ({
      id: "dpa", title: "Get the DPA", how: "…", access, cost, source: "https://example.com", checked: "2026-10-22",
    });
    const dpa = (via?: string, list = true) => ({
      ...claim({ available: true, ...(list && { subprocessors_url: "https://example.com/sub" }) }),
      ...(via && { via }),
    });
    expect(part("privacy", { privacy: { dpa: dpa() } }, "dpa")).toBe(1);
    expect(part("privacy", { privacy: { dpa: dpa(undefined, false) } }, "dpa")).toBe(0.8);
    expect(part("privacy", { privacy: { dpa: dpa("dpa") }, privacy_setup: [step("self_serve")] }, "dpa")).toBe(1);
    expect(part("privacy", { privacy: { dpa: dpa("dpa") }, privacy_setup: [step("on_request")] }, "dpa")).toBe(0.8);
    expect(part("privacy", { privacy: { dpa: dpa("dpa") }, privacy_setup: [step("on_request", "EUR 500/month")] }, "dpa")).toBe(0.6);
    expect(() => facts({ privacy: { dpa: dpa("nope") } })).toThrow();
  });

  it("counts a CO₂ figure or per-request energy reporting as a published footprint", () => {
    expect(part("eco", { sustainability: { co2: claim({ grams: 1, per: "request" }) } }, "co2")).toBe(1);
    expect(part("eco", { sustainability: { energy_per_request: claim(true) } }, "co2")).toBe(1);
    expect(part("eco", { sustainability: { energy_per_request: claim(false) } }, "co2")).toBe(0);
    expect(part("eco", {}, "co2")).toBeUndefined();
  });

  it("gives half credit for certifications only the host holds", () => {
    expect(part("eco", { jurisdiction: { certifications: claim(["ISO 14001"]) } }, "env_cert")).toBe(1);
    expect(part("eco", { jurisdiction: { certifications: claim([]), host_certifications: claim(["ISO50001"]) } }, "env_cert")).toBe(0.5);
    expect(part("privacy", { jurisdiction: { certifications: claim(["ISO27001"]) } }, "verified")).toBe(0.5);
    expect(part("privacy", { jurisdiction: { host_certifications: claim(["ISO27001"]) } }, "verified")).toBe(0.25);
    expect(part("privacy", { jurisdiction: { certifications: claim(["SOC2", "ISO27001"]) } }, "verified")).toBe(1);
  });

  it("has no score without facts", () => {
    expect(score("eco", undefined, defaultWeights())).toBeUndefined();
  });
});

describe("max privacy", () => {
  const setup = (access: string) => ({
    privacy: {
      retention: { ...claim({ days: 30 }), best: { value: { days: 0 }, via: "zdr" } },
      training: { ...claim("opt_out"), best: { value: "never", via: "toggle" } },
    },
    privacy_setup: [
      { id: "toggle", title: "Turn off training", how: "…", access: "self_serve", source: "https://example.com", checked: "2026-10-22" },
      { id: "zdr", title: "Ask for ZDR", how: "…", access, source: "https://example.com", checked: "2026-10-22" },
    ],
  });

  it("rates improvable claims at their best value only when a self-serve step unlocks it", () => {
    const s = score("privacy", facts(setup("on_request")), defaultWeights())!;
    const part = (id: string) => s.parts.find((p) => p.criterion.id === id)!;
    expect(part("training")).toMatchObject({ rating: { value: 1 }, via: { id: "toggle" } });
    expect(part("retention")).toMatchObject({ rating: { value: 0.5 } });
    expect(part("retention").via).toBeUndefined();
    const selfServe = score("privacy", facts(setup("self_serve")), defaultWeights())!;
    expect(selfServe.parts.find((p) => p.criterion.id === "retention")?.rating?.value).toBe(1);
  });

  it("rejects a best value pointing at a missing step", () => {
    expect(() => facts({ privacy: { training: { ...claim("opt_out"), best: { value: "never", via: "nope" } } } })).toThrow();
  });
});

describe("model groups", () => {
  it("groups offers by canonical model, with lab facts", async () => {
    const { catalog } = buildOutputs(await loadFixtureInputs(), new Warnings());
    const offers = catalog.models.map((m) => toOffer(m, "2026-10-22"));
    const groups = groupModels(catalog, offers);
    const small = groups.find((g) => g.key === "mistral/mistral-small-2506")!;
    expect(small).toMatchObject({ name: "Mistral Small 3.2", lab: "mistral", license: "Apache-2.0", tools: true });
    expect(small.offers.map((o) => o.bifrostId).sort()).toEqual(["GreenPT/green-l", "mistral/mistral-small-latest"]);
    const whisper = offers.find((o) => o.id === "regolo/faster-whisper-large-v3")!;
    expect(whisper.other).toMatchObject({ per: "minute" });
    expect(whisper.other!.usd).toBeCloseTo(0.00016851 * 60);
    // Unattributed models stay on their own.
    expect(groups.find((g) => g.key === "regolo/brick-v1-beta")?.canonical).toBeNull();
  });
});

describe("quantization", () => {
  it("flags hosts serving fewer bits than the release, counting releases above 16 bits as 16", () => {
    expect(belowRelease("nvfp4", "fp8")).toBe(true);
    expect(belowRelease("fp8", "fp8")).toBe(false);
    expect(belowRelease("fp8", "bf16")).toBe(true);
    expect(belowRelease("bf16", "fp32")).toBe(false);
    expect(belowRelease("fp8", undefined)).toBe(false);
    expect(belowRelease(undefined, "bf16")).toBe(false);
  });
});

describe("format", () => {
  const rates = { date: "2026-10-21", base: "EUR" as const, rates: { USD: "1.25", CHF: "0.9" }, source: "" };

  it("converts USD through EUR", () => {
    expect(fromUsd(1.25, "EUR", rates)).toBe(1);
    expect(fromUsd(1.25, "CHF", rates)).toBeCloseTo(0.9);
  });

  it("formats prices and token counts", () => {
    expect([money(1.5, "EUR"), money(0.5, "USD"), money(0.0225, "EUR"), money(0.0999, "EUR"), money(0, "CHF")]).toEqual([
      "€1.50",
      "$0.50",
      "€0.023",
      "€0.10",
      "CHF 0.00",
    ]);
    expect([tokens(128000), tokens(1048576), tokens(262144)]).toEqual(["128K", "1M", "262K"]);
  });

  it("flags facts checked more than six months ago", () => {
    const now = new Date("2026-10-22");
    expect(isStale("2026-04-21", now)).toBe(true);
    expect(isStale("2026-04-23", now)).toBe(false);
  });
});
