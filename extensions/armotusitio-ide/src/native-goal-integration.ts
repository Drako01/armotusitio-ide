/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Autonomous goals in the editor (blocks L, N, O, R, T, U, Y, Z, AA, AB): the goal command and its charter, the run of
 * one goal with its environment and delivery, interrupted goals, inline review, decisions and long processes.
 * The guarded agent launch, caches and system commands come from the native integration.
 */
import type { Uri } from 'vscode';
import type { VsCode } from './host-types.ts';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { randomBytes } from 'node:crypto';
import { currentCommandEnvironment, pathExists } from './native-toolchain-env.ts';
import { detectEcosystems, type Subproject } from './native-ecosystems.ts';
import type { ActivityFeed } from './native-activity-feed.ts';
import type { AgentOutcome } from './native-agent-execution.ts';
import type { NativeProvider } from './native-providers.ts';
import { inCharterScope, type GoalCharter } from './native-goal.ts';
import { FileGoalJournal, interruptedOnLoad, type GoalState } from './native-goal-journal.ts';
import { GoalOrchestrator, defaultCharter, type GoalReport } from './native-orchestrator.ts';
import { createGoalPorts, formGoalOptions, goalActivityItems, inferGoalOptions } from './native-goal-runtime.ts';
import type { DecisionForm } from './native-decision-form.ts';
import type { CommandPolicyConfig } from './native-command-policy.ts';
import type { ExecSurfaceGuard } from './native-exec-surfaces.ts';
import { proposeDefinitionOfDone } from './native-dod.ts';
import type { ResultCache } from './native-result-cache.ts';
import { runCommand } from './native-command-runner.ts';
import { parseExcludedPorts, type DoctorCheck, type Exec } from './native-machine-doctor.ts';
import { createEnvironment, type EnvironmentTemplate } from './native-ephemeral-env.ts';
import { offlineEnvironment, syncCommands } from './native-dependency-sync.ts';
import { DecisionLog, decisionsPrompt } from './native-decisions.ts';
import { GoalUsageHistory, estimateCalls, quotaCheck, type GoalEstimate } from './native-goal-budget.ts';
import { notifyWebhook, publishProcesses, readProcesses, type ProcessView } from './native-process-monitor.ts';
import { integrationOrder, linkedPullRequestsSection, repoPartInstruction, type RepoDelivery } from './native-multi-repo.ts';
import { cardKeyOf, cardObjective, commentMilestone, readCard, type CardClient, type CardContext } from './native-card-goal.ts';
import { reviewObjective, reviewTasks, threadStates, type ReviewComment } from './native-review-comments.ts';
import { acceptDelivery, commitMessage, commitStep, createDelivery, deliveryFiles, deliveryPackage, discardDelivery, publishDelivery, pullRequestDescription, saveRestorePoint, type Delivery, type DeliveryGitTool, type PublishedDelivery, type RestorePoint } from './native-delivery.ts';
import { worktreeStorage } from './native-agent-worktree.ts';
import { MAX_PR_BODY_LENGTH, type ApprovalAsk } from './native-approval.ts';
import { harnessErrorCode } from './native-chat.ts';
import { gitOutput } from './native-git.ts';
import { addUserRule, loadPermissions } from './native-permissions.ts';
import { sweepHarness, sweepHarnessBranches, sweepSummary } from './native-storage-sweep.ts';
import { checksEvidence, plannedChecks, readChecksConfig, runExtensionChecks } from './native-extension-checks.ts';
import { windowExtensionServers } from './native-extension-mcp.ts';
import { inspectHarnessAuthority } from './native-authority.ts';
import { loadProjectConfig } from './native-project.ts';
import { readProjectCapabilities } from './native-engine-contract.ts';
import { readProviderInvocationQuota } from './native-provider-quota.ts';
import { preferredProvider, readAgentStatistics } from './native-agent-metrics.ts';

type Host = any; // vscode host is injected by the existing extension (avoid duplicating the UI layer).

/** One agent run of a goal: read-only roles plan and review; the implementer gets the tool server limited to the charter. */
export interface GoalAgentRequest { provider: NativeProvider; readOnly: boolean; instruction: string; resumeSession?: string; maxTurns: number }

export interface GoalIntegrationDeps {
	context: Host;
	vscode: VsCode;
	controller: Host;
	metricsDirectory(root: string): string;
	ensureTrust(): boolean;
	showError(error: unknown): void;
	commandExtras(): string[];
	providerCallsPer24h(folder: Host): number;
	resultCache(root: string): Promise<ResultCache>;
	environmentTemplates(root: string): Promise<EnvironmentTemplate[]>;
	systemExec: Exec;
	doctorFor(root: string): Promise<DoctorCheck[]>;
	servicePreflight(root: string): Promise<boolean>;
	/** The integration's guarded launch; `extraEnv` reaches the implementer's commands (offline modes, environment). */
	launchAgent(folder: Host, workRoot: string, request: GoalAgentRequest, scope: { inScope(file: string): boolean; extraEnv: Record<string, string>; approve?: ApprovalAsk }): Promise<AgentOutcome>;
	/** The modal permission card of a project (once, always, no), for work that has no chat to ask in. */
	approvalCard(projectRoot: string): ApprovalAsk;
	/** The structured git tools in a delivery worktree, under the permissions of the project it belongs to. */
	deliveryGitTool(projectRoot: string, worktree: string): DeliveryGitTool;
	/** The executable-surface guard of a work root (audit P02), shared with the chat and the runner. */
	execSurfaceGuard(root: string, policy: CommandPolicyConfig): ExecSurfaceGuard;
}

/** A goal running in this window: how to stop it, its pending question round, and the files the user saved meanwhile. */
interface LiveGoal {
	folder: Host;
	control?: 'pause' | 'stop';
	answer?: (answers: string[] | undefined) => void;
	questions?: string[];
	/** Title of the permission card the goal is waiting on (L4). */
	permission?: string;
	root?: string;
	saved?: Set<string>;
	files?: Set<string>;
	/** First line of the objective and start time, for listings (chat `/objetivos`, activity). */
	objective: string;
	startedAt: string;
}

/** What the chat shows about a goal running in this window; names and states only, never output. */
export interface LiveGoalListing {
	id: string;
	project: string;
	objective: string;
	status: 'running' | 'pausing' | 'stopping' | 'waiting-answers' | 'waiting-permission';
	startedAt: string;
	questions: string[];
}

/** Whether a goal started; the reason says why not, so the chat can keep the request instead of losing it. */
export interface GoalLaunch { started: boolean; reason?: 'declined' | 'busy' | 'untrusted' | 'service' | 'error'; /** HARNESS_* code of an `error`. */ code?: string; /** The charter the goal runs under, shown in the chat. */ charter?: string }
export interface GoalIntegration {
	/** A compound chat request (JUN-001): same engine and charter card, without the advanced command questions. */
	startFromChat(folder: Host, objective: string, onEnd?: GoalEndListener, form?: DecisionForm): Promise<GoalLaunch>;
	running(): number;
	list(): LiveGoalListing[];
	/** Ask a running goal to pause or stop at its next safe point; `false` when the id is unknown. */
	control(id: string, action: 'pause' | 'stop'): boolean;
}
/** How a goal ended, as fixed data for Lola's task ledger (L2); the summary is what the user reads. */
export interface GoalEnd { goalId: string; status: string; reason?: string; branch?: string; lastCommit?: string; stepsDone: number; changed: boolean }
export type GoalEndListener = (summary: string, end?: GoalEnd) => void;
interface GoalRunOptions { delivery?: Delivery; card?: CardContext; linked?: string; /** Receives the end summary (the chat that started the goal). */ onEnd?: GoalEndListener; /** A stopped goal this run continues (L2). */ resumes?: string; /** Commands the user allowed for this goal only (L4). */ extras?: string[] }

/** Why a goal stopped, in plain words; an unknown reason is shown as recorded. */
export function goalStopReason(t: (message: string, ...args: string[]) => string, reason: string): string {
	const [kind, detail = ''] = reason.split(/:(.*)/s);
	switch (kind) {
		case 'provider-failed': return t('la IA devolvi\u00f3 un error y no pudo trabajar. Revis\u00e1 tu sesi\u00f3n o tu cupo del proveedor, o eleg\u00ed el otro proveedor, y volv\u00e9 a pedirlo');
		case 'budget-exhausted': return t('us\u00f3 todo el presupuesto de llamadas a la IA que ten\u00eda aprobado');
		case 'plateau': return t('dej\u00f3 de mejorar la m\u00e9trica del objetivo');
		case 'oscillation': return t('estaba cambiando los mismos archivos una y otra vez sin avanzar');
		case 'definition-of-done': return t('termin\u00f3 los pasos, pero no se cumpli\u00f3 la Definici\u00f3n de Terminado');
		case 'review-corrections-rejected': return t('la revisi\u00f3n pidi\u00f3 correcciones que no pasaron los controles');
		case 'extension-checks': return t('termin\u00f3 los pasos, pero un control obligatorio de las extensiones no pas\u00f3 o no se pudo correr; el detalle est\u00e1 en la entrega');
		case 'no-progress': return t('no lleg\u00f3 a cambiar ning\u00fan archivo, as\u00ed que no hay nada para revisar; ped\u00ed de nuevo con m\u00e1s detalle o con los permisos que falten');
		case 'user': return t('lo cancelaste vos');
		case 'conflict': return t('editaste los mismos archivos mientras trabajaba; se conservan los dos cambios ({0})', detail);
		case 'git': return t('el repositorio no estaba en un estado seguro para seguir ({0})', detail);
		case 'step-rejected': return t('un paso no pas\u00f3 los controles del IDE ni despu\u00e9s de corregirlo ({0})', detail);
		default: return reason;
	}
}

/** How a goal ended, for the chat that started it: status, branch, push and pull request, in plain words. */
export function goalSummary(t: (message: string, ...args: string[]) => string, report: Pick<GoalReport, 'status' | 'reason'>, delivery: Pick<Delivery, 'branch'> | undefined, published: PublishedDelivery | undefined, restore?: RestorePoint): string {
	const lines = [report.status === 'completed' ? t('El objetivo termin\u00f3 y cumpli\u00f3 la Definici\u00f3n de Terminado.') : t('El objetivo se detuvo sin terminar: {0}.', goalStopReason(t, report.reason ?? report.status))];
	if (delivery) { lines.push(t('Rama: {0}.', delivery.branch)); }
	// R8: work on the user's own branch names how to go back to where it started.
	if (restore) { lines.push(t('Trabaj\u00e9 en tu rama {0}. Para volver a como estaba antes: git reset --hard {1}{2}', restore.branch ?? 'HEAD', restore.head.slice(0, 12), restore.work ? t(' y despu\u00e9s git stash apply {0}', restore.work.slice(0, 12)) : '')); }
	if (published?.pullRequest) { lines.push(t('Sub\u00ed la rama y abr\u00ed el pull request: {0}', published.pullRequest)); }
	else if (published?.pushed) { lines.push(published.error === 'no-base-branch' ? t('Sub\u00ed la rama; no abr\u00ed el PR porque el proyecto no estaba en una rama al empezar.') : t('Sub\u00ed la rama, pero el PR no se pudo abrir: {0}', published.error ?? '')); }
	else if (published) { lines.push(t('No se subi\u00f3 la rama: {0}', published.error ?? '')); }
	return lines.join('\n');
}
interface GoalResult { status: string; delivery?: Delivery }

const firstLine = (text: string, length: number): string => text.split('\n')[0].slice(0, length);
const relativeTo = (root: string, file: string): string => path.relative(root, file).split(path.sep).join('/');

/** Registers the goal commands and returns how many goals are running, for the IDE's activity count. */
export function registerGoalIntegration(deps: GoalIntegrationDeps): GoalIntegration {
	const { context, vscode, controller, metricsDirectory, showError } = deps;
	const t = (message: string, ...args: string[]): string => vscode.l10n.t(message, ...args);
	const log = vscode.window.createOutputChannel?.('ArmotuSitio Harness: objetivos', { log: true });
	if (log) { context.subscriptions.push(log); }
	/** Side work of a goal (decisions, card comments, history, commits): a failure never stops the goal, and it is logged. */
	const bestEffort = async <T>(work: Promise<T> | (() => Promise<T>), what: string): Promise<T | undefined> => {
		// A function also covers work that fails before it returns its promise (a missing client, a bad argument).
		try { return await (typeof work === 'function' ? work() : work); } catch (error) { log?.warn(what + ': ' + harnessErrorCode(error)); return undefined; }
	};
	const feed = (): ActivityFeed | undefined => controller.activityFeed;

	/** Phone notification through the user's webhook (block Y): title and state only, https only, never code or output. */
	const notifyWebhookSetting = async (title: string, state: string): Promise<void> => {
		const url: unknown = vscode.workspace.getConfiguration('atsHarness').get('notifyWebhook', '');
		if (typeof url === 'string' && url) { await bestEffort(notifyWebhook(url, title, state), 'webhook'); }
	};
	/** A notification with one action; it also reaches the webhook. */
	const notify = (title: string, state: string, detail: string, action?: () => unknown): void => {
		void notifyWebhookSetting(title, state);
		const label = t('Responder');
		void vscode.window.showInformationMessage(title + ': ' + detail, ...(action ? [label] : [])).then((choice: string | undefined) => { if (choice && action) { void action(); } });
	};
	/** Work Management client for card goals (block U); the extension wires it when MCP is enabled. */
	const cardClient = (): CardClient => {
		// The extension keeps the connected Work Management client on `controller.mcp.client`.
		const client = controller.mcp?.client;
		if (!client) { throw Error('HARNESS_UNSUPPORTED'); }
		return { tools: () => client.tools(), call: (name, args) => client.call(name, args) };
	};

	// --- Inline review of a delivery (block Z) ---
	/** Deliveries waiting for the user's decision, by worktree: Accept, Discard or an inline review cycle. */
	const deliveries = new Map<string, { delivery: Delivery; folder: Host; charter: GoalCharter }>();
	const deliveryOf = (file: string): string | undefined => [...deliveries.keys()].find(worktree => file.startsWith(worktree + path.sep));
	const reviewController = vscode.comments?.createCommentController?.('atsHarness.review', t('Revisi\u00f3n del Harness'));
	if (reviewController) {
		context.subscriptions.push(reviewController);
		// Comments are allowed on any line of a delivery's files, and nowhere else.
		reviewController.commentingRangeProvider = { provideCommentingRanges: (document: Host) => deliveryOf(document.uri.fsPath) ? [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)] : [] };
	}
	const reviewThreads = new Map<string, Host[]>();
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.reviewComment', (reply: Host) => {
		const thread = reply.thread;
		thread.comments = [...thread.comments, { body: new vscode.MarkdownString(reply.text), mode: vscode.CommentMode.Preview, author: { name: t('Vos') } }];
		const worktree = deliveryOf(thread.uri.fsPath);
		if (worktree) { reviewThreads.set(worktree, [...(reviewThreads.get(worktree) ?? []).filter(item => item !== thread), thread]); }
	}));
	/** Open the files of a delivery for review; comments are added with the editor's comment UI. */
	const openInlineReview = async (delivery: Delivery, files: readonly string[]): Promise<void> => {
		for (const file of files.slice(0, 20)) { await bestEffort(Promise.resolve(vscode.window.showTextDocument(vscode.Uri.file(path.join(delivery.worktree, file)), { preview: false, preserveFocus: true })), 'open ' + file); }
		void vscode.window.showInformationMessage(t('Coment\u00e1 las l\u00edneas que quieras cambiar y us\u00e1 \u00abArmoTuSitio: Enviar revisi\u00f3n de la entrega\u00bb.'));
	};
	/** Send the review: one correction task per comment, run as a new cycle on the same branch; threads resolve when verified. */
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.submitReview', async () => {
		try {
			const [worktree, threads] = [...reviewThreads.entries()].find(([, items]) => items.length) ?? [];
			const pending = worktree && deliveries.get(worktree);
			if (!pending || !threads) { void vscode.window.showInformationMessage(t('No hay comentarios de revisi\u00f3n pendientes.')); return; }
			const comments: ReviewComment[] = threads.map((thread, index) => ({
				id: String(index), file: relativeTo(worktree, thread.uri.fsPath), line: thread.range.start.line + 1,
				text: thread.comments.map((comment: Host) => typeof comment.body === 'string' ? comment.body : comment.body.value).join('\n')
			}));
			const result = await runGoal(pending.folder, { ...pending.charter, objective: reviewObjective(pending.charter.objective, reviewTasks(comments)), size: 'small' }, { delivery: pending.delivery });
			const changed = new Set(await bestEffort(deliveryFiles(pending.delivery), 'list delivery files') ?? []);
			const states = threadStates(comments, changed, result?.status === 'completed', () => undefined);
			threads.forEach((thread, index) => { if (states[String(index)] === 'resolved') { thread.state = vscode.CommentThreadState?.Resolved; } });
			reviewThreads.set(worktree, threads.filter((_, index) => states[String(index)] !== 'resolved'));
		} catch (error) { showError(error); }
	}));

	// --- Long processes reported through progress files (block Y) ---
	const processDirectory = path.join(context.globalStorageUri?.fsPath ?? os.tmpdir(), 'processes');
	context.environmentVariableCollection?.replace?.('ATS_PROGRESS_DIR', processDirectory);
	const processStates = new Map<string, ProcessView['state']>();
	const PROCESS_END: Partial<Record<ProcessView['state'], string>> = { stalled: t('parece trabado'), completed: t('termin\u00f3') };
	const processTimer = setInterval(() => {
		const current = feed();
		if (!current?.publish) { return; }
		const stallMinutes = Number(vscode.workspace.getConfiguration('atsHarness').get('stallMinutes', 15)) || 15;
		void bestEffort(readProcesses(processDirectory, stallMinutes), 'read progress files').then(views => {
			for (const view of publishProcesses(current, views ?? [], 'IDE', processStates)) { notify(view.title, view.state, PROCESS_END[view.state] ?? t('se detuvo')); }
		});
	}, 5000);
	processTimer.unref?.();
	context.subscriptions.push({ dispose: () => clearInterval(processTimer) });

	// --- Live goals, user saves and explorer marks (block O) ---
	const goals = new Map<string, LiveGoal>();
	// User saves inside a goal's tree are recorded so a step that also changed the file stops in conflict.
	if (vscode.workspace.onDidSaveTextDocument) {
		context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((document: Host) => {
			for (const goal of goals.values()) {
				if (goal.root && goal.saved && document.uri.fsPath.startsWith(goal.root + path.sep)) { goal.saved.add(relativeTo(goal.root, document.uri.fsPath)); }
			}
		}));
	}
	// The explorer marks the files a goal is changing, so the user sees where the Harness works.
	const decorationsChanged = vscode.EventEmitter ? new vscode.EventEmitter<Uri[] | Uri | undefined>() : undefined;
	if (decorationsChanged && vscode.window.registerFileDecorationProvider) {
		const working = (file: string): boolean => [...goals.values()].some(goal => !!goal.root && !!goal.files?.has(relativeTo(goal.root, file)));
		context.subscriptions.push(decorationsChanged, vscode.window.registerFileDecorationProvider({
			onDidChangeFileDecorations: decorationsChanged.event,
			provideFileDecoration: (uri: Host) => working(uri.fsPath) ? { badge: '\u25cf', tooltip: t('El Harness est\u00e1 trabajando en este archivo') } : undefined
		}));
	}
	const askGoal = async (goalId: string): Promise<void> => {
		const goal = goals.get(goalId);
		if (!goal?.answer || !goal.questions) { return; }
		const answers: string[] = [];
		for (const question of goal.questions) {
			const answer = await vscode.window.showInputBox({ title: t('El objetivo necesita tu respuesta'), prompt: question, ignoreFocusOut: true });
			if (answer === undefined) { return; }
			answers.push(answer);
		}
		const resolve = goal.answer; goal.answer = undefined; goal.questions = undefined;
		resolve(answers);
	};

	// --- One goal, from charter to delivery ---
	/** The ephemeral environment the charter names (block W), on ports Windows has not reserved. */
	const createGoalEnvironment = async (root: string, charter: GoalCharter, goalId: string) => {
		const template = charter.environment ? (await deps.environmentTemplates(root)).find(item => item.name === charter.environment) : undefined;
		if (!template) { return undefined; }
		const reserved = process.platform === 'win32' ? await bestEffort(deps.systemExec('netsh', ['int', 'ipv4', 'show', 'excludedportrange', 'protocol=tcp']), 'read reserved ports') : undefined;
		return createEnvironment({ template, goalId, exec: deps.systemExec, excludedPorts: parseExcludedPorts(reserved?.output ?? '') });
	};
	/**
	 * D5: the IDE installs from the lockfiles first (only cache-filling steps in the user's own checkout); once every
	 * step passed, commands go offline. A failed step leaves the network modes as they are and is logged.
	 */
	const syncDependencies = async (workRoot: string, subprojects: Subproject[], inWorktree: boolean, env: NodeJS.ProcessEnv, logDirectory: string): Promise<Record<string, string>> => {
		let synced = true;
		for (const sync of (await syncCommands(workRoot, subprojects)).filter(item => inWorktree || item.cacheOnly)) {
			const result = await bestEffort(runCommand({ root: workRoot, cwd: sync.cwd, command: sync.command, args: sync.args, env, logDirectory, timeoutSec: 900 }), 'dependency sync ' + sync.command);
			if (result?.exitCode !== 0) { synced = false; log?.warn('dependency sync ' + sync.command + ' in ' + sync.cwd + ' did not pass; commands keep network modes'); }
		}
		return synced ? offlineEnvironment() : {};
	};
	const definitionOfDone = async (workRoot: string, subprojects: Subproject[]) => {
		const migrations = await Promise.all(['.', ...subprojects.map(project => project.path)].map(folder => pathExists(path.join(workRoot, folder, 'migrations'))));
		return proposeDefinitionOfDone({ subprojects, hasMigrations: migrations.some(Boolean), hasApiContract: await pathExists(path.join(workRoot, 'openapi.yaml')), hasUi: subprojects.some(project => project.ecosystem === 'node') });
	};
	/** After a goal: the delivery package, the card milestone, and the user's choice (open, review inline, accept, discard). */
	const deliverGoal = async (input: { folder: Host; charter: GoalCharter; options: GoalRunOptions; report: GoalReport; state: GoalState; delivery?: Delivery; packageFile: string; restore?: RestorePoint; treeFiles: readonly string[] }): Promise<void> => {
		const { folder, charter, options, state, delivery, packageFile, restore } = input;
		let { report } = input;
		// Without a branch, the files are the ones the goal's accepted steps changed in the user's tree (L3).
		const files = delivery ? await bestEffort(deliveryFiles(delivery), 'list delivery files') ?? [] : [...input.treeFiles];
		const content = { state, spec: report.spec, done: report.done, files, ...(options.card ? { card: options.card.key } : {}) };
		// L9: the extensions run as Lola's own checks; a required one that did not pass keeps the goal from being done.
		const checkRoot = await fs.realpath(folder.uri.fsPath);
		const checkConfig = await readChecksConfig(checkRoot);
		const servers = files.length ? await bestEffort(windowExtensionServers(vscode, checkRoot), 'extension servers') : undefined;
		const planned = [...plannedChecks('done', files, checkConfig), ...(charter.delivery === 'branch-and-pr' ? plannedChecks('pull-request', files, checkConfig) : [])];
		const evidence = checksEvidence(servers ? await runExtensionChecks(planned, servers, { changed: files, task: charter.objective, config: checkConfig }) : planned.map(check => ({ id: check.id, tool: check.tool, status: 'not-run' as const, reason: 'extensions unavailable', required: !!check.required })));
		if (report.status === 'completed' && evidence.blocking.length) { report = { ...report, status: 'blocked', reason: 'extension-checks' }; }
		// L6: a stop without any change says so, instead of an unmet Definition of Done.
		if (report.status !== 'completed' && !files.length && report.reason === 'definition-of-done') { report = { ...report, reason: 'no-progress' }; }
		await fs.writeFile(packageFile, deliveryPackage(content) + (evidence.markdown ? '\n' + evidence.markdown + '\n' : '') + (options.linked ? '\n' + options.linked : '') + '\n## Descripci\u00f3n de PR\n\n' + pullRequestDescription(content) + (evidence.markdown ? '\n\n' + evidence.markdown : '') + (options.linked ?? ''));
		if (options.card && report.status === 'completed') { await bestEffort(() => commentMilestone(cardClient(), options.card!, t('Entrega lista en la rama {0}.', delivery?.branch ?? '')), 'card milestone'); }
		if (delivery) { deliveries.set(delivery.worktree, { delivery, folder, charter }); }
		const title = firstLine(charter.objective, 80);
		// A finished `branch-and-pr` goal pushes its branch and opens the PR; a refusal is reported, never worked around.
		const published: PublishedDelivery | undefined = report.status === 'completed' && delivery && charter.delivery === 'branch-and-pr'
			? await bestEffort(() => publishDelivery(delivery, deps.deliveryGitTool(delivery.root, delivery.worktree), { title: firstLine(charter.objective, 120), body: pullRequestDescription(content).slice(0, MAX_PR_BODY_LENGTH) }), 'publish delivery')
			: undefined;
		const message = report.status === 'completed' ? t('Objetivo terminado: {0}', title) : t('El objetivo se detuvo ({0}): {1}', goalStopReason(t, report.reason ?? report.status), title);
		const lastCommit = delivery ? await bestEffort(() => gitOutput(delivery.worktree, ['rev-parse', 'HEAD']).then(String), 'read delivery head') : undefined;
		// A goal stopped without any change leaves no empty `harness/` branch behind (L2).
		const changed = files.length > 0 || (!!lastCommit && !!delivery && lastCommit.trim() !== delivery.base);
		if (report.status !== 'completed' && delivery && !changed) { await bestEffort(discardDelivery(delivery), 'discard empty delivery'); deliveries.delete(delivery.worktree); }
		else if (report.status !== 'completed' && delivery) { stopped.set(state.goalId, { folder, charter, delivery, state }); await bestEffort(rememberStopped(delivery.root, state.goalId, delivery), 'remember stopped goal'); }
		options.onEnd?.(goalSummary(t, report, delivery, published, restore), { goalId: state.goalId, status: report.status, ...(report.reason ? { reason: report.reason } : {}), ...(delivery && changed ? { branch: delivery.branch } : {}), ...(lastCommit ? { lastCommit: lastCommit.trim() } : {}), stepsDone: state.steps.filter(step => step.status === 'done').length, changed });
		void notifyWebhookSetting(message, report.status);
		// A part of a multi-repo goal reports to its coordinator instead of asking.
		if (options.linked) { return; }
		// The goal is over: waiting for the user's choice must not keep it live (and the project busy) while the notification sits unanswered.
		void bestEffort(() => offerDelivery(message, packageFile, files, delivery), 'offer delivery');
	};
	/** The finished goal's notification and what the user picks in it, whenever they do. */
	const offerDelivery = async (message: string, packageFile: string, files: string[], delivery: Delivery | undefined): Promise<void> => {
		const open = t('Abrir entrega'), accept = t('Aceptar'), discard = t('Descartar'), review = t('Revisar inline');
		const choice = await vscode.window.showInformationMessage(message, open, ...(delivery ? [review, accept, discard] : []));
		if (choice === open) { await vscode.window.showTextDocument(vscode.Uri.file(packageFile)); }
		if (!delivery) { return; }
		if (choice === review) { await openInlineReview(delivery, files); }
		if (choice === accept) {
			const result = await acceptDelivery(delivery);
			if (result.integrated) { deliveries.delete(delivery.worktree); }
			else { void vscode.window.showWarningMessage(t('No se integr\u00f3: ten\u00e9s cambios sin guardar en {0}. La rama {1} queda lista para abrir un PR.', result.conflicts.slice(0, 3).join(', '), delivery.branch)); }
		}
		if (choice === discard) { await discardDelivery(delivery); deliveries.delete(delivery.worktree); }
	};
	/** The goal's branch and worktree, or none when it works in the user's tree. */
	const newDelivery = async (root: string, charter: GoalCharter): Promise<Delivery | undefined> =>
		charter.delivery === 'working-tree' ? undefined : createDelivery(root, worktreeStorage(root, 'deliveries'), charter.objective);
	/** Run one approved charter to the end in the background; the feed and notifications report it. */
	/** Goals that stopped with work on their branch, kept so the chat can continue them on the same branch (L2). */
	const stopped = new Map<string, { folder: Host; charter: GoalCharter; delivery: Delivery; state: GoalState }>();
	/** Stopped goals survive a closed IDE (L2): their delivery is kept on disk; the charter and steps come from the journal. */
	const stoppedFile = (root: string): string => path.join(metricsDirectory(root), 'goals', 'stopped.json');
	const readStopped = async (root: string): Promise<Record<string, Delivery>> => {
		try { const value: unknown = JSON.parse(await fs.readFile(stoppedFile(root), 'utf8')); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, Delivery> : {}; } catch { return {}; }
	};
	const rememberStopped = async (root: string, goalId: string, delivery: Delivery | undefined): Promise<void> => {
		const all = await readStopped(root);
		if (delivery) { all[goalId] = delivery; } else { delete all[goalId]; }
		await fs.mkdir(path.dirname(stoppedFile(root)), { recursive: true });
		await fs.writeFile(stoppedFile(root), JSON.stringify(all));
	};
	/** A stopped goal from an earlier IDE session; the stored delivery must still point inside this project's delivery folder. */
	const loadStopped = async (folder: Host, goalId: string): Promise<{ folder: Host; charter: GoalCharter; delivery: Delivery; state: GoalState } | undefined> => {
		if (!/^[a-z0-9-]{1,64}$/.test(goalId)) { return undefined; }
		const root = await fs.realpath(folder.uri.fsPath);
		const delivery = (await readStopped(root))[goalId];
		const storage = await fs.realpath(worktreeStorage(root, 'deliveries')).catch(() => worktreeStorage(root, 'deliveries'));
		if (!delivery || delivery.root !== root || typeof delivery.worktree !== 'string' || !delivery.worktree.startsWith(storage + path.sep) || typeof delivery.branch !== 'string' || !delivery.branch.startsWith('harness/') || typeof delivery.base !== 'string') { return undefined; }
		const state = await bestEffort(new FileGoalJournal(path.join(metricsDirectory(root), 'goals'), goalId).load(goalId), 'read stopped goal journal');
		return state ? { folder, charter: state.charter, delivery, state } : undefined;
	};
	/**
	 * L4: what a goal's agent asks mid-goal. A command the user allowed for this goal passes; anything else waits on one card,
	 * with the goal listed as waiting for permission, and continues from that same step once answered. The floor never asks.
	 */
	const goalApprover = (live: LiveGoal, root: string, extras: readonly string[]): ApprovalAsk => async request => {
		const line = request.kind === 'run' && request.command ? [request.command, ...(request.args ?? [])].join(' ') : undefined;
		if (line && extras.some(extra => line === extra || line.startsWith(extra + ' '))) { return 'once'; }
		live.permission = request.title;
		void notifyWebhookSetting(t('El objetivo espera tu permiso'), 'permission');
		try { return await deps.approvalCard(root)(request); } finally { live.permission = undefined; }
	};
	const runGoal = async (folder: Host, charter: GoalCharter, options: GoalRunOptions = {}): Promise<GoalResult | undefined> => {
		const root = await fs.realpath(folder.uri.fsPath);
		const goalId = Date.now().toString(36) + '-' + randomBytes(3).toString('hex');
		const live: LiveGoal = { folder, objective: firstLine(charter.objective, 160), startedAt: new Date().toISOString() };
		goals.set(goalId, live);
		const storage = path.join(metricsDirectory(root), 'goals');
		let environment: Awaited<ReturnType<typeof createGoalEnvironment>>;
		try {
			const delivery = options.delivery ?? await newDelivery(root, charter);
			const decisions = new DecisionLog(metricsDirectory(root));
			// Decisions in force reach every agent; the analyst asks when the request contradicts one (AA).
			charter = { ...charter, objective: charter.objective + decisionsPrompt(await bestEffort(decisions.relevant(), 'read decisions') ?? []) };
			const workRoot = delivery?.worktree ?? root;
			live.root = workRoot; live.saved = new Set(); live.files = new Set();
			// R8 / L3: work on the user's own branch keeps a restore point first; without one the goal does not touch the tree.
			const restore = !delivery && await pathExists(path.join(root, '.git')) ? await saveRestorePoint(root, goalId) : undefined;
			const authority = await inspectHarnessAuthority(workRoot);
			const delegate = authority.engine === 'project' && (await bestEffort(readProjectCapabilities(workRoot), 'read project capabilities') ?? []).includes('command-runner');
			const subprojects = await detectEcosystems(workRoot);
			const config = authority.engine === 'ide-native' ? await bestEffort(loadProjectConfig(workRoot), 'read project configuration') : undefined;
			environment = await createGoalEnvironment(root, charter, goalId);
			const baseEnv = (await currentCommandEnvironment()).env;
			const offline = await syncDependencies(workRoot, subprojects, !!delivery, baseEnv, path.join(storage, goalId + '-sync'));
			const extraEnv = { ...offline, ...environment?.exports };
			const ports = createGoalPorts({
				root: workRoot, projectName: folder.name, charter, goalId, feed: feed(),
				policy: { subprojects, delegate, extras: [...deps.commandExtras(), ...(options.extras ?? [])] }, surfaces: deps.execSurfaceGuard(workRoot, { subprojects, delegate, extras: [] }), env: { ...baseEnv, ...extraEnv },
				logDirectory: path.join(storage, goalId + '-logs'),
				gates: (config?.plan.gates ?? []).map(gate => ({ id: gate.id, command: gate.executable, args: gate.args, cwd: gate.cwd || '.' })),
				definitionOfDone: await definitionOfDone(workRoot, subprojects),
				stopRequested: () => goals.get(goalId)?.control,
				cache: await deps.resultCache(workRoot),
				userSaved: live.saved,
				ask: questions => new Promise(resolve => {
					live.questions = questions;
					// Each answer becomes a project decision, so the next goal does not ask it again (AA).
					live.answer = answers => {
						for (const [index, question] of answers ? questions.entries() : []) {
							void bestEffort(decisions.record({ title: question.slice(0, 120), context: firstLine(charter.objective, 300), decision: answers![index] ?? '', alternatives: [], scope: [], source: 'answer' }), 'record decision');
						}
						resolve(answers);
					};
					notify(t('El objetivo necesita tu respuesta'), 'answer', questions[0].slice(0, 120), () => askGoal(goalId));
				}),
				launch: request => deps.launchAgent(folder, workRoot, request, { inScope: file => inCharterScope(charter, file), extraEnv, approve: goalApprover(live, root, options.extras ?? []) }),
				// A branch delivery gets one commit per accepted step, made by the orchestrator (D7).
				afterStep: async state => {
					const step = state.steps.at(-1)!;
					for (const file of step.outcome?.diff.files ?? []) { live.files!.add(file.path); }
					decorationsChanged?.fire(undefined);
					if (delivery) { await bestEffort(commitStep(delivery, commitMessage('test', step.title)), 'commit step'); }
				}
			});
			void bestEffort(decisions.record({ title: 'Carta: ' + firstLine(charter.objective, 100), context: 'Carta aprobada', decision: firstLine(charter.objective, 300) + (charter.allowProduction ? '' : ' (sin tocar producci\u00f3n)'), alternatives: [], scope: charter.scope.flatMap(rule => rule.allow ?? []), source: 'charter' }), 'record charter');
			if (options.card) { await bestEffort(() => commentMilestone(cardClient(), options.card!, t('Plan aprobado: el Harness empez\u00f3 a trabajar en esta card.')), 'card milestone'); }
			const report = await new GoalOrchestrator(new FileGoalJournal(storage, goalId), ports, goalId).run(charter, delivery?.base);
			await bestEffort(new GoalUsageHistory(metricsDirectory(root)).record({ size: charter.size, tasks: Math.max(1, report.steps), calls: report.runs, at: new Date().toISOString() }), 'record usage');
			const state = await new FileGoalJournal(storage, goalId).load(goalId);
			await deliverGoal({ folder, charter, options, report, state, delivery, packageFile: path.join(storage, goalId + '-entrega.md'), treeFiles: [...live.files], ...(restore ? { restore } : {}) });
			return { status: report.status, delivery };
		} catch (error) {
			if (options.onEnd) { options.onEnd(t('El objetivo fall\u00f3 ({0}).', harnessErrorCode(error))); } else { showError(error); }
			return undefined;
		}
		finally { goals.delete(goalId); decorationsChanged?.fire(undefined); await environment?.destroy(); }
	};

	// --- Goals interrupted by a closed IDE (block N) and feed actions (block AC) ---
	const interrupted = new Map<string, { folder: Host; state: GoalState }>();
	const scanInterrupted = async (): Promise<void> => {
		if (!deps.ensureTrust()) { return; }
		for (const folder of vscode.workspace.workspaceFolders || []) {
			const root = await bestEffort(fs.realpath(folder.uri.fsPath), 'resolve ' + folder.name);
			if (!root) { continue; }
			const storage = path.join(metricsDirectory(root), 'goals');
			for (const goalId of (await FileGoalJournal.list(storage)).slice(0, 20)) {
				if (goals.has(goalId)) { continue; }
				const loaded = await bestEffort(new FileGoalJournal(storage, goalId).load(goalId), 'read goal journal ' + goalId);
				const state = loaded && interruptedOnLoad(loaded);
				if (state?.status !== 'interrupted') { continue; }
				interrupted.set(goalId, { folder, state });
				for (const item of goalActivityItems(state, folder.name)) { feed()?.publish?.(item); }
			}
		}
	};
	void bestEffort(scanInterrupted(), 'scan interrupted goals');
	/** Resuming starts from the state the journal recorded: the applied diff stays and done steps are not repeated. */
	const resumeGoal = async (goalId: string, previous: { folder: Host; state: GoalState }): Promise<void> => {
		interrupted.delete(goalId);
		// The old journal is closed so the next start does not offer it again.
		const oldStorage = path.join(metricsDirectory(await fs.realpath(previous.folder.uri.fsPath)), 'goals');
		await bestEffort(new FileGoalJournal(oldStorage, goalId).append({ type: 'state', at: new Date().toISOString(), status: 'cancelled', reason: 'resumed' }), 'close resumed journal');
		const done = previous.state.steps.filter(step => step.status === 'done').map(step => '- ' + step.title);
		const note = '\n\nThis goal was interrupted (the IDE closed). Steps already done, do not repeat them:\n' + (done.join('\n') || '- none') + '\nInspect the current state of the files before continuing.';
		void runGoal(previous.folder, { ...previous.state.charter, objective: previous.state.charter.objective + note });
	};
	/**
	 * Continues a stopped goal (L2): same branch and worktree, steps already done listed so they are not repeated, and the new
	 * task (with the permission just given) as the objective. R8: the branch must still be where the goal left it.
	 */
	const resumeStopped = async (goalId: string, previous: { folder: Host; charter: GoalCharter; delivery: Delivery; state: GoalState }, objective: string, onEnd?: GoalEndListener): Promise<GoalLaunch> => {
		const head = await bestEffort(() => gitOutput(previous.delivery.worktree, ['rev-parse', 'HEAD']).then(String), 'read stopped goal head');
		stopped.delete(goalId);
		await bestEffort(rememberStopped(previous.delivery.root, goalId, undefined), 'forget stopped goal');
		if (!head) { return { started: false, reason: 'error', code: 'HARNESS_GOAL_RESUME_BRANCH_GONE' }; }
		const done = previous.state.steps.filter(step => step.status === 'done').map(step => '- ' + step.title);
		const note = '\n\nThis continues a goal that stopped (' + (previous.state.reason ?? previous.state.status) + '). Steps already done, do not repeat them:\n' + (done.join('\n') || '- none') + '\nInspect the current state of the files before continuing.';
		const charter: GoalCharter = { ...previous.charter, objective: objective + note };
		void runGoal(previous.folder, charter, { delivery: previous.delivery, resumes: goalId, ...(onEnd ? { onEnd } : {}) });
		return { started: true, charter: t('Sigo el objetivo frenado en la rama {0}, sin repetir los pasos hechos.', previous.delivery.branch) };
	};
	/** Feed actions on a goal item (Inicio): answer, stop, and continue an interrupted goal. */
	controller.goalAct = async (itemId: string, action: string): Promise<boolean> => {
		const goalId = /^goal:(?<id>[a-z0-9-]{1,64})$/.exec(itemId)?.groups?.id;
		const goal = goalId ? goals.get(goalId) : undefined;
		const previous = goalId ? interrupted.get(goalId) : undefined;
		if (!goalId || (!goal && !previous)) { return false; }
		if (goal && action === 'answer') { await askGoal(goalId); }
		if (goal && action === 'stop') { goal.control = 'stop'; goal.answer?.(undefined); }
		if (!goal && previous && action === 'continue') { await resumeGoal(goalId, previous); }
		return true;
	};

	/** "Lola: Limpiar" (3.6): shows what the collector would remove and how much it frees, then does exactly that once confirmed. */
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.cleanup', async () => {
		try {
			const folders = (vscode.workspace.workspaceFolders || []) as Host[];
			const roots = (await Promise.all(folders.map(folder => bestEffort(fs.realpath(folder.uri.fsPath), 'resolve ' + folder.name)))).filter((root): root is string => !!root);
			const busy = new Set<string>([...deliveries.values()].map(item => item.delivery.branch).concat([...stopped.values()].map(item => item.delivery.branch)));
			const state = path.join(context.globalStorageUri.fsPath, 'lola-gc');
			const input = { projectStorages: roots.map(root => metricsDirectory(root)), stateDirectory: state, activeGoals: new Set(goals.keys()), activeWorktrees: new Set([...deliveries.keys()]) };
			const megabytes = (bytes: number): string => (bytes / 1048576).toFixed(1);
			const preview = await sweepHarness({ ...input, dryRun: true });
			const branches = await Promise.all(roots.map(root => sweepHarnessBranches(root, busy, { dryRun: true }).then(report => ({ root, report }))));
			const branchCount = branches.reduce((total, item) => total + item.report.items.length, 0);
			const lines = sweepSummary(preview).map(item => t('{0}: {1} ({2} MB)', item.kind, String(item.count), megabytes(item.bytes)));
			if (branchCount) { lines.push(t('Ramas harness/ sin commits propios: {0}', String(branchCount))); }
			const remote = branches.flatMap(item => item.report.kept.filter(kept => kept.target.startsWith('origin/')).map(kept => kept.target));
			if (remote.length) { lines.push(t('Ramas remotas que solo vos pod\u00e9s borrar: {0}', remote.join(', '))); }
			if (!preview.items.length && !branchCount) { void vscode.window.showInformationMessage(t('Lola no encontr\u00f3 nada para limpiar.')); return; }
			const clean = t('Limpiar');
			if (await vscode.window.showWarningMessage(t('Lola va a liberar {0} MB. \u00bfLimpio?', megabytes(preview.freedBytes)), { modal: true, detail: lines.join('\n') }, clean) !== clean) { return; }
			const done = await sweepHarness(input);
			for (const { root } of branches) { await bestEffort(sweepHarnessBranches(root, busy), 'sweep harness branches'); }
			void vscode.window.showInformationMessage(t('Lola liber\u00f3 {0} MB.', megabytes(done.freedBytes)));
		} catch (error) { showError(error); }
	}));
	/** Project decisions (block AA): review, archive, or export them to `docs/adr/` as an explicit action. */
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.decisions', async () => {
		try {
			const folder = (vscode.workspace.workspaceFolders || [])[0];
			if (!folder || !deps.ensureTrust()) { return; }
			const root = await fs.realpath(folder.uri.fsPath);
			const decisionLog = new DecisionLog(metricsDirectory(root));
			const active = await decisionLog.relevant();
			const exportLabel = t('Exportar al repositorio (docs/adr)');
			const picked = await vscode.window.showQuickPick<{ label: string; description?: string; detail?: string; id: string }>([{ label: exportLabel, id: '' }, ...active.map(item => ({ label: item.title, description: item.source + ' \u00b7 ' + item.at.slice(0, 10), detail: item.decision, id: item.id }))], { title: t('Decisiones vigentes de {0}', folder.name) });
			if (!picked) { return; }
			if (picked.label === exportLabel) { const written = await decisionLog.exportAdrs(path.join(root, 'docs', 'adr')); void vscode.window.showInformationMessage(t('{0} decisiones exportadas a docs/adr.', String(written.length))); return; }
			const archive = t('Archivar');
			if (await vscode.window.showInformationMessage(picked.detail ?? '', archive) === archive) { await decisionLog.archive(picked.id); }
		} catch (error) { showError(error); }
	}));

	// --- The goal command: charter, estimate and approval ---
	/** The charter's forbidden list in plain words; it comes from the computed list, never from a fixed sentence (L3). */
	const forbiddenLabel = (forbidden: readonly string[]): string => {
		const labels: Record<string, string> = {
			'git': t('git'), 'new-dependencies': t('dependencias nuevas'), 'publish': t('publicar'), 'force-push': t('push forzado'),
			'delete-remote-branch': t('borrar ramas remotas'), 'reset-hard': t('descartar trabajo con reset --hard'), 'git-fetch': t('traer cambios (fetch)'),
			'git-merge': t('unir ramas'), 'git-commit': t('commits'), 'git-push': t('subir la rama'), 'pull-request': t('abrir pull requests')
		};
		return forbidden.map(item => labels[item] ?? item).join(', ');
	};
	/** What the user approves: objective, done criteria, limits, budget, delivery, estimate and known problems. */
	const charterDetail = (input: { objective: string; charter: GoalCharter; inferred: ReturnType<typeof inferGoalOptions>; estimate: GoalEstimate; quota: ReturnType<typeof quotaCheck>; reserve: number; card?: CardContext; repositories: string[]; problems: DoctorCheck[] }): string => {
		const { objective, charter, inferred, estimate, quota, reserve, card, repositories, problems } = input;
		return [
			t('Objetivo: {0}', objective),
			inferred.target !== undefined ? t('Terminado cuando la m\u00e9trica llegue a {0}% (la mide el IDE).', String(inferred.target)) : t('Terminado cuando se cumpla la Definici\u00f3n de Terminado.'),
			inferred.allowProduction ? t('Puede tocar c\u00f3digo de producci\u00f3n y tests.') : t('S\u00f3lo tests: el c\u00f3digo de producci\u00f3n queda prohibido.'),
			t('Prohibido: {0}.', forbiddenLabel(charter.forbidden)),
			t('Presupuesto: {0} corridas, {1} minutos, {2} turnos por corrida.', String(charter.budget.maxRuns), String(charter.budget.maxMinutes), String(charter.budget.maxTurnsPerRun)),
			{
				'branch-and-pr': t('Entrega: rama con commits del orquestador; al terminar la sube y abre el pull request, con tus permisos de git.'),
				'local-branch': t('Entrega: rama local con commits del orquestador; push y PR quedan para vos.'),
				'working-tree': t('Entrega: cambios en tu rama actual, con un punto de restauraci\u00f3n guardado antes de empezar.')
			}[charter.delivery],
			...(charter.environment ? [t('Entorno ef\u00edmero: {0}, creado y destruido por el IDE.', charter.environment)] : []),
			t('Estimaci\u00f3n: {0}\u2013{1} llamadas al proveedor ({2}).', String(estimate.low), String(estimate.high), estimate.basis === 'history' ? t('seg\u00fan tu historial') : t('valor inicial')),
			...(quota.fits ? [] : [t('\u26a0 La estimaci\u00f3n supera el cupo disponible ({0} llamadas, reservando {1}% para tu trabajo manual). Divid\u00ed el objetivo o us\u00e1 el otro proveedor.', String(quota.available ?? 0), String(reserve))]),
			...(card ? [t('Card {0}: {1} criterios; {2}.', card.key, String(card.criteria.length), card.canComment ? t('se comentan los hitos') : t('modo lectura'))] : []),
			...(repositories.length > 1 ? [t('Repositorios en orden: {0}.', repositories.join(' \u2192 '))] : []),
			...problems.map(check => '\u26a0 ' + check.title + ': ' + check.detail + (check.action ? ' ' + check.action : ''))
		].join('\n');
	};
	/** Several repositories (T): integrated in order, each with its own branch; a stop in one part stops the rest. */
	const runMultiRepo = async (folders: Host[], charter: GoalCharter, objective: string, goalObjective: string, card?: CardContext): Promise<void> => {
		const parts = integrationOrder(folders.map((item: Host, index: number) => ({ name: item.name, root: item.uri.fsPath, dependsOn: index ? [folders[index - 1].name] : [] })));
		const delivered: RepoDelivery[] = [];
		for (const part of parts) {
			const partFolder = folders.find((item: Host) => item.name === part.name)!;
			const result = await runGoal(partFolder, { ...charter, objective: repoPartInstruction(goalObjective, part, parts, delivered) }, { linked: '(multi-repo)', ...(card ? { card } : {}) });
			if (result?.delivery) { delivered.push({ name: part.name, branch: result.delivery.branch }); }
			if (result?.status !== 'completed') { notify(t('El objetivo multi-repositorio se detuvo en {0}', part.name), 'blocked', result?.status ?? 'failed'); return; }
		}
		const summary = await vscode.workspace.openTextDocument({ language: 'markdown', content: '# ' + firstLine(objective, 200) + '\n\n' + linkedPullRequestsSection(delivered, '') });
		await vscode.window.showTextDocument(summary);
		notify(t('Objetivo multi-repositorio terminado'), 'completed', delivered.map(item => item.branch).join(', '));
	};
	/** Calls the charter needs, calibrated with local history, against the quota minus the manual reserve (AB). */
	const estimateGoal = async (folder: Host, root: string, provider: NativeProvider, charter: GoalCharter, repositories: number) => {
		const estimate = estimateCalls(charter.size, 3 * repositories, await bestEffort(new GoalUsageHistory(metricsDirectory(root)).list(), 'read usage history') ?? []);
		const cap = deps.providerCallsPer24h(folder);
		const remaining = cap > 0 ? (await readProviderInvocationQuota(metricsDirectory(root), cap)).providers[provider].remaining ?? undefined : undefined;
		const reserve = Number(vscode.workspace.getConfiguration('atsHarness').get('goalReservePercent', 20)) || 0;
		controller.quotaDescription = remaining === undefined ? t('Cupo: sin l\u00edmite local configurado') : t('Cupo de {0}: {1} llamadas restantes de {2}', provider, String(remaining), String(cap));
		return { estimate, reserve, quota: quotaCheck(estimate, remaining, cap > 0 ? cap : undefined, reserve) };
	};
	/**
	 * Shared goal launcher. `quick` (from the chat, JUN-008) infers what is safe to infer: this folder only, the recommended
	 * delivery and no ephemeral environment. The charter card, the doctor, the quota estimate and the service preflight still run.
	 */
	const launchGoal = async (folder: Host, objective: string, quick: boolean, onEnd?: GoalEndListener, form?: DecisionForm): Promise<GoalLaunch> => {
		const folders = vscode.workspace.workspaceFolders || [];
		const root = await fs.realpath(folder.uri.fsPath);
		// A card key in the instruction brings the card's description and criteria (U); without MCP it runs as plain text.
		const key = cardKeyOf(objective);
		const card = key && controller.mcp?.enabled?.() ? await bestEffort(() => readCard(cardClient(), key), 'read card ' + key) : undefined;
		const goalObjective = card ? cardObjective(objective, card) : objective;
		const others = folders.filter((item: Host) => item.uri.toString() !== folder.uri.toString());
		const extra = quick ? [] : others.length ? await vscode.window.showQuickPick(others.map((item: Host) => ({ label: item.name, folder: item })), { canPickMany: true, title: t('\u00bfEl objetivo cruza otros repositorios? Eleg\u00ed en orden de integraci\u00f3n (vac\u00edo: s\u00f3lo {0})', folder.name) }) : [];
		if (extra === undefined) { return { started: false, reason: 'declined' }; }
		// The form decides (L1); matching words in the text is only the last resort when the form says nothing (2.1).
		const ecosystems = await detectEcosystems(root);
		const inferred = formGoalOptions(form, inferGoalOptions(objective, ecosystems), ecosystems);
		const branch = t('Rama local harness/\u2026 (recomendado)'), tree = t('Cambios en mi \u00e1rbol de trabajo'), published = t('Rama, push y pull request');
		const git = await pathExists(path.join(root, '.git'));
		// From the chat the recommended delivery is inferred: a local branch keeps the user's uncommitted work untouched.
		// A request that asks for the push or the PR gets them at the end, under the user's git permissions.
		const inferredChoice = form?.delivery ? { 'pull-request': published, 'new-branch': branch, 'current-branch': tree }[form.delivery] : inferred.publish ? published : branch;
		let deliveryChoice: string | undefined = tree;
		if (git) { deliveryChoice = quick ? inferredChoice : await vscode.window.showQuickPick([branch, published, tree], { title: t('\u00bfC\u00f3mo quer\u00e9s recibir el trabajo?') }); }
		if (!deliveryChoice) { return { started: false, reason: 'declined' }; }
		const setting = vscode.workspace.getConfiguration('atsHarness').get<string>('goalProvider', 'claude');
		// L7: `auto` picks the implementer that failed less in this project's history; the choice is shown in the charter.
		const picked = setting === 'auto' ? preferredProvider((await bestEffort(readAgentStatistics(metricsDirectory(root)), 'read agent history'))?.entries ?? [], 'implementer', 'claude') : undefined;
		const provider: NativeProvider = picked?.provider ?? (setting === 'codex' ? 'codex' : 'claude');
		const templates = await bestEffort(deps.environmentTemplates(root), 'read environment templates') ?? [];
		const none = t('Sin entorno ef\u00edmero');
		const environmentChoice = !quick && templates.length ? await vscode.window.showQuickPick([none, ...templates.map(item => item.name)], { title: t('\u00bfEl objetivo necesita un entorno ef\u00edmero?') }) : none;
		if (!environmentChoice) { return { started: false, reason: 'declined' }; }
		// Several repositories always deliver on branches, each integrated in order.
		const deliveryByChoice: Record<string, GoalCharter['delivery']> = { [branch]: 'local-branch', [published]: 'branch-and-pr', [tree]: extra.length ? 'local-branch' : 'working-tree' };
		const delivery = deliveryByChoice[deliveryChoice];
		const charter: GoalCharter = { ...defaultCharter(goalObjective, provider, provider === 'claude' ? 'codex' : 'claude', { ...inferred, delivery, ...(form?.needs ? { needs: form.needs } : {}) }), ...(environmentChoice !== none ? { environment: environmentChoice } : {}) };
		const { estimate, reserve, quota } = await estimateGoal(folder, root, provider, charter, 1 + extra.length);
		// The full doctor runs before approval, so an environment problem shows now and not halfway through (X).
		const problems = (await bestEffort(deps.doctorFor(root), 'machine doctor') ?? []).filter(check => check.status === 'problem' || (charter.environment && check.id === 'docker' && check.status !== 'ok'));
		const repositories = [folder.name, ...extra.map((item: Host) => item.label)];
		const approve = t('Aprobar carta');
		const detail = charterDetail({ objective, charter, inferred, estimate, quota, reserve, card, repositories, problems }) + (picked ? '\n' + (picked.basis === 'history' ? t('Proveedor: {0}, elegido porque fall\u00f3 menos en este proyecto.', provider) : t('Proveedor: {0} (todav\u00eda no hay historial suficiente para elegir).', provider)) : '');
		// From the chat the instruction is the approval: the charter is shown there, and the goal can be paused or stopped.
		if (!quick && await vscode.window.showWarningMessage(t('\u00bfAprob\u00e1s esta carta?'), { modal: true, detail }, approve) !== approve) { return { started: false, reason: 'declined' }; }
		// L4: one card before starting with the commands the proposal needs and the rules do not cover yet.
		// L7: what the user already allowed in this project (a remembered rule or an extra) is never asked again.
		const permissions = await loadPermissions(root);
		const remembered = (line: string): boolean => { const [command, ...args] = line.split(/\s+/); return deps.commandExtras().includes(line) || permissions.decide({ kind: 'run', command, args, cwd: '.' }).decision === 'allow'; };
		const asked = (form?.needs ?? []).filter(need => need.startsWith('run:')).map(need => need.slice(4).trim()).filter(line => line && !remembered(line));
		let allowed: string[] = [];
		if (asked.length) {
			const once = t('Permitir esta vez'), always = t('Permitir siempre en este proyecto');
			const answer = await vscode.window.showWarningMessage(t('El objetivo va a necesitar correr estos comandos. \u00bfLos permit\u00eds?'), { modal: true, detail: asked.join('\n') }, once, always);
			if (answer === always) { for (const line of asked) { await addUserRule('run:' + line, 'allow', undefined, root); } }
			allowed = answer ? asked : [];
		}
		if (!await deps.servicePreflight(root)) { return { started: false, reason: 'service' }; }
		if (extra.length) { void runMultiRepo([folder, ...extra.map((item: Host) => item.folder)], charter, objective, goalObjective, card); }
		else {
			// The branch and worktree exist before the goal is reported as started: if git cannot create them, the chat falls
			// back to the direct writer instead of announcing a goal that dies on its first step.
			const delivery = await newDelivery(root, charter);
			void runGoal(folder, charter, { ...(card ? { card } : {}), ...(onEnd ? { onEnd } : {}), ...(delivery ? { delivery } : {}), ...(allowed.length ? { extras: allowed } : {}) });
		}
		return { started: true, charter: detail };
	};
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.goal', async (requested?: string, objectiveArgument?: string) => {
		try {
			if (!deps.ensureTrust()) { void vscode.window.showWarningMessage(t('Marc\u00e1 el workspace como confiable para iniciar un objetivo.')); return; }
			const folders = vscode.workspace.workspaceFolders || [];
			const folder = folders.find((item: Host) => item.uri.fsPath === requested) ?? (folders.length === 1 ? folders[0] : (await vscode.window.showWorkspaceFolderPick()));
			if (!folder) { return; }
			const objective = typeof objectiveArgument === 'string' && objectiveArgument.trim() ? objectiveArgument : await vscode.window.showInputBox({ title: t('Nuevo objetivo'), prompt: t('Una instrucci\u00f3n; el Harness trabaja solo hasta terminarla y s\u00f3lo pregunta lo indispensable.'), ignoreFocusOut: true });
			if (!objective?.trim()) { return; }
			await launchGoal(folder, objective, false);
		} catch (error) { showError(error); }
	}));
	return {
		startFromChat: async (folder, objective, onEnd, form) => {
			if (!deps.ensureTrust()) { return { started: false, reason: 'untrusted' }; }
			// A goal already running in this project is the writer: a second one would compete for the same lease.
			if ([...goals.values()].some(goal => goal.folder.uri.toString() === folder.uri.toString())) { return { started: false, reason: 'busy' }; }
			// The chat shows the code and continues on the direct writer; the log keeps it for diagnosis.
			try {
				// L2: a validated continuation of a stopped goal resumes on its branch instead of starting from zero.
				const previous = form?.continues ? stopped.get(form.continues) ?? await loadStopped(folder, form.continues) : undefined;
				if (previous && previous.folder.uri.toString() === folder.uri.toString()) { return await resumeStopped(form!.continues!, previous, objective, onEnd); }
				return await launchGoal(folder, objective, true, onEnd, form);
			} catch (error) {
				const code = harnessErrorCode(error);
				log?.error('start from chat: ' + code);
				return { started: false, reason: 'error', code };
			}
		},
		running: () => goals.size,
		list: () => [...goals.entries()].map(([id, goal]) => ({
			id, project: String(goal.folder.name ?? ''), objective: goal.objective, startedAt: goal.startedAt, questions: goal.questions ?? [],
			status: goal.control === 'stop' ? 'stopping' : goal.control === 'pause' ? 'pausing' : goal.questions?.length ? 'waiting-answers' : goal.permission ? 'waiting-permission' : 'running'
		})),
		control: (id, action) => {
			const goal = goals.get(id);
			if (!goal) { return false; }
			// Stop wins over pause, like the activity feed buttons; the goal honors it at its next safe point.
			if (goal.control !== 'stop') { goal.control = action; }
			return true;
		}
	};
}
