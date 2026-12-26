---
name: clingen-guide
description: Use clingen_* tools to trace ClinGen gene–disease, dosage, actionability, and variant evidence when a task crosses curation tracks, depends on identifier resolution, or requires interpreting a missing or partial result.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.4"
---

## Scope

Use these keyless tools for published ClinGen expert-panel curations in constitutional and hereditary disease. For a comprehensive record of ClinVar submissions or a somatic cancer interpretation, use a source that covers those records.

## Identifiers

- Use the approved symbol or HGNC ID from `clingen_lookup_genes` as the gene anchor. If a symbol resolves ambiguously, identify the intended gene among the returned HGNC candidates before searching.
- Carry the exact MONDO ID from a validity assertion or another curation forward when following the same disease across tracks. Validity, dosage, and variant rows leave `mondo_id` null when the source lists none or a value that is not a valid MONDO ID; check the tool's notices for the published value. An Actionability record can also identify a disease by its OMIM ID. Keep an Actionability curation ID from the gene inventory or Actionability results with its Adult or Pediatric context.
- For the variant detail call, use the classification UUID returned by variant search. A CAid identifies an allele, and a ClinVar Variation ID identifies a ClinVar variation. Multiple published classifications can share an allele.

## Gates

- Before reporting absence, check the effective filters, coverage, and notices. A resolved gene with a `not_curated` track has a miss in the available snapshot. An `unavailable` track leaves the question open. A positive hit can coexist with partial coverage. Check the sources reference for freshness and qualify stale results by snapshot date. Disputed or refuted validity assertions and dosage code 40 are published findings.
- Continue with the returned cursor under the same search. If it becomes invalid after a refresh, restart and use the new result sequence. Process any returned `deferred` inputs separately before treating a batch as complete.

## Workflows

### Gene–disease validity

When a gene has several assertions for one disease, compare their classification dates before calling one current. Use `clingen_get_gene_validity` to narrow by exact disease and mode of inheritance. Read each relevant assertion report for scores and supporting evidence, preserving separate panel findings. If starting from a disease name, search with distinctive words and switch to the returned MONDO ID once the intended condition is identified. Name searches match literal tokens and do not expand synonyms.

### Copy-number overlap

Run an interval search for a CNV even if the gene inventory already shows dosage findings. Inspect both gene and region results. Check the unfiltered overlap before concluding that no curation overlaps a score-filtered CNV. A combined HI and TS filter requires both codes on the same source assertion. An uncovered coordinate or partial source coverage limits an absence claim. A mapped overlap alone leaves the CNV's dosage effect unresolved. Attribute a containing region’s scores to its ISCA curation. For interval searches, check overlap separately for each reported location and use the assembly-wide unmapped list to identify high-scoring curations the interval search could not test.

### Actionability

When the inventory identifies a curation, retrieve it in its own working-group context. If an inventory hit is retracted, explicitly include retracted curations to retrieve it. A filtered result returns the whole curation, so identify which subject–disease pair matched before attributing a consensus assertion. Gene, condition, and consensus filters must agree on the same eligible pair. When filtering by consensus and condition text, search the pair’s disease name. Use the curation ID to select a known curation. An unmatched consensus TSV row may appear in the returned subjects as `tsv_only`, but it cannot satisfy the filters or establish membership in the working-group summary. Distinguish an unavailable or ambiguous consensus from a published pending assertion. Follow scoring-group membership when attributing outcomes and intervention scores.

### Variant evidence

When starting from HGVS, preserve the accession, version, and expression spelling. Use the reported resolution to distinguish an exact mirror match, an Allele Registry match, and an unregistered allele. For a protein-allele resolution, inspect the linked nucleotide variant on each classification before attributing its evidence to the protein change. If the Registry supplies no usable link, continue with a known nucleotide HGVS, CAid or ClinVar Variation ID. A Registry failure leaves resolution unavailable. If you have a CAid or ClinVar Variation ID, search by that identifier. Confirm the selected classification's condition, panel, and retraction status before quoting it. Excluding retractions keeps records whose status is unknown.

To say whether a classification has changed, read the detail result's previous classification. It covers the last version before the current major version, and it can equal the current classification, because a major version also marks a disease-term or guideline change. If it is equal and `versions` lists an even older major version, open the history link before saying that the classification never changed. A status of `none` supports saying that no earlier major version is listed. A status of `unknown` leaves the question open, so follow the history link or retry. If the version's classification differs from the header's, the Repository has revised the record since the snapshot.

Use the detail result's evidence status before interpreting criteria. A mirror header can be available when the live evidence is unavailable, even after a live 404. Only a live result with an empty assessment array supports saying that no criterion assessments were returned. To find all observed strengths of a criterion, start with a bare code and `any_strength: true`. Use the `criterion_codes` topic for exact spellings and direction-specific counts. When interpreting a criterion strength suffix, follow that classification's guideline link for the panel-specific rule.
