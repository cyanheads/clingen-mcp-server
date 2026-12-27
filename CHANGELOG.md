# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-12-27

Look up the released panel rules behind a ClinGen classification and read the evidence for an actionability report.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-12-25 · ⚠️ Breaking

Retypes gene-validity mondo_id to nullable so non-MONDO disease IDs load cleanly, bumps the mirror schema to v2 with automatic reset, and parses ClinGen TSV feeds without quoting

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-12-23

Variant detail reports Evidence Repository version history, summary entries carry their published dates, and a non-MONDO disease ID no longer stops gene dosage updates

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-12-03 · ⚠️ Breaking

Search dated ClinGen curations and follow protein HGVS to linked nucleotide classifications

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-12-02

Dosage overlap, criterion strengths and gene selectors

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-12-02 · ⚠️ Breaking

Clarify ClinGen curation coverage and report the strength actually applied to variant evidence.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-12-01 · ⚠️ Breaking

Query ClinGen expert-panel curations for gene validity, dosage sensitivity, actionability, and variant pathogenicity.
