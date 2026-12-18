# CordiSwarm Configuration And Runtime Repair Implementation Plan

> For agentic workers: use this plan task by task with tests first.

Goal: add a project-owned .cordiswarm/settings.yaml modeled on DSH and repair the audited Runtime and Web state paths.

Architecture: Runtime resolves explicit overrides, then .cordiswarm/settings.yaml, then safe code defaults. The file keeps the DSH llm-pi-ai.providers shape and adds runtime, storage, research, and ui sections. ProviderManager, sessions, research runs, CLI, and Web consume Runtime projections; credentials remain environment references.

Tech stack: Node.js, TypeScript, Cordis, Vue 3, Pinia, Vitest, yaml, HTTP/SSE RPC.

---

## Task 1: Project configuration and DSH provider catalog

Files:
- Create .cordiswarm/settings.yaml
- Create runtime/src/config-file.ts
- Modify runtime/src/config.ts
- Modify runtime/src/providers/types.ts
- Modify runtime/src/providers/presets.ts
- Modify runtime/src/providers/registry.ts
- Modify runtime/src/providers/client.ts
- Modify runtime/package.json and runtime/package-lock.json
- Test runtime/tests/config-file.test.ts and runtime/tests/providers.test.ts

Steps:
1. Add failing tests using a temporary repository/config directory. Test a DSH-shaped provider map, model contextWindow/maxTokens/input/reasoningEfforts/compat fields, the agent-default-model entry, CORDISWARM_CONFIG_DIR, absent-file defaults, and omission of credential values.
2. Run cd runtime && npm test -- tests/config-file.test.ts tests/providers.test.ts. The new loader assertions must fail before production implementation exists.
3. Add the yaml runtime dependency and implement config-file.ts with typed provider/model records, configDirOf, configFileOf, readProjectConfig, and providerCatalogOf. Normalize openai-completions to openai-chat and preserve non-secret metadata.
4. Generate .cordiswarm/settings.yaml from the six non-sensitive provider definitions in /home/black/.dsh/settings.yaml. Preserve model metadata, provider defaults, retry/timeout/image settings, and agent-default-model. Copy apiKeyEnv names only; never copy .credentials.yaml values.
5. Make loadConfig read project values after explicit environment and constructor overrides. Add configDir and configFile to RuntimeConfig and expose runtime, storage, research, and ui project sections to shared components.
6. Make ProviderManager load the project catalog for list/select/status/resolveRuntime. Extend provider/model types and ChatCompletionOptions for model metadata, reasoning aliases, max tokens, context window, compatibility metadata, and safe request defaults. Keep persisted llm-config.json free of secrets.
7. Run cd runtime && npm test -- tests/config-file.test.ts tests/providers.test.ts && npm exec -- tsc --noEmit -p tsconfig.json. Expected: pass.

## Task 2: Runtime routing and research job lifecycle

Files:
- Modify runtime/src/server.ts
- Modify runtime/src/swarm/research-run.ts
- Modify runtime/src/plugins/experiment-runner.ts
- Modify runtime/src/distributed/process-job.ts
- Modify runtime/src/swarm/types.ts
- Test runtime/tests/research-rpc.test.ts, agent-session.test.ts, process-job.test.ts, research-stages.test.ts

Steps:
1. Add failing tests for general agent.message.send not creating a cluster member, awaiting run message application before stage execution, shared ProcessJobManager ownership, and deterministic quoting of remote cwd and arguments.
2. Run the four focused Runtime test files and confirm the new assertions fail against the current behavior.
3. Remove eager cluster.open from the agent.message.send route. Open a cluster only from team_spawn or team_message, while research planning remains session-owned.
4. Change ResearchRunService pending-message application to async. Await messageApplier before advancing lastAppliedMessageSequence; preserve the old cursor and surface a real run error when application fails.
5. Bind the server-created ProcessJobManager by store directory or an equivalent injection point. Make the experiment runner resolve that manager and keep explicit injection available for isolated tests.
6. Add a remote command builder. Remote jobs create their configured remote directory, emit an identity marker and remote PID, then exec a shell-quoted executable and arguments. Persist remotePid and probe remote jobs with ssh kill -0 plus marker and host checks; retain local probing for local jobs.
7. Run the focused Runtime tests and npm run build. Expected: pass, with no production store writes.

## Task 3: Web session isolation and real stream projection

Files:
- Modify web/src/stores/workspace.ts
- Modify web/src/stores/workbench.ts
- Modify web/src/lib/persist.ts and web/src/lib/llm-types.ts
- Modify web/src/components/WorkbenchShell.vue and web/src/components/workbench/SessionCanvas.vue
- Test web/src/stores/__tests__/workspace-session.test.ts, workbench-archive.test.ts, SessionCanvas.test.ts

Steps:
1. Add failing tests for switching sessions with late SSE callbacks, resetting event cursor and run projection, resolving task to its owning session/team, projecting reasoning/content deltas, and clearing server-backed content after RPC loss.
2. Run cd web && npm test -- src/stores/__tests__/workspace-session.test.ts src/stores/__tests__/workbench-archive.test.ts src/components/workbench/__tests__/SessionCanvas.test.ts. Confirm the new assertions fail.
3. Add a subscription generation guard and resetRunProjection helper. Abort and invalidate old subscriptions in openSession and startNewSession; reset cursor, events, timestamps, artifacts, and run state. Ignore callbacks from an old generation.
4. Carry explicit sessionId and teamId mappings in archive rows. Resolve selected task to its owning session before agent.session.get and artifact reads; select the owning session on team selection; pass teamId to canvas snapshot.
5. Allow supplemental messages for existing sessions while retaining serialized first-session creation. Keep active control actions protected and use the server receipt as the source of truth.
6. Connect the existing llm.chat.stream RPC to general conversation. Store reasoning and content deltas as separate transient message types and reconcile on done/error. Research messages continue through the session service.
7. Stop restoring memoryMirror conversation/workspaces after Runtime RPC failure. Preserve local view preferences only. Render current-run UI only for real active statuses and route search through the projection containing teamId, target, trajectory, and conclusion.
8. Run the focused Web tests, npm exec -- vue-tsc -b, and npm run build. Expected: pass.

## Task 4: Cross-layer verification

Steps:
1. Run cd runtime && npm test and cd web && npm test with their existing hermetic/temporary-store setup. Record actual counts and keep vLLM-dependent live tests pending while vLLM is closed.
2. Run both builds and git diff --check. Investigate every failure.
3. Inspect git status, diff stat, and staged secret boundaries. Exclude runtime/store, benchmarks, runtime/runtime-server.log, .agent-teams, credentials, and unrelated user files.
4. Update verification.md only with current commands and truthful pending vLLM/remote status if the implementation changed its evidence.

## Task 5: Commit and push

Steps:
1. Stage only .cordiswarm, approved runtime/src and runtime/tests, approved web/src, the implementation plan, and any truthful verification update.
2. Review git diff --cached --stat and git diff --cached --check. Confirm .credentials.yaml and key values are absent.
3. Commit with a Conventional Commit such as feat(config): align CordiSwarm settings with DSH.
4. Run git fetch origin main, merge --ff-only origin/main when cleanly possible, then git push origin main. Never force-push and preserve unrelated user files.
5. Verify git status --short --branch and git log -1 --oneline. Report model-service and remote live checks as pending while vLLM is closed.
