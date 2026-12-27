# Developer Protocol

**Server:** @cyanheads/clingen-mcp-server
**Version:** 0.4.0
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.6.0
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

---

## Server overview

Eight read-only tools cover ClinGen gene–disease validity, dosage sensitivity, Adult and Pediatric actionability, variant classifications and released panel rules. The SQLite mirror holds 13 ClinGen and HGNC bulk feeds. Live reads cover optional actionability evidence, Allele Registry resolution (HGVS misses, rsIDs and gnomAD v4 IDs), Evidence Repository assessments and history, and Criteria Specification Registry releases. See [docs/design.md](docs/design.md) for source and response contracts and [README.md](README.md) for installation.

---

## What's Next?

When the user asks what's next or needs direction, suggest options based on the current project state. Common next steps:

1. **Re-run the `setup` skill** — ensures CLAUDE.md, skills, structure, and metadata are populated and up to date with the current codebase
2. **Run the `design-mcp-server` skill** — if the tool/resource surface hasn't been mapped yet, work through domain design
3. **Add tools/resources/prompts** — scaffold new definitions using the `add-tool`, `add-app-tool`, `add-resource`, `add-prompt` skills
4. **Add services** — scaffold domain service integrations using the `add-service` skill
5. **Add tests** — scaffold tests for existing definitions using the `add-test` skill
6. **Field-test definitions** — exercise tools/resources/prompts with real inputs using the `field-test` skill, get a report of issues and pain points
7. **Run `devcheck`** — lint, format, typecheck, and security audit
8. **Run the `security-pass` skill** — audit handlers for MCP-specific security gaps: output injection, scope blast radius, input sinks, tenant isolation
9. **Run the `polish-docs-meta` skill** — finalize README, CHANGELOG, metadata, and agent protocol for shipping
10. **Run the `maintenance` skill** — investigate changelogs, adopt upstream changes, and sync skills after `bun update --latest`

Tailor suggestions to what's actually missing or stale — don't recite the full list every time.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage. Read the shared public mirror through `readView`.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## Patterns

### Tool

`clingen_get_gene_validity` (`src/mcp-server/tools/definitions/get-gene-validity.tool.ts`) is the reference for a mirror-backed search: flat strict input, typed error contract, and a keyset-paged query inside one `readView` transaction. Excerpt:

```ts
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { metadataShape, pageWindow, sourceMeta } from '../../../shared/query.js';
import { readView } from '../../../store/mirror-store.js';
import { countCuration, paginationInput, paginationOutput } from '../../../tracks/curation-query.js';
import { validityRow } from '../../../tracks/validity/validity.js';

const name = 'clingen_get_gene_validity';

export const getGeneValidityTool = tool(name, {
  description:
    'Find published ClinGen gene–disease validity assertions by gene, disease, classification, inheritance, exact panel or classification date. Use report URLs for assertion evidence and scores.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: z.strictObject({ ...selectors, ...paginationInput }),
  output: z.object({
    items: z
      .array(validityRow)
      .describe('Matching assertions ordered by classification date and unique report ID.'),
    filters: outputFilters.describe('The normalized selectors applied to this search.'),
    ...paginationOutput, // total, limit, has_more, next_cursor, notices, coverage_complete
    ...metadataShape, // sources, attribution, disclaimer
  }),
  errors: [
    {
      reason: 'mirror_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'No validity snapshot is published.',
      recovery:
        'Call clingen_list_reference with topic sources to inspect mirror readiness. Initialize the mirror using the installation instructions if no snapshot is available.',
      thrownBy: 'service',
    },
    // invalid_filter, invalid_cursor, mirror_database ...
  ],
  handler(input) {
    // Rows, total, and source metadata all come from this one read transaction.
    return readView((view) => {
      // ... normalize selectors into predicates ...
      if (!view.ready(['validity']))
        throw serviceUnavailable('No ClinGen gene validity snapshot is published.', {
          reason: 'mirror_unavailable',
        });
      const page = pageWindow(input, {
        defaultLimit: 25,
        maxLimit: 500,
        filters,
        generation: view.generation(sources), // a refresh invalidates outstanding cursors
        tool: name,
        keyTypes: ['string', 'string'],
      });
      const { total, misses, where } = countCuration(view.db, 'validity_assertion', predicates);
      // ... keyset page query, empty-result notices ...
      return {
        items,
        filters,
        total,
        limit: page.limit,
        has_more: hasMore,
        next_cursor,
        coverage_complete: coverage,
        notices,
        ...sourceMeta(view, sources),
      };
    });
  },
  // No format(): the framework renders the result as JSON text in content[].
});
```

`clingen_get_variant_classifications` (`get-variant-classifications.tool.ts`) is the reference for per-item outcomes and cancellable live calls through `ctx.signal`. Malformed UUIDs stay in their own item results and valid IDs in the batch still resolve. Variant search distinguishes a Registry rejection of a supplied identifier from an unavailable Registry.

### Mirror reads and live calls

- Compute page rows, totals, and source metadata in one read transaction. Close the transaction before making a live request. Schema v3 rebuilds earlier mirrors from upstream. Preserve the distinction between unavailable mirror coverage and a failed live read.
- Return the same result data on both MCP output surfaces. Preserve source conflicts, original wording, and the distinction between a published negative curation, a complete miss, and unavailable data.
- `CLINGEN_MIRROR_DIR` overrides the per-user directory and must be absolute and writable. A blank value uses the default. The database owns refresh coordination and published generations.

### Server identity and lifecycle

`src/index.ts` registers each track's cohort, dispatches the mirror commands, and otherwise starts the server:

```ts
configureStore([validityCohort, ...dosageCohorts, ...actionabilityCohorts, variantsCohort]);
// mirror:init | mirror:refresh | mirror:verify run here, print a JSON report, and exit without serving MCP.

await createApp({
  name: 'clingen-mcp-server',
  title: 'clingen-mcp-server', // must match the unscoped package name — enforced by lint:packaging
  sessionMode: 'stateless',
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  tools: [lookupGenes, getGeneValidityTool, getDosageSensitivityTool, getActionability /* ... */],
  instructions: 'Start with clingen_lookup_genes for an inventory of ClinGen expert-panel curations. ...',
  setup(core) {
    shutdown = startRefreshWorker(
      fileURLToPath(import.meta.url),
      core.config.mcpTransportType,
      readView((view) => view.sources()),
    );
  },
  async teardown() {
    await shutdown?.();
    closeStore();
  },
});
```

`description` comes from `package.json`. `instructions` is session-level orientation sent on every `initialize`. The refresh worker spawns a `mirror:refresh` child for an empty mirror, on stdio startup when every source lacks a successful check within 24 hours, and every 24 hours while HTTP is running. `teardown()` stops the child and closes the SQLite handle. `sessionMode` defaults to `'stateless'` because no tool calls `ctx.requestInput`. A deployment can override it with `MCP_SESSION_MODE`.

---

## Context

Handlers receive a unified `ctx` object. Key properties for this server:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.fail` | Throws a failure typed against the tool's `errors[]` reasons (see Errors). |
| `ctx.signal` | `AbortSignal` for cancellation. Pass it to every live request, including queue waits and retries. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |

The mirror is shared, public data read through `readView`, and no tool asks the caller for more input, so `ctx.state`, `ctx.requestInput`, `ctx.inputs`, and `ctx.enrich` go unused. The framework CLAUDE.md documents the full interface.

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Recommended: typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` / `resource()` to receive `ctx.fail(reason, …)` typed against the reason union. TypeScript catches typos at compile time, `data.reason` is auto-populated for observability, linter enforces conformance against the handler body. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason')` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches the same failures the same way, as `data.retryable`, unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata, nothing at runtime reads it. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

```ts
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

errors: [
  { reason: 'mirror_unavailable', code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'A requested panel list has no active snapshot.',
    recovery: 'Inspect the sources topic and initialize or refresh the mirror.' },
],
handler({ topic }, ctx) {
  return readView((view) => {
    if (!view.ready([source]))
      throw ctx.fail('mirror_unavailable', 'The requested panel list has no active snapshot.');
    // ...
  });
}
```

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant; per-tool repetition is the intended cost of locality.

**Shared reasons from the store and tracks.** `src/store/` and `src/tracks/` have no `ctx.fail`; they throw factories carrying `data: { reason }` — `mirror_database` for SQLite failures, `invalid_filter` and `invalid_cursor` from the shared query helpers, `allele_resolution_unavailable` from the Allele Registry client and `registry_unavailable` from the Criteria Specification Registry client. Each tool that lets one propagate declares that reason, marked `thrownBy: 'service'` when its handler never throws it directly, so the caller still gets the recovery hint.

**Fallback (no contract entry fits):** throw via factories or plain `Error`.

```ts
// Error factories — explicit code
import { notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });
throw serviceUnavailable('API unavailable', { url }, { cause: err });

// Plain Error — framework auto-classifies from message patterns
throw new Error('Item not found');           // → NotFound
throw new Error('Invalid query format');     // → ValidationError

// McpError — when no factory exists for the code
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
throw new McpError(JsonRpcErrorCode.InitializationFailed, 'Connection failed', { pool: 'primary' });
```

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                              # createApp() entry point, cohort registration, mirror:* commands
  refresh-worker.ts                     # Background refresh child: cold-start build, daily under HTTP
  mcp-server/
    tools/definitions/                  # 8 tool definitions (*.tool.ts)
  tracks/
    curation-query.ts                   # Shared selector, count, and pagination helpers
    curation-table.ts                   # Named fields in ClinGen delimited reports
    panel.ts                            # Whole-panel selection and suggestions for GCEP and VCEP names
    validity/                           # Gene–disease validity parsing, materialization, queries
    dosage/                             # Dosage sensitivity: gene and region lists, web export, score vocabularies
    actionability/                      # Adult and Pediatric curations, consensus join and live evidence
    variants/                           # Classifications, SEPIO, version history, Allele and Criteria Specification Registry clients
  store/
    mirror-store.ts                     # Schema, refresh lease, publication, read views, verification
    download-source.ts                  # Fixed source URLs and bulk download validation
    sqlite.ts                           # node:sqlite / bun:sqlite adapter
    resolve-gene.ts, rebuild-hgnc.ts    # HGNC identity index and gene resolution
    contracts.ts                        # Cohort, ReadView, and source types
  shared/
    query.ts                            # Provenance metadata, FTS tokens, keyset cursors
    delimited.ts, read-document.ts      # CSV/TSV records and bounded HTTP body reads
tests/                                  # Vitest suites for the store, curation tracks, and variant tools
```

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `get-gene-validity.tool.ts` |
| Tool/resource/prompt names | snake_case | `clingen_get_gene_validity` |
| Directories | kebab-case | `src/tracks/actionability/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Look up HGNC symbols or IDs across ClinGen validity, dosage sensitivity, actionability and variant classifications.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill. Absent by default; usually none is needed |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

The [ClinGen guide](skills/clingen-guide/SKILL.md) ships in the plugins, npm package, MCPB bundle and Docker image. `createApp({ skills: 'skills' })` also serves it over MCP. `lint:packaging` validates the tree.

**Agent skill directory:** Copy `framework-skills/` into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Scripts use Bun's native TypeScript execution — `bun run <cmd>` is the standard invocation. `npm run <cmd>` also works (npm delegates to bun).

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree, one `@opentelemetry/api` version for the framework and the OTel SDK (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `node dist/index.js mirror:init` | Populate or update the mirror |
| `node dist/index.js mirror:refresh` | Check feeds and update the mirror |
| `node dist/index.js mirror:verify` | Verify SQLite integrity and source coverage |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |
| `bun run release:github` | Create GitHub Release from an annotated tag — enforces `v<VERSION>: <subject>` title, attaches `.mcpb` bundle |
| `bun run publish-mcp` | Publish the registry manifest during an authorized release |

**CI is one file.** `.github/workflows/codeql.yml` (scaffolded) is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces `dist/clingen-mcp-server.mcpb` for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship — source, tests, docs, caches, logs, agent docs, plugin manifests, gitignored local files — needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. Root `skills/` ships on purpose. The pack step is followed by `scripts/clean-mcpb.ts`, which prunes dev dependencies (`mcpb clean`) and strips five classes of `node_modules/**` content that root-anchored `.mcpbignore` patterns cannot reach: dependency-shipped agent docs — `framework-skills/`, `skills/`, `.claude/`, `.agents/`, `AGENTS.md`, and `CLAUDE.md` at a package's root, and `SKILL.md` anywhere (a `skills/` deeper in a package is runtime code and stays); platform-specific native bindings, which would otherwise lock the bundle to the platform it was packed on; node-gyp build output beside a `binding.gyp` (`config.gypi`, Makefiles, `obj.target/`, `.deps/`, object files and debug symbols), which records the packing machine's paths — compiled `*.node` addons stay; and build-only package files — the framework's `changelog/`, `scripts/`, `templates/`, and config bases (`biome.json`, `vitest.config.base.mjs`, `config/tsconfig.base.json`), and `better-sqlite3`'s `deps/` and `src/` C sources; and dependency test suites — a `test/`, `tests/`, or `__tests__/` directory at a package’s root, and `*.test.*` and `*.spec.*` scripts anywhere. The mirror uses the runtime's built-in SQLite (`node:sqlite` or `bun:sqlite`), so the bundle carries no native addon of its own. MCPB is stdio-only — HTTP and Docker deployments are unaffected.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`. A user-supplied variable also goes into the plugin manifests — `.claude-plugin/plugin.json` `userConfig` + `env`, `.codex-plugin/mcp.json` `env_vars` (see Checklist), as `CLINGEN_MIRROR_DIR` does.

**README install badges** (Claude Desktop `.mcpb`, Codex, GitHub Copilot) and the `encodeURIComponent` config-generation command are ship-time concerns — run the `polish-docs-meta` skill, which carries the badge format, layout, and generation snippets in `framework-skills/polish-docs-meta/references/readme.md`.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.1.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `bun run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `bun run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 0.1.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Use it for adoption instructions that don't fit the human-facing sections: new files to create, fields to populate, one-time migration steps. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

Releases use `git-wrapup`'s "Release PR mode", mode `straight-through`. Run `git-wrapup` and `release-and-publish` in sequence from the same authorized release run. Fast-forward `main` locally from the release branch with `git merge --ff-only`.

Verify with `bun run devcheck`, `bun run rebuild`, and `bun run test` before publishing `@cyanheads/clingen-mcp-server` to npm, the MCP Registry entry, the GHCR image, and the GitHub Release with its `.mcpb` bundle.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — relative path to the file that defines the symbol, with the .js extension
import { readView } from '../../../store/mirror-store.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). When regex/length constraints matter, use `z.union([z.literal(''), z.string().regex(...).describe(...)])` — literal variants are exempt from `describe-on-fields`.
- [ ] JSDoc file header on every file stating its path and purpose (`/** src/store/sqlite.ts — runtime-selected SQLite handle with portable bindings. */`)
- [ ] `ctx.log` for logging, `ctx.state` for storage
- [ ] Handlers throw on failure — error factories or plain `Error`, no try/catch
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] If wrapping external API: raw/domain/output schemas reviewed against real upstream sparsity/nullability before finalizing required vs optional fields
- [ ] If wrapping external API: normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] If wrapping external API: tests include at least one sparse payload case with omitted upstream fields
- [ ] Registered in `createApp()` arrays (directly or via barrel exports)
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = the unscoped repo name (lowercase `a-z`, `0-9`, `-`, `.` only); `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by the unscoped name, `npx -y <full package name>`, and the same fixed `env` as `.codex-plugin/mcp.json`. Neither file carries a user-supplied variable (no `""`, no `${…}` besides `${PLUGIN_ROOT}`/`${PLUGIN_DATA}`): keys reach Codex through `.codex-plugin/mcp.json` `env_vars`, which works only while `.codex-plugin/plugin.json` keeps `"mcpServers": "./.codex-plugin/mcp.json"`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable (API key, contact email, instance URL) is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirror the `user_config` block in `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] If the server publishes a skill in root `skills/`: `lint:packaging` passes, and `field-test` verified every gate and identifier claim in it against live tool behavior
- [ ] `bun run devcheck` passes
