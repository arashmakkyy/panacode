# Panacode capability catalog build

From this package, run `bun run build:catalog <source-root> <output-json>`. The build requires Git, Bun 1.4.4 and Python 3.9 or later. The source directory has `grok-build`, `plugin-marketplace` and `grok-plugin-sources/<marketplace-name>` checkouts. Pass `--fetch` after the output filename to populate missing checkouts at the revisions in `sources.lock.json`, including the two direct submodules in scope.

The compiler checks the checkout revisions and the full official marketplace index. Skill entries are keyed by repository and path. Each entry records its commit, Git object, byte size, SHA-256, resource directory and marketplace membership. Skill and plugin contents stay in their pinned sources. `prompt-evidence.json` indexes source locations. `behavior-cases.json` maps each core prompt anchor to an acceptance scenario for a later test stage.

Run `bun run test:catalog` with `PANACODE_GROK_SOURCE_ROOT` set to the source directory. The test builds twice and checks the full corpus, the official and runtime boundaries, and all prompt evidence anchors.

Generate the packaged inventory with `bun run build:catalog <source-root> runtime-catalog.json --runtime`. It carries metadata for the full corpus, and the catalog test compares it to the pinned sources. Source acquisition happens when the store prepares a version.

## Preparing source assets

`createStore` takes the product-owned storage directory. `prepare` stages a single pinned Git source and verifies the requested skill bodies against the catalog digests. `prepareCatalog` does the same for every source in a catalog and places the two pinned direct submodules at their paths in their parent checkouts. Source links are materialized inside the staged checkout and the prepared directory is published with an atomic rename. The store retains snapshots by revision, so reads can reopen an earlier skill after switching the active catalog.

`license-evidence.json` records the notice files and manifest declarations observed at each pinned plugin root. The store obtains content from pinned upstream checkouts. The checked Figma source has no declaration in the examined manifest fields or notice at the checked roots.

Run `bun run test:store` for concurrent preparation, cancellation, digest failures and rollback. Run `bun run test:store:corpus` with `PANACODE_GROK_SOURCE_ROOT` set to the source directory to populate a fresh local store from all 35 source revisions, then verify all 713 skill bodies from the store.

## Runtime verification

The experimental Panacode API and the Session activation paths use the active inventory. Each published inventory is stored by its SHA-256. Rolling back switches the inventory used by lookup while older pinned checkouts remain available for Session replay.

Run `bun test ./test/panacode-capability-corpus.e2e.ts` from `packages/server` with `PANACODE_GROK_SOURCE_ROOT` set. The test retrieves all 713 skills using the generated client, compares every source digest, restarts the server after an inventory switch, and compares replay digests. Set `PANACODE_GROK_SKILL_REPORT` to a writable file path to export the machine-readable results.

Run `bun test test/panacode-capability.test.ts` from `packages/server` with `PANACODE_GROK_LIVE_PREPARE=1` to verify direct HTTPS preparation, catalog updates, permission changes, and paged reads against Axiom. Run `bun run test ./test/imported-skill-tool.e2e.ts` from `packages/core` with the source root set to exercise the model tools with pinned Clerk sources.

## Discovery verification

Run `bun run test test/capability-search.test.ts` from `packages/core`. The cases cover every pinned ID, one query derived from each published description, seven independent Persian and English queries, and an ambiguous name. Set `PANACODE_GROK_SEARCH_REPORT` to export ranks and misses.

The ACP test in `packages/cli/test/acp/skill-context.subprocess.test.ts` records two identical ordinary provider payloads with discovery enabled. It also records the model step that calls discovery and the step that continues with the tool result. Local Qwen replay measured 6,231 input tokens for the control and 6,210 for discovery. The warm replay matched all 6,210 prompt tokens.

## Marketplace transport verification

Run `bun run test ./test/marketplace-manifests.e2e.ts` from `packages/core` with the source root set. Set `PANACODE_GROK_MANIFEST_REPORT` to export the 31 MCP definitions, six agent documents, nine command documents, and eight hook commands across five groups. The report records source revisions and content digests. Vercel explicitly declares four commands. Its `_conventions.md` documents command authoring.

Set `PANACODE_GROK_LIVE_MCP=1` with `PANACODE_GROK_LIVE_PREPARE=1` in the server test to exercise the native Axiom transport and its signed-out authentication state. Set `PANACODE_GROK_LIVE_COMMANDS=1` to verify native Vercel registration and permission enforcement. Authenticated vendor operations and hook execution are separate acceptance checks for the marketplace stage.

From `packages/core`, run `bun test ./test/marketplace-hooks.e2e.ts` with the source root and `node`, Bash, and `jq` on the executable path. On Windows, the hook runner selects Git Bash. The test runs the pinned hook files, checks their output in the native Session, and verifies that a Railway hook result preserves the effective shell authorization.

`bun test ./test/marketplace-stdio.e2e.ts` exercises Chrome DevTools, Browser Use, and MongoDB through Panacode's native MCP transport. Set `PANACODE_GROK_TEST_CDP_URL` to an isolated headless Chromium listener on `127.0.0.1`. The case uses a loopback page. `PANACODE_GROK_TEST_NPM_CACHE` can point at a warmed npm cache, and `PANACODE_GROK_MONGOD` can point at `mongod` to exercise a temporary database. Browser Use launches through `uvx`.
