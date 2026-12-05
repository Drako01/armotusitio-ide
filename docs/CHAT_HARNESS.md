# Lola: living reference

Readers: maintainers of `extensions/armotusitio-ide`. This is the single current description of Lola, the native assistant, named Chat Harness and then Alice until December 2026. When behavior changes, update this file in the same change. The documents listed under [Archive](#archive) are historical: they record past programs and are not kept current.

## Architecture

`extension.ts` only wires the real modules: it imports `vscode` and passes it, with the feature modules, to `createExtension` in `src/extension-host.ts`. Feature modules receive `vscode` and their collaborators as parameters, so tests pass fakes instead of replacing the module loader.

The native Harness has one composition root, `src/native-integration.ts`, which builds the services listed by `HarnessServices` in `src/native-harness-services.ts`. Each factory takes only the services it needs (`Pick<HarnessServices, ...>`):

| Module | Responsibility |
|---|---|
| `native-settings.ts` | Typed `atsHarness.*` settings; an invalid value fails with its own `HARNESS_*` code |
| `native-execution-registry.ts` | Running engines, agents and workflows; provider capacity |
| `native-tool-server-factory.ts` | The `ats-runner` tool server of each run and its `RunnerConfig` |
| `native-guarded-launcher.ts` | Guarded agent launches (trust, fence, spend metrics) |
| `native-chat-runtime.ts` | The chat runtime: context, conversation, implementation and verification |
| `native-harness-commands.ts` | Command palette and Harness view commands |

Shared infrastructure:

- `native-durable-fs.ts`: fsync and rename writes, process liveness, and the heartbeat file lock (`withFileLock`) used by the chat store and the install lock.
- `runtime/provider-errors.ts`: one detector set for throttling, unknown sessions and authentication failures across Claude and Codex.
- `chat-protocol.ts`: the action list shared by the extension and the chat webview; unknown actions and prototype-bearing payloads are dropped at the boundary.

## Name and entry points

Lola is the visible name only. Command, view, setting and storage ids keep the `atsHarness` / `atsIde.chat*` names, so sessions, checkpoints, history and settings from before the rename load unchanged and need no migration. `test/alice-identity.test.cts` fails if a visible text says "Chat Harness" again or if an id changes.

- Title bar: `atsIde.alice` ("Abrir Lola") is contributed to the window `titleBar` menu (proposal `contribTitleBar`) and to `editor/title`, both in the `navigation` group, with `resources/alice.svg` (dark, high contrast) and `resources/alice-light.svg` (light). It focuses the surface already showing Lola (the editor panel or a side bar view), else opens the secondary side bar. It never creates a second panel or a new conversation.
- Inicio: the request box hands the text to `ask` in `chat.ts`, the same circuit as typing in Lola, and opens Lola through `atsIde.alice`. Inicio keeps no conversation.
- The extension's texts are Spanish only. It has no English or Portuguese bundles yet, and built-in extensions read only `package.nls.json` at build time. Translating Lola needs a localization setup for the whole extension.

## Security model

Every agent command passes, in order:

1. **Command floor** (`native-command-policy.ts`): shell operators, inline code, privilege, publishing, destructive and credential access are refused or asked, whatever the permission rules say. `test/native-command-policy-generative.test.mts` checks its invariants over 3,000 generated commands from a fixed seed.
2. **Executable surfaces** (`native-exec-surfaces.ts`): Makefiles, task files, package scripts and manifests are pinned by content against the user-accepted baseline in `exec-surfaces.json`. A changed surface requires a fresh approval that can never be remembered.
3. **Environment**: commands never inherit provider API keys (`commandEnvironment` in `native-toolchain-env.ts`).
4. **Secrets**: the channel delivers development secrets only to a command approved in the last 60 seconds (`native-secret-gate.ts`), and audits each delivery by name.
5. **OS containment** (`native-command-sandbox.ts`), set by `atsHarness.commandSandbox`:

| Host | Engine | Contained command |
|---|---|---|
| Linux | bubblewrap | Read-only root, writable project, private `/tmp`, credential folders replaced by empty ones; `--unshare-net` under `required` |
| macOS | Seatbelt (`sandbox-exec`) | Writes only to the project and the temp folder; credential folders unreadable; `(deny network*)` under `required` |
| Windows | `codex sandbox` (installed Codex CLI) | `workspace-write` with the project root as the only writable root; `network_access` off under `required` |

`auto` (default) contains the disk and hides credentials when an engine exists, keeps the network open so builds can fetch dependencies, and otherwise runs unisolated. `required` also cuts the network, except for installs, approved external CLIs and `gh` (`needsNetwork` in `native-command-policy.ts`); it refuses to run without an engine and refuses the visible terminal. `off` keeps the previous behavior. Every `run` result tells the agent `isolation: <engine|none>`. The isolation is also written to `commands.jsonl` and shown in the chat's command log.

## Verification

`NativeHarness.execute` reports each persisted wave through `onProgress`; the chat card advances as gates finish, without polling. The chat orders the verification task with the failed gates of a correction first, then the gates the change can affect (`impactedGates`: project-wide gates and the gates of touched subprojects), then the rest. Gates are ordered, never skipped: the engine stops at the first failed wave, and a pass still means every gate ran. The card, the evidence and the reviewed plan revision keep the original order.

## Codex + Claude mode

The provider selector offers Codex, Claude Code and an explicit "Codex + Claude" mode. The mode is a flag on the conversation (`ChatConversation.collaboration`), not a third provider: accounts, models, efforts and per-workspace preferences stay per provider, and one chat session shows the whole flow.

- Flow: Codex implements, the IDE runs the gates, Claude reviews read-only, Codex corrects blocking findings, the gates run again and Claude reviews again. Rounds are bounded by `MAX_CORRECTIONS` and stop when Claude repeats the same findings. The gates decide the result; a review never turns a failed run into a pass.
- Roles are fixed: Codex is the only writer. Claude runs with the `reviewer` role, which requires `readOnly` (`--permission-mode plan`, tools `Read,Glob,Grep`, and the read-only scope check), so read-only is enforced, not just requested.
- The reviewer receives the base commit, the diff of the change, the approved plan's steps as acceptance criteria and the gate results. Secret files (`SECRET_NAME`) are left out and secret-looking values are masked (`redactSecrets`). It never receives the conversation history, environment variables or credentials. The chat says this once when the mode is turned on.
- `ChatRuntime.reviewWith` reviews with exactly the chosen provider and ignores `atsHarness.independentReview`. A missing, signed-out or exhausted Claude throws `HARNESS_REVIEWER_UNAVAILABLE` or `HARNESS_REVIEWER_QUOTA`: the chat names Claude, keeps Codex's verified changes, and never switches provider. "Reintentar revisión" reruns only the review (no write is repeated); blocking findings then go to Codex under the approved plan.
- Each turn is recorded in `collaboration.turns` (role, provider, provider session id when reported, status and a short model-free result) and shown under the latest run. Cancellation uses the same `AbortSignal` as any run. Nothing in this mode pushes, merges, publishes or changes permissions.

## Result cache and storage

Gate results are reused only when their exact inputs repeat (`native-result-cache.ts`, disk or Redis). Every entry is sealed with an HMAC-SHA256 over its key and value. The signing secret is 32 random bytes kept in the IDE's `SecretStorage` (`atsHarness.resultCache.signingKey`). An entry whose seal does not verify is a miss, so writing the cache folder or the Redis database cannot mark a gate as passed.

`native-storage-gc.ts` collects each project's Harness storage once per window, in the background. It removes run folders older than 14 days or beyond the newest 100, and expired cache entries. It never removes a run of this window, anything active in the last 24 hours, links, or names it does not recognize.

Working-tree captures (`captureWorkingTree`) reuse a file's hash while its size, `mtime` and `ctime` are unchanged. A file touched in the last 2 seconds is always read again; undo checks never reuse a hash.

## Quality gates

| Command | Contents |
|---|---|
| `npm run check` | Typecheck of the extension, worker, webview and tests (strict); `oxlint` over `src`, `test`, `resources` and `extension.ts`; resource, l10n (`check-l10n.mts`) and engineering-skill checks |
| `npm test` | The suite (`test/*.test.cts`, `test/native-*.test.mts`). A new `.mts` test must use the `native-` prefix or it does not run |
| `npm run test:coverage` | The same suite with floors on `src/`: lines 90, branches 80, functions 74. CI runs it on Linux |

Test fakes of the VS Code API use `fakeVsCode` (`test/fake-vscode.mts`). It checks member names against the real typings and keeps function signatures loose.

`.github/workflows/ats-e2e-nightly.yml` runs the real end-to-end chat test every night against Claude Code 2.1.316 and Codex 0.166.0, with at most 3 model calls each. A provider without its `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` repository secret is skipped with a warning.

## Package manager

The extension keeps npm and `package-lock.json`, unlike the other built-in extensions, which are pnpm workspace members. Its only runtime dependency, `pdfjs-dist` 4.7.76, declares `canvas` as an optional dependency, and `canvas` is a native module. `npm ci --omit=optional` leaves it out, so the packaged extension ships no native binaries. The Linux build, CI and the release read `package-lock.json`. Moving to pnpm needs an equivalent exclusion of optional dependencies and a release dry run.

## Accepted limitations

Decided by the product owner on 2026-11-30: kept as they are while the IDE works as it does today. Revisit them if the threat model changes.

- **Claude's own Bash in native sessions**: it inherits the provider environment and runs outside `atsHarness.commandSandbox`, which contains `run` commands only.
- **Codex credential on Windows**: a contained command can still read `~/.codex/auth.json`, because the Codex sandbox keeps it readable for itself.
- **Nightly real E2E**: `ats-e2e-nightly.yml` skips each provider until its `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` repository secret exists. Nothing else is needed to enable it.
- **Claude graceful interrupt and mid-turn messages**: not implemented. The installed Agent SDK 0.3.304 offers `interrupt()`, `streamInput()` and `canUseTool`, but it wraps the same `stream-json` protocol as `runtime/claude-adapter.ts`, so no second adapter is added. Interrupting stops the CLI process, and mid-turn messages remain unavailable for Claude.
- **GitHub checks as a baseline**: not implemented. No local baseline run exists for them to replace.

## Archive

Historical programs, checklists and comparisons, kept as records:

- Upgrade programs: [CHAT_HARNESS_UPGRADE_2026-11.md](CHAT_HARNESS_UPGRADE_2026-11.md), [CHAT_HARNESS_UPGRADE_PROGRESS.md](CHAT_HARNESS_UPGRADE_PROGRESS.md), [CHAT_HARNESS_JUNIOR_UPGRADE.md](CHAT_HARNESS_JUNIOR_UPGRADE.md), [PR_CHAT_HARNESS_UPGRADE_2026-11.md](PR_CHAT_HARNESS_UPGRADE_2026-11.md)
- Checklists: [HARNESS_CHAT_UPGRADE_CHECKLIST.md](HARNESS_CHAT_UPGRADE_CHECKLIST.md), [HARNESS_CHAT_ENTERPRISE_AAAA_CHECKLIST.md](HARNESS_CHAT_ENTERPRISE_AAAA_CHECKLIST.md), [NATIVE_ENGINEERING_SKILLS_IMPLEMENTATION_CHECKLIST.md](NATIVE_ENGINEERING_SKILLS_IMPLEMENTATION_CHECKLIST.md)
- Comparisons and matrices: [CHAT_HARNESS_COMPETITIVE_PARITY_2026.md](CHAT_HARNESS_COMPETITIVE_PARITY_2026.md), [CLAUDE_CODE_PARITY_MATRIX.md](CLAUDE_CODE_PARITY_MATRIX.md), [NATIVE_CHAT_PARITY_MATRIX.md](NATIVE_CHAT_PARITY_MATRIX.md), [CHAT_HARNESS_ACCESSIBILITY_MATRIX.md](CHAT_HARNESS_ACCESSIBILITY_MATRIX.md), [CHAT_HARNESS_SCORECARD.json](CHAT_HARNESS_SCORECARD.json), [HARNESS_ENGINEERING_READINESS_REVIEW.md](HARNESS_ENGINEERING_READINESS_REVIEW.md), [HARNESS_TOOL_INVENTORY.md](HARNESS_TOOL_INVENTORY.md)
- r8 native runtime: [R8_ARCHITECTURE.md](R8_ARCHITECTURE.md), [R8_BASELINE.md](R8_BASELINE.md), [R8_IMPLEMENTATION_STATUS.md](R8_IMPLEMENTATION_STATUS.md), [R8_TEST_EVIDENCE.md](R8_TEST_EVIDENCE.md)
- Native Harness notes: [native-harness-delivery.md](native-harness-delivery.md), [native-harness-enterprise-upgrade.md](native-harness-enterprise-upgrade.md), [native-harness-recovery-quota.md](native-harness-recovery-quota.md), [native-harness-six-partial-validation.md](native-harness-six-partial-validation.md), [native-harness-support-distribution.md](native-harness-support-distribution.md)
- PR 86 session: [PR86_SCREENSHOT_CAPTURE.md](PR86_SCREENSHOT_CAPTURE.md), [PR86_SESSION_HANDOFF_2026-11-10.md](PR86_SESSION_HANDOFF_2026-11-10.md)
