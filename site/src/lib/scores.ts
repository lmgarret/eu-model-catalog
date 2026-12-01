import { maxPrivacy } from "./facts.js";
import { EUROPE, countryName } from "./format.js";
import type { ProviderFacts, SetupStep } from "./types.js";

/** One scored criterion. `rate` returns 0..1 with a reason, or undefined when the fact is unknown. */
export interface Criterion {
  id: string;
  label: string;
  weight: number;
  /** How the rating is derived, shown in the rubric. */
  rule: string;
  /** The improvable claim it rates, so the score can name the setup step behind a best value. */
  field?: string;
  rate(f: ProviderFacts): { value: number; reason: string } | undefined;
}

export type ScoreKind = "privacy" | "eco";

const TRAINING = { never: 1, opt_in: 0.8, opt_out: 0.2 } as const;
const ZDR = { default: 1, available: 0.8, on_request: 0.6, no: 0 } as const;
// Unstated backing rates below certificates, so disclosing never lowers a score.
const BACKING = { own_generation: 1, ppa: 1, mixed: 0.8, certificates: 0.6, unknown: 0.4 } as const;
const DPA_ACCESS = { self_serve: 1, on_request: 0.8, enterprise: 0.6 } as const;
/** A DPA step with a cost (a paid plan or minimum spend) rates at most this. */
const DPA_PAID = 0.6;
/** No US parent, but a US company runs the inference hardware (e.g. an EU region of a US cloud). */
const US_HOST = 0.3;
/** No US parent, hosting not stated. */
const HOSTING_UNSTATED = 0.5;
/** A host's certification counts this much of the provider's own. */
const HOST_CERT = 0.5;
const ENV_CERTS = ["ISO14001", "ISO50001"];
/** Independent checks of how personal data is handled. ISO 27001 only covers security in general. */
const PRIVACY_CERTS = ["ISO27701", "ISO27018", "SOC2", "ZDRAUDIT"];
const SECURITY_CERTS = ["ISO27001"];

const normCert = (c: string) => c.replace(/[\s:-]/g, "").toUpperCase();
const findCerts = (certs: string[] | undefined, wanted: string[]) => (certs ?? []).filter((c) => wanted.includes(normCert(c)));

/**
 * Rates certifications: 1 for one of `best` held by the provider, `partial` for one of `partial`
 * (if given), halved when only a host holds it. Undefined when neither list is known.
 */
function rateCerts(f: ProviderFacts, best: string[], partial?: { certs: string[]; value: number }) {
  const own = f.jurisdiction.certifications?.value;
  const host = f.jurisdiction.host_certifications?.value;
  if (!own && !host) return undefined;
  const tiers = [
    { certs: best, value: 1 },
    ...(partial ? [partial] : []),
  ];
  let top = { value: 0, reason: "none listed" };
  for (const t of tiers) {
    const o = findCerts(own, t.certs);
    if (o.length && t.value > top.value) top = { value: t.value, reason: o.join(", ") };
    const h = findCerts(host, t.certs);
    if (h.length && t.value * HOST_CERT > top.value) top = { value: t.value * HOST_CERT, reason: `${h.join(", ")}, host only` };
  }
  return top;
}

export const CRITERIA: Record<ScoreKind, Criterion[]> = {
  privacy: [
    {
      id: "training",
      label: "No training on your data",
      weight: 20,
      field: "privacy.training",
      rule: "never 100%, opt-in 80%, opt-out 20%",
      rate: (f) => {
        const t = f.privacy.training?.value;
        return t && { value: TRAINING[t], reason: t.replace("_", "-") };
      },
    },
    {
      id: "retention",
      label: "Short retention",
      weight: 20,
      field: "privacy.retention",
      rule: "not stored 100%, ≤ 7 days 80%, ≤ 30 days 50%, longer 20%",
      rate: (f) => {
        const d = f.privacy.retention?.value.days;
        if (d === undefined) return undefined;
        return { value: d === 0 ? 1 : d <= 7 ? 0.8 : d <= 30 ? 0.5 : 0.2, reason: d === 0 ? "not stored" : `${d} days` };
      },
    },
    {
      id: "zdr",
      label: "Zero data retention",
      weight: 10,
      field: "privacy.zero_data_retention",
      rule: "by default 100%, available 80%, on request 60%, no 0%",
      rate: (f) => {
        const z = f.privacy.zero_data_retention?.value;
        return z && { value: ZDR[z], reason: z.replace("_", " ") };
      },
    },
    {
      id: "dpa",
      label: "Data processing agreement",
      weight: 10,
      rule: "in the terms or self-serve 100%, on request 80%, enterprise or paid 60%; × 0.8 without a public sub-processor list",
      rate: (f) => {
        const d = f.privacy.dpa;
        if (!d) return undefined;
        if (!d.value.available) return { value: 0, reason: "none" };
        const step = d.via ? f.privacy_setup.find((s) => s.id === d.via) : undefined;
        let access: number = step ? DPA_ACCESS[step.access] : 1;
        if (step?.cost) access = Math.min(access, DPA_PAID);
        const how = !step ? "in the terms" : step.cost ? `${step.access.replace("_", " ")}, paid` : step.access.replace("_", " ");
        return d.value.subprocessors_url
          ? { value: access, reason: `${how}, sub-processors public` }
          : { value: access * 0.8, reason: `${how}, sub-processors not public` };
      },
    },
    {
      id: "entity",
      label: "European legal entity",
      weight: 10,
      rule: "contracting entity in the EU, EEA or Switzerland",
      rate: (f) => {
        const c = f.jurisdiction.legal_entity?.value.country;
        return c ? { value: EUROPE.has(c) ? 1 : 0, reason: countryName(c) } : undefined;
      },
    },
    {
      id: "cloud_act",
      label: "No US CLOUD Act exposure",
      weight: 15,
      rule: "no US parent and no US hosting company 100%, US hosting company 30%, hosting not stated 50%, US parent 0%",
      rate: (f) => {
        const p = f.jurisdiction.parent_company?.value;
        if (!p) return undefined;
        if (p.us_cloud_act) return { value: 0, reason: `US parent: ${p.name}` };
        const hosts = f.jurisdiction.hosting?.value;
        if (!hosts) return { value: HOSTING_UNSTATED, reason: `${p.name}, ${countryName(p.country)}; hosting not stated` };
        const us = hosts.filter((h) => h.us_cloud_act);
        return us.length
          ? { value: US_HOST, reason: `hosted by ${us.map((h) => h.name).join(", ")}` }
          : { value: 1, reason: `${p.name}, ${countryName(p.country)}; no US host` };
      },
    },
    {
      id: "regions",
      label: "European data centers",
      weight: 5,
      field: "jurisdiction.regions",
      rule: "share of listed regions in the EU, EEA or Switzerland",
      rate: (f) => {
        const r = f.jurisdiction.regions?.value;
        if (!r) return undefined;
        const eu = r.filter((x) => EUROPE.has(x.country)).length;
        return { value: eu / r.length, reason: `${eu} of ${r.length} in Europe` };
      },
    },
    {
      id: "verified",
      label: "Independently verified",
      weight: 10,
      rule: "ISO 27701, ISO 27018, SOC 2 or a ZDR audit 100%, ISO 27001 only 50%; half if only the host holds it",
      rate: (f) => rateCerts(f, PRIVACY_CERTS, { certs: SECURITY_CERTS, value: 0.5 }),
    },
  ],
  eco: [
    {
      id: "renewable",
      label: "Renewable energy",
      weight: 35,
      rule: "share × backing: own generation or PPA 1, mixed 0.8, certificates only 0.6, unstated 0.4",
      rate: (f) => {
        const e = f.sustainability.renewable_energy?.value;
        return e && { value: (e.share / 100) * BACKING[e.backing], reason: `${e.share}%, ${e.backing.replace("_", " ")}` };
      },
    },
    {
      id: "pue",
      label: "Data center efficiency",
      weight: 25,
      rule: "PUE 1.0 → 100%, linear to 1.6 → 0%",
      rate: (f) => {
        const p = f.sustainability.pue?.value;
        return p === undefined ? undefined : { value: Math.min(1, Math.max(0, (1.6 - p) / 0.6)), reason: `PUE ${p}` };
      },
    },
    {
      id: "heat",
      label: "Heat reuse",
      weight: 20,
      rule: "waste heat is reused",
      rate: (f) => {
        const h = f.sustainability.heat_reuse?.value;
        return h === undefined ? undefined : { value: h ? 1 : 0, reason: h ? "yes" : "no" };
      },
    },
    {
      id: "co2",
      label: "Published per-request footprint",
      weight: 10,
      rule: "publishes gCO₂ per request or per tokens, or reports the energy of each request",
      rate: (f) => {
        const c = f.sustainability.co2?.value;
        if (c) return { value: 1, reason: `${c.grams} g CO₂ per ${c.per === "request" ? "request" : "1M tokens"}` };
        const e = f.sustainability.energy_per_request?.value;
        return e === undefined ? undefined : { value: e ? 1 : 0, reason: e ? "energy reported per request" : "not reported" };
      },
    },
    {
      id: "env_cert",
      label: "Environmental certification",
      weight: 10,
      rule: "ISO 14001 or ISO 50001; half if only the host holds it",
      rate: (f) => rateCerts(f, ENV_CERTS),
    },
  ],
};

export type Weights = Record<string, number>;

export function defaultWeights(): Weights {
  return Object.fromEntries(Object.values(CRITERIA).flat().map((c) => [c.id, c.weight]));
}

export interface Score {
  /** 0..100. Unknown facts count as 0. */
  value: number;
  /** Share of the total weight backed by a known fact, 0..1. */
  coverage: number;
  parts: { criterion: Criterion; weight: number; rating?: { value: number; reason: string }; via?: SetupStep }[];
}

/**
 * Scores a provider out of 100. Privacy assumes its maximum self-serve setup: claims a self-serve
 * step improves are rated at their best value.
 */
export function score(kind: ScoreKind, facts: ProviderFacts | undefined, weights: Weights): Score | undefined {
  if (!facts) return undefined;
  const { facts: rated, via } = kind === "privacy" ? maxPrivacy(facts) : { facts, via: {} as Record<string, SetupStep> };
  const parts = CRITERIA[kind].map((criterion) => ({
    criterion,
    weight: weights[criterion.id] ?? criterion.weight,
    rating: criterion.rate(rated),
    via: criterion.field ? via[criterion.field] : undefined,
  }));
  const total = parts.reduce((s, p) => s + p.weight, 0);
  if (total === 0) return { value: 0, coverage: 0, parts };
  const earned = parts.reduce((s, p) => s + p.weight * (p.rating?.value ?? 0), 0);
  const known = parts.reduce((s, p) => s + (p.rating ? p.weight : 0), 0);
  return { value: Math.round((earned / total) * 100), coverage: known / total, parts };
}

/** Below this share of the weight backed by known facts, a score is shown as based on limited data. */
export const MIN_COVERAGE = 0.5;

export const isLimited = (s: Score | undefined) => s !== undefined && s.coverage < MIN_COVERAGE;

/** Tooltip for a score: its value and how much of it rests on known facts. */
export function scoreTitle(label: string, s: Score | undefined): string {
  if (!s) return `${label}: no facts`;
  const known = `${Math.round(s.coverage * 100)}% of the weight known`;
  return `${label} ${s.value}/100, ${known}${isLimited(s) ? " (limited data: most facts are not published)" : ""}`;
}

/** Text colour class for a score: good from 70, warn from 40, bad below; muted with limited data. */
export function scoreTone(s: Score | undefined): string {
  if (!s || isLimited(s)) return "text-muted-foreground";
  return s.value >= 70 ? "text-good" : s.value >= 40 ? "text-warn" : "text-bad";
}
