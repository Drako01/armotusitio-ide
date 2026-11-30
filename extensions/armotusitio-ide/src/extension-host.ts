/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** The legacy Harness controller of the activity bar, built from injected modules so it runs outside the extension host in tests (audit P07.1b). */
import type { VsCode } from './host-types.ts';
import type { detect, command, validatePlan } from './core.ts';
import type { register as registerIntegrations } from './integrations.ts';
import type { registerHome } from './home.ts';
import type { registerMcp } from './mcp.ts';
import type { registerChat } from './chat.ts';
import type { readProvider, selectProvider } from './provider.ts';
import type { registerNativeHarness } from './native-integration.ts';
import type { createActivityFeed } from './native-activity-feed.ts';
import { History, type registerActivity } from './activity.ts';
import { sortActivity } from './adapter.ts';
import { redact } from './workflow.ts';

/** The feature modules the controller wires; the extension entry passes the real ones. */
export interface ExtensionModules {
	readonly detect: typeof detect;
	readonly command: typeof command;
	readonly validatePlan: typeof validatePlan;
	readonly registerIntegrations: typeof registerIntegrations;
	readonly registerHome: typeof registerHome;
	readonly registerActivity: typeof registerActivity;
	readonly registerMcp: typeof registerMcp;
	readonly registerChat: typeof registerChat;
	readonly readProvider: typeof readProvider;
	readonly selectProvider: typeof selectProvider;
	readonly registerNativeHarness: typeof registerNativeHarness;
	readonly createActivityFeed: typeof createActivityFeed;
}

/** Build the extension lifecycle over the given host API, modules and clock. */
export function createExtension(vscode: VsCode, modules: ExtensionModules, clock: DateConstructor = Date): { activate(context: any): void } {
	const { detect, command, validatePlan, registerIntegrations, registerHome, registerActivity, registerMcp, registerChat, readProvider, selectProvider, registerNativeHarness, createActivityFeed } = modules;
	const repeatActions = ['check', 'verify', 'test'];
	type Profile = NonNullable<Awaited<ReturnType<typeof detect>>>;
	/** A workspace folder with a detected Harness profile. */
	type Project = { folder: import('vscode').WorkspaceFolder; profile: Profile };
	/** A node of the Harness view; the extra fields tell a click which project, native task or workflow entry it belongs to. */
	class HarnessItem extends vscode.TreeItem {
		project?: Project;
		nativeProject?: unknown;
		advanced?: boolean;
		workflowEntry?: unknown;
	}
	/** The plain text of a tree item's label, for command titles. */
	/** Titles of the native Harness actions in the view. */
	const nativeLabels = (): Record<string, string> => ({ nativeConfigure: vscode.l10n.t('Configurar Harness'), nativeNewTask: vscode.l10n.t('Nueva tarea local'), nativeRunTask: vscode.l10n.t('Ejecutar tarea local'), nativeStatus: vscode.l10n.t('Planes e historial'), nativeSupport: vscode.l10n.t('Diagn\u00f3sticos y evidencias'), nativeCancel: vscode.l10n.t('Cancelar tarea local'), nativeReconcile: vscode.l10n.t('Reconciliar estado') });
	const labelText = (item: import('vscode').TreeItem): string => typeof item.label === 'string' ? item.label : item.label?.label ?? '';

	async function projects(): Promise<Project[]> {
		if (!vscode.workspace.getConfiguration('atsHarness').get('enabled', true)) { return []; }
		const all = await Promise.all((vscode.workspace.workspaceFolders || []).map(async folder => ({ folder, profile: await detect(folder.uri.fsPath) })));
		return all.filter((item): item is Project => !!item.profile);
	}
	async function selectProject(uri?: string): Promise<Project | undefined> {
		const all = await projects(); if (uri) { return all.find(x => x.folder.uri.toString() === uri); }
		if (all.length === 1) { return all[0]; }
		return (await vscode.window.showQuickPick(all.map(x => ({ label: x.profile.name, description: x.profile.root, project: x })), { placeHolder: vscode.l10n.t('Eleg\u00ed el proyecto') }))?.project;
	}
	class Controller {
		nativeProjects = async (): Promise<any[]> => [];
		nativeRunning = () => 0;
		jobs = new Map();
		launching = new Set();
		events = new vscode.EventEmitter<void>();
		onDidChangeTreeData = this.events.event;
		history;
		progress: any[] = [];
		clearWorkflowHistory = () => { };
		getWorkflowActivity = (): any[] => [];
		getHarnessPreferences = (): { focus?: boolean } => ({});
		harnessBusy = (_root: any) => false;
		getHarnessConnection = (_root: any) => undefined;
		refreshActivity = async (_manual = false) => { };
		activityFeed: any;
		mcp: any;
		constructor(context: any) {
			this.history = new History(context.workspaceState, () => vscode.window.showWarningMessage(vscode.l10n.t('No se pudo guardar el historial del Harness.')));
		}
		getHistory() {
			const rows = new Map<string, { id: string; project: string; action: string; host?: string; state: string; startedAt: number; endedAt?: number }>(this.history.rows.map((row: any) => [row.id, row]));
			for (const job of this.jobs.values()) { if (job.state === 'running') { rows.set(job.id, job); } }
			return [...rows.values()].sort((a, b) => a.startedAt - b.startedAt);
		}
		async clearHistory() {
			const clear = vscode.l10n.t('Borrar historial');
			if (await vscode.window.showWarningMessage(vscode.l10n.t('\u00bfQuer\u00e9s borrar el historial de este workspace? Las tareas activas van a seguir ejecut\u00e1ndose.'), { modal: true }, clear) === clear) { this.history.clear(); this.clearWorkflowHistory(); this.refresh(); }
		}
		refresh() { this.events.fire(); }
		async getProvider(profile: any) {
			const t = (message: any) => vscode.l10n.t(message);
			if (!vscode.workspace.isTrusted) { return { label: t('Workspace restringido'), supported: false }; }
			if (['armotusitio', 'project-native'].includes(profile.id)) { return { label: t('Verificaciones del proyecto'), supported: false }; }
			const state = await readProvider(profile);
			const label = !state.supported ? t('IA por plan de agentes') : state.error ? t('Configuraci\u00f3n no disponible') : state.custom ? t('Comando personalizado') : state.invalid ? t('HARNESS_HOST no admitido') : state.host === 'codex' ? 'Codex' : state.host === 'claude' ? 'Claude Code' : t('Sin IA configurada');
			return { ...state, label };
		}
		canRepeat(job: any) { return repeatActions.includes(job.action) && ['passed', 'failed', 'cancelled', 'ended'].includes(job.state); }
		isBusy(project: any, action: any) { return this.launching.has(JSON.stringify([project, action])) || [...this.jobs.values()].some(job => job.project === project && job.action === action && job.state === 'running'); }
		async repeat(id: any) {
			const job = this.getHistory().find(row => row.id === id);
			if (!job || !this.canRepeat(job)) { return; }
			const project = (await projects()).find(item => item.profile.root === job.project && item.profile.actions.includes(job.action));
			if (!project) { vscode.window.showWarningMessage(vscode.l10n.t('Abr\u00ed el proyecto original y verific\u00e1 que ese comando siga disponible.')); return; }
			await this.execute(project.folder.uri.toString(), job.action);
		}
		getTreeItem(item: any) { return item; }
		async getChildren(element: any) {
			if (!element) {
				const all = await projects(); const native = await this.nativeProjects?.() || []; const bundled = native.map(project => { const item = new HarnessItem(project.name, vscode.TreeItemCollapsibleState.Expanded); item.nativeProject = project; item.description = vscode.l10n.t('Harness incluido en el IDE'); item.iconPath = new vscode.ThemeIcon('repo'); return item; }); return all.length || bundled.length ? await Promise.all(all.map(async project => { const item = new HarnessItem(project.profile.name, vscode.TreeItemCollapsibleState.Expanded); item.project = project; item.contextValue = 'atsHarness.project'; item.iconPath = new vscode.ThemeIcon('repo'); item.description = (await this.getProvider(project.profile)).label; return item; })).then(items => [...items, ...bundled]) : [new HarnessItem(vscode.l10n.t('Abr\u00ed una carpeta para configurar su Harness.'))];
			}
			if (element.nativeProject) {
				const project = element.nativeProject;
				const actions = ['nativeConfigure', 'nativeNewTask', 'nativeRunTask', 'nativeStatus', 'nativeSupport', 'nativeCancel', 'nativeReconcile'];
				const commands = actions.map(action => { const item = new HarnessItem(nativeLabels()[action] ?? action); item.command = { command: 'atsHarness.' + action, title: labelText(item), arguments: [project.root] }; return item; });
				return [...project.tasks.map((task: any) => { const item = new HarnessItem(task.title); item.description = task.reconciliationRequired ? vscode.l10n.t('Resultado incierto') : task.status; item.iconPath = new vscode.ThemeIcon(task.status === 'running' && !task.reconciliationRequired ? 'sync~spin' : task.status === 'passed' ? 'pass' : 'circle-outline'); item.command = { command: 'atsHarness.nativeStatus', title: labelText(item), arguments: [project.root] }; return item; }), ...commands];
			}
			if (!element.project) { return []; }
			if (element.workflowEntry) {
				return [...(element.workflowEntry.progress?.nodes || []), ...(element.workflowEntry.progress?.finalGates || [])].map(node => { const item = new HarnessItem(`${node.domain ? node.domain + ' / ' : ''}${node.agent || node.id}`); item.id = element.id + '/' + (node.domain || '') + '/' + node.id; item.description = node.status; item.iconPath = new vscode.ThemeIcon(node.status === 'running' ? 'sync~spin' : node.status === 'passed' ? 'pass' : node.status === 'failed' ? 'error' : 'circle-outline'); return item; });
			}
			const { project } = element;
			if (!element.advanced) {
				const open = (label: any, icon: any) => { const item = new HarnessItem(vscode.l10n.t(label)); item.iconPath = new vscode.ThemeIcon(icon); item.command = { command: 'atsIde.home', title: vscode.l10n.t(label) }; return item; };
				const advanced = new HarnessItem(vscode.l10n.t('Comandos y actividad anterior'), vscode.TreeItemCollapsibleState.Collapsed);
				advanced.project = project; advanced.advanced = true; advanced.iconPath = new vscode.ThemeIcon('tools');
				const active = sortActivity(this.getWorkflowActivity().filter(entry => entry.project === project.profile.root)).slice(0, 12).map((entry: any) => {
					const item = new HarnessItem(entry.title || entry.nativeId || vscode.l10n.t('Nueva tarea'), entry.progress?.nodes?.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
					item.id = 'ats-workflow/' + entry.id; item.project = project; item.workflowEntry = entry;
					item.description = vscode.l10n.t(new Map(Object.entries({ running: 'En ejecuci\u00f3n', questions: 'Falta tu respuesta', review: 'Plan listo para revisar', completed: 'Completada', failed: 'Fall\u00f3', cancelled: 'Cancelada', interrupted: 'Sin proceso activo', stopping: 'Deteniendo', pending: 'Pendiente', unknown: 'Actividad no comprobada', preparing: 'Revisando requisitos', creating: 'Creando tarea', blocked: 'Necesita atenci\u00f3n' })).get(entry.phase) || 'Necesita atenci\u00f3n');
					item.tooltip = `${entry.nativeId || ''}\n${entry.project}\n${entry.progress?.currentGate?.id || ''}`;
					item.iconPath = new vscode.ThemeIcon(entry.progress?.live ? 'sync~spin' : entry.phase === 'completed' ? 'pass' : ['blocked', 'failed'].includes(entry.phase) ? 'warning' : 'circle-outline');
					item.command = { command: 'atsIde.home', title: labelText(item), arguments: [{ task: entry.nativeId || entry.id, root: entry.project }] }; return item;
				});
				return [...active, open('Nueva tarea', 'add'), open('Progreso y resultados', 'pulse'), advanced];
			}
			const nodes = project.profile.actions.map((action: any) => { const item = new HarnessItem(action); item.iconPath = new vscode.ThemeIcon(action === 'run' ? 'play' : 'terminal'); item.command = { command: 'atsHarness.execute', title: action, arguments: [project.folder.uri.toString(), action] }; return item; });
			const provider = await this.getProvider(project.profile);
			const choice = new HarnessItem(project.profile.id === 'armotusitio' && project.profile.workflow ? vscode.l10n.t('Ejecuci\u00f3n: {0}', provider.label) : vscode.l10n.t('IA: {0}', provider.label)); choice.iconPath = new vscode.ThemeIcon('hubot');
			choice.tooltip = provider.custom ? vscode.l10n.t('HARNESS_AGENT_COMMAND tiene prioridad sobre HARNESS_HOST.') : provider.inherited ? vscode.l10n.t('HARNESS_HOST proviene del entorno heredado del IDE.') : vscode.l10n.t('Eleg\u00ed la IA para las pr\u00f3ximas ejecuciones de este proyecto.');
			if (provider.supported !== false) { choice.command = { command: 'atsHarness.selectProvider', title: vscode.l10n.t('Elegir IA del Harness'), arguments: [project.folder.uri.toString()] }; }
			nodes.unshift(choice);
			for (const job of this.getHistory()) {
				if (job.project !== project.profile.root) { continue; }
				const item = new HarnessItem(job.action + ' \u2014 ' + job.state); item.description = (job.host ? job.host + ' \u00b7 ' : '') + new clock(job.startedAt).toLocaleString(); item.iconPath = new vscode.ThemeIcon(job.state === 'running' ? 'sync' : job.state === 'passed' ? 'check' : job.state === 'unknown' ? 'question' : 'error'); nodes.unshift(item);
			}
			return nodes;
		}
		async execute(uri: any, action: any, token: any = undefined) {
			const project = await selectProject(uri); if (!project) { vscode.window.showWarningMessage(vscode.l10n.t('No se encontr\u00f3 un workspace compatible.')); return; }
			if (!action) { action = await vscode.window.showQuickPick(project.profile.actions, { placeHolder: vscode.l10n.t('Eleg\u00ed un comando del harness') }); }
			if (!action) { return; }
			if (['verify', 'test', 'run', 'dispatch', 'abort'].includes(action) && this.harnessBusy(project.profile.root)) { vscode.window.showWarningMessage(vscode.l10n.t('Hay una operaci\u00f3n del Harness en curso para este proyecto. Actualiz\u00e1 su estado antes de iniciar otra.')); return; }
			if (token?.isCancellationRequested) { return; }
			let spec; try { spec = command(project.profile, action); } catch (e: any) { vscode.window.showErrorMessage(e.message); return; }
			if (!vscode.workspace.isTrusted) { vscode.window.showWarningMessage(vscode.l10n.t('Confi\u00e1 en el workspace antes de ejecutar tareas del Harness.')); return; }
			const guarded = repeatActions.includes(action);
			const launchKey = JSON.stringify([spec.cwd, action]);
			if (guarded && this.isBusy(spec.cwd, action)) { vscode.window.showWarningMessage(vscode.l10n.t('Esa tarea ya est\u00e1 activa o esperando confirmaci\u00f3n en el IDE.')); return; }
			if (guarded) { this.launching.add(launchKey); this.refresh(); }
			try {
				const run = vscode.l10n.t('Ejecutar');
				if (await vscode.window.showWarningMessage(vscode.l10n.t('\u00bfEjecutar {0} en {1}?', [spec.executable, ...spec.args].join(' '), project.profile.name), { modal: true }, run) !== run) { return; }
				if (guarded && !(await projects()).some(item => item.profile.root === spec.cwd && item.profile.actions.includes(action))) { return; }
				if (!vscode.workspace.isTrusted) { return; }
				if (['verify', 'test', 'run', 'dispatch', 'abort'].includes(action) && this.harnessBusy(project.profile.root)) { return; }
				if (token?.isCancellationRequested) { return; }
				const provider = await this.getProvider(project.profile);
				if (!vscode.workspace.isTrusted || token?.isCancellationRequested) { return; }
				if (!vscode.workspace.getConfiguration('atsHarness').get('enabled', true) || !vscode.workspace.workspaceFolders?.some((folder: any) => folder.uri.toString() === project.folder.uri.toString())) { return; }
				const host = provider.custom ? 'custom' : provider.supported === false ? 'plan' : provider.host;
				const env = host && ['codex', 'claude'].includes(host) && action !== 'test' ? { HARNESS_HOST: host } : undefined;
				const task = new vscode.Task({ type: 'ats-harness', action }, project.folder, 'ATS ' + project.profile.id + ' ' + action, 'ArmoTuSitio IDE', new vscode.ProcessExecution(spec.executable, spec.args, { cwd: spec.cwd, env }));
				task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.New };
				const execution = await vscode.tasks.executeTask(task);
				const id = clock.now() + '-' + Math.random().toString(36).slice(2);
				const job = { id, project: spec.cwd, projectName: project.profile.name, action, host, state: 'running', started: new clock().toLocaleTimeString(), startedAt: clock.now(), endedAt: undefined };
				this.jobs.set(execution, job);
				this.history.put(job);
				this.refresh();
				return id;
			} finally { if (guarded) { this.launching.delete(launchKey); this.refresh(); } }
		}
		/** Notify once for IDE task completion, using the current project preference. */
		async notifyCompletion(job: any) {
			const config = vscode.workspace.getConfiguration('atsHarness', vscode.Uri.file(job.project));
			const configuredMode = config.get<string>('notifications', 'errors');
			const mode = configuredMode === 'always' && this.getHarnessPreferences().focus ? 'errors' : configuredMode;
			if (!config.get('enabled', true) || (mode !== 'always' && !(mode === 'errors' && ['failed', 'ended'].includes(job.state)))) { return; }
			const seconds = Math.max(0, Math.floor((job.endedAt - job.startedAt) / 1000));
			const messages: Record<string, string> = {
				passed: vscode.l10n.t('Harness: {0} en {1} termin\u00f3 correctamente ({2} s).', job.action, job.projectName, seconds),
				failed: vscode.l10n.t('Harness: {0} en {1} fall\u00f3 ({2} s).', job.action, job.projectName, seconds),
				cancelled: vscode.l10n.t('Harness: {0} en {1} se cancel\u00f3 ({2} s).', job.action, job.projectName, seconds),
				ended: vscode.l10n.t('Harness: {0} en {1} finaliz\u00f3 sin c\u00f3digo de salida ({2} s). Revis\u00e1 el resultado en la terminal.', job.action, job.projectName, seconds)
			};
			const open = vscode.l10n.t('Ver historial');
			const message = messages[job.state];
			if (!message) { return; }
			const selection = job.state === 'failed' ? await vscode.window.showErrorMessage(message, open)
				: job.state === 'ended' ? await vscode.window.showWarningMessage(message, open)
					: await vscode.window.showInformationMessage(message, open);
			if (selection === open) { await vscode.commands.executeCommand('atsHarness.history'); }
		}
		finish(execution: any, exitCode: any) {
			const job = this.jobs.get(execution); if (!job || job.state !== 'running') { return; }
			job.state = job.cancelRequested ? 'cancelled' : exitCode === 0 ? 'passed' : exitCode === undefined ? 'ended' : 'failed';
			job.endedAt = clock.now(); this.history.put(job);
			for (const [key, value] of this.jobs) { if (value.state !== 'running' && !this.history.rows.some((row: any) => row.id === value.id)) { this.jobs.delete(key); } }
			this.refresh();
			void this.notifyCompletion(job).catch(() => { /* Notification failures must not change the task outcome. */ });
		}
		async terminate() {
			const jobs = [...this.jobs.entries()].filter(([, job]) => job.state === 'running');
			if (!jobs.length) { vscode.window.showInformationMessage(vscode.l10n.t('No hay ninguna tarea del Harness en curso.')); return; }
			const selected = await vscode.window.showQuickPick(jobs.map(([execution, job]) => ({ label: job.action + ' \u00b7 ' + job.project, execution })), { placeHolder: vscode.l10n.t('Eleg\u00ed la tarea que quer\u00e9s cancelar') });
			if (!selected) { return; }
			const terminate = vscode.l10n.t('Terminar');
			if (await vscode.window.showWarningMessage(vscode.l10n.t('\u00bfTerminar este proceso del Harness?'), { modal: true }, terminate) === terminate) { this.jobs.get(selected.execution).cancelRequested = true; selected.execution.terminate(); }
		}
	}
	async function reviewPlan() {
		const project = await selectProject(); if (!project) { return; }
		const files = await vscode.window.showOpenDialog({ defaultUri: project.folder.uri, canSelectFiles: true, canSelectMany: false, filters: { JSON: ['json'] } });
		if (!files?.length) { return; }
		try {
			const raw = await vscode.workspace.fs.readFile(files[0]);
			if (raw.byteLength > 1048576) { throw new Error('Plan too large'); }
			const result = validatePlan(JSON.parse(Buffer.from(raw).toString('utf8')));
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(files[0]));
			vscode.window.showInformationMessage(vscode.l10n.t('Plan de agentes validado: {0} tareas, presupuesto reservado {1}. El plan no se ejecut\u00f3.', String(result.tasks), String(result.budget)));
		} catch (e: any) { vscode.window.showErrorMessage(vscode.l10n.t('El plan de agentes no es v\u00e1lido: {0}', e.message)); }
	}
	function activate(context: any) {
		const controller = new Controller(context);
		// One activity feed for the whole extension: the chat, goals and Harness sources publish; Inicio and the status bar read.
		const feed = createActivityFeed();
		controller.activityFeed = feed;
		registerNativeHarness(context, vscode, controller);
		registerIntegrations(context, projects);
		const mcp = registerMcp(context, vscode);
		// Goals from a card read Work Management through the same client the chat uses (block U).
		controller.mcp = mcp;
		const chat = registerChat(context, controller, projects, mcp, vscode, { feed });
		registerHome(vscode, context, controller, projects, { feed, chat });
		registerActivity(context, controller, projects, vscode, undefined, feed);
		context.subscriptions.push(vscode.commands.registerCommand('atsIde.issueContext', async (key: any) => {
			if (!mcp?.enabled() || !/^[a-z][a-z0-9-]*-\d+$/i.test(key)) { return; }
			try { const result = await mcp.client.call('get_issue_context', { issue_key: key }); if (result.isError) { return false; } await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'json', content: redact(JSON.stringify(result.structuredContent ?? result.content, null, 2)) })); return true; } catch { vscode.window.showErrorMessage(vscode.l10n.t('No se pudo consultar la tarjeta. Revis\u00e1 la conexi\u00f3n MCP y sus permisos.')); }
		}));
		context.subscriptions.push(vscode.commands.registerCommand('atsHarness.taskActions', async () => {
			const entries = controller.getWorkflowActivity();
			const selected = await vscode.window.showQuickPick(entries.map(entry => ({ label: entry.title || entry.nativeId || entry.id, description: entry.project, detail: entry.phase, entry })), { title: vscode.l10n.t('Abrir una tarea del Harness') });
			if (selected) { await vscode.commands.executeCommand('atsIde.home', { task: selected.entry.nativeId, root: selected.entry.project }); }
		}));
		context.subscriptions.push(controller.events);
		context.subscriptions.push(vscode.window.registerTreeDataProvider('atsHarness.tasks', controller));
		context.subscriptions.push(vscode.commands.registerCommand('atsHarness.refresh', async () => { await controller.refreshActivity(true); controller.refresh(); }));
		context.subscriptions.push(vscode.commands.registerCommand('atsHarness.history', () => vscode.commands.executeCommand('atsIde.home')));
		context.subscriptions.push(vscode.commands.registerCommand('atsHarness.clearHistory', () => controller.clearHistory()));
		context.subscriptions.push(vscode.commands.registerCommand('atsHarness.execute', (uri: any, action: any) => controller.execute(uri, action)));
		context.subscriptions.push(vscode.commands.registerCommand('atsHarness.selectProvider', async (item: any) => { const project = await selectProject(item?.project?.folder?.uri?.toString() || (typeof item === 'string' ? item : undefined)); if (project) { await selectProvider(project, vscode); controller.refresh(); } }));
		context.subscriptions.push(vscode.commands.registerCommand('atsHarness.cancelTask', () => controller.terminate()));
		context.subscriptions.push(vscode.commands.registerCommand('atsHarness.reviewPlan', reviewPlan));
		for (const action of ['check', 'status', 'run']) { context.subscriptions.push(vscode.commands.registerCommand('atsHarness.' + action, (uri: any) => controller.execute(uri, action))); }
		context.subscriptions.push(vscode.tasks.onDidEndTaskProcess((e: any) => controller.finish(e.execution, e.exitCode)));
		context.subscriptions.push(vscode.tasks.onDidEndTask((e: any) => { if (controller.jobs.get(e.execution)?.state === 'running') { controller.finish(e.execution, undefined); } }));
		context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e: any) => { if (e.affectsConfiguration('atsHarness.enabled')) { controller.refresh(); } }));
		context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => controller.refresh()));
		const watcher = vscode.workspace.createFileSystemWatcher('**/package.json');
		context.subscriptions.push(watcher);
		context.subscriptions.push(watcher.onDidChange(() => controller.refresh()), watcher.onDidCreate(() => controller.refresh()), watcher.onDidDelete(() => controller.refresh()));
		const providerWatcher = vscode.workspace.createFileSystemWatcher('**/.harness/.env');
		context.subscriptions.push(providerWatcher, providerWatcher.onDidChange(() => controller.refresh()), providerWatcher.onDidCreate(() => controller.refresh()), providerWatcher.onDidDelete(() => controller.refresh()));
		if (vscode.workspace.getConfiguration('atsHarness').get('showWelcome', true) && vscode.window.tabGroups.all.every((group: any) => group.tabs.length === 0)) { void vscode.commands.executeCommand('atsIde.home'); }
	}
	return { activate };
}
