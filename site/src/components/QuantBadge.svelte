<script lang="ts">
  import { Badge } from "$lib/components/ui/badge/index.js";
  import type { Offer } from "$lib/models.js";
  import { quantLabel, quantTitle } from "$lib/quantization.js";
  import type { Quantization } from "$lib/types.js";

  /** A host's weight precision; amber when below the lab's release. Nothing when the host doesn't say. */
  let { offer, release }: { offer: Offer; release?: Quantization } = $props();
</script>

{#if offer.quantization}
  <Badge variant="outline" class={offer.belowRelease ? "text-warn" : "text-muted-foreground"} title={quantTitle(offer.quantization, release)}>
    {quantLabel(offer.quantization)}
  </Badge>
{/if}
