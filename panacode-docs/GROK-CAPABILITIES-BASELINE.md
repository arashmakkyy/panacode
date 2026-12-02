# Grok capabilities baseline

The baseline is Panacode `f20b415c321032cfb60f0b006a493cacd1a9eef4` on `origin/arc-redesign` with Bun 1.4.4. The reference inputs are Grok Build `2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8`, the official marketplace `ed02ed210735cae82055cc7a98f70720159d9ca9`, and the 36 source revisions in [the verified source lock](../packages/panacode-catalog/sources.lock.json). The marketplace's extraction script matched its published components for all 36 source checkouts.

## Reproduction

Install with `bun install --frozen-lockfile`. Run each command from its named package. These tests use an isolated test profile. The ACP fixture starts a real Panacode subprocess and captures the HTTP payload at a local provider endpoint before returning a scripted model response.

| Package             | Command                                                                                                                                                                                                                                       | Evidence                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `packages/cli`      | `bun run test test/acp/skill-context.subprocess.test.ts test/acp/prompt-content.subprocess.test.ts test/acp/background-turn.subprocess.test.ts`                                                                                               | Ordinary prompt and model-facing skill listing, skill tool request and resource context, subprocess behavior |
| `packages/core`     | `bun run test test/tool-skill.test.ts test/session-skill.test.ts test/skill/instructions.test.ts test/plugin/goal.test.ts test/plugin/goal-watchdog.test.ts test/session-native-compaction.test.ts test/session-compaction-transport.test.ts` | Tool and manual skill paths, permission checks, Goal continuation and compaction                             |
| `packages/codemode` | `bun run test test/tool-paths.test.ts`                                                                                                                                                                                                        | Tool discovery and execution paths                                                                           |
| `packages/util`     | `bun run test test/product-env.test.ts`                                                                                                                                                                                                       | Panacode environment isolation                                                                               |
| `packages/cli`      | `bun run test test/panacode-isolation.test.ts test/service.test.ts`                                                                                                                                                                           | Service discovery and product isolation                                                                      |
| `packages/desktop`  | `bun run test src/main/service`                                                                                                                                                                                                               | Desktop service adoption and registration                                                                    |

Set `PANACODE_CAPABILITIES_BASELINE_CAPTURE=1` to print payload byte lengths and request timestamps from the fixed ACP skill fixture. Payload sizes and request counts are transport measurements. The fixture supplies synthetic usage and has no provider-side cache.

| Scenario                      | Session step payloads, UTF-8 bytes | Title payload, UTF-8 bytes | Total provider requests |
| ----------------------------- | ---------------------------------- | -------------------------- | ----------------------- |
| `Say hello.`                  | 26,305                             | 2,117                      | 2                       |
| `Apply the baseline fixture.` | 26,322 and 27,137                  | 2,134                      | 3                       |

Both first steps advertise the skill description. The follow-up step after the `skill` call contains the body and the reference path. The measured replay used the scripted `panaai/test-model` and completed both sessions in 1,134 ms on this Windows host. This elapsed time is an observation, and it is not a test threshold.

`PANACODE_CAPABILITIES_BASELINE_REPLAY_FILE` writes the synthetic fixture's captured request bodies for local replay. Install the engine into a directory outside the workspace with `npm install --prefix <engine-directory> --no-save --no-package-lock --ignore-scripts node-llama-cpp@3.22.4 @huggingface/jinja@0.5.13`. From `packages/cli`, use Node 24 to run `node test/panacode-capabilities-benchmark.mjs <engine-directory> <model.gguf> <replay-file>`. The script renders the exact captured messages and tools with the model's chat template, then runs a cold and warm completion with fixed settings. This measures local inference without external billing.

The model is [Qwen3-0.6B Q8_0 at `23749fef`](https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/blob/23749fefcc72300e3a2ad315e1317431b06b590a/Qwen3-0.6B-Q8_0.gguf). The verified GGUF SHA-256 is `9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031`.

| Captured request                | Input tokens | Output tokens | Warm prefix match | Cold / warm inference |
| ------------------------------- | -----------: | ------------: | ----------------: | --------------------: |
| Ordinary title                  |          455 |             2 |               455 |        4,340 / 107 ms |
| Ordinary step                   |        6,235 |            16 |             6,235 |    113,639 / 3,966 ms |
| Skill session title             |          457 |             5 |               457 |        4,617 / 217 ms |
| Skill session first step        |        6,237 |            16 |             6,237 |    114,777 / 4,136 ms |
| Skill session after tool result |        6,414 |            16 |             6,414 |    118,237 / 4,354 ms |

The engine reported zero input tokens evaluated again on each warm run. The full baseline test batches recorded 162 passes and five skips on Windows.

## Windows coexistence

From `packages/cli`, build the baseline with `OPENCODE_CHANNEL=arc-redesign` and `bun run build --single --baseline --skip-install --skip-web-ui`. Run `bun test/panacode-coexist-smoke.ts <panacode-executable> <opencode-executable>`. The smoke script starts both executables in the same temporary Git checkout and profile, checks that they listen on distinct ports, and tests both correct and crossed credentials. The compiled Panacode baseline and OpenCode 1.18.25 passed on Windows.

Native skill discovery advertises descriptions from the permitted registry. The model tool resolves the skill, asserts permission and prepares the model-facing body with a resource sample. Manual invocation resolves the skill against the session location and records the content in the activation event. Existing organization-policy tests cover denials on both paths.

## Datadog marketplace setup

With `panacode_capabilities` enabled, run `panacode capability datadog` to select the organization's site. For scripts, pass the site as a positional argument, for example `panacode capability datadog eu`. The command prepares the pinned plugin and enables it after saving the site. Use `panacode capability datadog --status` to inspect the prepared plugin's selection.

For browser sign-in, run `panacode mcp auth panacode.grok.datadog.datadog-grok`. For token authentication, set the matching site's `PANACODE_DATADOG_<SITE>_TOKEN` in the server environment before startup. For example, use `PANACODE_DATADOG_EU_TOKEN` for an EU Datadog personal or service access token. For API and application keys, set both `PANACODE_DATADOG_<SITE>_API_KEY` and `PANACODE_DATADOG_<SITE>_APPLICATION_KEY`. The site is saved in the Panacode profile and credentials are scoped to the selected site. [Datadog MCP authentication](https://docs.datadoghq.com/mcp_server/setup/#authentication)

From `packages/server`, run `bun run test ./test/panacode-datadog.e2e.ts` with `PANACODE_GROK_SOURCE_ROOT` pointing at the pinned reference checkouts. The test uses the native MCP client, a loopback CLI connection, and a Datadog response fixture with synthetic credentials.

## Session automation budget

Open `/budget` from a session. Every child shares the root session's limits and ledger. In the owner budget, choose **Edit limits** and enter calls, tokens, and USD in that order. A dash leaves that dimension open. Three dashes disable automation. A zero call limit blocks automatic model calls. The **Attempts** view shows the session, Job when available, model, status, reported usage, and capacity still held for each dispatch.

Explicit root prompts and any compaction required to finish them follow the normal session path. The budget covers child model calls, automatic titles, background compaction, child compaction, and session-scoped generation from plugins. The experimental flag is `panacode_automation_budget`.

Panacode reserves one call and uses the model's declared maximum input and request output to reserve tokens and USD. Set token or USD budget high enough for that bound. A USD limit requires catalog pricing, including the applicable rate tiers. Currency accounting uses nine decimal places. A completed response releases the unused reservation and records reported usage. If usage is missing, the attempt keeps its capacity held. Each retry needs a fresh reservation.

The managed server cancels undispatched reservations on restart. It retains the charge of interrupted dispatches and requires a new task to continue. Usage received before the interruption remains in the ledger. Completed jobs use their existing results. From `packages/cli`, run `bun test --timeout 60000 test/panacode-budget.e2e.test.ts` to exercise the local provider, native Jobs, and process recovery.

## Agent profiles and compaction

Enable `panacode_agent_profiles` to select the primary Panacode prompt, or the subagent prompt in a child session. `panacode-patch` adds patch instructions when the effective request exposes the patch tool. An agent with a configured system prompt keeps that prompt. [Pinned profile selection and templates](../packages/panacode-catalog/prompt-evidence.json)

- `panacode-orchestrator` can inspect the workspace and delegate implementation and verification to native Jobs. `general` uses standard tools and permissions. `explore` can read, list and search files. `panacode-plan` can also search the web and update the task list. The existing primary `plan` remains available.
- `panacode-browser-verification` exposes browser tools after a browser attaches to that child session. Browser responses carry page data in the tool result and retain the untrusted-content marker.
- The summary request adds a chronological developer instruction and keeps the formatting request as a user message. OpenAI Responses routes encode the instruction as a developer message. Chat Completions routes use their standard `<system-update>` wrapper at the same point in the request.
- After a textual checkpoint, the checkpoint and consumed skill references are historical user messages. The latest user input follows them. The skill reference is recovered from the stored activation and can include the pinned repository, revision and SHA-256. Output-length continuation and in-flight input delivery use the native Session runner and inbox.

From `packages/cli` run `bun test --timeout 60000 test/panacode-agent-profiles.e2e.test.ts test/panacode-compaction.e2e.test.ts`. Set `PANACODE_GROK_SOURCE_ROOT` to the directory with the pinned source checkouts to also exercise imported skill provenance. From `packages/app` run `bun run test-browser/panacode-agent-browser.e2e.ts` with Playwright Chromium installed, or set `PANACODE_E2E_CHROMIUM` to a local Chrome executable. The tests use a loopback model, a temporary profile, and a local page.

The managed-server test interrupts each of four native child Jobs and then kills the server during a separate batch. It verifies terminal recovery for interrupted work, preserved outcomes for completed work, and no duplicate model requests after restart. The compaction test holds the summary response until the new input is in the durable inbox and verifies one delivery with the prior requirements and skill origin preserved. The Chromium test checks the real page before and after a click delivered by the Panacode browser RPC.

## Goal planning and verification

Enable `panacode_goal_workflow`, set an automation budget on the owner Session, and start work with `/goal <objective>`. The planner fixes acceptance criteria before implementation. The existing judge decides whether to continue, pause, or check a completion claim. The verifier applies requirements for code changes, analysis, or research and links each accepted criterion to recorded tool results. The strategist proposes a change after five consecutive verification failures when work is still progressing. The closing summary follows successful verification. [Pinned Goal prompts and evaluator](../packages/panacode-catalog/prompt-evidence.json)

`/goal pause` stops the loop. `/goal resume` reuses the plan and previous evidence with a new execution ID. A server restart pauses active goals and keeps their plans, findings, and interrupted charges. The existing Goal view shows the result. The Attempts view in `/budget` shows usage and costs for automatic continuation and the four Goal roles alongside the judge.

From `packages/cli`, run `bun test --timeout 60000 test/panacode-goal.e2e.test.ts` to exercise the native command, Session history, evidence collection, restart, and the automation ledger. From `packages/core`, run `bun run test test/plugin/goal.test.ts test/plugin/goal-watchdog.test.ts` for the native loop and watchdog regressions.

## Project memory and session assistance

Open `/memory` in the TUI to opt a project in, choose a capture policy, run a memory operation, inspect its records, or clear the project. Memory is scoped to the Panacode profile and exact project location. The `panacode_memory` flag enables the feature. The model sees a bounded historical note in later prompts from the same project.

- Full flush captures the first settled transcript. Delta flush reads from its last saved position. Legacy automatic capture uses the compaction hook.
- Legacy dream consolidates saved notes. Automatic legacy dream requires at least five contributing sessions and a day since the previous consolidation.
- V2 capture saves observations after settled exchanges. V2 dream consolidates observations. Batch dream processes a bounded queued group. Automatic V2 consolidation becomes eligible at 20 observations or after the oldest has waited a day.
- Every memory operation uses its Session's automation budget. New positions, notes and archived inputs commit together. Clearing a project changes its consent revision and prevents pending results or pre-clear history from restoring erased notes.

The `panacode_session_assist` flag adds `/session-summary`, `/turn-summary`, `/recap`, and `/suggest-prompt` and connects `/btw` to isolated generation. On returning to an eligible idle session, the TUI requests a budgeted recap. The recap position survives restart. Suggested text and side questions leave the main conversation intact. The session assistance RPC also lets clients opt each session in to the permission and completion classifiers. The permission classifier preserves explicit rules and pending approvals. The completion classifier can admit one budgeted continuation per user exchange.

Run `bun test --timeout 60000 test/panacode-memory.e2e.test.ts test/panacode-session-assist.e2e.test.ts` from `packages/cli` and `bun test test/panacode-memory-assist.test.tsx` from `packages/tui`. [Pinned memory and session helper evidence](../packages/panacode-catalog/prompt-evidence.json)

## Deep research

Enable `panacode_research` and set an automation budget on the owner Session. Run `/research` in that Session, enter an objective, and supply source URLs or use the configured web search integration. Planner, investigator, verifier, and synthesis run as native Jobs. Each model request has a linked Job ID in `/budget`.

Each source snapshot has a digest and a read, denied, or unavailable outcome. The verifier checks candidate quotes against the snapshots. The report links verified sources, identifies conflicts, and lists unsupported claims and missing coverage. If a source is denied before verification completes, the next request excludes its document and the finding it supported. Pause, cancellation, and restart preserve the checkpoint. Resume reuses completed stages and source reads while the Session remains in the same project.

From `packages/cli`, run `bun test test/panacode-research.e2e.test.ts`. The deterministic cases use versioned loopback documents, an intentionally unavailable URL, and a managed process kill. Setting `PANACODE_RESEARCH_MODEL_URL` to a local OpenAI-compatible server also runs the public-source check with the model alias `research-local`. This check passed with llama.cpp `b12856` and Qwen2.5-1.5B-Instruct Q4_K_M against IANA’s [Example Domains reference](https://www.iana.org/help/example-domains). The CLI suite passed three cases with 40 assertions. From `packages/tui`, run `bun test --timeout 30000 test/panacode-research.test.tsx` to exercise start, pause, resume, live progress, and the report in the Session TUI.

## Internal capabilities and service connections

A fresh packaged Panacode profile selects the catalog entries by default and prepares their pinned sources in the background. Each entry becomes available as its source is verified. Initial preparation uses Git and internet access. Pending sources are retried on a later startup, and previously configured catalogs retain their selections. Model invocation follows the skill's invocation settings, the session's permissions and the plugin's account setup.

OpenCode continues to discover user and project skills, advertise their descriptions, and load their instructions on demand. Panacode suggests internal skills to the model using the current request and the files or imports it has encountered. The model can also search the internal catalog. The skill tool loads verified instructions on demand and applies the skill's invocation settings, managed policy, and session permissions. Marketplace hooks and configured MCP tools use the existing runtime adapters.

The desktop and TUI show service connection and permission controls under the service name. Datadog site selection is available from the Datadog connection before signing in. The session command palette offers **Automation usage**. The TUI exposes **Automation budget** through `/budget`. The explicit `panacode capability` command remains available for diagnostics and existing scripts.

- From `packages/cli`, run `bun test test/panacode-catalog-cli.e2e.test.ts` with `PANACODE_GROK_SOURCE_ROOT`. It verifies pinned selection, setup metadata, enable, invocation, usage, disable, rollback, and recovery through a real local CLI server.
- From `packages/tui`, run `bun test --timeout 60000 test/panacode-connections.test.tsx`. It drives the production terminal UI at narrow and wide sizes and checks service labels, isolation of internal entries, and the Datadog site selector.
- From `packages/app`, run `bun run test:e2e --project=chromium e2e/regression/command-palette.spec.ts -g 'keeps internal catalog'`. It checks that search omits the catalog and that the Datadog connection recovers after a failed site update and keeps the selected site on reopening.
- Serve a built browser renderer on `127.0.0.1`. From `packages/cli`, run `bun run ../app/test-browser/panacode-catalog-cross-surface.e2e.ts` with `PANACODE_CATALOG_FRONTEND_URL` and `PANACODE_GROK_SOURCE_ROOT`. It shares one managed Panacode server across the CLI, TUI and desktop renderer. The fixture verifies that a normal TUI prompt surfaces and loads the pinned React skill for the model. The desktop lists the user-installed skill and recovers the same session after a server restart. `PANACODE_E2E_CHROMIUM` can point at a local Chromium binary.

## Windows preview verification

Preview `0.0.0-arc-redesign-2026113001` was built from clean snapshot `279a39b9824a2a6a1e6252ed536d88d770da2f8f` with a frozen Bun lockfile. The Windows x64 baseline CLI includes the production renderer. `bun run check` passed 37 tasks. The SHA-256 of the NSIS installer is `247b14377b6fbdd4154caca7f32ff1a8dfdee0f3073a5b21e141c4bb1a594464`.

- The catalog rebuild verified 36 official plugins, 35 source revisions, 713 unique skills, six agent definitions, nine command definitions, five hook groups, and 31 MCP definitions. A separate fresh store prepared all source revisions and reopened all 713 skill bodies. [Pinned revisions and manifests](../packages/panacode-catalog/sources.lock.json) and [behavior cases](../packages/panacode-catalog/behavior-cases.json).
- The server suite activated, retrieved, and replayed all 713 skills through the generated client after restarting the service. All pinned hooks ran as child processes. Chrome DevTools and Browser Use exercised a loopback browser page, MongoDB listed a temporary loopback database, and Datadog site changes refreshed open locations and kept each site's OAuth identity separate using a local fixture.
- The packaged ACP subprocess recorded identical ordinary request bodies across Sessions. The Qwen3 tokenizer counted 41 tokens in the catalog guide and 73 tokens in the discovery tool definition. Discovery used two native steps, with ordinary title generation as the only observed background request. The dedicated skill case used the same prompt as the baseline and loaded the skill body and reference on invocation.
- Panacode and OpenCode 2.3.0 authenticated independently from the same test Git checkout and profile. Each rejected the other product's credential. The bundled sidecar and packaged Electron desktop also started while both stable ports were occupied. This host already had the preview on its default port, so the isolated profile used the native `service set port` command to select port 7781. Four native NSIS harness tests verified first installation paths, staging behavior, sandbox permissions, and process isolation.
- The packaged lifecycle smoke started preview `0.0.0-arc-redesign-27`, started the candidate against its profile, and started the previous preview again against the same profile. The second and third launches reopened the original Session and verified the OpenCode fixture was unchanged. From `packages/desktop`, run `bun ./script/panacode-version-lifecycle-smoke.ts <previous-desktop-executable> <candidate-desktop-executable>`. `PANACODE_COEXIST_PREVIEW_PORT` selects a free preview port when another preview is already running.
- The merge trial used `origin/dev` at `4eb77ba2f0234601144e624e6d02eb17ca37103e`. Both branches had independently added the Windows workflow. The trial kept the preview branch's workflow, which included the shared release steps and the packaged preview smoke tests. The resolved tree was `ebcb3f90fd09e2c8f8175ea0b88e3b980365568d` and matched the preview snapshot's tree.

The [behavior cases](../packages/panacode-catalog/behavior-cases.json) tie these tests to [source prompt anchors](../packages/panacode-catalog/prompt-evidence.json).

- `system-resolution`, `patch-guidance`, `subagent-profiles`, `prompt-assembly`, `compaction-requests`, and `continuation-reminders` use the managed [agent profiles](../packages/cli/test/panacode-agent-profiles.e2e.test.ts) and [compaction](../packages/cli/test/panacode-compaction.e2e.test.ts) tests. The provider payload and native Session and Job stores expose the profile, patch outcome, final status, surviving skill references, and exactly-once delivery.
- `browser-verification` uses the [local Chromium test](../packages/app/test-browser/panacode-agent-browser.e2e.ts) to observe the page before and after a click made through the native browser RPC.
- `goal-instructions`, `goal-plan-strategy-summary`, and `goal-evaluate-verify` use the [native Goal tests](../packages/cli/test/panacode-goal.e2e.test.ts) for plan order, revision retention, repeated verification gaps, actual code and research receipts, restart and budget exhaustion.
- `permission-classification`, `completion-classification`, `session-summaries`, and `suggestion-and-side-question` use the [session assistance tests](../packages/cli/test/panacode-session-assist.e2e.test.ts) to check transcript scope, the recap watermark, the preserved explicit permission rules, one eligible continuation, and that side answers leave the main Session intact.
- `memory-flush` and `memory-consolidation` use the [memory tests](../packages/cli/test/panacode-memory.e2e.test.ts) for six operations, separate project scope, capture positions, automatic eligibility, and cancellation or restart before a result can publish.
- `deep-research` uses the [research tests](../packages/cli/test/panacode-research.e2e.test.ts) for four distinct Jobs, traceable source quotes, conflicting and absent coverage, and checkpoint recovery. The public-source case ran separately with a local model as recorded above.
