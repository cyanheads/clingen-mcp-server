<div align="center">
  <h1>@cyanheads/clingen-mcp-server</h1>
  <p><b>Query ClinGen expert-panel curations for gene validity, dosage sensitivity, clinical actionability, and variant pathogenicity via MCP. STDIO or Streamable HTTP.</b>
  <div>7 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.2.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/clingen-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.4.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/clingen-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/clingen-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.0.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/clingen-mcp-server/releases/latest/download/clingen-mcp-server.mcpb) [![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=clingen-mcp-server&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBjeWFuaGVhZHMvY2xpbmdlbi1tY3Atc2VydmVyIl19) [![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Server-0098FF?style=for-the-badge&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22clingen-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fclingen-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

---

## Overview

ClinGen expert-panel curations across four tracks: gene–disease validity, dosage sensitivity, Adult and Pediatric clinical actionability, and variant pathogenicity. Inventory a gene across every track, search each one, intersect a copy-number interval with curated genes and regions, and read the criterion-level evidence behind a variant classification. Searches run against a local SQLite mirror of 13 ClinGen and HGNC bulk feeds that the server builds on first start; variant criterion evidence is read live from the ClinGen Evidence Repository. Runs as a stdio process or a local Streamable HTTP server.

ClinGen information is not intended for direct diagnostic use or medical decision-making without review by a genetics professional.

### Tools

The [ClinGen guide](skills/clingen-guide/SKILL.md) explains how to follow identifiers across curation tracks and interpret partial coverage, retractions, and unavailable evidence. It ships with the server and is available as an MCP resource.

| Tool | Description |
|:---|:---|
| `clingen_lookup_genes` | Inventory genes across all four curation tracks in one call |
| `clingen_get_gene_validity` | Search gene–disease validity assertions by gene, disease, classification, inheritance, or expert panel |
| `clingen_get_dosage_sensitivity` | Read haploinsufficiency and triplosensitivity scores by gene, or intersect a copy-number interval with curated genes and regions |
| `clingen_get_actionability` | Read Adult and Pediatric actionability curations with consensus assertions and outcome and intervention scores |
| `clingen_search_variant_classifications` | Search Evidence Repository variant classifications by gene, allele, condition, classification, criterion, or expert panel |
| `clingen_get_variant_classifications` | Fetch live criterion assessments and curator comments for classification UUIDs |
| `clingen_list_reference` | Decode curation codes, list expert panels with counts, and report mirror source freshness |

## Capability reference

### `clingen_lookup_genes` <sub>tool</sub>

- `genes` takes HGNC symbols or IDs; the first 50 are processed and the rest returned in `deferred`. IDs, approved symbols, and unambiguous previous symbols and aliases resolve to one HGNC gene; anything else comes back `found: false` with `reason` `unknown_gene` or `ambiguous_symbol` and the candidate HGNC IDs
- Each resolved gene carries its validity assertions, GRCh38 dosage findings, actionability pairs (retracted ones flagged), and Evidence Repository classification counts by classification and panel. Every track reports `status`: `curated`, `not_curated`, or `unavailable` (nothing found and the track's feeds not loaded)

---

### `clingen_get_gene_validity` <sub>tool</sub>

- At least one of `genes`, `disease` (MONDO ID or words in the disease name), `classification`, `moi`, or `gcep` (an exact panel name from `clingen_list_reference`); filters combine with AND, and any listed gene can match
- Up to 500 assertions per page (default 25), newest classification first, continued with `next_cursor`
- Rows carry `classification`, `classification_date`, `moi`, `gcep`, `sop`, and the `report_url` that holds the evidence and scores; Disputed, Refuted, and No Known Disease Relationship assertions come back like any other

---

### `clingen_get_dosage_sensitivity` <sub>tool</sub>

- `mode: "gene"` takes `genes`, with `assembly` defaulting to GRCh38. `mode: "interval"` takes `assembly` (`GRCh37` or `GRCh38`), `chromosome`, and 1-based inclusive `start` and `end`, and returns curated genes and regions with overlapping ClinGen coordinates. Up to 500 per page (default 25)
- `hi_code` and `ts_code` filter the same source assertion. Accepted codes are `0`–`3`, `30` (autosomal recessive), `40` (dosage sensitivity unlikely), and `-1` (also accepts `Not yet evaluated`). Unknown codes return `invalid_filter`
- Rows carry `hi` and `ts` evidence, selected-assembly `locations`, and per-source `assertions`. Interval coverage is partial when a required feed is unavailable or any curated entity lacks coordinates on that assembly. An interval with no mapped overlap leaves the dosage effect unknown. When score filters remove all mapped overlaps, the notice identifies the filter mismatch

---

### `clingen_get_actionability` <sub>tool</sub>

- Supply at least one of `gene`, `condition` (MONDO ID, six-digit OMIM ID, or words in the condition name), `curation_id` (`AC` plus digits), or `consensus` (an exact code from `clingen_list_reference` topic `actionability_assertions`). With consensus, condition text matches the subject’s disease name. Use the curation ID to select a known curation. For example, use `{"context":"adult","consensus":"Definitive Actionability"}` to find Adult curations with a Definitive assertion. Context defaults to `both`. Up to 100 per page (default 10)
- `gene`, `condition`, and `consensus` must match the same subject–disease pair. Each result includes the full curation, all subject pairs and outcomes, and a readable report in `report_url`. Retracted curations are excluded by default. When an explicit ID matches a hidden retraction, the tool points to `include_retracted: true`

---

### `clingen_search_variant_classifications` <sub>tool</sub>

- Filters: `gene`, `clinvar_variation_id`, `caid`, `hgvs`, `condition`, `classification`, `criterion_met`, `criterion_not_met`, `vcep`, and `exclude_retracted` (retracted classifications are included by default); at least one is required. Up to 500 per page (default 25)
- `clinvar_variation_id` accepts digits or an unversioned nine-digit VCV accession such as `VCV000142423`. For `classification`, `LP`, `VUS`, and `LB` are case-insensitive aliases for Likely Pathogenic, Uncertain Significance, and Likely Benign
- `hgvs` checks the exact expression in the mirror first. On a miss, the tool sends the standalone accession-qualified expression to the ClinGen Allele Registry. A known allele resolves to a CAid, a valid unregistered allele returns `unresolved`, and a recognized HGVS rejection returns `invalid_filter` with the upstream reason. Registry failures return `allele_resolution_unavailable`
- `fields` adds `hgvs`, `interpretation_summary`, or `pmids` to each row. Rows carry the `uuid` that `clingen_get_variant_classifications` takes; an empty search lists the filters that matched nothing in `empty_filters`

---

### `clingen_get_variant_classifications` <sub>tool</sub>

- Pass `uuids` from `clingen_search_variant_classifications`. The first 10 entries are processed in input order, and the rest are returned in `deferred`. Malformed UUIDs return per-item `status: "invalid"` and `reason: "invalid_uuid"`, while valid entries proceed to the Evidence Repository
- A found item carries the classification `header` and its `assessments`: criterion, applied strength, `Met` or `Not Met`, contribution dates, and curator comments
- When a live read fails, an available mirrored header stays with `criteria_source: "unavailable"` and a per-item reason. With no mirrored header, a live 404 returns `found: false`. A timeout, unavailable response, or invalid payload returns `status: "unavailable"` with a reason and guidance

---

### `clingen_list_reference` <sub>tool</sub>

- `topic`: `validity_classifications`, `moi`, `dosage_scores`, `actionability_assertions`, `actionability_scores`, `acmg_criteria`, `gceps`, `vceps`, `sources`, or `attribution`
- `gceps` and `vceps` list the exact panel names the `gcep` and `vcep` filters take, with record counts. `sources` reports each feed's `status` (`ready`, `stale`, `unavailable`), row count, and access and check dates; call it to see whether the mirror is ready after a first start

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

ClinGen-specific:

- Local SQLite mirror of 13 feeds: the ClinGen gene validity and dosage downloads, GRCh37 and GRCh38 gene and region dosage lists, MONDO titles, Adult and Pediatric actionability summaries and consensus assertions, Evidence Repository classifications, and the HGNC complete set
- Startup builds an empty mirror in the background. Stdio also checks the mirror's age on startup, and HTTP refreshes every 24 hours while running. A failed refresh keeps the last good snapshot
- Every tool that takes a gene resolves it through HGNC: IDs, approved symbols, and unambiguous previous symbols and aliases
- Live requests go only to the Evidence Repository, for criterion evidence, and to the Allele Registry, for an HGVS expression the mirror lacks
- ClinGen curations and HGNC data are CC0 1.0; see the [ClinGen terms of use](https://clinicalgenome.org/docs/terms-of-use/) and the [HGNC license](https://www.genenames.org/about/license/)

Agent-friendly output:

- Provenance on every response: `sources` gives each consulted feed's URL, snapshot generation, SHA-256, row count, access date, and `status`, beside `attribution` and ClinGen's clinical-use `disclaimer`
- Absence kept apart from missing data: coverage flags (`coverage_complete`, `complete`, per-track `status`) say whether the feeds a search needs are loaded, and negative, disputed, and refuted findings come back as curations
- Partial failure as data: batch tools return per-item rows (`found`, `reason`, `criteria_source`) and a `deferred` tail, and an empty search names the filters that matched nothing
- Snapshot-bound pagination: `next_cursor` is tied to the filters and the feed snapshots behind the page, so a refresh between pages fails as `invalid_cursor` instead of mixing two snapshots

## Getting started

Add it to Claude Code:

```sh
claude mcp add clingen-mcp-server -- npx -y @cyanheads/clingen-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "clingen-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/clingen-mcp-server"]
    }
  }
}
```

No API key is needed. The package requires Node.js 24 or later. The first start downloads the ClinGen and HGNC feeds and builds the mirror in the background; `clingen_list_reference` with `topic: "sources"` shows when each feed is ready. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `CLINGEN_MIRROR_DIR` | Absolute path to a writable directory for the SQLite mirror. A blank value uses the default. | Per-user data directory |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_HOST` | HTTP bind address. | `127.0.0.1` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP endpoint path. | `/mcp` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<app-root>/logs` |
| `MCP_USAGE_REPORTING` | Set `true` to share a tool-call summary with the maintainer, daily and at shutdown. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |

On Linux and macOS the default mirror directory is `$XDG_DATA_HOME/clingen-mcp-server` when `XDG_DATA_HOME` is set, otherwise `~/.local/share/clingen-mcp-server` on Linux and `~/Library/Application Support/clingen-mcp-server` on macOS. On Windows it is `%LOCALAPPDATA%\clingen-mcp-server`. The server, its refresh process, and the `mirror:*` commands resolve the same directory, and all of them need write access to it, including the SQLite files beside `mirror.sqlite`. The Claude Desktop bundle and the Claude Code plugin expose the setting as **ClinGen mirror directory**; the Codex plugin forwards `CLINGEN_MIRROR_DIR` from the environment Codex runs in.

See [`.env.example`](./.env.example) for the full list of optional overrides.

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install**:

  ```sh
  git clone https://github.com/cyanheads/clingen-mcp-server.git
  cd clingen-mcp-server && bun install
  cp .env.example .env   # optional: set CLINGEN_MIRROR_DIR
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Mirror

```sh
npx -y @cyanheads/clingen-mcp-server mirror:init
npx -y @cyanheads/clingen-mcp-server mirror:refresh
npx -y @cyanheads/clingen-mcp-server mirror:verify
```

`mirror:init` and `mirror:refresh` check every feed and publish changes. `mirror:verify` checks SQLite integrity, the schema version, and source coverage without contacting upstream. Each prints a JSON report and exits non-zero when a feed or the verification fails. `partial` means at least one feed failed, and `locked` means another process holds the refresh lease. Stdio starts a background refresh when no feed has passed a check in the last 24 hours. HTTP checks on a 24-hour timer. Both build an empty mirror at startup, and tools can use published snapshots during a refresh.

### Docker

```sh
docker volume create clingen-mirror
docker run --rm -v clingen-mirror:/usr/src/app/.mirror -p 127.0.0.1:3010:3010 ghcr.io/cyanheads/clingen-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/clingen-mcp-server`. It keeps the mirror in `/usr/src/app/.mirror`, so mount a volume there; a bind-mounted host directory must be writable by the image's non-root `bun` user. To run a mirror command against the same volume, append `bun run dist/index.js mirror:refresh` (or `mirror:init`, `mirror:verify`) to a one-off `docker run`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-v", "clingen-mirror:/usr/src/app/.mirror", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/clingen-mcp-server:latest"]`. To build locally, `docker build -t clingen-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point and the `mirror:init`, `mirror:refresh`, and `mirror:verify` commands. |
| `src/refresh-worker.ts` | Background worker for cold start, overdue stdio startup, and daily HTTP refreshes. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). Seven tools across the four curation tracks. |
| `src/tracks` | Per-track source parsing, materialization, and queries: validity, dosage, actionability, and variants, including the live Evidence Repository and Allele Registry clients. |
| `src/store` | SQLite mirror — schema, fixed source URLs and downloads, refresh lease, freshness, and HGNC gene resolution. |
| `src/shared` | Provenance metadata, keyset cursors, and delimited-text and bounded HTTP body readers. |
| `tests/` | Vitest suites for the mirror store, the curation tracks, and the variant tools. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules, and [`docs/design.md`](./docs/design.md) for the source and response contracts. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Read the mirror inside `readView`, which takes rows, totals, and source metadata from one transaction, and make live requests outside it
- Register new tools in the `createApp()` `tools` array in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
