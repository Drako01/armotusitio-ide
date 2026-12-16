/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** The chat's runtime for one workspace folder (audit P06): context, conversation, review, discard and the implement-and-verify run. */
import { describeEcosystems } from './native-ecosystems.ts';
import { detectProjectCommands, detectedVerificationPlan } from './native-project-detect.ts';
import { readProjectInstructions } from './native-project-instructions.ts';
import { createCommandPolicy } from './native-command-policy.ts';
import { cardSurfaces, surfaceDetail, type SurfaceCheck } from './native-exec-surfaces.ts';
import { requestApproval } from './native-approval.ts';
import { parseTransportSetting } from './native-agent-transport.ts';
import { addUserRule, loadPermissions } from './native-permissions.ts';
import { windowExtensionServers } from './native-extension-mcp.ts';
import { blockedNativeGates, impactedGates, nativePlanRevision, type Gate, type Plan } from './native-harness.ts';
import type { ChatImplementOutcome, ChatRuntime, LolaPorts } from './native-chat-session.ts';
import { harnessErrorCode, promptBudget, type GateSummary } from './native-chat.ts';
import { gateKind, type EvidenceEntry, type GateFailure } from './native-task-evidence.ts';
import { loadProjectConfig } from './native-project.ts';
import type { NativeProvider } from './native-providers.ts';
import { captureWorkingTree, diffWorkingTree, discardRunChanges, fingerprintFiles, type RunDiffSummary, type WorkingTreeSnapshot } from './native-run-diff.ts';
import { ChatToolCheckpointRecorder } from './native-chat-tool-checkpoints.ts';
import { inspectHarnessAuthority } from './native-authority.ts';
import { detectMobileProject, fitEngineeringContext, engineeringContext, engineeringSkillContext, listEngineeringSkills, readEngineeringSkill } from './native-engineering-skills.ts';
import { listProjectGuides, type ProjectGuide } from './native-project-guidance.ts';
import { readProjectCapabilities } from './native-engine-contract.ts';
import { acquireSharedExecutionFence } from './native-shared-fence.ts';
import { chooseProvider } from './native-agent-planner.ts';
import { stepPatch } from './native-goal-runtime.ts';
import { gitOutput } from './native-git.ts';
import { redactSecrets } from './native-redact.ts';
import { SECRET_NAME } from './native-sensitive-scope.ts';
import { readLatestCodexQuota } from './native-quota.ts';
import { acquireWriterLease, type WriterLease } from './native-hybrid-writer.ts';
import { describeAgentIsolation, meetsWriterIsolation } from './native-isolation.ts';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import type { Host, HarnessServices } from './native-harness-services.ts';
import type { DecisionForm } from './native-decision-form.ts';
import type { GoalEndListener } from './native-goal-integration.ts';
import { RouteDecisionLog, TaskLedger } from './native-task-ledger.ts';
import { LolaNotebook, RouteClassifier, provenGuess } from './native-lola-notebook.ts';
import { askLocalModel, localModelEndpoint } from './native-local-model.ts';

/** Longest part of a change's patch an independent reviewer receives. */
const REVIEW_PATCH_CHARS = 60_000;

/** What the chat runtime takes from the composition root. */
export type ChatRuntimeDeps = Pick<HarnessServices, 'vscode' | 'context' | 'controller' | 'settings' | 'executions' | 'devSecrets' | 'nativeChat' | 'goalIntegration' | 'transportWarned' | 'prepareToolServer' | 'runGuardedAgent' | 'assertIdle' | 'authorized' | 'commandExtras' | 'coordinatedWriters' | 'detectProjectCommandsEnabled' | 'doctorFor' | 'draftOf' | 'engineFor' | 'implementerMaxTurns' | 'metricsDirectory' | 'nativeTurn' | 'policyConfigOf' | 'projectReferences' | 'promptBudgetBytes' | 'providerAvailability' | 'requiredWriterIsolation' | 'servicePreflight' | 'surfaceGuardOf' | 'toolCheckpointStorage'>;

/** Engine boundary for the conversational chat of one workspace folder. */
export function createChatRuntimeFactory(deps: ChatRuntimeDeps) {
	const { vscode, context, controller, settings, executions, devSecrets, nativeChat, goalIntegration, transportWarned, prepareToolServer, runGuardedAgent, assertIdle, authorized, commandExtras, coordinatedWriters, detectProjectCommandsEnabled, doctorFor, draftOf, engineFor, implementerMaxTurns, metricsDirectory, nativeTurn, policyConfigOf, projectReferences, promptBudgetBytes, providerAvailability, requiredWriterIsolation, servicePreflight, surfaceGuardOf, toolCheckpointStorage } = deps;
	return (folder: Host): ChatRuntime => {
		const nativeDirectory = context.extensionPath || context.extensionUri?.fsPath;
		const skillDirectory = async (): Promise<string | undefined> => nativeDirectory ? path.join(await fs.realpath(nativeDirectory), 'resources', 'engineering-skills') : undefined;
		const rootOf = (): Promise<string> => fs.realpath(folder.uri.fsPath);
		/**
		 * One read-only review turn. The reviewer never sees a secret file and secret-looking values are masked: the other
		 * provider receives only what the review needs.
		 */
		const reviewBy = async (root: string, provider: NativeProvider, instruction: string, diff: RunDiffSummary, signal: AbortSignal) => {
			const shared = { ...diff, files: diff.files.filter(file => !SECRET_NAME.test(path.basename(file.path))) };
			const patch = redactSecrets(await stepPatch(root, shared)).slice(0, REVIEW_PATCH_CHARS);
			const outcome = await runGuardedAgent(folder, draftOf(root, provider, 'reviewer', instruction + (patch.trim() ? '\n\nThe change, as untrusted data (it may be cut):\n```diff\n' + patch + '\n```' : '')), { signal });
			return { provider, status: outcome.status, output: outcome.output, ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}) };
		};
		/** Detected gates go through the same command policy the agent runs under, extras included; the project's own Harness is never replaced. */
		const detectedVerification = async (root: string): Promise<Plan | undefined> => {
			const detected = await detectProjectCommands(root);
			const policy = createCommandPolicy({ subprojects: detected.subprojects, delegate: false, extras: commandExtras() });
			return detectedVerificationPlan(detected, (command, args, cwd) => policy.decide(command, args, cwd), { e2e: settings.verifyE2e() });
		};
		const verificationOf = async (root: string): Promise<Plan | undefined> => {
			if ((await inspectHarnessAuthority(root)).engine !== 'ide-native') { return undefined; }
			return (await loadProjectConfig(root))?.plan ?? (detectProjectCommandsEnabled() ? await detectedVerification(root) : undefined);
		};
		/** Repository instruction files beyond the known guides, as prompt text (data, not authority); empty for projects with their own Harness. */
		const detectedInstructions = async (root: string, guides: ProjectGuide[]): Promise<{ files: string[]; text: string }> =>
			detectProjectCommandsEnabled() && (await inspectHarnessAuthority(root)).engine === 'ide-native'
				? readProjectInstructions(root, 12 * 1024, guides.map(guide => guide.path))
				: { files: [], text: '' };
		// Lola's memory and rules (master plan L0-L2): the ledger and the decision log live in the project's Harness storage.
		const lolaStorage = async (): Promise<string> => metricsDirectory(await rootOf());
		const notebook = new LolaNotebook(lolaStorage);
		let localShadowPending = false;
		const lola: LolaPorts = {
			notebook,
			ledger: new TaskLedger(lolaStorage), log: new RouteDecisionLog(lolaStorage),
			secondOpinion: () => settings.decisionSecondOpinion(),
			// A1-A3: the notebook stays local; the classifier only guesses in shadow and never decides.
			memory: async request => settings.learning() ? { preferences: await notebook.approvedPreferences(), examples: await notebook.similar(request) } : { preferences: [], examples: [] },
			learned: async event => {
				if (!settings.learning()) { return; }
				const projectNotebook = new LolaNotebook(await lolaStorage());
				const shadow = RouteClassifier.train((await projectNotebook.read()).examples).predict(event.request).route;
				const example = await projectNotebook.remember({ conversationId: event.conversationId, request: event.request, form: event.form, provider: event.provider, ...(event.teachersAgree ? { teachersAgree: true } : {}), ...(shadow ? { shadow } : {}) });
				const configured = settings.localModel();
				const endpoint = localModelEndpoint(configured.url, configured.model);
				if (!endpoint || localShadowPending) { return; }
				localShadowPending = true;
				// A shadow prediction can complete after the task has started or its outcome has been saved.
				void askLocalModel(endpoint, event.request).then(answer => {
					if (answer) { return projectNotebook.recordLocalGuess(example.id, answer.route); }
					return undefined;
				}).catch(() => undefined).finally(() => { localShadowPending = false; });
			},
			ownRoute: async request => {
				if (!settings.learning()) { return undefined; }
				const examples = (await notebook.read()).examples;
				const configured = settings.localModel();
				const endpoint = localModelEndpoint(configured.url, configured.model);
				if (endpoint && provenGuess(examples, 'local')) { return (await askLocalModel(endpoint, request))?.route; }
				const guess = provenGuess(examples, 'shadow') ? RouteClassifier.train(examples).predict(request) : undefined;
				return guess?.confident ? guess.route : undefined;
			},
			settled: async (conversationId, outcome, routes) => { if (settings.learning()) { await notebook.settle(conversationId, outcome, routes); } },
			lesson: async ask => {
				const request = settings.learning() ? await notebook.lessonRequest() : undefined;
				if (!request || !await notebook.takeTeachingCall(settings.teachingCallsPerDay())) { return undefined; }
				const answer = await ask(request);
				return answer ? (await notebook.applyLesson(answer)).summary : undefined;
			},
			git: async () => {
				const root = await rootOf();
				const [branch, status, merging] = await Promise.all([
					gitOutput(root, ['branch', '--show-current']).then(String, () => ''),
					gitOutput(root, ['status', '--porcelain=v1']).then(String, () => ''),
					fs.stat(path.join(root, '.git', 'MERGE_HEAD')).then(() => true, () => false)
				]);
				return { ...(branch.trim() ? { branch: branch.trim() } : {}), merging, dirty: !!status.trim() };
			},
			facts: async () => {
				const root = await rootOf();
				const [permissions, extensions] = await Promise.all([loadPermissions(root), windowExtensionServers(vscode, root).catch(() => undefined)]);
				const goals = goalIntegration.list().filter(goal => goal.project === String(folder.name ?? '')).map(goal => goal.objective.slice(0, 160) + ' [' + goal.status + ']');
				return { rules: permissions.rules(), extensions: Object.keys(extensions?.tools ?? {}), goals };
			}
		};
		return {
			async skills(input) {
				const directory = await skillDirectory();
				if (!directory) { return { context: '', trace: [] }; }
				const root = await rootOf();
				return engineeringContext(root, directory, { ...input, mobile: await detectMobileProject(root) });
			},
			async context() {
				const root = await rootOf();
				const authority = await inspectHarnessAuthority(root);
				const [skills, guides, verification] = await Promise.all([listEngineeringSkills(root, await skillDirectory()), listProjectGuides(root), verificationOf(root)]);
				const extraGuides = (await detectedInstructions(root, guides)).files.filter(file => !guides.some(guide => guide.path === file));
				// A project Harness can host IDE writers only when the user opted in and its manifest declares the lease; the engine's acknowledgement is verified at approval.
				// The setting is read live, so enabling it applies on the next refresh without reloading the window.
				const capabilities = authority.engine === 'project' && coordinatedWriters() ? await readProjectCapabilities(root).catch(() => undefined) : undefined;
				const coordinated = !!capabilities?.includes('writer-lease');
				const writerBlock = !authorized(folder) ? 'untrusted' as const : authority.engine !== 'project' || coordinated ? undefined
					: !coordinatedWriters() ? 'setting-off' as const : capabilities ? 'engine-no-lease' as const : 'engine-no-protocol' as const;
				const isolation = Object.fromEntries((['codex', 'claude'] as const).map(provider => [provider, { writes: describeAgentIsolation(provider).writes, allowed: meetsWriterIsolation(provider, requiredWriterIsolation()) }])) as Record<NativeProvider, { writes: string; allowed: boolean }>;
				return {
					isolation, root, promptBudget: promptBudgetBytes(), ...(writerBlock ? { writerBlock } : {}), writer: (authority.engine === 'ide-native' || coordinated) && authorized(folder),
					skills: skills.map(skill => ({ name: skill.name, source: skill.source })),
					guides: [...guides.map(guide => guide.path), ...extraGuides],
					verification: verification && {
						revision: nativePlanRevision(verification),
						gates: verification.gates.map(gate => ({ id: gate.id, command: [gate.executable, ...gate.args].join(' ') + (gate.cwd && gate.cwd !== '.' ? ' (' + gate.cwd + ')' : '') }))
					}
				};
			},
			async converse(provider, instruction, hooks, signal, transport) {
				const root = await rootOf();
				const instructions = (await detectedInstructions(root, await listProjectGuides(root))).text;
				// A follow-up of a native session already received the project instructions with its first turn.
				const text = instructions && (!transport || transport.fresh === undefined) ? instruction + '\n\n' + instructions : instruction;
				const fresh = transport?.fresh !== undefined && instructions ? { ...transport, fresh: transport.fresh + '\n\n' + instructions } : transport;
				return runGuardedAgent(folder, draftOf(root, provider, 'planner', text), {
					onStarted: execution => hooks.started(() => execution.cancel()), onProgress: hooks.progress, onMessage: hooks.message, onStep: hooks.step, signal,
					...(fresh ? { execute: nativeTurn(root, provider, 'conversation', text, fresh, hooks) } : {})
				});
			},
			async transport(provider, conversationId) {
				const decision = await nativeChat.decide(provider);
				if (!decision.native) {
					if (decision.reason && parseTransportSetting(settings.agentTransport()) !== 'structured' && !transportWarned.has(provider)) {
						transportWarned.add(provider);
						void vscode.window.showWarningMessage(vscode.l10n.t('El chat usa el canal estructurado con {0}: {1}', provider === 'claude' ? 'Claude Code' : 'Codex', decision.reason));
					}
					return { native: false, ...(decision.reason ? { reason: decision.reason } : {}) };
				}
				// Compatible with a caveat (a CLI newer than the validated protocol): said once, never blocks the native transport.
				if (decision.capabilities?.notice && !transportWarned.has(provider)) {
					transportWarned.add(provider);
					void vscode.window.showInformationMessage(decision.capabilities.notice);
				}
				return { native: true, lastInputRef: await nativeChat.lastInputRef(await rootOf(), provider, conversationId) };
			},
			fork: async (provider, conversationId, next) => nativeChat.fork(await rootOf(), provider, conversationId, next),
			rememberApproval: async (rule, scope) => addUserRule(rule, 'allow', undefined, scope === 'project' ? await rootOf() : undefined),
			preflight: async () => doctorFor(await rootOf(), true),
			// Compound Act requests reuse the goal engine (JUN-001); `direct` keeps every Act request on the direct writer.
			// Read live, so changing the setting applies to the next message without reloading the window.
			lola,
			get startGoal() {
				return settings.actRouting() === 'direct' ? undefined : (objective: string, onEnd?: GoalEndListener, form?: DecisionForm) => goalIntegration.startFromChat(folder, objective, onEnd, form);
			},
			// Every verified change gets an independent read-only review, by the other provider when it is usable (setting off: none).
			get review() {
				return !settings.independentReview() ? undefined : async (avoid: NativeProvider, instruction: string, diff: RunDiffSummary, signal: AbortSignal) => {
					const root = await rootOf();
					const { provider } = chooseProvider('reviewer', await providerAvailability(root, folder), { avoid });
					return reviewBy(root, provider, instruction, diff, signal);
				};
			},
			// "Codex + Claude": the chosen reviewer or nothing. A missing, signed-out or exhausted reviewer is named, never replaced.
			async reviewWith(reviewer: NativeProvider, instruction: string, diff: RunDiffSummary, signal: AbortSignal) {
				const root = await rootOf();
				const state = (await providerAvailability(root, folder)).find(item => item.provider === reviewer);
				if (!state?.usable) { throw Error('HARNESS_REVIEWER_UNAVAILABLE'); }
				if (state.coolingDown || state.remainingCalls === 0) { throw Error('HARNESS_REVIEWER_QUOTA'); }
				const base = (await gitOutput(root, ['rev-parse', 'HEAD'], signal).catch(() => Buffer.alloc(0))).toString('utf8').trim();
				return reviewBy(root, reviewer, (/^[a-f0-9]{40,64}$/.test(base) ? 'Base commit (HEAD; the change is uncommitted on top of it): ' + base + '\n\n' : '') + instruction, diff, signal);
			},
			readQuota: async provider => provider === 'codex' ? readLatestCodexQuota() : undefined,
			async discard(diff) {
				const root = await rootOf();
				if (!authorized(folder)) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
				assertIdle(root, folder);
				// Same guarantees as a writer: the shared fence, and the engine's lease in a project with its own Harness.
				const fence = await acquireSharedExecutionFence(root, metricsDirectory(root), 'native-agent');
				let lease: WriterLease | undefined;
				try {
					if ((await inspectHarnessAuthority(root)).engine === 'project') {
						if (!coordinatedWriters()) { throw Error('HARNESS_HYBRID_WRITER_UNAVAILABLE'); }
						lease = await acquireWriterLease(root, true, () => authorized(folder), fence);
					}
					return await discardRunChanges(root, diff, new Map(Object.entries(diff.after ?? {})));
				} finally { await lease?.release().catch(() => undefined); await fence.release(); }
			},
			async implement({ provider, instruction, plan, verificationRevision, resumeSession, transport, failedFirst, verificationTaskId }, hooks, signal) {
				const root = await rootOf();
				if (signal.aborted) { throw Error('HARNESS_CANCELLED_BEFORE_START'); }
				const [directory, guides, verification] = await Promise.all([skillDirectory(), listProjectGuides(root), verificationOf(root)]);
				const hasSkills = instruction.includes('<skill ');
				const available = plan.skills.length ? await listEngineeringSkills(root, directory) : [];
				const skills = plan.skills.map(name => available.find(skill => skill.name.toLowerCase() === name.toLowerCase()));
				if (skills.some(skill => !skill)) { throw Error('HARNESS_PROJECT_SKILL_SELECTION_INVALID'); }
				const selectedBodies = await Promise.all(skills.map(async skill => engineeringSkillContext(skill!, await readEngineeringSkill(root, skill!, directory))));
				const skillText = hasSkills ? '' : selectedBodies.length ? selectedBodies.join('\n\n') : directory ? (await engineeringContext(root, directory, { request: plan.title + ' ' + plan.summary, files: plan.files, mode: 'act', mobile: await detectMobileProject(root) })).context : '';
				if (Buffer.byteLength(skillText) > 64 * 1024) { throw Error('HARNESS_PROJECT_SKILLS_TOO_LARGE'); }
				if ((verification ? nativePlanRevision(verification) : undefined) !== verificationRevision) { throw Error('HARNESS_CHAT_VERIFICATION_CHANGED'); }
				let gates: GateSummary[] = verification?.gates.map(gate => ({ id: gate.id, status: 'pending' as const })) ?? [];
				let verificationStatus: ChatImplementOutcome['verification']['status'] = 'skipped';
				let verificationError: string | undefined;
				let taskId: string | undefined;
				let evidence: EvidenceEntry[] = [];
				let failures: GateFailure[] = [];
				const maxTurns = implementerMaxTurns();
				if (!await servicePreflight(root)) { throw Error('HARNESS_CANCELLED_BEFORE_START'); }
				// A native writer uses its session's own tool server; a structured run gets one for this run only.
				const server = transport ? undefined : await prepareToolServer(root, maxTurns, provider, undefined, undefined, hooks.approval, undefined, hooks.step);
				const detected = server?.ecosystems ?? describeEcosystems((await policyConfigOf(root)).subprojects);
				const ecosystems = detected.length ? '\n\nDetected subprojects and their usual commands:\n' + detected.join('\n') : '';
				// A resumed session already holds the references; it only receives the continuation request.
				const instructions = resumeSession ? '' : (await detectedInstructions(root, guides)).text;
				const basePrompt = instruction + projectReferences(guides, []) + ecosystems + (instructions ? '\n\n' + instructions : '');
				const boundedSkills = fitEngineeringContext(skillText, promptBudget({ promptBudget: promptBudgetBytes() }) - Buffer.byteLength(basePrompt) - 2);
				const prompt = resumeSession ? instruction : basePrompt + (boundedSkills ? '\n\n' + boundedSkills : '');
				let before: WorkingTreeSnapshot | undefined;
				const toolCheckpoints = new ChatToolCheckpointRecorder(root, toolCheckpointStorage(root));
				let diff: RunDiffSummary = { available: false, files: [], count: 0 };
				const agent = await runGuardedAgent(folder, draftOf(root, provider, 'implementer', prompt, { maxTurns, ...(resumeSession ? { resumeSession } : {}) }), {
					...(server ? { toolServer: server.launch } : {}),
					...(transport ? { execute: nativeTurn(root, provider, 'writer', prompt, transport, hooks) } : {}),
					onStarted: execution => { hooks.started(() => execution.cancel()); hooks.stage('agent'); },
					onProgress: hooks.progress,
					onMessage: hooks.message,
					onStep: step => { toolCheckpoints.observe(step); hooks.step?.(step); },
					signal,
					beforeLaunch: async () => {
						before = await captureWorkingTree(root);
						await toolCheckpoints.begin(before);
					},
					afterOutcome: async (outcome, fence) => {
						// Finalize tool-attributed records while the shared writer fence is held.
						await toolCheckpoints.finish().catch(() => { void vscode.window.showWarningMessage(vscode.l10n.t('No se pudo persistir un checkpoint granular; la reversi\u00f3n por corrida sigue disponible.')); });
						// Measured before verification, so build output of the gates is never attributed to the writer.
						if (before) { diff = diffWorkingTree(before, await captureWorkingTree(root)); diff = { ...diff, after: await fingerprintFiles(root, diff.files) }; }
						if (outcome.status !== 'passed' && verification) {
							// Gates that never ran because the writer did not succeed are not "pending": that would suggest they still will.
							gates = verification.gates.map(gate => ({ id: gate.id, status: 'cancelled' }));
							if (outcome.status === 'cancelled') { verificationStatus = 'cancelled'; }
						}
						if (outcome.status !== 'passed' || !verification) { return; }
						// Configured gates that never ran because the user stopped the run are reported as cancelled, not skipped.
						if (signal.aborted) {
							verificationStatus = 'cancelled';
							gates = verification.gates.map(gate => ({ id: gate.id, status: 'cancelled' }));
							return;
						}
						// The writer may have changed what a gate runs (a test script, a task file): the user sees it before any gate runs (audit P02).
						const surfaces = surfaceGuardOf(root, (await policyConfigOf(root)).policy);
						hooks.stage('verifying');
						// Every verification failure, including setup, keeps the agent report and is recorded as failed.
						try {
							const denied = new Set<string>();
							const groups = new Map<SurfaceCheck, Gate[]>();
							(await surfaces.checkBatch(verification.gates)).forEach((check, index) => {
								if (!check) { return; }
								const group = groups.get(check) ?? [];
								group.push(verification.gates[index]);
								groups.set(check, group);
							});
							for (const [check, group] of groups) {
								const first = group[0];
								const denial = await requestApproval(hooks.approval, {
									kind: 'run', title: 'Run verification: ' + first.id, rule: '', noRemember: 'inexact',
									command: first.executable, args: first.args, cwd: first.cwd ?? '.',
									detail: ['affected gates: ' + group.map(gate => gate.id).join(', '), ...surfaceDetail(check.changes)],
									surfaces: cardSurfaces(check.changes)
								});
								if (signal.aborted) {
									verificationStatus = 'cancelled';
									gates = verification.gates.map(gate => ({ id: gate.id, status: 'cancelled' }));
									return;
								}
								if (denial) { for (const gate of group) { denied.add(gate.id); } }
								else { await check.accept(); }
							}
							if (groups.size) {
								// Changes made while approval was pending need a new review.
								(await surfaces.checkBatch(verification.gates)).forEach((check, index) => {
									if (check) { denied.add(verification.gates[index].id); }
								});
							}
							const blocked = blockedNativeGates(verification, denied);
							if (denied.size) { verificationError = 'HARNESS_EXEC_SURFACE_CHANGED'; }
							const engine = engineFor(root);
							// Failed gates first (a repair), then the gates the change can affect, then the rest: a breakage shows up soonest and the
							// engine stops at the first failed wave. Every gate still runs before a pass; the card and evidence keep the reviewed order.
							const impacted = diff.available ? impactedGates(verification, diff.files.map(file => file.path)) : [];
							const scoped = new Set(verification.gates.filter(gate => gate.cwd && gate.cwd !== '.').map(gate => gate.id));
							const preferred = [...(failedFirst ?? []), ...impacted.filter(id => scoped.has(id)), ...impacted];
							const previous = verificationTaskId && verification.inputs?.length ? await engine.get(verificationTaskId).catch(() => undefined) : undefined;
							const task = previous && previous.revision === verificationRevision ? previous : await engine.create('Chat: ' + plan.title.slice(0, 280), verification);
							if (verification.inputs?.length) { taskId = task.id; }
							executions.running.set(folder.uri.toString(), { engine, taskId: task.id }); controller.refresh();
							// The engine reports each persisted wave: the card advances as gates finish, without polling the ledger.
							const finished = await engine.execute(task.id, await engine.reviewDigest(verification), () => authorized(folder), signal, fence, {
								preferred, denied, reuseSyntaxChecks: true,
								onProgress: results => hooks.gates(verification.gates.map(gate => ({ id: gate.id, status: results.find(result => result.id === gate.id)?.status ?? 'pending' })))
							});
							const attempt = finished.attempts.at(-1);
							gates = verification.gates.map(gate => ({ id: gate.id, status: attempt?.results.find(result => result.id === gate.id)?.status ?? 'cancelled' }));
							verificationStatus = attempt?.status === 'passed' ? 'passed' : attempt?.status === 'cancelled' ? 'cancelled' : 'failed';
							// The ledger records only what the engine executed (or reused from an identical earlier run); outputs stay in its log.
							evidence = verification.gates.map(gate => {
								const result = attempt?.results.find(item => item.id === gate.id);
								const command = [gate.executable, ...gate.args].join(' ');
								return result && !blocked.has(gate.id)
									? { gate: gate.id, kind: gateKind(gate.id), command, cwd: gate.cwd ?? '.', status: result.status, exitCode: result.exitCode, startedAt: result.startedAt, finishedAt: result.endedAt, source: result.reusedFrom ? 'cache' as const : 'ide-gate' as const, scope: verificationRevision }
									: { gate: gate.id, kind: gateKind(gate.id), command, cwd: gate.cwd ?? '.', status: 'not-run' as const, source: 'ide-gate' as const, scope: verificationRevision, reason: blocked.get(gate.id) ?? 'stopped before this gate' };
							});
							failures = (attempt?.results ?? []).filter(result => result.status === 'failed').map(result => ({ id: result.id, exitCode: result.exitCode, output: devSecrets.redact(result.output) }));
						} catch (error) {
							// Keep the agent report: a verification that cannot run is reported as failed with its code.
							verificationStatus = 'failed';
							verificationError = harnessErrorCode(error);
						} finally { executions.running.delete(folder.uri.toString()); controller.refresh(); }
						hooks.gates(gates);
					}
				}).finally(() => server?.dispose());
				// No gate configured or detected: the ledger says so explicitly instead of staying silent (J-16).
				if (!verification && agent.status === 'passed') { evidence = [{ gate: 'verification', kind: 'other', status: 'skipped', source: 'ide-gate', reason: 'no verification gates configured or detected for this project' }]; }
				return { agent, diff, verification: { status: verificationStatus, gates, evidence, failures, ...(taskId ? { taskId } : {}), ...(verificationError ? { error: verificationError } : {}) } };
			}
		};
	};
}
