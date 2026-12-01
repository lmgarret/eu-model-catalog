import type { Quantization } from "./types.js";

/** Bits per weight. Kept here so the site doesn't bundle the build's zod schemas. */
const BITS: Record<Quantization, number> = { fp32: 32, bf16: 16, fp16: 16, fp8: 8, int8: 8, nvfp4: 4, mxfp4: 4, int4: 4 };

export const quantLabel = (q: Quantization): string => q.toUpperCase();

/** One line per format, for tooltips. */
export const QUANT_INFO: Record<Quantization, string> = {
  fp32: "32-bit floats: full precision.",
  bf16: "16-bit brain floats: the usual full precision for LLMs.",
  fp16: "16-bit floats: full precision.",
  fp8: "8-bit floats: half the memory of BF16, usually a negligible quality loss.",
  int8: "8-bit integers: half the memory of BF16, usually a small quality loss.",
  nvfp4: "NVIDIA's 4-bit floats with fine-grained scales: a quarter of BF16's memory; some quality loss, larger on long or hard tasks.",
  mxfp4: "Open 4-bit floats with block scales: a quarter of BF16's memory; some quality loss, larger on long or hard tasks.",
  int4: "4-bit integers: a quarter of BF16's memory; some quality loss, larger on long or hard tasks.",
};

/**
 * Whether a host serves fewer bits than the lab released. Releases above 16 bits count as 16:
 * serving an FP32 release at BF16 is standard and loses nothing that matters.
 */
export function belowRelease(served: Quantization | undefined, release: Quantization | undefined): boolean {
  return served !== undefined && release !== undefined && BITS[served] < Math.min(BITS[release], 16);
}

/** Tooltip for a host's precision badge. */
export function quantTitle(served: Quantization, release: Quantization | undefined): string {
  const below = belowRelease(served, release);
  return below
    ? `Served at ${quantLabel(served)}, below its ${quantLabel(release!)} release. Benchmarks were measured on the release weights. ${QUANT_INFO[served]}`
    : `Served at ${quantLabel(served)}. ${QUANT_INFO[served]}`;
}
