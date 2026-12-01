import { describe, expect, it } from "vitest";
import type { ProviderConfig } from "../src/config.js";
import { HardError, parseQuantization, quantizationFromId } from "../src/model.js";
import { parseModelsDev } from "../src/sources/modelsdev.js";
import { PROVIDER_APIS } from "../src/sources/providers/index.js";
import { BUILT_AT, fixture, loadFixtureInputs } from "./helpers.js";

const ctx = (config: Partial<ProviderConfig> = {}) => ({
  config: { bifrost_provider: "x", models_dev_id: "x", ...config },
  fetchedAt: BUILT_AT,
});

describe("greenpt", () => {
  const records = PROVIDER_APIS.greenpt.parse(fixture("greenpt.json"), ctx({ currency: "EUR" }));

  it("maps token prices per 1M tokens in EUR", () => {
    expect(records.find((r) => r.model === "green-l")).toMatchObject({
      currency: "EUR",
      unit: "1M_tokens",
      mode: "chat",
      prices: { input: "0.25", output: "0.8" },
      limits: { max_input_tokens: 128000, max_output_tokens: 32000 },
    });
  });

  it("maps speech-to-text per hour", () => {
    expect(records.find((r) => r.model === "green-s")).toMatchObject({
      unit: "hour",
      mode: "audio_transcription",
      prices: { input: "0.23" },
    });
  });

  it("fails hard when the pinned currency differs", () => {
    expect(() => PROVIDER_APIS.greenpt.parse(fixture("greenpt.json"), ctx({ currency: "CHF" }))).toThrow(HardError);
  });

  it("rejects an unexpected shape", () => {
    expect(() => PROVIDER_APIS.greenpt.parse({ data: [{ id: 1 }] }, ctx())).toThrow();
  });
});

describe("decision models", () => {
  it("are billed on input only", () => {
    const greenpt = PROVIDER_APIS.greenpt.parse(fixture("greenpt.json"), ctx());
    expect(greenpt.find((r) => r.model === "metis")).toMatchObject({ mode: "chat", input_only: true });
  });
});

describe("regolo", () => {
  const records = PROVIDER_APIS.regolo.parse(fixture("regolo.json"), ctx({ currency: "EUR" }));

  it("keeps per-token prices and drops zeros", () => {
    expect(records.find((r) => r.model === "apertus-70b")).toMatchObject({
      unit: "token",
      prices: { input: "4e-7", output: "0.0000021" },
    });
    expect(records.find((r) => r.model === "brick-v1-beta")?.prices).toEqual({ input: undefined, output: undefined });
  });

  it("keeps the API's model casing", () => {
    expect(records.map((r) => r.model)).toContain("Qwen3-Embedding-8B");
  });

  it("reads the quantization, lowercased, and drops null", () => {
    expect(records.find((r) => r.model === "apertus-70b")?.info?.quantization).toBe("fp16");
    expect(records.find((r) => r.model === "brick-v1-beta")?.info?.quantization).toBeUndefined();
  });
});

describe("quantization", () => {
  it("parses known precisions from source spellings and model id suffixes", () => {
    expect(parseQuantization("NVFP4")).toBe("nvfp4");
    expect(parseQuantization("Q4_K_M")).toBeUndefined();
    expect(quantizationFromId("Qwen/Qwen3.5-122B-A10B-FP8")).toBe("fp8");
    expect(quantizationFromId("nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-BF16")).toBe("bf16");
    expect(quantizationFromId("deepseek-v3")).toBeUndefined();
    expect(quantizationFromId("glm-5.3")).toBeUndefined();
  });
});

describe("infomaniak (hand-written fixture)", () => {
  const config = { currency_ids: { "1": "CHF" as const } };

  it("maps prices and currency ids", () => {
    const records = PROVIDER_APIS.infomaniak.parse(fixture("infomaniak.handwritten.json"), ctx(config));
    expect(records.find((r) => r.model === "swiss-ai/Apertus-v1.5-70B")).toMatchObject({
      currency: "CHF",
      unit: "1M_tokens",
      prices: { input: "0.7", output: "2.5" },
    });
    expect(records.find((r) => r.model === "whisper")).toMatchObject({
      unit: "minute",
      mode: "audio_transcription",
      prices: { input: "0.006" },
    });
  });

  it("rescales prices quoted per N tokens to per 1M tokens", () => {
    const raw = fixture("infomaniak.handwritten.json") as { data: { prices: { unit: unknown }[] }[] };
    expect(raw.data[0]!.prices[0]!.unit).toEqual({ type: "tokens", amount: 10000 });
    const records = PROVIDER_APIS.infomaniak.parse(raw, ctx(config));
    expect(records[0]).toMatchObject({ unit: "1M_tokens", prices: { input: "0.7", output: "2.5" } });
  });

  it("fails hard on an unknown currency id", () => {
    expect(() => PROVIDER_APIS.infomaniak.parse(fixture("infomaniak.handwritten.json"), ctx())).toThrow(HardError);
  });

  it("fails hard when the currency differs from the pinned one", () => {
    expect(() =>
      PROVIDER_APIS.infomaniak.parse(fixture("infomaniak.handwritten.json"), ctx({ ...config, currency: "EUR" })),
    ).toThrow(HardError);
  });
});

describe("mistral (hand-written fixture)", () => {
  it("maps deprecation dates and has no prices", () => {
    const records = PROVIDER_APIS.mistral.parse(fixture("mistral.handwritten.json"), ctx());
    expect(records.find((r) => r.model === "mistral-large-2411")).toMatchObject({
      deprecation_date: "2026-11-30",
      prices: {},
      limits: { max_input_tokens: 131072 },
    });
  });
});

describe("models.dev", () => {
  it("only reads our providers, in USD per 1M tokens", async () => {
    const { providers } = await loadFixtureInputs();
    const records = parseModelsDev(fixture("models-dev.json"), providers, BUILT_AT);
    expect(new Set(records.map((r) => r.provider))).toEqual(new Set(["greenpt", "regolo", "infomaniak", "mistral"]));
    expect(records.find((r) => r.model === "green-s")).toMatchObject({ mode: "audio_transcription", prices: {} });
    expect(records.find((r) => r.model === "faster-whisper-large-v3")?.prices.input).toBeUndefined();
  });
});
