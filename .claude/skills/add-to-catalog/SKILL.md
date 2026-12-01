---
name: add-to-catalog
description: Add a provider, a hosted model or an AI lab to the eu-model-catalog, following the repo's procedure. Use when asked to add, onboard or "fold in" a provider/host, add or fix a model's price or lab mapping, or add a lab.
---

# Add to the catalog

Start from an up-to-date `main` (`git fetch && git log origin/main`), and check what already exists before adding: `grep -ri <name> providers.yaml labs overlay providers`. Use today's date for every `checked`.

## A provider

1. **`providers.yaml`**: add `<key>` with `bifrost_provider` (exact Bifrost name, case-sensitive), `models_dev_id` if the provider is on models.dev (`curl -s https://models.dev/api.json | jq '.<id>'`), the pinned invoice `currency`, and `lab` if the provider also develops its models.
2. **Prices**, in this order of preference:
   - The provider's own pricing or model-list API: a module in `src/sources/providers/<key>.ts` (zod schema, `checkCurrency`, see `greenpt.ts`), registered in `index.ts`, with a trimmed fixture in `test/fixtures/` and a test. Auth via an optional env var that is skipped with a warning when unset; document it in the README.
   - models.dev: picked up automatically from `models_dev_id`. It often lists models without prices (cost 0 = missing).
   - **`overlay/<key>.yaml`**: hand-kept prices, written as the provider publishes them (currency, unit), each with `source` and `checked`. Format in `overlay/greenpt.yaml`. Overlay wins field by field.
3. **`providers/<key>.yaml`**: privacy, jurisdiction, sustainability, operations and `privacy_setup`, per the schema in `src/facts.ts` and the style of `providers/greenpt.yaml`. See "Researching facts" below.
4. **Logo**: `curl -s https://models.dev/logos/<id>.svg -o site/public/logos/<key>.svg`. models.dev returns a generic placeholder for unknown ids: compare its hash with a nonsense id's and drop it if equal.
5. **README**: add the provider to the list in the intro (and any new env var).
6. **`test/config.test.ts`**: add the key to the expected overlay list if you added an overlay file.
7. Map every model to a lab (below).

## A model

- Hosted by an existing provider but missing or wrong: fix the provider's API module, or add an overlay entry (prices, `mode`, limits, `canonical`).
- Unmapped to a lab (`unattributed_model` / `unknown_lab_model` warnings): add it to `labs/<lab>.yaml`, or set `canonical: <lab>/<slug>` in the overlay when the host renames it.
- Lab entry: `name`, `license` and `open_weights` checked against the Hugging Face card (`curl -s https://huggingface.co/api/models/<org>/<name>`, look at the `license:` tag), `hf`, `source`, `checked`. Add `epoch` / `lmarena` only with the exact name those sources use (`curl -s https://epoch.ai/data/eci_scores.csv | grep -i <name>`); otherwise leave them out.

## A lab

`labs/<lab>.yaml`, key matching models.dev's lab id where it has one (format in the header of `labs/mistral.yaml`): `name`, ISO `country`, `website`, optional `logo`/`color`, `aliases` (other id prefixes such as Hugging Face orgs; they must differ from the key case-insensitively), and `eu_ai_act` checked against the signatory list at https://digital-strategy.ec.europa.eu/en/policies/contents-code-gpai.

## Researching facts

- Primary sources only (the provider's site, docs, terms, DPA, sustainability pages), each fact with the exact URL it was read on. Delegating this to a research subagent works well: give it the schema and `providers/greenpt.yaml` as the model.
- Never guess. Leave a fact out when no source states it, and say in `note` when a claim is the provider's own, company-wide rather than service-specific, or conflicts with another page (e.g. docs vs. terms).
- Keep `certifications` to what the provider itself holds; its data center operator's go in `host_certifications`. List every company running inference hardware in `hosting`, with `us_cloud_act: true` for US companies even in EU regions. When the DPA takes a `privacy_setup` step, point `dpa.via` at it.
- Spot-check the claims that drive scores (retention, training, regions, renewable share, PUE) yourself before committing.

## Verify

```sh
pnpm build:data   # read every warning mentioning the new provider/model/lab
pnpm test && pnpm lint && pnpm typecheck
```

Check the new entries in `dist/catalog.json` (prices, `canonical_id`, mode). Report remaining warnings to the user instead of silencing them; e.g. models.dev models marked deprecated are kept on purpose.
