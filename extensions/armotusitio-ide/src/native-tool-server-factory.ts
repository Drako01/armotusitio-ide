/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** The per-run `ats-runner` tool server (audit P06): its configuration, channel, approvals, delegation and user MCP bridges. */
import type { Host, HarnessServices } from './native-harness-services.ts';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { redactSecrets } from './native-redact.ts';
import { currentCommandEnvironment } from './native-toolchain-env.ts';
import { describeEcosystems } from './native-ecosystems.ts';
import { createCommandPolicy } from './native-command-policy.ts';
import { handleApprove, parseTerminalRequest, type RunnerConfig, type TerminalRequest } from './ats-runner.ts';
import type { CommandResult } from './native-command-runner.ts';
import { runInTerminal as runInIdeTerminal } from './native-terminal.ts';
import { openToolChannel } from './native-tool-server.ts';
import { createWorkMcpBridge, type WorkMcpTool } from './native-mcp-bridge.ts';
import { parseApprovalDraft, type ApprovalAsk } from './native-approval.ts';
import { ApprovedCommands } from './native-secret-gate.ts';
import { parseAgentQuestions, type NativeTurnHooks } from './native-agent-transport.ts';
import type { SessionRole } from './runtime/contracts.ts';
import { loadPermissions } from './native-permissions.ts';
import { repoFingerprint } from './native-git-tools.ts';
import { projectPermissionsDigest } from './native-run-integrity.ts';
import { runEditorTool } from './native-editor-tools.ts';
import { createUserMcpBridge } from './native-user-mcp.ts';
import { windowExtensionServers } from './native-extension-mcp.ts';
import { loadAgentProfiles } from './native-agent-profiles.ts';
import { createDelegationBroker } from './native-agent-delegation.ts';
import { resolveNodeRuntime } from './native-runtime.ts';
import type { ChatStep } from './native-run-steps.ts';
import { reviewAgentDraft, modelOption, effortOption, type NativeProvider, type AgentDraft } from './native-providers.ts';
import { executeReviewedAgent, type AgentExecution, type ToolServerLaunch } from './native-agent-execution.ts';
import { recordAgentMetric } from './native-agent-metrics.ts';
import { withHarnessProvider } from './native-provider-environment.ts';
import { reserveProviderInvocation, assertProviderBudget } from './native-provider-quota.ts';
import { collectHarnessStorage } from './native-storage-gc.ts';
import { sweepHarness } from './native-storage-sweep.ts';
import { runBrowserTool, type BrowserToolContext } from './native-browser-tools.ts';
import { AgentBrowsers } from './native-browser-cdp.ts';
import { saveUploads } from './native-chat-uploads.ts';

/** What the tool server takes from the composition root. */
export type ToolServerDeps = Pick<HarnessServices, 'vscode' | 'context' | 'controller' | 'settings' | 'executions' | 'devSecrets' | 'editorBackend' | 'mcpServers' | 'assertProviderCapacity' | 'authorized' | 'ensureTrust' | 'execSurfacesFile' | 'finishedInTerminal' | 'metricsDirectory' | 'nativeTransport' | 'permissionsPreset' | 'policyConfigOf' | 'projectKeyOf' | 'providerBudget' | 'providerCallsPer24h' | 'recordSpend' | 'selectNode'>;

/**
 * Per-run configuration of the `ats-runner` tool server, written in the IDE's storage (outside the project) and
 * removed after the run. A project Harness that declares `command-runner` runs each command itself (layer 2).
 * `inScope` limits editor refactors to the run's scope (a goal's charter); a chat run may edit the whole project.
 */
export function createToolServerFactory(deps: ToolServerDeps) {
	const { vscode, context, controller, settings, executions, devSecrets, editorBackend, mcpServers, assertProviderCapacity, authorized, ensureTrust, execSurfacesFile, finishedInTerminal, metricsDirectory, nativeTransport, permissionsPreset, policyConfigOf, projectKeyOf, providerBudget, providerCallsPer24h, recordSpend, selectNode } = deps;
	/** One full pass of Lola's collector per day across windows; the stamp lives next to its lock and log. */
	const dailySweep = async (root: string): Promise<void> => {
		const state = path.join(context.globalStorageUri.fsPath, 'lola-gc');
		const stamp = path.join(state, 'last-sweep');
		const last = await fs.stat(stamp).then(stat => stat.mtimeMs, () => 0);
		if (Date.now() - last < 24 * 3600 * 1000) { return; }
		await fs.mkdir(state, { recursive: true });
		await fs.writeFile(stamp, new Date().toISOString());
		await sweepHarness({ projectStorages: [metricsDirectory(root)], activeRuns, stateDirectory: state });
	};
	/** Run folders of this window still in use: the storage collector never removes them. */
	const activeRuns = new Set<string>();
	/** Projects whose storage was already collected in this window (audit R2). */
	const collected = new Set<string>();
	/** The agent's browser of this window: started on first use, closed with the window; its profile is always a fresh one. */
	const browsers = new AgentBrowsers(() => context.globalStorageUri.fsPath);
	context.subscriptions?.push({ dispose: () => { void browsers.dispose(); } });
	return async (root: string, maxTurns: number, provider: NativeProvider, inScope: (file: string) => boolean = () => true, extraEnv: Record<string, string> = {}, approve?: ApprovalAsk,
		session?: { role: SessionRole; question: NonNullable<NativeTurnHooks['question']>; epoch(): number; profileEnvironment?: NodeJS.ProcessEnv; step?(step: ChatStep): void }, onStep?: (step: ChatStep) => void): Promise<{ launch: ToolServerLaunch; policy: string[]; ecosystems: string[]; dispose(): Promise<void> }> => {
		let nodeAvailable = false;
		try { nodeAvailable = !(await resolveNodeRuntime()).embeddedNode; } catch { /* A stale user path can be repaired through the same picker. */ }
		if (!nodeAvailable && approve) {
			const chooseNode = vscode.l10n.t('Seleccionar Node.js');
			if (await vscode.window.showWarningMessage(vscode.l10n.t('No se encontr\u00f3 Node.js para los comandos del proyecto. Eleg\u00ed su ejecutable; se guardar\u00e1 la ruta en tu configuraci\u00f3n de usuario.'), { modal: true }, chooseNode) !== chooseNode || !await selectNode()) {
				throw Error('HARNESS_NODE_EXECUTABLE_UNAVAILABLE');
			}
		}
		const { policy, authority, subprojects, delegate } = await policyConfigOf(root);
		const directory = path.join(metricsDirectory(root), 'runs', Date.now() + '-' + randomBytes(6).toString('hex'));
		await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		activeRuns.add(directory);
		if (!collected.has(root)) {
			collected.add(root);
			// Best-effort housekeeping in the background: a failure only leaves old runs for the next window.
			void collectHarnessStorage(metricsDirectory(root), { active: activeRuns }).catch(() => undefined);
			// Lola's collector (3.6): once a day, in the background, unless the user set it to ask or off.
			if (settings.storageCleanup() === 'auto') { void dailySweep(root).catch(() => undefined); }
		}
		const env = await withHarnessProvider({ ...(await currentCommandEnvironment()).env, ...extraEnv }, provider);
		const mcp = createWorkMcpBridge({
			client: {
				tools: async () => controller.mcp ? controller.mcp.client.tools() : [],
				call: async (name, args) => controller.mcp.client.call(name, args)
			},
			enabled: () => vscode.workspace.isTrusted && !!controller.mcp?.enabled(),
			canWrite: () => !!approve && permissionsPreset() !== 'readonly',
			confirmWrite: async (name, args) => {
				const accept = vscode.l10n.t('Autorizar cambio');
				if (permissionsPreset() === 'readonly') { return false; }
				return await vscode.window.showWarningMessage(vscode.l10n.t('El agente solicita un cambio en ArmotuSitio: {0}', name),
					{ modal: true, detail: redactSecrets(JSON.stringify(args, null, 2)) }, accept) === accept;
			}
		});
		// Discovery failure must not take away the runner's local tools. Calls still recheck availability.
		const mcpTools: WorkMcpTool[] = await mcp.tools().catch(() => []);
		/** One command in the visible IDE terminal: the person answers its prompts, the agent receives the redacted result. */
		const runInTerminal = async (request: TerminalRequest): Promise<CommandResult> => {
			const secrets = await devSecrets.forCommand(projectKeyOf(root), request.command, request.args, request.cwd);
			const result = await runInIdeTerminal(vscode, {
				root, cwd: request.cwd, command: request.command, args: request.args, timeoutSec: request.timeoutSec, env: { ...env, ...secrets }, logDirectory: path.join(directory, 'logs'),
				...(request.delegate && delegate ? { delegateEntry: path.join(root, authority.entry!) } : {})
			}, finishedInTerminal());
			return { ...result, output: devSecrets.redact(result.output) };
		};
		let userMcp: ReturnType<typeof createUserMcpBridge> | undefined;
		let delegation: ReturnType<typeof createDelegationBroker> | undefined;
		const approvedCommands = new ApprovedCommands();
		/**
		 * Development secrets for one command, only when the IDE would run it now: its policy allows it, or the user approved
		 * exactly this command moments ago. Every delivery is audited by secret name, never by value (audit P04).
		 */
		const secretsFor = async (command: string, args: string[], cwd: string): Promise<Record<string, string>> => {
			const permissions = await loadPermissions(root, undefined, undefined, { preset: permissionsPreset() });
			const decision = createCommandPolicy({ ...policy, permissions }).decide(command, args, cwd);
			const target = decision.allowed || decision.reason === 'needs-approval' ? decision : undefined;
			const granted = !!target && (target.allowed || approvedCommands.has(command, args, target.cwd));
			const secrets = target && granted ? await devSecrets.forCommand(projectKeyOf(root), command, args, target.cwd) : {};
			await fs.mkdir(path.join(directory, 'logs'), { recursive: true, mode: 0o700 });
			await fs.appendFile(path.join(directory, 'logs', 'commands.jsonl'), JSON.stringify({ at: new Date().toISOString(), tool: 'secrets', command, args, cwd, granted, names: Object.keys(secrets) }) + '\n');
			return secrets;
		};
		/** Sites the user allowed for this run's browser; a denied site is asked again on the next attempt. */
		const allowedHosts = new Set<string>();
		const browserContext: BrowserToolContext = {
			backend: () => browsers.backend(),
			running: () => browsers.running(),
			saveScreenshot: async png => (await saveUploads(root, [{ name: 'browser.png', mime: 'image/png', data: png.toString('base64') }]))[0].path,
			allowHost: async (host, url) => {
				if (allowedHosts.has(host)) { return true; }
				const permissions = await loadPermissions(root, undefined, undefined, { preset: permissionsPreset() });
				const verdict = permissions.decide({ kind: 'web', host });
				if (verdict.decision === 'deny') { return false; }
				if (verdict.decision !== 'allow') {
					const draft = parseApprovalDraft({ kind: 'web', host, title: vscode.l10n.t('Abrir un sitio en el navegador del agente'), detail: ['host: ' + host, 'url: ' + url.slice(0, 300)] }, root);
					if (!draft || !approve || await approve(draft) === 'deny') { return false; }
				}
				allowedHosts.add(host);
				return true;
			}
		};
		const channel = await openToolChannel(directory, async (method, params) => {
			const input = (params ?? {}) as { name?: string; input?: Record<string, unknown>; command?: string; args?: string[]; cwd?: string };
			if (method === 'editor' && typeof input.name === 'string') { return runEditorTool({ root, backend: editorBackend, inScope }, input.name, input.input ?? {}); }
			if (method === 'work-mcp' && typeof input.name === 'string') { return mcp.call(input.name, input.input ?? {}); }
			if (method === 'user-mcp' && userMcp && typeof input.name === 'string') {
				// Every brokered MCP call is logged by tool and outcome; arguments and results stay out of the log.
				const log = (outcome: string) => fs.appendFile(path.join(directory, 'logs', 'commands.jsonl'), JSON.stringify({ at: new Date().toISOString(), tool: 'mcp', name: input.name, outcome }) + '\n').catch(() => undefined);
				await fs.mkdir(path.join(directory, 'logs'), { recursive: true, mode: 0o700 });
				try { const result = await userMcp.call(input.name, input.input ?? {}); await log('OK'); return result; }
				catch (error) { await log(error instanceof Error && /^HARNESS_[A-Z_]+$/.test(error.message) ? error.message : 'HARNESS_MCP_FAILED'); throw error; }
			}
			if (method === 'delegate-readonly' && delegation) { return delegation.call(params); }
			if (method === 'browser' && config.browser && typeof input.name === 'string') { return runBrowserTool(browserContext, input.name, input.input ?? {}); }
			// Only a run that can ask the user (the chat) has an approver; any other run is denied.
			if (method === 'approval') {
				const draft = parseApprovalDraft(params, root);
				const answer = draft && approve ? await approve(draft) : 'deny';
				// The exact command the user just approved may receive its development secrets for a short time (audit P04).
				if (answer !== 'deny' && draft?.kind === 'run' && typeof input.command === 'string' && Array.isArray(input.args)) { approvedCommands.record(input.command, input.args, input.cwd ?? '.'); }
				return answer;
			}
			// Native sessions (r8): agent questions and the turn number that scopes refusals; validated, never trusted blindly.
			if (method === 'question') { const questions = parseAgentQuestions(params); return questions && session ? session.question(questions) : undefined; }
			if (method === 'epoch') { return session?.epoch() ?? 0; }
			if (method === 'terminal' && approve) { const request = parseTerminalRequest(params); return request ? runInTerminal(request) : Promise.reject(Error('HARNESS_TOOL')); }
			if (method === 'secrets' && typeof input.command === 'string') { return secretsFor(input.command, Array.isArray(input.args) ? input.args.filter(arg => typeof arg === 'string') : [], typeof input.cwd === 'string' ? input.cwd : '.'); }
			throw Error('HARNESS_TOOL');
		});
		// Claude answers its permission prompts through `approve`: the r7 pilot, and every native session (r8).
		const native = session ? provider === 'claude' : await nativeTransport(provider, !!approve);
		// A native conversation can ask questions but has no git or file tools; only a writer gets them.
		const writerTools = !!approve && (!session || session.role === 'writer');
		const config: RunnerConfig = {
			schemaVersion: 1, root, policy, env, logDirectory: path.join(directory, 'logs'), maxTurns, commandSandbox: settings.commandSandbox(), ...(native ? { approve: true } : {}), ...(session ? { turnEpochs: true } : {}),
			channel: { address: channel.address, token: channel.token }, mcpTools, ...(approve ? { terminal: true, jobs: true } : {}),
			...(approve ? {
				git: writerTools, files: writerTools, browser: writerTools, permissions: { preset: permissionsPreset() },
				projectPermissionsBaseline: await projectPermissionsDigest(root), repoBaseline: await repoFingerprint(root),
				protectedBranches: settings.protectedBranches(),
				execSurfacesFile: execSurfacesFile(root)
			} : {}),
			...(delegate ? { delegateEntry: path.join(root, authority.entry!) } : {})
		};
		// Only Claude currently exposes a locally probeable, empty-tool CLI surface for isolated children: a Codex parent
		// only asks Claude, the other provider (L8). Every child goes through the card, the budget and the quota of its own provider.
		if (writerTools && approve && (!session || session.profileEnvironment)) {
			config.delegation = true;
			const childProvider = (request: { other?: true }): NativeProvider => request.other ? (provider === 'claude' ? 'codex' : 'claude') : provider;
			delegation = createDelegationBroker({
				onlyOther: provider !== 'claude',
				profiles: () => loadAgentProfiles(root),
				enabled: () => ensureTrust() && executions.delegationParents.has(root) && !executions.delegationParents.get(root)!.stopping,
				step: session?.step ?? onStep, redact: text => devSecrets.redact(redactSecrets(text)),
				authorize: async request => {
					const parent = executions.delegationParents.get(root);
					if (!parent || parent.stopping || !authorized(parent.folder) || parent.draft.provider !== provider) { return false; }
					await parent.fence.assertCurrent();
					const permissions = await loadPermissions(root, undefined, undefined, { preset: permissionsPreset() });
					if (permissions.decide({ kind: 'mcp', server: 'ats-runner', tool: 'delegate_readonly' }).decision === 'deny') { return false; }
					return await approve({
						kind: 'mcp', title: request.other ? vscode.l10n.t('Consultar a {0} en solo lectura', childProvider(request)) : vscode.l10n.t('Delegar a un agente de solo lectura'), rule: '', noRemember: 'inexact',
						detail: [request.other ? vscode.l10n.t('Esta acci\u00f3n consume una llamada a {0}, con su propia cuenta y su cupo.', childProvider(request)) : vscode.l10n.t('Esta acci\u00f3n consume una llamada adicional al modelo con la misma cuenta del agente principal.'),
						'role: ' + request.role, 'profile: ' + (request.profile ?? 'default') + '; model: ' + (request.other ? 'provider default' : request.model ?? parent.draft.model ?? 'provider default') + '; tools: ' + (childProvider(request) === 'codex' ? 'read-only' : 'none') + '; maxTurns: ' + (request.maxTurns ?? 6), devSecrets.redact(redactSecrets(request.instruction)).slice(0, 1000)]
					}) === 'once';
				},
				launch: async request => {
					const parent = executions.delegationParents.get(root);
					if (!parent || parent.stopping || !authorized(parent.folder) || parent.draft.provider !== provider) { throw Error('HARNESS_DELEGATION_PARENT_UNAVAILABLE'); }
					assertProviderCapacity(); executions.pendingChildren++;
					let completeLaunch!: () => void;
					const pending = new Promise<void>(resolve => { completeLaunch = resolve; });
					parent.pending.add(pending);
					try {
						await parent.fence.assertCurrent();
						if (!await projectPermissionsDigest(root).then(digest => digest === config.projectPermissionsBaseline)) { throw Error('HARNESS_DELEGATION_POLICY_CHANGED'); }
						const permissions = await loadPermissions(root, undefined, undefined, { preset: permissionsPreset() });
						if (permissions.decide({ kind: 'mcp', server: 'ats-runner', tool: 'delegate_readonly' }).decision === 'deny') { throw Error('HARNESS_DELEGATION_DENIED'); }
						const target = childProvider(request);
						await assertProviderBudget(metricsDirectory(root), target, providerBudget(parent.folder), parent.fence);
						const cap = providerCallsPer24h(parent.folder);
						if (cap > 0) { await reserveProviderInvocation(metricsDirectory(root), target, parent.fence, cap); }
						await parent.fence.assertCurrent();
						if (!authorized(parent.folder) || parent.stopping) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
						if (request.profileDigest && (await loadAgentProfiles(root)).digest !== request.profileDigest) { throw Error('HARNESS_DELEGATION_PROFILE_CHANGED'); }
						const child: AgentDraft = {
							schemaVersion: 1, provider: target, role: request.role, projectRoot: root, instruction: request.instruction,
							// The parent's model and effort belong to its provider; the other provider runs with its defaults.
							readOnly: true, maxTurns: request.maxTurns ?? 6, ...(request.other ? {} : { ...modelOption(request.model ?? parent.draft.model), ...effortOption(parent.draft.effort) })
						};
						const pinned = { ...(session?.profileEnvironment ?? parent.environment) };
						// No child tool server: there is no recursion, MCP, git or write tool grant to inherit.
						const execution = await executeReviewedAgent(reviewAgentDraft(child), child, 5 * 60 * 1000, undefined, undefined, undefined,
							text => devSecrets.redact(text) !== text, undefined, () => ({ ...pinned }), true);
						if (parent.stopping) { execution.cancel(); }
						const tracked: AgentExecution = {
							cancel: () => execution.cancel(), outcome: execution.outcome.then(async outcome => {
								await parent.fence.assertCurrent();
								await recordSpend(parent.folder, root, target, parent.fence, outcome);
								await recordAgentMetric(metricsDirectory(root), target, child.role, outcome);
								// L8: the run's log says which provider answered, next to the parent's own commands.
								await fs.appendFile(path.join(directory, 'logs', 'commands.jsonl'), JSON.stringify({ at: new Date().toISOString(), tool: 'delegate', provider: target, role: child.role, outcome: outcome.status }) + '\n').catch(() => undefined);
								return outcome;
							}).finally(() => { executions.childExecutions.delete(tracked); parent.children.delete(tracked); })
						};
						executions.childExecutions.add(tracked); parent.children.add(tracked); return tracked;
					} finally { executions.pendingChildren--; parent.pending.delete(pending); completeLaunch(); }
				}
			});
		}
		// Codex cannot broker arbitrary user MCP requests itself in the supported app-server protocol.
		// Expose only schemas through ats-runner; host credentials and execution remain behind the IDE broker.
		const extensions = !approve || native || (provider === 'codex' && writerTools) // Discovery failure must not take away the runner's own tools, as with the Work Management catalog above.
			? await windowExtensionServers(vscode, root).catch(() => undefined) : undefined;
		if (extensions && Object.keys(extensions.tools).length) { config.extensionTools = extensions.tools; }
		const serverEntries = async () => ({ ...await mcpServers.launchEntries(), ...extensions?.entries });
		const readOnlyTool = (server: string, tool: string): boolean => extensions?.tools[server]?.[tool] === true;
		if (!approve && extensions && Object.keys(extensions.entries).length) {
			// A run nobody can be asked in (an autonomous goal) gets only the extension tools that just read, still under the project's deny rules.
			userMcp = createUserMcpBridge({
				cwd: root, env, entries: async () => extensions.entries, enabled: () => ensureTrust(), offer: readOnlyTool,
				authorize: async (server, tool) => readOnlyTool(server, tool)
					&& (await loadPermissions(root, undefined, undefined, { preset: permissionsPreset() })).decide({ kind: 'mcp', server, tool }).decision !== 'deny'
			});
			mcpTools.push(...await userMcp.tools());
		} else if (provider === 'codex' && writerTools && approve) {
			userMcp = createUserMcpBridge({
				cwd: root, env,
				entries: serverEntries,
				enabled: () => ensureTrust() && (vscode.workspace.workspaceFolders || []).some((folder: Host) =>
					process.platform === 'win32' ? folder.uri.fsPath.toLowerCase() === root.toLowerCase() : folder.uri.fsPath === root),
				authorize: async (server, tool, args) => {
					const decision = await handleApprove({ ...config, mcpServers: [server] }, { tool_name: `mcp__${server}__${tool}`, input: args }, {
						ask: async draft => { const validated = parseApprovalDraft(draft, root); return validated ? approve(validated) : 'deny'; }
					});
					return decision.behavior === 'allow';
				}
			});
			mcpTools.push(...await userMcp.tools());
		}
		// User-added MCP servers only reach a native conversation that can ask the user: each of their tools goes through `approve`.
		const userServers = native && approve ? await serverEntries() : {};
		if (Object.keys(userServers).length) { config.mcpServers = Object.keys(userServers); }
		const configFile = path.join(directory, 'runner.json');
		await fs.writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
		const launch = { command: process.execPath, args: [path.join(context.extensionPath ?? context.extensionUri?.fsPath ?? '', 'dist', 'ats-runner.js'), configFile], env: { ELECTRON_RUN_AS_NODE: '1' }, mcpConfigFile: path.join(directory, 'mcp.json'), ...(writerTools ? { git: true, files: true } : {}), ...(native ? { approve: true } : {}) };
		await fs.writeFile(launch.mcpConfigFile, JSON.stringify({ mcpServers: { ...userServers, 'ats-runner': { type: 'stdio', command: launch.command, args: launch.args, env: launch.env } } }), { mode: 0o600 });
		return {
			launch, policy: createCommandPolicy(approve ? { ...policy, permissions: await loadPermissions(root, undefined, vscode.l10n.t, { preset: permissionsPreset() }) } : policy).describe(), ecosystems: describeEcosystems(subprojects),
			// The configuration goes; the command logs and audit stay with the run for the report.
			// The token dies with the channel (EC-125).
			dispose: async () => { activeRuns.delete(directory); userMcp?.dispose(); delegation?.dispose(); await Promise.all([fs.rm(configFile, { force: true }), fs.rm(launch.mcpConfigFile, { force: true }), channel.close()]); }
		};
	};
}
