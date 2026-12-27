# clingen-mcp-server - Directory Structure

Generated on: 2026-12-27 16:00:48

```text
clingen-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   └── template.md
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── clingen-guide/
│       └── SKILL.md
├── src/
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       └── definitions/
│   │           ├── get-actionability.tool.ts
│   │           ├── get-criteria-specification.tool.ts
│   │           ├── get-dosage-sensitivity.tool.ts
│   │           ├── get-gene-validity.tool.ts
│   │           ├── get-variant-classifications.tool.ts
│   │           ├── list-reference.tool.ts
│   │           ├── lookup-genes.tool.ts
│   │           └── search-variant-classifications.tool.ts
│   ├── shared/
│   │   ├── delimited.ts
│   │   ├── query.ts
│   │   └── read-document.ts
│   ├── store/
│   │   ├── contracts.ts
│   │   ├── download-source.ts
│   │   ├── mirror-store.ts
│   │   ├── rebuild-hgnc.ts
│   │   ├── resolve-gene.ts
│   │   └── sqlite.ts
│   ├── tracks/
│   │   ├── actionability/
│   │   │   ├── actionability.ts
│   │   │   ├── assertions.ts
│   │   │   ├── curation.ts
│   │   │   └── evidence.ts
│   │   ├── dosage/
│   │   │   ├── dosage-input.ts
│   │   │   ├── dosage-record.ts
│   │   │   ├── dosage-scores.ts
│   │   │   └── dosage.ts
│   │   ├── validity/
│   │   │   └── validity.ts
│   │   ├── variants/
│   │   │   ├── classifications.ts
│   │   │   ├── criteria-registry.ts
│   │   │   ├── hgvs.ts
│   │   │   ├── live-evidence.ts
│   │   │   ├── live-request.ts
│   │   │   ├── registry-ids.ts
│   │   │   ├── sepio.ts
│   │   │   ├── variant-queries.ts
│   │   │   └── version-history.ts
│   │   ├── curation-query.ts
│   │   ├── curation-table.ts
│   │   └── panel.ts
│   ├── index.ts
│   └── refresh-worker.ts
├── tests/
│   ├── curations/
│   │   ├── actionability-filters.test.ts
│   │   ├── curations.test.ts
│   │   ├── date-bounds.test.ts
│   │   ├── selector-parity.test.ts
│   │   └── sources.ts
│   ├── store/
│   │   ├── delimited-download.test.ts
│   │   ├── gene-batch-plan.test.ts
│   │   ├── mirror-store.test.ts
│   │   ├── read-document.test.ts
│   │   ├── refresh-worker.test.ts
│   │   └── sqlite-runtime.test.ts
│   └── variants/
│       ├── criteria-specification.test.ts
│       ├── live-request.test.ts
│       ├── variant-contract.test.ts
│       └── version-history.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
