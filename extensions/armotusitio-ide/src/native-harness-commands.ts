/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** The native Harness commands of the command palette and the Harness views (audit P06): doctor, permissions, agents, workflows, traces, worktrees, project Harness, support. */
import { createHash } from 'node:crypto';
import { detectEcosystems, describeEcosystems } from './native-ecosystems.ts';
import { createCommandPolicy } from './native-command-policy.ts';
import { detectServiceNeeds, probeService } from './native-services.ts';
import { listUserRules, removeUserRule } from './native-permissions.ts';
import { doctorReport } from './native-machine-doctor.ts';
import { collectOrphans } from './native-ephemeral-env.ts';
import { NativeHarness, type Plan } from './native-harness.ts';
import { harnessErrorCode } from './native-chat.ts';
import { proposeProjectConfig, loadProjectConfig, writeProjectConfig, generatedConfigDigest, removeGeneratedProjectConfig } from './native-project.ts';
import { reviewAgentDraft, inspectAgentWorkspace, type NativeProvider, type AgentRole, type AgentDraft } from './native-providers.ts';
import { listChatToolCheckpoints, inspectChatToolCheckpoints, toolCheckpointBefore, restoreChatToolCheckpoint } from './native-chat-tool-checkpoints.ts';
import { buildSupportReport, exportSupportReport } from './native-support.ts';
import { inspectHarnessAuthority } from './native-authority.ts';
import { listProjectSkills, readProjectSkill, type ProjectSkill } from './native-project-skills.ts';
import { listProjectGuides, validateProjectGuides } from './native-project-guidance.ts';
import { readProjectGateCatalog, validateProjectGateCatalog, planProjectGateWaves } from './native-project-gates.ts';
import { assessHybridGateReadiness } from './native-hybrid-readiness.ts';
import { buildAgentInvocation } from './native-agent-execution.ts';
import { readAgentStatistics, recordAgentMetric } from './native-agent-metrics.ts';
import { NativeAgentWorkflow, proposedWorkflow, workflowDigest, type WorkflowRun } from './native-agent-workflow.ts';
import { createAgentWorktree, removeCleanAgentWorktree, listAgentWorktrees, worktreeStorage, type ManagedWorktree } from './native-agent-worktree.ts';
import { describeEngine, probeProjectHandshake, readProjectCapabilities, compareHybridCapabilities, verifiedNativeCapabilities } from './native-engine-contract.ts';
import { diagnoseProvider } from './native-provider-diagnostics.ts';
import { summarizeGatePerformance } from './native-performance.ts';
import { acquireSharedExecutionFence, inspectSharedExecutionFence, reconcileSharedExecutionFence } from './native-shared-fence.ts';
import { createWorktreeCheckpoint, readWorktreeCheckpoint, rollbackWorktreeCheckpoint, type WorktreeCheckpoint } from './native-worktree-checkpoint.ts';
import { integrateWorktreeChanges, reconcileWorktreeIntegration, rollbackWorktreeIntegration } from './native-worktree-integration.ts';
import { delegateProjectGate, queryProjectEngineStatus } from './native-engine-interop.ts';
import { assessWorkflowRecovery } from './native-workflow-recovery.ts';
import { exportOtlp, validateOtlpEndpoint } from './native-otlp.ts';
import { buildAdaptiveWorkflow } from './native-agent-planner.ts';
import { acquireWriterLease, type WriterLease } from './native-hybrid-writer.ts';
import { describeTrace, taskTrace, traceparent, workflowTrace, type TraceSpan } from './native-trace.ts';
import { reserveProviderInvocation, readProviderInvocationQuota, assertProviderBudget, readProviderBudget, budgetEnabled, type BudgetStatus } from './native-provider-quota.ts';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import type { Host, HarnessServices } from './native-harness-services.ts';

/** IDs of `<uuid>.json` records in a private state directory, bounded to 500. */
async function listRecordIds(directory: string, tooLarge: string): Promise<string[]> {
	const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
		throw error;
	});
	if (entries.length > 500) { throw Error(tooLarge); }
	return entries.filter(entry => entry.isFile() && !entry.isSymbolicLink() &&
		/^[a-f0-9-]{36}\.json$/i.test(entry.name)).map(entry => entry.name.slice(0, -5));
}

/** What the commands take from the composition root. */
export type HarnessCommandDeps = Pick<HarnessServices, 'goalIntegration' | 'resultCache' | 'vscode' | 'context' | 'controller' | 'assertIdle' | 'assertProviderCapacity' | 'authorized' | 'budgetStatus' | 'choose' | 'chooseProjectHarness' | 'commandExtras' | 'coordinatedWriters' | 'devSecrets' | 'doctorFor' | 'draftOf' | 'effortFor' | 'ensureTrust' | 'executions' | 'metricsDirectory' | 'modelFor' | 'nativeChat' | 'profileEnvironment' | 'projectKeyOf' | 'projectReferences' | 'providerAvailability' | 'providerBudget' | 'providerCallsPer24h' | 'providerSlots' | 'recordSpend' | 'requiredWriterIsolation' | 'runGuardedAgent' | 'settings' | 'showError' | 'systemExec' | 'toolCheckpointStorage' | 'webSearchKey' | 'webSearchOn'>;

/** Register every native Harness command; their disposables go to the extension context. */
export function registerHarnessCommands(deps: HarnessCommandDeps): void {
	const { goalIntegration, resultCache, vscode, context, controller, assertIdle, assertProviderCapacity, authorized, budgetStatus, choose, chooseProjectHarness, commandExtras, coordinatedWriters, devSecrets, doctorFor, draftOf, effortFor, ensureTrust, executions, metricsDirectory, modelFor, nativeChat, profileEnvironment, projectKeyOf, projectReferences, providerAvailability, providerBudget, providerCallsPer24h, providerSlots, recordSpend, requiredWriterIsolation, runGuardedAgent, settings, showError, systemExec, toolCheckpointStorage, webSearchKey, webSearchOn } = deps;
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.machineDoctor', async () => {
		try {
			const folder = (vscode.workspace.workspaceFolders || [])[0];
			const checks = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Revisando la m\u00e1quina\u2026') }, () => doctorFor(folder ? folder.uri.fsPath : process.cwd()));
			const document = await vscode.workspace.openTextDocument({ language: 'markdown', content: doctorReport(checks) });
			await vscode.window.showTextDocument(document);
		} catch (error) { showError(error); }
	}));
	/** Saved permission rules with their decision and scope; the ones the user picks are revoked. */
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.managePermissions', async () => {
		try {
			const rules = await listUserRules();
			if (!rules.length) { void vscode.window.showInformationMessage(vscode.l10n.t('No ten\u00e9s reglas de permisos guardadas.')); return; }
			const decisions = { allow: vscode.l10n.t('Permitir'), ask: vscode.l10n.t('Preguntar'), deny: vscode.l10n.t('Denegar') };
			const picked = await vscode.window.showQuickPick(rules.map(entry => ({
				label: entry.rule, entry,
				description: decisions[entry.decision] + ' \u00b7 ' + (entry.project ? vscode.l10n.t('solo el proyecto {0}', entry.project) : vscode.l10n.t('todos los proyectos')),
				detail: vscode.l10n.t('Origen: ~/.armotusitio/permissions.json')
			})), { canPickMany: true, title: vscode.l10n.t('Permisos guardados'), placeHolder: vscode.l10n.t('Marc\u00e1 las reglas que quer\u00e9s revocar') });
			if (!picked?.length) { return; }
			for (const item of picked) { await removeUserRule(item.entry.rule, undefined, item.entry.project); }
			void vscode.window.showInformationMessage(vscode.l10n.t('Reglas revocadas: {0}. La pr\u00f3xima vez esas acciones se preguntan de nuevo.', String(picked.length)));
		} catch (error) { showError(error); }
	}));

	// The collector runs once per activation: no goal is active yet, so every labeled leftover is an orphan.
	void collectOrphans(systemExec, new Set()).catch(() => undefined);


	/** Web search for one project (decision D9): applies from the next run (EC-148); fetching URLs stays forbidden. */
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.webSearch', async (requested?: string) => {
		try {
			const folder = (await choose(requested, true))?.folder;
			if (!folder) { return; }
			const root = await fs.realpath(folder.uri.fsPath);
			const on = vscode.l10n.t('Encender'), off = vscode.l10n.t('Apagar');
			const picked = await vscode.window.showWarningMessage(
				vscode.l10n.t('B\u00fasqueda web en {0}: {1}.', folder.name, webSearchOn(root) ? vscode.l10n.t('encendida') : vscode.l10n.t('apagada')),
				{ modal: true, detail: vscode.l10n.t('Encendida, el agente puede buscar documentaci\u00f3n con el buscador de su proveedor. Las consultas llegan a ese buscador, quedan en el informe y una consulta con un secreto corta la corrida. Nunca puede abrir URLs, y los comandos siguen sin red. Aplica desde la pr\u00f3xima corrida.') },
				on, off);
			// An open session keeps the tools it started with: close it so search and native children are never active together.
			if (picked) { await context.globalState.update(webSearchKey(root), picked === on); await nativeChat.dispose(); }
		} catch (error) { showError(error); }
	}));
	/** Manage development secrets (block V): add or rotate, remove, list with use audit; values are never shown. */
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.devSecrets', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const folders = vscode.workspace.workspaceFolders || [];
			const folder = folders.find((item: Host) => item.uri.fsPath === requested) ?? (folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick());
			if (!folder) { return; }
			const key = projectKeyOf(await fs.realpath(folder.uri.fsPath));
			const add = vscode.l10n.t('Agregar o rotar un secreto'), remove = vscode.l10n.t('Quitar un secreto');
			const existing = devSecrets.list(key);
			const picked = await vscode.window.showQuickPick([
				{ label: add }, ...(existing.length ? [{ label: remove }] : []),
				...existing.map(meta => ({ label: meta.name, description: meta.commands.join(', '), detail: vscode.l10n.t('Usos: {0} \u00b7 \u00faltimo: {1}', String(meta.uses), meta.lastUsedAt ?? '\u2014') }))
			], { title: vscode.l10n.t('Secretos de desarrollo de {0}', folder.name) });
			if (picked?.label === add) {
				const name = await vscode.window.showInputBox({ title: vscode.l10n.t('Nombre de la variable'), placeHolder: 'APP_E2E_DSN', validateInput: (value: string) => /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? undefined : vscode.l10n.t('May\u00fasculas, n\u00fameros y guiones bajos.') });
				if (!name) { return; }
				const value = await vscode.window.showInputBox({ title: vscode.l10n.t('Valor de {0}', name), password: true, ignoreFocusOut: true });
				if (!value) { return; }
				const rules = await vscode.window.showInputBox({ title: vscode.l10n.t('Comandos que pueden usarlo'), prompt: vscode.l10n.t('Separados por coma; @carpeta limita la carpeta. Ejemplo: go test @apps/api'), ignoreFocusOut: true });
				if (!rules?.trim()) { return; }
				await devSecrets.set(key, name, value, rules.split(',').map((rule: string) => rule.trim()).filter(Boolean));
				void vscode.window.showInformationMessage(vscode.l10n.t('Secreto {0} guardado en el llavero del sistema.', name));
			}
			if (picked?.label === remove) {
				const target = await vscode.window.showQuickPick(existing.map(meta => meta.name), { title: remove });
				if (target) { await devSecrets.remove(key, target); }
			}
		} catch (error) { showError(error); }
	}));
	controller.nativeRunning = () => executions.running.size + executions.runningAgents.size + executions.pendingAgents.size + executions.runningWorkflows.size + executions.pendingWorkflows.size + goalIntegration.running();
	// The chat's `/objetivos` reads and steers the same live goals as the activity feed.
	controller.goals = { list: () => goalIntegration.list(), control: (id: string, action: 'pause' | 'stop') => goalIntegration.control(id, action) };
	controller.nativeProjects = async () => {
		const rows: any[] = [];
		if (!settings.enabled()) { return rows; }
		for (const folder of vscode.workspace.workspaceFolders || []) {
			try {
				if ((await inspectHarnessAuthority(folder.uri.fsPath)).engine === 'project') { continue; }
				const selected = await choose(folder.uri.fsPath);
				if (!selected) { continue; }
				const tasks = ensureTrust() ? await selected.engine.list() : [];
				const diagnostic = ensureTrust() ? await selected.engine.diagnose() : undefined;
				const configured = ensureTrust() ? !!await loadProjectConfig(folder.uri.fsPath) : false;
				const workflows = ensureTrust() ? await new NativeAgentWorkflow(folder.uri.fsPath, path.join(metricsDirectory(folder.uri.fsPath), 'workflows')).history().catch(() => []) : [];
				const agentMetrics = ensureTrust() ? await readAgentStatistics(metricsDirectory(folder.uri.fsPath)).catch(() => null) : null;
				const engineContract = await describeEngine(folder.uri.fsPath);
				rows.push({ root: folder.uri.fsPath, name: folder.name, engine: 'ide-native', configured, lock: diagnostic?.lock, engineContract: { version: engineContract.schemaVersion, supported: engineContract.supported, unavailable: engineContract.unavailable }, workflows: workflows.slice(0, 5).map(w => ({ id: w.id, status: w.status, verification: w.verification, steps: w.steps.map(step => ({ id: step.id, status: step.status, role: step.role, provider: step.provider, durationMs: step.durationMs })) })), agentMetrics: agentMetrics ? { count: agentMetrics.count, successRate: agentMetrics.successRate, p95DurationMs: agentMetrics.p95DurationMs, usageSamples: agentMetrics.usageSamples, measuredInputTokens: agentMetrics.measuredInputTokens, measuredOutputTokens: agentMetrics.measuredOutputTokens, estimatedCostUsd: agentMetrics.estimatedCostUsd, measuredCachedInputTokens: agentMetrics.measuredCachedInputTokens, providerBreakdown: agentMetrics.providerBreakdown, unmeteredSamples: agentMetrics.unmeteredSamples, recommendations: agentMetrics.recommendations } : null, gatePerformance: summarizeGatePerformance(tasks), agentActive: executions.runningAgents.has(folder.uri.fsPath) || executions.runningWorkflows.has(folder.uri.fsPath), tasks: tasks.sort((a, b) => Number(b.attempts.at(-1)?.status === 'running') - Number(a.attempts.at(-1)?.status === 'running')).slice(0, 100).map(task => ({ id: task.id, title: task.title, status: task.attempts.at(-1)?.status || 'pending', attempts: task.attempts.length, gates: task.plan.gates.map(gate => ({ id: gate.id, dependsOn: gate.dependsOn || [], status: task.attempts.at(-1)?.results.find(result => result.id === gate.id)?.status || 'pending' })), reconciliationRequired: task.attempts.at(-1)?.status === 'running' && (diagnostic?.lock !== 'active' || diagnostic?.lockTask !== task.id || diagnostic?.lockAttempt !== task.attempts.at(-1)?.id) })) });
			} catch { rows.push({ root: folder.uri.fsPath, name: folder.name, engine: 'ide-native', error: true, tasks: [] }); }
		}
		return rows;
	};
	const ticker = setInterval(() => { if (executions.running.size || providerSlots()) { controller.refresh(); } }, 1500);
	context.subscriptions.push({ dispose: () => clearInterval(ticker) });
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeAgentReview', async (requested?: string) => {
		try {
			if (!ensureTrust()) { vscode.window.showWarningMessage(vscode.l10n.t('Workspace trust is required to prepare agents.')); return; }
			const chosen = await choose(requested, true);
			if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			const provider = await vscode.window.showQuickPick(['codex', 'claude'], { title: vscode.l10n.t('Eleg\u00ed el proveedor de IA (solo revisi\u00f3n)') }) as NativeProvider | undefined;
			if (!provider) { return; }
			const role = await vscode.window.showQuickPick(['planner', 'implementer', 'reviewer'], { title: vscode.l10n.t('Eleg\u00ed el rol del agente') }) as AgentRole | undefined;
			if (!role) { return; }
			const instruction = await vscode.window.showInputBox({ title: vscode.l10n.t('Instrucci\u00f3n del agente (no se env\u00eda al proveedor)'), prompt: vscode.l10n.t('Describ\u00ed la tarea propuesta. No se ejecuta ninguna IA.') });
			if (!instruction) { return; }
			const readOnly = role !== 'implementer';
			const projectHarness = (await inspectHarnessAuthority(root)).engine === 'project';
			if (projectHarness && !readOnly) { throw Error('HARNESS_HYBRID_WRITER_UNAVAILABLE'); }
			const skills = await listProjectSkills(root);
			const guides = await listProjectGuides(root);
			const preview = { skills: skills.map(skill => ({ name: skill.name, source: skill.source, digest: skill.digest })), guides };
			const draft = draftOf(root, provider, role, instruction);
			const reviewed = reviewAgentDraft(draft);
			const inventory = await inspectAgentWorkspace(root);
			if (!ensureTrust() || await fs.realpath(chosen.folder.uri.fsPath) !== root) { return; }
			const reviewPreview = JSON.stringify({ review: reviewed, inventory, ...preview, hybrid: projectHarness, executionEnabled: false }, null, 2);
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: reviewPreview }), { preview: true });
			vscode.window.showInformationMessage(vscode.l10n.t('Agent proposal reviewed locally. No provider was invoked.'));
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));


	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeAgentExecute', async (requested?: string) => {
		try {
			if (!ensureTrust()) { vscode.window.showWarningMessage(vscode.l10n.t('Se requiere un workspace confiable.')); return; }
			const chosen = await choose(requested, true); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			if (executions.runningAgents.has(root) || executions.pendingAgents.has(root) || executions.runningWorkflows.has(root) || executions.pendingWorkflows.has(root) || executions.running.has(chosen.folder.uri.toString())) { throw Error('HARNESS_ALREADY_RUNNING'); }
			const provider = await vscode.window.showQuickPick(['codex', 'claude'], { title: vscode.l10n.t('Proveedor de IA local') }) as NativeProvider | undefined;
			if (!provider) { return; }
			const role = await vscode.window.showQuickPick(['planner', 'implementer', 'reviewer'], { title: vscode.l10n.t('Rol del agente') }) as AgentRole | undefined;
			if (!role) { return; }
			const projectHarness = (await inspectHarnessAuthority(root)).engine === 'project';
			// Hybrid mode is intentionally read-only until shared writer fencing is implemented.
			if (projectHarness && role === 'implementer') { throw Error('HARNESS_HYBRID_WRITER_UNAVAILABLE'); }
			const requestedInstruction = await vscode.window.showInputBox({ title: vscode.l10n.t('Instrucci\u00f3n del agente'), prompt: vscode.l10n.t('Describ\u00ed una tarea acotada. No incluyas credenciales.') });
			if (!requestedInstruction) { return; }
			const guides = await listProjectGuides(root);
			const selectedProjectSkills: ProjectSkill[] = [];
			{
				const skills = await listProjectSkills(root);
				if (skills.length) {
					const selected: Array<{ skill: ProjectSkill }> | undefined = await vscode.window.showQuickPick(
						skills.map(skill => ({ label: skill.name, description: skill.source, skill })),
						{ title: 'Skills del proyecto (hasta 8, opcional)', canPickMany: true });
					if (!selected) { return; }
					if (!Array.isArray(selected) || selected.length > 8 ||
						new Set(selected.map(item => item.skill?.source + '/' + item.skill?.name)).size !== selected.length ||
						selected.some(item => !skills.some(skill => skill.name === item.skill?.name &&
							skill.source === item.skill.source && skill.digest === item.skill.digest))) {
						throw Error('HARNESS_PROJECT_SKILL_SELECTION_INVALID');
					}
					for (const item of selected) {
						// Recheck each digest before presenting the reviewed invocation.
						await readProjectSkill(root, item.skill);
						selectedProjectSkills.push(item.skill);
					}
				}
			}
			const instruction = requestedInstruction + projectReferences(guides, selectedProjectSkills);
			// Native Codex children are never implicit: they cost extra provider calls and
			// are available only to read-only roles in an explicitly reviewed run.
			let nativeSubagents = false;
			if (provider === 'codex' && role !== 'implementer' && !webSearchOn(root)) {
				const delegation = await vscode.window.showQuickPick([
					{ label: 'Sin subagentes (predeterminado)', value: false },
					{ label: 'Hasta dos subagentes Codex simult\u00e1neos (cuota adicional)', value: true }
				], { title: 'Delegaci\u00f3n opt-in de solo lectura' });
				if (!delegation) { return; }
				nativeSubagents = delegation.value;
			}
			const draft: AgentDraft = { ...draftOf(root, provider, role, instruction), nativeSubagents };
			const invocation = buildAgentInvocation(draft);
			const preview = JSON.stringify({
				project: root, role, provider, permissionMode: draft.readOnly ? 'read-only' : 'workspace-write (Codex) / dontAsk (Claude)',
				command: invocation.executable, args: invocation.args, instruction, warning: 'Este proceso puede consumir tokens e interactuar con el workspace. Los l\u00edmites de aislamiento dependen del proveedor.'
			}, null, 2);
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: preview }), { preview: true });
			const approved = await vscode.window.showWarningMessage(vscode.l10n.t('\u00bfEjecutar este agente local con los permisos indicados? Sin autorizaci\u00f3n no se inicia ning\u00fan proveedor.'), { modal: true }, 'Ejecutar agente');
			if (approved !== 'Ejecutar agente' || !authorized(chosen.folder) || await fs.realpath(root) !== root) { return; }
			const currentAuthority = await inspectHarnessAuthority(root);
			if (currentAuthority.reason === 'project-path-unsafe') { throw Error('HARNESS_PROJECT_AUTHORITY_UNSAFE'); }
			if (role === 'implementer' && currentAuthority.engine === 'project') {
				throw Error('HARNESS_HYBRID_WRITER_UNAVAILABLE');
			}
			if (currentAuthority.engine !== (projectHarness ? 'project' : 'ide-native')) {
				throw Error('HARNESS_PROJECT_AUTHORITY_CHANGED');
			}
			await validateProjectGuides(root, guides);
			for (const skill of selectedProjectSkills) { await readProjectSkill(root, skill); }
			const result = await runGuardedAgent(chosen.folder, draft);
			if (!authorized(chosen.folder)) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({
				language: 'json',
				content: JSON.stringify({ role, provider, ...result }, null, 2)
			}), { preview: true });
			vscode.window.showInformationMessage(vscode.l10n.t('Agente finalizado: {0}', result.status));
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));


	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeAgentWorkflow', async (requested?: string) => {
		let root: string | undefined;
		let isolation: ManagedWorktree | undefined;
		let launched = false;
		try {
			if (!ensureTrust()) { vscode.window.showWarningMessage(vscode.l10n.t('Se requiere un workspace confiable.')); return; }
			const chosen = await choose(requested); if (!chosen) { return; }
			root = await fs.realpath(chosen.folder.uri.fsPath);
			if (executions.runningAgents.has(root) || executions.pendingAgents.has(root) || executions.runningWorkflows.has(root) || executions.pendingWorkflows.has(root) || executions.running.has(chosen.folder.uri.toString())) {
				throw Error('HARNESS_ALREADY_RUNNING');
			}
			// `adaptive` is last so the manual choices keep their position: it assigns providers from live availability.
			const choice = await vscode.window.showQuickPick(['codex', 'claude', 'adaptive'], { title: vscode.l10n.t('Proveedor para el workflow multiagente') }) as NativeProvider | 'adaptive' | undefined;
			if (!choice) { return; }
			const provider: NativeProvider = choice === 'adaptive' ? 'codex' : choice;
			const reviewerMode = choice === 'adaptive' ? { value: 'same' } : await vscode.window.showQuickPick([
				{ label: 'Mismo proveedor en todas las fases', value: 'same' },
				{ label: 'Revisi\u00f3n cruzada con el otro proveedor', value: 'cross' }
			], { title: 'Independencia del agente revisor' });
			if (!reviewerMode) { return; }
			const reviewerProvider: NativeProvider = reviewerMode.value === 'cross' ? (provider === 'codex' ? 'claude' : 'codex') : provider;
			const instruction = await vscode.window.showInputBox({ title: vscode.l10n.t('Objetivo del workflow (plan \u2192 implementaci\u00f3n \u2192 revisi\u00f3n)'), prompt: vscode.l10n.t('Describ\u00ed el alcance espec\u00edfico; no ingreses secretos.') });
			if (!instruction) { return; }
			const mode = await vscode.window.showQuickPick([
				{ label: 'Git worktree aislado (recomendado)', value: 'worktree' },
				{ label: 'Workspace actual (sin aislamiento)', value: 'direct' }
			], { title: 'D\u00f3nde permitir modificaciones del implementador' });
			if (!mode) { return; }
			let executionRoot = root;
			if (mode.value === 'worktree') {
				if (await vscode.window.showWarningMessage(vscode.l10n.t('Crear un Git worktree desacoplado de tu checkout? Puede necesitar instalar dependencias. No modifica main ni realiza commits.'), { modal: true }, 'Crear worktree') !== 'Crear worktree') { return; }
				if (!authorized(chosen.folder)) { return; }
				isolation = await createAgentWorktree(root, worktreeStorage(root, 'isolated'));
				executionRoot = isolation.root;
			}
			const adaptive = choice === 'adaptive' ? buildAdaptiveWorkflow(instruction, await providerAvailability(root, chosen.folder)) : undefined;
			const plan = adaptive?.plan ?? proposedWorkflow(provider, instruction);
			if (!adaptive) { plan.handoffs.find(h => h.id === 'review')!.provider = reviewerProvider; }
			const digest = workflowDigest(executionRoot, plan);
			const verification = (await loadProjectConfig(root))?.plan;
			const verificationSnapshot = JSON.stringify(verification || null);
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({
				language: 'json',
				content: JSON.stringify({
					project: root, executionRoot, isolationMode: mode.value, handoffs: plan.handoffs, assignments: adaptive?.assignments, maxCorrectiveCycles: 1, maxProviderCalls: 5, verification: verification || 'NOT_CONFIGURED', digest,
					notice: mode.value === 'worktree' ? 'La IA operar\u00e1 \u00fanicamente en este checkout Git separado; se conservar\u00e1 despu\u00e9s para revisar los cambios. No se hace commit ni merge.' : 'La IA operar\u00e1 sobre el workspace actual sin aislamiento de archivos. No se hace commit ni merge.'
				}, null, 2)
			}), { preview: true });
			const approved = await vscode.window.showWarningMessage(vscode.l10n.t('Autorizar plan, implementaci\u00f3n, revisi\u00f3n y hasta un ciclo correctivo adicional (m\u00e1ximo 5 invocaciones de IA)? Revis\u00e1 el plan antes de continuar.'), { modal: true }, 'Autorizar workflow');
			if (approved !== 'Autorizar workflow' || !authorized(chosen.folder) || await fs.realpath(chosen.folder.uri.fsPath) !== root) { return; }
			if (executions.runningAgents.has(root) || executions.pendingAgents.has(root) || executions.runningWorkflows.has(root) || executions.pendingWorkflows.has(root) || executions.running.has(chosen.folder.uri.toString())) {
				throw Error('HARNESS_ALREADY_RUNNING');
			}
			if (JSON.stringify((await loadProjectConfig(root))?.plan || null) !== verificationSnapshot) { throw Error('HARNESS_WORKFLOW_VERIFICATION_CHANGED'); }
			assertProviderCapacity();
			executions.pendingWorkflows.add(root); controller.refresh();
			const engine = new NativeAgentWorkflow(executionRoot, path.join(metricsDirectory(root), 'workflows'), root, modelFor, effortFor, provider => profileEnvironment(root!, provider));
			const unsubscribeEvents = engine.onEvent(() => { controller.refresh(); });
			const validationEngine = isolation ? new NativeHarness(executionRoot, path.join(metricsDirectory(root), 'isolated-verification', isolation.id)) : chosen.engine;
			let checkpoint: WorktreeCheckpoint | undefined;
			let run: WorkflowRun;
			try {
				run = await engine.start(plan, digest, () => authorized(chosen.folder), verification ? async signal => {
					const task = await validationEngine.create('Workflow verification', verification);
					const approval = await validationEngine.reviewDigest(task.plan);
					const result = await validationEngine.execute(task.id, approval, () => authorized(chosen.folder), signal, engine.activeFence());
					return result.attempts.at(-1)?.status === 'passed';
				} : undefined, async (stageProvider, stageRole, stageOutcome) => {
					const stageFence = engine.activeFence();
					if (stageFence) { await recordSpend(chosen.folder, root!, stageProvider, stageFence, stageOutcome); }
					await recordAgentMetric(metricsDirectory(root!), stageProvider, stageRole, stageOutcome);
				}, async fence => {
					if (isolation) {
						checkpoint = await createWorktreeCheckpoint(isolation, path.join(metricsDirectory(root!), 'checkpoints'), fence);
					}
				}, async stageProvider => {
					const cap = providerCallsPer24h(chosen.folder);
					const budget = providerBudget(chosen.folder);
					if (cap > 0 || budgetEnabled(budget)) {
						const fence = engine.activeFence();
						if (!fence) { throw Error('HARNESS_PROVIDER_QUOTA_FENCE_REQUIRED'); }
						await assertProviderBudget(metricsDirectory(root!), stageProvider, budget, fence);
						if (cap > 0) { await reserveProviderInvocation(metricsDirectory(root!), stageProvider, fence, cap); }
					}
				});
			}
			finally { executions.pendingWorkflows.delete(root); }
			launched = true;
			executions.runningWorkflows.set(root, run); controller.refresh();
			try {
				const outcome = await run.result;
				if (authorized(chosen.folder)) {
					await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify({ ...outcome, ...(checkpoint ? { checkpointId: checkpoint.id } : {}) }, null, 2) }), { preview: true });
					vscode.window.showInformationMessage(isolation ? vscode.l10n.t('Workflow multiagente finalizado: {0}. Worktree conservado: {1}', outcome.status, isolation.root) : vscode.l10n.t('Workflow multiagente finalizado: {0}', outcome.status));
				}
			} finally { unsubscribeEvents(); executions.runningWorkflows.delete(root); controller.refresh(); }
		} catch (error) { showError(error); }
		finally {
			if (root) { executions.pendingWorkflows.delete(root); }
			if (isolation && !launched) {
				try { await removeCleanAgentWorktree(isolation); }
				catch { void vscode.window.showWarningMessage(vscode.l10n.t('El worktree no se pudo retirar autom\u00e1ticamente. Revis\u00e1 git worktree list.')); }
			}
			controller.refresh();
		}
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeWorkflowHistory', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const chosen = await choose(requested); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			const workflow = new NativeAgentWorkflow(root, path.join(metricsDirectory(root), 'workflows'));
			const pendingJournalIds = await workflow.pendingJournalIds();
			const history = pendingJournalIds.length ? {
				status: executions.runningWorkflows.has(root) ? 'write-in-progress' : 'recovery-required',
				executionEnabled: false, pendingJournalIds,
				note: executions.runningWorkflows.has(root)
					? 'Se est\u00e1 persistiendo una transici\u00f3n del workflow. No implica recuperaci\u00f3n mientras siga activo.'
					: 'Hay escrituras inciertas. Reconciliar expl\u00edcitamente; nunca repetir agentes ni eliminar evidencia autom\u00e1ticamente.'
			} : await workflow.history();
			if (!authorized(chosen.folder)) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(history, null, 2) }), { preview: true });
		} catch (error) { showError(error); }
	}));


	/** The most recent workflow and task traces of a project, derived from persisted records. */
	const collectTraces = async (root: string, engine: NativeHarness): Promise<TraceSpan[][]> => {
		const workflows = (await new NativeAgentWorkflow(root, path.join(metricsDirectory(root), 'workflows')).history()).slice(0, 5);
		const tasks = (await engine.list()).slice(0, 5);
		return [...workflows.map(workflowTrace), ...tasks.map(taskTrace).filter(spans => spans.length)];
	};
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeTraceExport', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const endpoint = vscode.workspace.getConfiguration('atsHarness').get('otlpEndpoint', '');
			if (!endpoint) { vscode.window.showInformationMessage(vscode.l10n.t('Configur\u00e1 atsHarness.otlpEndpoint para exportar trazas. Es opcional y nada se env\u00eda sin tu confirmaci\u00f3n.')); return; }
			const url = validateOtlpEndpoint(endpoint);
			const chosen = await choose(requested); if (!chosen) { return; }
			const spans = (await collectTraces(await fs.realpath(chosen.folder.uri.fsPath), chosen.engine)).flat();
			const confirm = vscode.l10n.t('Exportar {0} spans', String(spans.length));
			if (await vscode.window.showWarningMessage(vscode.l10n.t('Enviar {0} spans (estructura y contadores, sin prompts ni salida de la IA) a {1}?', String(spans.length), url.origin), { modal: true }, confirm) !== confirm) { return; }
			if (!authorized(chosen.folder)) { return; }
			const result = await exportOtlp(spans, endpoint, String(context.extension?.packageJSON?.version ?? 'unknown'));
			vscode.window.showInformationMessage(vscode.l10n.t('Trazas exportadas: {0} spans (HTTP {1}).', String(result.spans), String(result.status)));
		} catch (error) { showError(error); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeTrace', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const chosen = await choose(requested); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			const traces = await collectTraces(root, chosen.engine);
			if (!authorized(chosen.folder)) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({
				language: 'json',
				content: JSON.stringify({
					schemaVersion: 1, project: chosen.folder.name,
					summary: traces.map(describeTrace), traceparents: traces.map(spans => traceparent(spans[0])), spans: traces.flat()
				}, null, 2)
			}), { preview: true });
		} catch (error) { showError(error); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeWorktreeCleanup', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const chosen = await choose(requested); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			if (executions.runningWorkflows.has(root) || executions.pendingWorkflows.has(root)) { throw Error('HARNESS_WORKFLOW_ALREADY_RUNNING'); }
			const storage = worktreeStorage(root, 'isolated');
			const list = await listAgentWorktrees(root, storage);
			if (!list.length) { vscode.window.showInformationMessage(vscode.l10n.t('No hay Git worktrees administrados por el Harness.')); return; }
			const selected = await vscode.window.showQuickPick(list.map(worktree => ({ label: worktree.id, description: worktree.root, worktree })), { title: vscode.l10n.t('Retirar \u00fanicamente un worktree limpio') });
			if (!selected) { return; }
			const retire = vscode.l10n.t('Retirar worktree limpio');
			if (await vscode.window.showWarningMessage(vscode.l10n.t('\u00bfEliminar el worktree {0}? Se rechazar\u00e1 si contiene cambios.', selected.worktree.root), { modal: true }, retire) !== retire) { return; }
			if (!authorized(chosen.folder)) { return; }
			await removeCleanAgentWorktree(selected.worktree);
			vscode.window.showInformationMessage(vscode.l10n.t('Worktree limpio retirado.'));
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));
	const assertTrustedReader = (folder: Host): void => { if (!ensureTrust() || !authorized(folder)) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); } };
	const listToolCheckpoints = async (folder: Host, root: string) => {
		assertTrustedReader(folder);
		return listChatToolCheckpoints(root, toolCheckpointStorage(root));
	};
	/** Confirms, then restores one tool checkpoint under the shared fence (and the project's writer lease when it has its own Harness). */
	const restoreToolCheckpoint = async (folder: Host, root: string, checkpointId: string): Promise<{ restored: string[]; skipped: string[] } | undefined> => {
		if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
		const approval = await vscode.window.showWarningMessage(
			'Restaurar \u00fanicamente archivos con huella id\u00e9ntica a la salida de esa herramienta. Cualquier edici\u00f3n posterior bloquear\u00e1 la restauraci\u00f3n completa. No modifica commits ni la rama. \u00bfConfirmar?',
			{ modal: true }, 'Restaurar checkpoint');
		if (approval !== 'Restaurar checkpoint' || !authorized(folder)) { return undefined; }
		assertIdle(root, folder);
		const fence = await acquireSharedExecutionFence(root, metricsDirectory(root), 'native-agent');
		let lease: WriterLease | undefined;
		try {
			if ((await inspectHarnessAuthority(root)).engine === 'project') {
				if (!coordinatedWriters()) { throw Error('HARNESS_HYBRID_WRITER_UNAVAILABLE'); }
				lease = await acquireWriterLease(root, true, () => authorized(folder), fence);
			}
			return await restoreChatToolCheckpoint(root, toolCheckpointStorage(root), checkpointId, async () => {
				await fence.assertCurrent();
				if (!authorized(folder)) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			});
		} finally { await lease?.release().catch(() => undefined); await fence.release(); controller.refresh(); }
	};
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeChatToolRestore', async (requested?: string) => {
		try {
			if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			const chosen = await choose(requested, true); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			assertIdle(root, chosen.folder);
			const checkpoints = await listToolCheckpoints(chosen.folder, root);
			if (!checkpoints.length) { vscode.window.showInformationMessage(vscode.l10n.t('No hay checkpoints granulares seguros disponibles.')); return; }
			const selected = await vscode.window.showQuickPick(checkpoints.map(item => ({
				label: item.stepId.slice(0, 64), description: item.kind + ' \u00b7 ' + item.files.length + ' archivos \u00b7 ' + item.at + (item.turnId ? ' \u00b7 turno ' + item.turnId.slice(0, 8) + ' #' + String(item.sequence ?? 1) : ''), checkpoint: item
			})), { title: 'Restaurar una herramienta del Chat Harness' });
			if (!selected) { return; }
			const outcome = await restoreToolCheckpoint(chosen.folder, root, selected.checkpoint.id);
			if (outcome) { void vscode.window.showInformationMessage(vscode.l10n.t('Checkpoint: {0} restaurados; {1} preservados por conflicto.', String(outcome.restored.length), String(outcome.skipped.length))); }
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));
	// The chat's `/checkpoints` shares the command's listing, confirmation, fence and lease: one restore path.
	/** Budget figures for /costo: recorded use against the configured 24 h limits, with the same near-limit rule as the alert. */
	controller.providerBudgetStatus = async (folder: Host, root: string): Promise<BudgetStatus> => { assertTrustedReader(folder); return budgetStatus(root, folder); };
	controller.toolCheckpoints = {
		list: listToolCheckpoints, restore: restoreToolCheckpoint,
		/** Read-only views for the chat timeline and its diffs; same trust gate as the listing. */
		inspect: async (folder: Host, root: string) => { assertTrustedReader(folder); return inspectChatToolCheckpoints(root, toolCheckpointStorage(root)); },
		before: async (folder: Host, root: string, id: string, file: string) => { assertTrustedReader(folder); return toolCheckpointBefore(root, toolCheckpointStorage(root), id, file); }
	};
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeWorktreeRollback', async (requested?: string) => {
		try {
			if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			const chosen = await choose(requested); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			assertIdle(root, chosen.folder);
			const worktrees = await listAgentWorktrees(root, worktreeStorage(root, 'isolated'));
			if (!worktrees.length) { vscode.window.showInformationMessage(vscode.l10n.t('No hay worktrees administrados para recuperar.')); return; }
			const chosenWorktree = await vscode.window.showQuickPick(
				worktrees.map(worktree => ({ label: worktree.id, description: worktree.root, worktree })),
				{ title: 'Worktree administrado para rollback expl\u00edcito' });
			if (!chosenWorktree) { return; }
			const checkpointDir = path.join(metricsDirectory(root), 'checkpoints');
			const ids = await listRecordIds(checkpointDir, 'HARNESS_CHECKPOINT_HISTORY_TOO_LARGE');
			if (!ids.length) { vscode.window.showInformationMessage(vscode.l10n.t('No hay checkpoints para recuperar.')); return; }
			const id = await vscode.window.showQuickPick(ids, { title: vscode.l10n.t('Seleccion\u00e1 el checkpoint del worktree') });
			if (!id) { return; }
			const confirmation = await vscode.window.showWarningMessage(
				'ROLLBACK DESTRUCTIVO: descartar cambios rastreados y archivos nuevos NO ignorados solo en ' +
				chosenWorktree.worktree.root + '. No modifica el checkout principal. \u00bfConfirmar?',
				{ modal: true }, 'Revertir worktree');
			if (confirmation !== 'Revertir worktree' || !authorized(chosen.folder)) { return; }
			const fence = await acquireSharedExecutionFence(root, metricsDirectory(root), 'native-workflow');
			try {
				const result = await rollbackWorktreeCheckpoint(chosenWorktree.worktree, checkpointDir, id, fence, true);
				vscode.window.showInformationMessage(vscode.l10n.t('Rollback de worktree completado: {0}', result.id));
			} finally { await fence.release(); }
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeWorktreeIntegrate', async (requested?: string) => {
		try {
			if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			const chosen = await choose(requested); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			// Hybrid projects keep exclusive writer authority over their checkout.
			if ((await inspectHarnessAuthority(root)).engine === 'project') { throw Error('HARNESS_HYBRID_WRITER_UNAVAILABLE'); }
			assertIdle(root, chosen.folder);
			const worktrees = await listAgentWorktrees(root, worktreeStorage(root, 'isolated'));
			if (!worktrees.length) { vscode.window.showInformationMessage(vscode.l10n.t('No hay worktrees administrados para integrar.')); return; }
			const chosenWorktree = await vscode.window.showQuickPick(
				worktrees.map(worktree => ({ label: worktree.id, description: worktree.root, worktree })),
				{ title: 'Worktree revisado a integrar en el checkout principal' });
			if (!chosenWorktree) { return; }
			const checkpointDir = path.join(metricsDirectory(root), 'checkpoints');
			const ids = await listRecordIds(checkpointDir, 'HARNESS_CHECKPOINT_HISTORY_TOO_LARGE');
			if (!ids.length) { vscode.window.showInformationMessage(vscode.l10n.t('No hay checkpoints base para integrar.')); return; }
			const id = await vscode.window.showQuickPick(ids, { title: vscode.l10n.t('Checkpoint base del worktree') });
			if (!id) { return; }
			const checkpoint = await readWorktreeCheckpoint(chosenWorktree.worktree, checkpointDir, id);
			const confirmation = await vscode.window.showWarningMessage(
				'Aplicar TODOS los cambios de ' + chosenWorktree.worktree.root + ' sobre el checkout principal (todo o nada, sin commit ni staging). Se rechaza si hay conflictos o ediciones locales en los mismos archivos. \u00bfConfirmar?',
				{ modal: true }, 'Integrar cambios');
			if (confirmation !== 'Integrar cambios' || !authorized(chosen.folder)) { return; }
			assertIdle(root, chosen.folder);
			const fence = await acquireSharedExecutionFence(root, metricsDirectory(root), 'native-workflow');
			try {
				const result = await integrateWorktreeChanges(chosenWorktree.worktree, checkpoint.head,
					path.join(metricsDirectory(root), 'integrations'), fence, true);
				await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(result, null, 2) }), { preview: true });
				vscode.window.showInformationMessage(vscode.l10n.t('Integraci\u00f3n aplicada: {0}', result.id));
			} finally { await fence.release(); }
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeWorktreeIntegrationRollback', async (requested?: string) => {
		try {
			if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			const chosen = await choose(requested); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			assertIdle(root, chosen.folder);
			const storage = path.join(metricsDirectory(root), 'integrations');
			const ids = await listRecordIds(storage, 'HARNESS_INTEGRATION_HISTORY_TOO_LARGE');
			if (!ids.length) { vscode.window.showInformationMessage(vscode.l10n.t('No hay integraciones registradas.')); return; }
			const id = await vscode.window.showQuickPick(ids, { title: vscode.l10n.t('Integraci\u00f3n a revertir o recuperar') });
			if (!id) { return; }
			const confirmation = await vscode.window.showWarningMessage(
				'Revertir la integraci\u00f3n ' + id + ' en el checkout principal? Una integraci\u00f3n interrumpida se clasifica primero seg\u00fan el estado real de los archivos. Se rechaza si los archivos cambiaron despu\u00e9s.',
				{ modal: true }, 'Revertir integraci\u00f3n');
			if (confirmation !== 'Revertir integraci\u00f3n' || !authorized(chosen.folder)) { return; }
			assertIdle(root, chosen.folder);
			const fence = await acquireSharedExecutionFence(root, metricsDirectory(root), 'native-workflow');
			try {
				const recovered = await reconcileWorktreeIntegration(root, storage, id, fence);
				const result = recovered.status === 'applied'
					? await rollbackWorktreeIntegration(root, storage, id, fence, true)
					: recovered;
				vscode.window.showInformationMessage(vscode.l10n.t('Integraci\u00f3n {0}: {1}', result.id, result.status));
			} finally { await fence.release(); }
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeWorkflowReconcile', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const chosen = await choose(requested); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			if (executions.runningWorkflows.has(root) || executions.pendingWorkflows.has(root)) { throw Error('HARNESS_WORKFLOW_ALREADY_RUNNING'); }
			if (await vscode.window.showWarningMessage(vscode.l10n.t('Marcar workflows interrumpidos sin repetir agentes ni modificar archivos?'), { modal: true }, 'Reconciliar workflows') !== 'Reconciliar workflows') { return; }
			if (!authorized(chosen.folder)) { return; }
			const workflow = new NativeAgentWorkflow(root, path.join(metricsDirectory(root), 'workflows'));
			const updated = await workflow.reconcile();
			// Say which interrupted workflows cannot be restarted because a writer may already have changed files.
			const uncertain = (await workflow.history()).filter(record => record.status === 'interrupted').map(assessWorkflowRecovery).filter(assessment => !assessment.restartAllowed);
			vscode.window.showInformationMessage(uncertain.length ? vscode.l10n.t('Workflows reconciliados: {0}. {1} tuvo un escritor iniciado: no se reinicia; revis\u00e1 su worktree antes de integrarlo o descartarlo.', String(updated), String(uncertain.length)) : vscode.l10n.t('Workflows reconciliados: {0}', String(updated)));
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));


	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeSharedFenceReconcile', async (requested?: string) => {
		try {
			if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			const chosen = await choose(requested); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			if ((await inspectHarnessAuthority(root)).engine === 'project') { throw Error('HARNESS_PROJECT_AUTHORITY'); }
			if (executions.runningAgents.has(root) || executions.pendingAgents.has(root) || executions.runningWorkflows.has(root) ||
				executions.pendingWorkflows.has(root) || executions.running.has(chosen.folder.uri.toString())) {
				throw Error('HARNESS_ALREADY_RUNNING');
			}
			const storage = metricsDirectory(root);
			const current = await inspectSharedExecutionFence(root, storage);
			if (!current.held) {
				vscode.window.showInformationMessage(vscode.l10n.t('No hay un fence compartido pendiente.'));
				return;
			}
			const approved = await vscode.window.showWarningMessage(
				'Recuperacion conservadora del fence compartido. Primero reconcilia tareas y workflows; ' +
				'se rechaza cualquier propietario vivo, estado incierto o rollback incompleto. ' +
				'No se reejecutan procesos ni se eliminan cambios del proyecto. Continuar?',
				{ modal: true }, 'Reconciliar fence');
			if (approved !== 'Reconciliar fence' || !authorized(chosen.folder)) { return; }
			const processes = await vscode.window.showWarningMessage(
				'Antes de liberar un fence obsoleto: verifica en el sistema operativo que no queden ' +
				'procesos de Codex, Claude o gates heredados ejecutandose. Un PID padre finalizado ' +
				'no demuestra que hayan terminado sus hijos.',
				{ modal: true }, 'Procesos verificados');
			if (processes !== 'Procesos verificados' || !authorized(chosen.folder)) { return; }
			const outcome = await reconcileSharedExecutionFence(root, storage, true, true);
			vscode.window.showInformationMessage(outcome.released
				? 'Fence compartido reconciliado: epoch ' + outcome.epoch
				: 'No habia un fence compartido para recuperar.');
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));

	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeProjectHandshake', async (requested?: string) => {
		try {
			if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			const folders = vscode.workspace.workspaceFolders || [];
			const selected = requested ? folders.find((folder: Host) => folder.uri.fsPath === requested) :
				folders.length === 1 ? folders[0] :
					(await vscode.window.showQuickPick(folders.map((folder: Host) => ({ label: folder.name, description: folder.uri.fsPath, folder })), { placeHolder: vscode.l10n.t('Eleg\u00ed el Harness externo a verificar') }))?.folder;
			if (!selected || !authorized(selected)) { return; }
			const root = await fs.realpath(selected.uri.fsPath);
			const descriptor = await describeEngine(root);
			if (descriptor.engine !== 'project') { throw Error('HARNESS_HANDSHAKE_NOT_PROJECT'); }
			const confirmed = await vscode.window.showWarningMessage(
				'Esta prueba ejecutar\u00e1 expl\u00edcitamente la entrada Node del Harness del proyecto para negociar capacidades. No concede permisos de escritura ni valida el sandbox. \u00bfContinuar?',
				{ modal: true }, 'Ejecutar handshake');
			if (confirmed !== 'Ejecutar handshake' || !authorized(selected)) { return; }
			const gates = await readProjectGateCatalog(root);
			const handshake = await probeProjectHandshake(root, () => authorized(selected));
			if (gates) { await validateProjectGateCatalog(root, gates.digest); }
			if (!authorized(selected)) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({
				language: 'json',
				content: JSON.stringify({
					project: root, declared: descriptor.projectDeclared, handshake,
					comparison: compareHybridCapabilities(verifiedNativeCapabilities(), handshake.reported),
					gateCatalog: gates || null, simulatedGateWaves: gates ? planProjectGateWaves(gates) : [],
					gateReadiness: assessHybridGateReadiness(handshake.reported, gates), executionEnabled: false,
					note: 'Capacidades reportadas por proceso externo, no demostradas por E2E ni autorizadas para ejecutar operaciones.'
				}, null, 2)
			}), { preview: true });
		} catch (error) { showError(error); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeProjectStatus', async (requested?: string) => {
		try {
			if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			const selected = await chooseProjectHarness(requested);
			if (!selected) { return; }
			const root = await fs.realpath(selected.uri.fsPath);
			const confirmation = await vscode.window.showWarningMessage(
				'Consultar estado ejecuta c\u00f3digo del Harness del proyecto bajo tu usuario. El protocolo limita la respuesta, pero NO impone aislamiento OS ni permite escrituras h\u00edbridas. \u00bfContinuar?',
				{ modal: true }, 'Consultar estado externo');
			if (confirmation !== 'Consultar estado externo' || !authorized(selected)) { return; }
			const status = await queryProjectEngineStatus(root, true, () => authorized(selected));
			if (!authorized(selected)) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({
				language: 'json',
				content: JSON.stringify({
					project: root, ...status,
					note: 'Observaci\u00f3n declarada por el motor del proyecto, sin autoridad para ejecutar tareas ni modificar archivos.'
				}, null, 2)
			}), { preview: true });
		} catch (error) { showError(error); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeProjectGateDelegate', async (requested?: string) => {
		try {
			if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			const selected = await chooseProjectHarness(requested);
			if (!selected) { return; }
			const root = await fs.realpath(selected.uri.fsPath);
			assertIdle(root, selected);
			const catalog = await readProjectGateCatalog(root);
			if (!catalog?.gates.length) { throw Error('HARNESS_PROJECT_GATE_UNKNOWN'); }
			const gate = await vscode.window.showQuickPick(catalog.gates.map(item => item.id), { title: vscode.l10n.t('Gate declarado por el Harness del proyecto') });
			if (!gate) { return; }
			const confirmation = await vscode.window.showWarningMessage(
				'Delegar el gate ' + gate + ' ejecuta c\u00f3digo del Harness del proyecto bajo tu usuario, mientras el IDE retiene el lock compartido de escritores. El motor debe confirmar el epoch del lock. NO hay aislamiento OS. \u00bfContinuar?',
				{ modal: true }, 'Delegar gate');
			if (confirmation !== 'Delegar gate' || !authorized(selected)) { return; }
			assertIdle(root, selected);
			const fence = await acquireSharedExecutionFence(root, metricsDirectory(root), 'project');
			let result;
			try { result = await delegateProjectGate(root, gate, true, () => authorized(selected), fence); }
			finally { await fence.release(); }
			if (!authorized(selected)) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({
				language: 'json', content: JSON.stringify({ project: root, ...result }, null, 2)
			}), { preview: true });
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeProviderDiagnostics', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const chosen = await choose(requested); if (!chosen) { return; }
			const diagnostics = await Promise.all([diagnoseProvider('codex'), diagnoseProvider('claude')]);
			if (!authorized(chosen.folder)) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({
				language: 'json',
				content: JSON.stringify({ providers: diagnostics, note: 'Local --version and --help flag diagnostics only. Authentication, effective permissions and provider protocol still require a real opt-in smoke test.' }, null, 2)
			}), { preview: true });
		} catch (error) { showError(error); }
	}));
	/** Block J: one view of everything that decides how the Harness behaves in a project; nothing here starts an agent. */
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.diagnoseProject', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const chosen = await choose(requested, true); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			const report = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Diagnosticando el Harness del proyecto\u2026') }, async () => {
				const authority = await inspectHarnessAuthority(root);
				const capabilities = authority.engine === 'project' ? await readProjectCapabilities(root).catch((error: unknown) => harnessErrorCode(error)) : [];
				const delegate = Array.isArray(capabilities) && capabilities.includes('command-runner');
				const subprojects = delegate ? [] : await detectEcosystems(root);
				const settings = vscode.workspace.getConfiguration('atsHarness');
				const [providers, services, cache, quota] = await Promise.all([
					Promise.all([diagnoseProvider('codex'), diagnoseProvider('claude')]),
					detectServiceNeeds(root, process.env).then(needs => Promise.all(needs.map(probeService))),
					resultCache(root).then(value => value.describe(), (error: unknown) => harnessErrorCode(error)),
					readProviderInvocationQuota(metricsDirectory(root), providerCallsPer24h(chosen.folder))
				]);
				return {
					project: chosen.folder.name, authority, capabilities, providers, quota,
					settings: {
						implementerMaxTurns: settings.get('implementerMaxTurns'), promptBudgetKiB: settings.get('promptBudgetKiB'), coordinatedWriters: coordinatedWriters(),
						writerIsolation: requiredWriterIsolation(), agentCommandsAllow: commandExtras(), webSearch: webSearchOn(root)
					},
					activity: { agentRunning: executions.runningAgents.has(root) || executions.pendingAgents.has(root), goalsRunning: goalIntegration.running() },
					commandPolicy: delegate ? ['Delegated to the project Harness (command-runner)'] : createCommandPolicy({ subprojects, delegate, extras: commandExtras() }).describe(),
					ecosystems: describeEcosystems(subprojects), services, cache
				};
			});
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(report, null, 2) }), { preview: true });
		} catch (error) { showError(error); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeProviderQuotaStatus', async (requested?: string) => {
		try {
			if (!ensureTrust()) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			const chosen = await choose(requested); if (!chosen) { return; }
			const root = await fs.realpath(chosen.folder.uri.fsPath);
			const status = {
				...await readProviderInvocationQuota(metricsDirectory(root), providerCallsPer24h(chosen.folder)),
				budget: await readProviderBudget(metricsDirectory(root), providerBudget(chosen.folder))
			};
			if (!authorized(chosen.folder)) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({
				language: 'json', content: JSON.stringify(status, null, 2)
			}), { preview: true });
		} catch (error) { showError(error); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeAgentMetrics', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const selected = await choose(requested); if (!selected) { return; }
			const report = await readAgentStatistics(metricsDirectory(await fs.realpath(selected.folder.uri.fsPath)));
			if (!authorized(selected.folder)) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(report, null, 2) }), { preview: true });
		} catch (error) { showError(error); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeSupport', async (requested?: string) => {
		try {
			if (!ensureTrust()) { vscode.window.showWarningMessage(vscode.l10n.t('Workspace trust is required for support evidence.')); return; }
			const selected = await choose(requested); if (!selected) { return; }
			const report = await buildSupportReport(selected.folder.uri.fsPath, selected.engine);
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(report, null, 2) }), { preview: true });
			const action = await vscode.window.showInformationMessage(vscode.l10n.t('Support summary excludes command output and agent instructions.'), 'Export JSON');
			if (action !== 'Export JSON' || !ensureTrust()) { return; }
			const destination = await vscode.window.showSaveDialog({ filters: { 'JSON': ['json'] }, saveLabel: 'Export support evidence' });
			if (!destination) { return; }
			if (!ensureTrust()) { return; }
			await exportSupportReport(destination.fsPath, report);
			vscode.window.showInformationMessage(vscode.l10n.t('Support evidence exported without command output.'));
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeDoctor', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const p = await choose(requested); if (!p) { return; } const report = await p.engine.diagnose();
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(report, null, 2) }));
		} catch (e) { showError(e); } finally { controller.refresh(); }
	}));

	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeConfigure', async (requested?: string) => {
		try {
			if (!ensureTrust()) { vscode.window.showWarningMessage(vscode.l10n.t('Workspace trust is required for configuration.')); return; }
			const selected = await choose(requested);
			if (!selected) { return; }
			const root = await fs.realpath(selected.folder.uri.fsPath);
			const proposal = await proposeProjectConfig(root);
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(proposal, null, 2) }), { preview: true });
			if (proposal.existing) { vscode.window.showInformationMessage(vscode.l10n.t('Existing Harness configuration has not been changed.')); return; }
			const answer = await vscode.window.showWarningMessage(vscode.l10n.t('Create the reviewed .ats-harness.json? This does not run commands.'), { modal: true }, 'Create configuration');
			if (answer !== 'Create configuration' || !ensureTrust()) { return; }
			if (await fs.realpath(selected.folder.uri.fsPath) !== root) { throw Error('HARNESS_ROOT_CHANGED'); }
			const file = await writeProjectConfig(root, proposal.config);
			await context.globalState.update('atsHarness.generated.' + createHash('sha256').update(root).digest('hex'), generatedConfigDigest(proposal.config));
			vscode.window.showInformationMessage(vscode.l10n.t('Configuraci\u00f3n del Harness creada: {0}', file));
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeRemoveConfiguration', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const selected = await choose(requested); if (!selected) { return; }
			const root = await fs.realpath(selected.folder.uri.fsPath);
			const key = 'atsHarness.generated.' + createHash('sha256').update(root).digest('hex');
			const digest = context.globalState.get(key);
			if (!digest) { throw Error('HARNESS_CONFIG_NOT_GENERATED'); }
			if (await vscode.window.showWarningMessage(vscode.l10n.t('Retirar la configuraci\u00f3n generada por este IDE si sigue intacta. Se conserva el historial.'), { modal: true }, vscode.l10n.t('Retirar configuraci\u00f3n')) !== vscode.l10n.t('Retirar configuraci\u00f3n') || !authorized(selected.folder)) { return; }
			await removeGeneratedProjectConfig(root, digest);
			await context.globalState.update(key, undefined);
		} catch (error) { showError(error); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeNewTask', async (requested?: string) => {
		try {
			if (!ensureTrust()) { vscode.window.showWarningMessage(vscode.l10n.t('El proyecto debe ser confiable para crear tareas ejecutables.')); return; }
			const p = await choose(requested); if (!p) { return; }
			// Suggestions are never authorizations. No package script runs until reviewed explicitly.
			const existing = await loadProjectConfig(p.folder.uri.fsPath);
			const suggested = existing || (await proposeProjectConfig(p.folder.uri.fsPath)).config;
			const options = [{ label: vscode.l10n.t('Plan completo configurado'), executable: suggested.plan.gates[0].executable, args: suggested.plan.gates[0].args }, { label: 'Comando personalizado', executable: '', args: [] }];
			const selected = await vscode.window.showQuickPick(options, { title: vscode.l10n.t('Propuesta de verificaci\u00f3n (nada se ejecuta autom\u00e1ticamente)') });
			if (!selected) { return; }
			const executable = selected.executable || await vscode.window.showInputBox({ title: vscode.l10n.t('Ejecutable autorizado'), prompt: vscode.l10n.t('Nombre del ejecutable, sin shell') });
			if (!executable) { return; }
			let args = selected.args;
			if (!selected.executable) {
				const raw = await vscode.window.showInputBox({ title: vscode.l10n.t('Argumentos JSON'), value: '[]', prompt: vscode.l10n.t('Ejemplo: ["--version"]. No se interpreta shell.') });
				if (raw === undefined) { return; }
				args = JSON.parse(raw); if (!Array.isArray(args) || !args.every(x => typeof x === 'string')) { throw Error('HARNESS_ARGUMENTS'); }
			}
			const title = await vscode.window.showInputBox({ title: vscode.l10n.t('Nombre de la tarea'), value: selected.label }); if (!title) { return; }
			const plan: Plan = selected.executable ? structuredClone(suggested.plan) : { schemaVersion: 1, gates: [{ id: 'verify', executable, args, cwd: '.' }] };
			// Present exact, immutable plan for explicit approval.
			const preview = JSON.stringify({ project: p.folder.uri.fsPath, plan }, null, 2);
			const doc = await vscode.workspace.openTextDocument({ language: 'json', content: preview }); await vscode.window.showTextDocument(doc, { preview: true });
			const accept = await vscode.window.showWarningMessage(vscode.l10n.t('Revis\u00e1 el plan y sus argumentos. \u00bfCrear la tarea sin ejecutarla?'), { modal: true }, 'Crear tarea');
			if (accept !== 'Crear tarea' || !authorized(p.folder)) { return; }
			const task = await p.engine.create(title, plan);
			vscode.window.showInformationMessage(vscode.l10n.t('Tarea nativa registrada: {0}. Us\u00e1 \u00abEjecutar tarea nativa\u00bb cuando quieras autorizarla.', task.id));
		} catch (e) { showError(e); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeRunTask', async (requested?: string, taskId?: string) => {
		try {
			if (!ensureTrust()) { vscode.window.showWarningMessage(vscode.l10n.t('Este workspace no es confiable.')); return; }
			const p = await choose(requested); if (!p) { return; }
			const tasks = await p.engine.list();
			const selected = taskId ? tasks.filter(task => task.id === taskId).map(task => ({ task }))[0] : await vscode.window.showQuickPick(tasks.map(task => ({ label: task.title, description: task.id, task })), { title: vscode.l10n.t('Tareas nativas del proyecto') });
			if (!selected) { return; }
			const task = await p.engine.get(selected.task.id);
			const digest = await p.engine.reviewDigest(task.plan);
			const exact = task.plan.gates.map(g => `${g.executable} ${JSON.stringify(g.args)}  (${g.cwd || '.'})`).join('\n');
			const checkpoint = await p.engine.resumableGates(task.id);
			const resumeLabel = checkpoint ? vscode.l10n.t('Reanudar (reutiliza {0} gates verificados)', String(checkpoint.gates.length)) : undefined;
			const execute = vscode.l10n.t('Ejecutar');
			const choice = await vscode.window.showWarningMessage(vscode.l10n.t('Autorizar ejecuci\u00f3n local:\n{0}', exact), { modal: true }, execute, ...(resumeLabel ? [resumeLabel] : []));
			if (choice !== execute && (!resumeLabel || choice !== resumeLabel)) { return; }
			if (!ensureTrust()) { return; }
			if (executions.running.has(p.folder.uri.toString()) || executions.runningAgents.has(p.folder.uri.fsPath) || executions.runningWorkflows.has(p.folder.uri.fsPath)) { throw Error('HARNESS_ALREADY_RUNNING'); }
			executions.running.set(p.folder.uri.toString(), { engine: p.engine, taskId: task.id });
			controller.refresh();
			let result;
			try { result = await p.engine.execute(task.id, digest, () => authorized(p.folder), undefined, undefined, { resume: choice === resumeLabel }); }
			finally { executions.running.delete(p.folder.uri.toString()); controller.refresh(); }
			const last = result.attempts[result.attempts.length - 1];
			const state = ({ passed: 'Verificaci\u00f3n completada', failed: 'La verificaci\u00f3n fall\u00f3. Revis\u00e1 el resultado.', cancelled: 'Verificaci\u00f3n cancelada', interrupted: 'La verificaci\u00f3n requiere revisi\u00f3n', running: 'Verificaci\u00f3n en curso' })[last.status];
			vscode.window.showInformationMessage(vscode.l10n.t(state));
		} catch (e) { showError(e); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeCancel', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const p = await choose(requested); if (!p) { return; }
			const current = executions.running.get(p.folder.uri.toString());
			const agent = executions.runningAgents.get(p.folder.uri.fsPath);
			const workflow = executions.runningWorkflows.get(p.folder.uri.fsPath);
			if (!current && !agent && !workflow) { vscode.window.showInformationMessage(vscode.l10n.t('No hay una tarea nativa activa en este proyecto.')); return; }
			const cancelTask = vscode.l10n.t('Cancelar tarea');
			const answer = await vscode.window.showWarningMessage(vscode.l10n.t('\u00bfCancelar la tarea activa {0}?', current?.taskId || (workflow ? vscode.l10n.t('workflow multiagente') : vscode.l10n.t('agente IA'))), { modal: true }, cancelTask);
			if (answer !== cancelTask || !ensureTrust()) { return; }
			if (current) { current.engine.cancel(); } else if (agent) { agent.cancel(); } else { workflow?.cancel(); }
		} catch (e) { showError(e); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeStatus', async (requested?: string, taskId?: string) => {
		try {
			if (!ensureTrust()) { return; }
			const p = await choose(requested); if (!p) { return; } const tasks = await p.engine.list();
			const history = await Promise.all(tasks.filter(task => !taskId || task.id === taskId).map(async task => ({ ...task, evidence: await p.engine.evidenceStatus(task.id) })));
			if (!ensureTrust()) { return; }
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(history, null, 2) }));
		} catch (e) { showError(e); } finally { controller.refresh(); }
	}));
	context.subscriptions.push(vscode.commands.registerCommand('atsHarness.nativeReconcile', async (requested?: string) => {
		try {
			if (!ensureTrust()) { return; } const p = await choose(requested); if (!p) { return; }
			const diagnostic = await p.engine.diagnose();
			const interrupted = (await p.engine.list()).some(task => task.attempts.some(attempt => attempt.status === 'running'));
			if (diagnostic.lock !== 'stale' && !(diagnostic.lock === 'none' && interrupted)) { vscode.window.showInformationMessage(vscode.l10n.t('No hay locks obsoletos ni intentos sin lock para reconciliar.')); return; }
			if (await vscode.window.showWarningMessage(vscode.l10n.t('Marcar intentos interrumpidos y retirar el lock obsoleto. No reejecutar operaciones.'), { modal: true }, 'Reconciliar') !== 'Reconciliar') { return; }
			if (!ensureTrust()) { return; }
			await p.engine.reconcile(); vscode.window.showInformationMessage(vscode.l10n.t('Estado reconciliado sin reintentar tareas.'));
		} catch (e) { showError(e); } finally { controller.refresh(); }
	}));
}
