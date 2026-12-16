/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * `ats-runner`: the IDE's command tool server (block A), a stdio MCP server the provider CLI starts for one run.
 * Its only input of authority is the configuration file the extension wrote outside the project for that run;
 * nothing in the project, the user's MCP settings or the agent's requests can widen the policy.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { harnessErrorCode } from './native-error-catalog.ts';
import { createCommandPolicy, denialText, type CommandPolicyConfig, needsNetwork } from './native-command-policy.ts';
import { JobTable, MAX_RUNNING_JOBS, type JobSnapshot } from './native-jobs.ts';
import { runCommand, DEFAULT_COMMAND_TIMEOUT_SEC, MAX_COMMAND_TIMEOUT_SEC, type CommandResult } from './native-command-runner.ts';
import { callToolChannel } from './native-tool-server.ts';
import { EDITOR_TOOLS } from './native-editor-tools.ts';
import { BROWSER_TOOLS } from './native-browser-tools.ts';
import { secretVariants } from './native-dev-secrets.ts';
import { APPROVAL_TIMEOUT_MS, channelApprover, requestApproval, type ApprovalAsk } from './native-approval.ts';
import { GIT_TOOLS, endsGitDelivery, handleGitTool } from './native-git-tools.ts';
import { FILE_TOOLS, handleFileTool } from './native-file-tools.ts';
import { repairDependencies } from './native-dependency-repair.ts';
import { createCallGuard } from './native-call-guard.ts';
import { MAX_RUNNING_REPAIRS, RepairTable, type RepairSnapshot } from './native-repair-table.ts';
import { acquireInstallLock } from './native-install-lock.ts';
import { detectEcosystems } from './native-ecosystems.ts';
import { syncCommands } from './native-dependency-sync.ts';
import { APPROVE_TOOL, decidePermissionPrompt, type ApproveContext, type PromptDecision } from './native-approve-tool.ts';
import type { QuestionAnswers } from './runtime/contracts.ts';
import { loadPermissions, type PermissionSet } from './native-permissions.ts';
import type { PermissionPreset } from './native-permissions-types.ts';
import { projectPermissionsDigest } from './native-run-integrity.ts';
import { MCP_TOOL_PREFIX, type WorkMcpTool } from './native-mcp-bridge.ts';
import { USER_MCP_TOOL_PREFIX } from './native-user-mcp.ts';
import { DELEGATE_TOOL } from './native-agent-delegation.ts';
import { cardSurfaces, createExecSurfaceGuard, surfaceDetail, type ExecSurfaceGuard } from './native-exec-surfaces.ts';
import { createCommandSandbox, hostSandboxEngines, type CommandSandbox, type CommandSandboxMode } from './native-command-sandbox.ts';
import { redactSecrets } from './native-redact.ts';

export interface RunnerConfig {
	schemaVersion: 1;
	root: string;
	policy: CommandPolicyConfig;
	delegateEntry?: string;
	env: NodeJS.ProcessEnv;
	logDirectory: string;
	/** Claude's turn budget; the runner reminds the agent to wrap up at 80% of it (block F). */
	maxTurns?: number;
	/** Channel to the extension for editor tools (S) and development secrets (V); secrets never go in this file. */
	channel?: { address: string; token: string };
	/** Work Management schemas only; the credential and HTTP client stay in the extension. */
	mcpTools?: WorkMcpTool[];
	/** Permission rules are read from their files by this process on every call, so an "always" answer applies at once; only the preset travels here. */
	permissions?: { preset?: PermissionPreset };
	/** Offers structured branch/commit/push/PR tools; set only for runs that can ask the user (the chat). */
	git?: boolean;
	/** Offers the structured delete/move tools; set only for runs that can ask the user (the chat). */
	files?: boolean;
	/** Offers `approve`, Claude's permission prompt tool (native transport pilot); set only for runs that can ask the user. */
	approve?: boolean;
	/** Offers `run_in_terminal`: the same command policy and approvals as `run`, but in the visible IDE terminal where the user can answer prompts. */
	terminal?: boolean;
	/** Offers `job_start`, `job_status` and `job_stop`: background commands the IDE owns and stops when the run ends. */
	jobs?: boolean;
	/** User-added MCP servers wired into this run (names only; their credentials stay in the extension). */
	mcpServers?: string[];
	/** Declared tools of the ArmotuSitio extension servers among `mcpServers`, `true` when read-only. */
	extensionTools?: Record<string, Record<string, boolean>>;
	/** IDE read-only role fallback, only in an explicitly approved writer's run. */
	delegation?: boolean;
	/** The agent's browser (open, read, click, type, screenshot) through the channel; every new site is approved by the user. */
	browser?: boolean;
	/**
	 * A long-lived native session (r8): refusals and the command budget last one turn, not the whole process. The extension
	 * names the current turn through the channel (`epoch`); an unreadable epoch never matches, so nothing is forgotten early.
	 */
	turnEpochs?: boolean;
	/** Integrity snapshots captured by the extension before the provider starts. */
	projectPermissionsBaseline?: string;
	repoBaseline?: string;
	protectedBranches?: string[];
	/** The user's accepted executable surfaces (audit P02), in the IDE's storage; commands with a changed definition ask. */
	execSurfacesFile?: string;
	/** OS containment of `run` commands (audit P01, `atsHarness.commandSandbox`); absent means `off`. */
	commandSandbox?: CommandSandboxMode;
}

/** The shared executable-surface guard of this run: the project root plus each detected subproject. */
const surfaceGuardOf = (config: RunnerConfig): ExecSurfaceGuard | undefined => config.execSurfacesFile
	? createExecSurfaceGuard(config.root, config.policy.subprojects.map(project => project.path), config.execSurfacesFile) : undefined;

/** One containment per runner process: the engine is probed once, then every `run` uses it. */
const sandboxes = new WeakMap<RunnerConfig, CommandSandbox>();
function sandboxOf(config: RunnerConfig): CommandSandbox {
	let sandbox = sandboxes.get(config);
	if (!sandbox) { sandbox = createCommandSandbox(config.commandSandbox ?? 'off', hostSandboxEngines(process.platform, config.env)); sandboxes.set(config, sandbox); }
	return sandbox;
}

/** Seams for tests; in production the permissions come from the files and approvals from the channel. */
export interface RunnerDeps { permissions?: PermissionSet; ask?: ApprovalAsk; question?: ApproveContext['question']; terminal?: TerminalRunner; jobs?: JobTable; repairs?: RepairTable; /** Silence before a prompt stops a command; for tests. */ promptIdleMs?: number }

/** What the extension needs to start one policy-approved command in the visible IDE terminal. */
export interface TerminalRequest { command: string; args: string[]; cwd: string; timeoutSec?: number; delegate: boolean }
export type TerminalRunner = (request: TerminalRequest) => Promise<CommandResult>;
/** The runner asked for this through its channel; anything that is not exactly a command request is refused. */
export function parseTerminalRequest(value: unknown): TerminalRequest | undefined {
	const input = value as Partial<TerminalRequest> | null;
	if (!input || typeof input !== 'object' || typeof input.command !== 'string' || !input.command || !Array.isArray(input.args) || !input.args.every(arg => typeof arg === 'string')
		|| typeof input.cwd !== 'string' || typeof input.delegate !== 'boolean' || (input.timeoutSec !== undefined && !(Number.isSafeInteger(input.timeoutSec) && input.timeoutSec >= 1 && input.timeoutSec <= MAX_COMMAND_TIMEOUT_SEC))) { return undefined; }
	return { command: input.command, args: input.args, cwd: input.cwd, delegate: input.delegate, ...(input.timeoutSec !== undefined ? { timeoutSec: input.timeoutSec } : {}) };
}
const TERMINAL_GRACE_MS = 15_000;
/** The extension owns the terminal, so the command goes there through the run's channel; a person may take a while to answer. */
const terminalViaChannel = (config: RunnerConfig): TerminalRunner => async request => {
	if (!config.channel) { throw Error('HARNESS_TOOL'); }
	// The visible terminal is the user's own shell, outside any containment: `required` never uses it.
	if (config.commandSandbox === 'required') { throw Error('HARNESS_COMMAND_SANDBOX_UNAVAILABLE'); }
	const value = await callToolChannel(config.channel.address, config.channel.token, 'terminal', request, (request.timeoutSec ?? DEFAULT_COMMAND_TIMEOUT_SEC) * 1000 + TERMINAL_GRACE_MS);
	if (!value || typeof value !== 'object' || typeof Reflect.get(value, 'output') !== 'string') { throw Error('HARNESS_COMMAND_FAILED'); }
	return { ...value as CommandResult, isolation: 'none' };
};

const loadRunnerPermissions = (config: RunnerConfig, deps: RunnerDeps): Promise<PermissionSet> =>
	deps.permissions ? Promise.resolve(deps.permissions) : loadPermissions(config.root, undefined, undefined, { preset: config.permissions?.preset });
const approverOf = (config: RunnerConfig, deps: RunnerDeps): ApprovalAsk | undefined => deps.ask ?? (config.channel ? channelApprover(config.channel) : undefined);
/** Agent questions go to the extension like approvals; anything but a well-formed answer is `undefined` (not answered). */
const questionerOf = (config: RunnerConfig, deps: RunnerDeps): ApproveContext['question'] => deps.question ?? (config.channel ? async questions => {
	const answer = await callToolChannel(config.channel!.address, config.channel!.token, 'question', { questions }, APPROVAL_TIMEOUT_MS + 5000);
	return answer && typeof answer === 'object' && !Array.isArray(answer) && Object.values(answer).every(value => Array.isArray(value) && value.every(item => typeof item === 'string')) ? answer as QuestionAnswers : undefined;
} : undefined);

const permissionsUntouched = async (config: RunnerConfig): Promise<boolean> => config.projectPermissionsBaseline === undefined ||
	(config.projectPermissionsBaseline !== 'unreadable' && await projectPermissionsDigest(config.root) === config.projectPermissionsBaseline);

const TOOL = {
	name: 'run',
	description: 'Run one command in the project, without a shell, under the IDE command policy. Pass the executable in `command`, each argument separately in `args`, ' +
		'and a project-relative `cwd` for subprojects (for example "apps/api"). No shell operators, inline code, git changes, publishing or deletions ' +
		'(use the delete_path, move_path and git_* tools when they are listed). External CLIs (gh, aws, az, gcloud, docker, kubectl, terraform, curl, ...) ask the user first; ' +
		'read-only gh queries (pr/issue/run view or list, pr checks) run directly; logins, tokens and secrets are never available. ' +
		'A denied command returns `POLICY_DENIED: <reason>` and a `Next:` line with what is still available; follow it, and never work around a safety denial.',
	inputSchema: {
		type: 'object',
		properties: {
			command: { type: 'string', description: 'Executable, e.g. "go", "pnpm", "python".' },
			args: { type: 'array', items: { type: 'string' }, description: 'Arguments, one per item, e.g. ["test", "./..."].' },
			cwd: { type: 'string', description: 'Project-relative folder; "." by default.' },
			timeoutSec: { type: 'integer', minimum: 1, maximum: MAX_COMMAND_TIMEOUT_SEC }
		},
		required: ['command'],
		additionalProperties: false
	}
};

const TERMINAL_TOOL = {
	...TOOL,
	name: 'run_in_terminal',
	description: 'Run one command in the visible IDE terminal, under the same command policy and approvals as `run`. Use it for commands that ask questions the user must answer ' +
		'(installers, logins, project preflights): the user types the answers in that terminal and you receive the output when the command ends. ' +
		'Plain line prompts only; no full-screen programs. Arguments are the same as `run`.'
};

/** Background jobs of this run; the runner process owns them and stops them when it ends. */
const JOBS = new JobTable();
const JOB_ID = { type: 'object', properties: { id: { type: 'string', description: 'Job id returned by job_start, for example "job-1".' } }, additionalProperties: false };
const JOB_TOOLS = [
	{
		...TOOL, name: 'job_start',
		description: 'Start a long-running command in the background (dev server, file watcher, test watch) under the same command policy and approvals as `run`. ' +
			'It returns a job id at once; read its output with job_status and stop it with job_stop. Jobs stop when this run ends. Arguments are the same as `run`.'
	},
	{ name: 'job_status', description: 'Show a background job (state, exit code, recent output), or every job when no id is given.', inputSchema: JOB_ID },
	{ name: 'job_stop', description: 'Stop a background job and its child processes.', inputSchema: { ...JOB_ID, required: ['id'] } }
];

const describeJob = (job: JobSnapshot): string => job.id + ' ' + job.state + (job.exitCode === null ? '' : ' (exit ' + job.exitCode + ')') + ' \u00b7 ' + job.runningSec + ' s\n$ ' + job.command + '\n' + (job.output.trim() || '(no output yet)');

/** `job_status` and `job_stop`; starting goes through `handleRun` because it needs the command policy. Exported for tests. */
export async function handleJob(name: string, input: unknown, deps: RunnerDeps = {}): Promise<{ isError: boolean; text: string }> {
	const jobs = deps.jobs ?? JOBS;
	const id = (input as { id?: unknown } | null)?.id;
	if (id !== undefined && typeof id !== 'string') { return { isError: true, text: 'Invalid input: { id?: string }' }; }
	if (name === 'job_status' && id === undefined) { const all = jobs.list(); return { isError: false, text: all.length ? all.map(describeJob).join('\n\n') : 'No background jobs.' }; }
	if (id === undefined) { return { isError: true, text: 'Invalid input: { id: string }' }; }
	const job = name === 'job_stop' ? await jobs.stop(id) : jobs.status(id);
	return job ? { isError: false, text: describeJob(job) } : { isError: true, text: 'No background job ' + id + '.' };
}

/** Answer one `tools/call`; exported for tests. */
export async function handleRun(config: RunnerConfig, input: unknown, calls: number, deps: RunnerDeps = {}, via: 'process' | 'terminal' | 'job' = 'process'): Promise<{ isError: boolean; text: string }> {
	if (!await permissionsUntouched(config)) { return { isError: true, text: 'POLICY_DENIED: project-permissions-changed' }; }
	const value = (input ?? {}) as { command?: unknown; args?: unknown; cwd?: unknown; timeoutSec?: unknown };
	const args = value.args ?? [];
	if (typeof value.command !== 'string' || !value.command.trim() || !Array.isArray(args) || !args.every(arg => typeof arg === 'string') ||
		(value.cwd !== undefined && typeof value.cwd !== 'string') || (value.timeoutSec !== undefined && !Number.isSafeInteger(value.timeoutSec))) {
		return { isError: true, text: 'Invalid input: { command: string, args?: string[], cwd?: string, timeoutSec?: integer }' };
	}
	const permissions = config.permissions || deps.permissions ? await loadRunnerPermissions(config, deps) : undefined;
	let decision = createCommandPolicy({ ...config.policy, ...(permissions ? { permissions } : {}) }).decide(value.command, args as string[], (value.cwd as string | undefined) ?? '.');
	const audit = { at: new Date().toISOString(), command: value.command, args, cwd: value.cwd ?? '.', ...(via === 'terminal' ? { via } : {}) };
	const commandContext = () => '\nCommand: ' + redactSecrets([value.command, ...args].join(' ')).slice(0, 300) +
		'\nWorking directory: ' + redactSecrets(String(audit.cwd)).slice(0, 300);
	const pending = decision.allowed === false && decision.reason === 'needs-approval' ? decision : undefined;
	const target = decision.allowed ? decision : pending;
	// A command whose definition (scripts, lockfile, task file) changed since the user accepted it asks, naming the files (audit P02/P05).
	const surfaces = target ? await surfaceGuardOf(config)?.check(value.command, args as string[]) : undefined;
	if (target && (pending || surfaces)) {
		// A permission rule said `ask`, or what the command runs changed: the user decides; an unanswered or refused request is a denial the agent must not retry.
		const denial = await requestApproval(approverOf(config, deps), {
			kind: 'run', title: 'Run command', rule: surfaces ? '' : pending?.rule ?? '', command: value.command, args: args as string[], cwd: target.cwd,
			detail: ['command: ' + [value.command, ...(args as string[])].join(' ').slice(0, 300), 'cwd: ' + target.cwd, ...(surfaces ? surfaceDetail(surfaces.changes) : [])],
			...(surfaces ? { surfaces: cardSurfaces(surfaces.changes) } : {})
		});
		if (denial) {
			await fs.appendFile(config.logDirectory + '/commands.jsonl', JSON.stringify({ ...audit, denied: surfaces ? 'exec-surface-changed' : 'not-approved', ...(surfaces ? { surfaces: surfaces.changes } : {}) }) + '\n').catch(() => undefined);
			return { isError: true, text: denial + commandContext() };
		}
		await surfaces?.accept();
		decision = { allowed: true, executable: target.executable, cwd: target.cwd, delegate: target.delegate };
	}
	if (decision.allowed === false) {
		// `needs-approval` was answered above; only a floor or permission denial reaches this point.
		const reason = decision.reason === 'needs-approval' ? 'not-allowed' : decision.reason;
		await fs.appendFile(config.logDirectory + '/commands.jsonl', JSON.stringify({ ...audit, denied: reason }) + '\n').catch(() => undefined);
		return { isError: true, text: denialText(reason) + commandContext() };
	}
	// Secrets allowed for this exact command come from the keychain through the channel, only into this process.
	// In the terminal the extension spawns the process, so it adds the secrets and redacts the output itself.
	// A command still runs when its secrets cannot be read, but the agent and the audit learn why it may fail (audit P14).
	let secretsFailure: string | undefined;
	const secrets = config.channel && via !== 'terminal' ? await callToolChannel(config.channel.address, config.channel.token, 'secrets', { command: value.command, args, cwd: decision.cwd })
		.catch((error: Error) => { secretsFailure = harnessErrorCode(error); return {}; }) as Record<string, string> : {};
	if (secretsFailure) { await fs.appendFile(config.logDirectory + '/commands.jsonl', JSON.stringify({ ...audit, secrets: secretsFailure }) + '\n').catch(() => undefined); }
	const secretsNote = secretsFailure ? '\n[ats-runner] Development secrets for this command could not be read (' + secretsFailure + '); it ran without them.' : '';
	if (!await permissionsUntouched(config)) { return { isError: true, text: 'POLICY_DENIED: project-permissions-changed' }; }
	const request = { command: value.command, args: args as string[], cwd: decision.cwd, timeoutSec: value.timeoutSec as number | undefined, delegate: !!(decision.delegate && config.delegateEntry) };
	if (via === 'job') {
		const started = (deps.jobs ?? JOBS).start({
			root: config.root, cwd: decision.cwd, command: value.command, args: args as string[], timeoutSec: request.timeoutSec,
			env: { ...config.env, ...secrets }, logDirectory: config.logDirectory, ...(request.delegate ? { delegateEntry: config.delegateEntry } : {})
		});
		await fs.appendFile(config.logDirectory + '/commands.jsonl', JSON.stringify({ ...audit, job: started }) + '\n').catch(() => undefined);
		return started === 'limit'
			? { isError: true, text: 'Too many background jobs are running (max ' + MAX_RUNNING_JOBS + '). Stop one with job_stop first.' }
			: { isError: false, text: 'started ' + started + '. Check it with job_status, stop it with job_stop. It also stops when this run ends.' };
	}
	const result = await (via === 'terminal' ? (deps.terminal ?? terminalViaChannel(config))(request) : runCommand({
		root: config.root, cwd: decision.cwd, command: value.command, args: args as string[], timeoutSec: request.timeoutSec, ...(deps.promptIdleMs ? { promptIdleMs: deps.promptIdleMs } : {}),
		env: { ...config.env, ...secrets }, logDirectory: config.logDirectory, sandbox: sandboxOf(config), network: config.commandSandbox !== 'required' || needsNetwork(value.command, args as string[]), ...(request.delegate ? { delegateEntry: config.delegateEntry } : {})
	})).catch((error: Error) => error);
	if (!(result instanceof Error)) {
		for (const variant of Object.values(secrets).flatMap(secretVariants)) { result.output = result.output.split(variant).join('[REDACTED]'); }
	}
	if (result instanceof Error) {
		const systemCode = (result as NodeJS.ErrnoException).code;
		const code = /^HARNESS_[A-Z_]+$/.test(result.message) ? result.message : 'HARNESS_COMMAND_FAILED';
		const text = code + '\n[ats-runner] command: ' + value.command + (systemCode ? '; system error: ' + systemCode : '') +
			(code === 'HARNESS_COMMAND_FAILED' ? '. The command could not be prepared; this does not establish that the tool is missing.' : '');
		await fs.appendFile(config.logDirectory + '/commands.jsonl', JSON.stringify({ ...audit, error: code, systemCode }) + '\n').catch(() => undefined);
		return { isError: true, text };
	}
	await fs.appendFile(config.logDirectory + '/commands.jsonl', JSON.stringify({ ...audit, exitCode: result.exitCode, durationMs: result.durationMs, timedOut: result.timedOut, isolation: result.isolation }) + '\n').catch(() => undefined);
	const status = result.timedOut ? 'timed out' : result.prompt ? 'stopped: waiting for input' : 'exit ' + result.exitCode;
	// A command that asks questions cannot be answered through a closed stdin; the terminal tool lets the user answer.
	const prompted = result.prompt ? '\n[ats-runner] The command stopped at a prompt: "' + result.prompt + '". ' +
		(config.terminal && via === 'process' ? 'Run it again with run_in_terminal so the user can answer.' : 'Ask the user to answer it in their own terminal, or use a non-interactive option of the command.') : '';
	const budget = config.maxTurns && calls >= Math.floor(config.maxTurns * 0.8)
		? '\n[ats-runner] Budget: about ' + Math.max(0, config.maxTurns - calls) + ' turns left. Leave the work consistent and write the report now.' : '';
	return {
		isError: result.exitCode !== 0,
		text: status + ' \u00b7 ' + (result.durationMs / 1000).toFixed(1) + ' s \u00b7 isolation: ' + result.isolation + (result.truncated ? ' \u00b7 output truncated, full log: ' + result.logFile : '') + '\n' + (result.output || '(no output)') + prompted + secretsNote + budget
	};
}

/** One audit line per structured tool call; the outcome is the first word of the result (`COMMITTED`, `POLICY_DENIED:`, ...). */
const auditTool = (config: RunnerConfig, tool: string, result: { isError: boolean; text: string }): Promise<void> =>
	fs.appendFile(config.logDirectory + '/commands.jsonl', JSON.stringify({ at: new Date().toISOString(), tool, isError: result.isError, outcome: result.text.split(/[\s\n]/, 1)[0] }) + '\n').catch(() => undefined);

/** Answer one structured delete/move call; exported for tests. */
export async function handleFiles(config: RunnerConfig, name: string, input: unknown, deps: RunnerDeps = {}): Promise<{ isError: boolean; text: string }> {
	if (!config.files) { return { isError: true, text: 'Unknown tool' }; }
	if (!await permissionsUntouched(config)) { return { isError: true, text: 'POLICY_DENIED: project-permissions-changed' }; }
	const result = await handleFileTool({ root: config.root, permissions: await loadRunnerPermissions(config, deps), ask: approverOf(config, deps) }, name, input);
	await auditTool(config, name, result);
	return result;
}

const REPAIR_TOOL = {
	name: 'repair_dependencies',
	description: 'Diagnose and repair the dependency install of a project (Node: corrupt or incomplete node_modules, missing packages; Go, Rust, .NET, Python uv, PHP: a lockfile reinstall) with the least invasive step: ' +
		'nothing if healthy, a lockfile-exact reinstall in place, and only if that fails one approved deletion of node_modules plus a clean install. ' +
		'A diagnosis answers at once; a repair runs in the background and returns an id: keep working on independent tasks and read the result with `repair_status`, and do not call the dependencies repaired until it says SUCCEEDED. It runs under the same command and file policies and approvals as `run` and `delete_path`, never loops, and reports the cause, the attempts and the next step. Use it instead of asking the user to delete node_modules.',
	inputSchema: {
		type: 'object',
		properties: {
			path: { type: 'string', description: 'Project-relative folder of the Node project; "." (default) is the root.' },
			mode: { type: 'string', enum: ['repair', 'diagnose'], description: 'diagnose only reports; repair (default) fixes.' }
		},
		additionalProperties: false
	}
};
const REPAIR_INSTALL_TIMEOUT_SEC = 900;
const REPAIR_STATUS_TOOL = {
	name: 'repair_status',
	description: 'Read the outcome of a background `repair_dependencies` (state RUNNING, SUCCEEDED, FAILED or CANCELLED, plus its result text), list all repairs, or stop one with stop=true. A repair is finished only when the state is SUCCEEDED.',
	inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The repair id returned by repair_dependencies; omit to list.' }, stop: { type: 'boolean', description: 'Stop that repair.' } }, additionalProperties: false }
};

/** Answer one `repair_dependencies` call: every effect is delegated to the policy-checked handlers above. Exported for tests. */
/**
 * A long command (an install) goes through the same policy and approvals as `run`, but as a background job of the job table: it has an
 * id and a log in the run folder, a timeout, a cap of running jobs and is stopped when the run ends. The wait is on the job's end, not a
 * poll, and success is the exit code, never the absence of output.
 */
export async function runAsJob(config: RunnerConfig, input: { command: string; args: string[]; cwd: string; timeoutSec: number }, calls: number, deps: RunnerDeps, signal?: AbortSignal): Promise<{ isError: boolean; text: string }> {
	const started = await handleRun(config, input, calls, deps, 'job');
	const id = /^started (job-\d+)/.exec(started.text)?.[1];
	if (started.isError || !id) { return started; }
	const jobs = deps.jobs ?? JOBS;
	// Cancelling the repair stops the install process tree; the wait below then ends at once.
	const onAbort = (): void => { void jobs.stop(id); };
	if (signal?.aborted) { onAbort(); } else { signal?.addEventListener('abort', onAbort, { once: true }); }
	try {
		const job = await jobs.wait(id);
		const ok = job?.state === 'exited' && job.exitCode === 0;
		return { isError: !ok, text: (job?.state === 'timed-out' ? 'timed out after ' + input.timeoutSec + ' s. ' : '') + (job ? describeJob(job) : 'The background job ' + id + ' disappeared.') };
	} finally { signal?.removeEventListener('abort', onAbort); }
}

const REPAIRS = new RepairTable();

/**
 * `repair_dependencies`. A diagnosis answers at once. A repair starts in the background and returns its id: the agent keeps working and
 * reads the outcome with `repair_status`. The folder lock is held until the repair ends, however long the installs take. Exported for tests.
 */
export async function handleRepair(config: RunnerConfig, input: unknown, calls: number, deps: RunnerDeps = {}): Promise<{ isError: boolean; text: string }> {
	if (!config.files) { return { isError: true, text: 'Unknown tool' }; }
	const subprojects = await detectEcosystems(config.root);
	const wanted = (input ?? {}) as { path?: unknown; mode?: unknown };
	if (wanted.mode !== undefined && wanted.mode !== 'repair') { return await repairWithLock(config, input, calls, deps, subprojects); }
	// A repair rewrites a dependency folder: only one process (this run, another agent, another IDE window) may do it at a time.
	const project = typeof wanted.path === 'string' && wanted.path.trim() ? wanted.path : '.';
	const lock = await acquireInstallLock(path.resolve(config.root, project));
	if (!lock) { return { isError: true, text: 'BLOCKED install-in-progress: another process is already repairing or installing this folder. Wait for it to finish, then run the repair again.' }; }
	const repairs = deps.repairs ?? REPAIRS;
	const id = repairs.start(project, async signal => {
		try { return await repairWithLock(config, input, calls, deps, subprojects, signal); } finally { await lock.release(); }
	});
	if (id === 'limit') { await lock.release(); return { isError: true, text: 'Too many repairs are running (max ' + MAX_RUNNING_REPAIRS + '). Wait for one to finish or stop it with repair_status.' }; }
	const started = { isError: false, text: 'STARTED ' + id + ' for "' + project + '". It runs in the background. Keep working on independent tasks and read the outcome with repair_status {"id":"' + id + '"}. Do not report the dependencies as repaired until it says REPAIRED.' };
	await auditTool(config, REPAIR_TOOL.name, started);
	return started;
}

/** `repair_status`: list repairs, read one, or stop it. Exported for tests. */
export async function handleRepairStatus(input: unknown, deps: RunnerDeps = {}): Promise<{ isError: boolean; text: string }> {
	const repairs = deps.repairs ?? REPAIRS;
	const value = (input ?? {}) as { id?: unknown; stop?: unknown };
	if ((value.id !== undefined && typeof value.id !== 'string') || (value.stop !== undefined && typeof value.stop !== 'boolean')) { return { isError: true, text: 'Invalid input: { id?: string, stop?: boolean }' }; }
	const describe = (repair: RepairSnapshot): string => repair.id + ' ' + repair.project + ' ' + repair.state.toUpperCase() + ' (' + repair.runningSec + ' s)' + (repair.text ? '\n' + repair.text : '');
	if (value.id === undefined) { const all = repairs.list(); return { isError: false, text: all.length ? all.map(describe).join('\n\n') : 'No repairs.' }; }
	const repair = value.stop ? await repairs.stop(value.id) : repairs.status(value.id);
	return repair ? { isError: repair.state === 'failed' || repair.state === 'cancelled', text: describe(repair) } : { isError: true, text: 'No repair ' + value.id + '.' };
}

async function repairWithLock(config: RunnerConfig, input: unknown, calls: number, deps: RunnerDeps, subprojects: Awaited<ReturnType<typeof detectEcosystems>>, signal?: AbortSignal): Promise<{ isError: boolean; text: string }> {
	const result = await repairDependencies({
		root: config.root, subprojects, signal,
		installCommands: () => syncCommands(config.root, subprojects),
		run: (command, args, cwd) => runAsJob(config, { command, args, cwd, timeoutSec: REPAIR_INSTALL_TIMEOUT_SEC }, calls, deps, signal),
		remove: relative => handleFiles(config, 'delete_path', { path: relative }, deps)
	}, (input ?? {}) as Record<string, unknown>);
	await auditTool(config, REPAIR_TOOL.name, result);
	return result;
}

/** Answer one structured git delivery tool call; exported for tests. */
export async function handleGit(config: RunnerConfig, name: string, input: unknown, deps: RunnerDeps = {}, signal?: AbortSignal): Promise<{ isError: boolean; text: string }> {
	if (!config.git) { return { isError: true, text: 'Unknown tool' }; }
	if (!await permissionsUntouched(config)) { return { isError: true, text: 'POLICY_DENIED: project-permissions-changed' }; }
	const permissions = await loadRunnerPermissions(config, deps);
	const result = await handleGitTool({ root: config.root, env: config.env, logDirectory: config.logDirectory, permissions, ask: approverOf(config, deps), repoBaseline: config.repoBaseline, protectedBranches: config.protectedBranches, checkPermissions: () => permissionsUntouched(config), signal }, name, input);
	// The structured branch creation and first upstream push may legitimately update git config.
	// Only the tool can refresh this in-memory run snapshot after verifying hooks/config.
	if (!result.isError && result.repoBaseline) { config.repoBaseline = result.repoBaseline; }
	await auditTool(config, name, result);
	return result;
}

/** Answer one Claude permission prompt (native transport pilot) with the run's policy and permissions; exported for tests. */
export async function handleApprove(config: RunnerConfig, input: unknown, deps: RunnerDeps = {}): Promise<PromptDecision> {
	if (!await permissionsUntouched(config)) { return { behavior: 'deny', message: 'POLICY_DENIED: project-permissions-changed' }; }
	const permissions = await loadRunnerPermissions(config, deps);
	const surfaces = surfaceGuardOf(config);
	const decision = await decidePermissionPrompt({ root: config.root, policy: createCommandPolicy({ ...config.policy, permissions }), permissions, ask: approverOf(config, deps), question: questionerOf(config, deps), mcpServers: config.mcpServers, ...(config.extensionTools ? { extensionTools: config.extensionTools } : {}), ...(surfaces ? { surfaces } : {}) }, input);
	const request = (input ?? {}) as { tool_name?: unknown };
	await fs.appendFile(config.logDirectory + '/commands.jsonl', JSON.stringify({ at: new Date().toISOString(), tool: 'approve', for: String(request.tool_name).slice(0, 60), outcome: decision.behavior === 'allow' ? 'ALLOWED' : decision.message.split('\n', 1)[0] }) + '\n').catch(() => undefined);
	return decision;
}

async function main(): Promise<void> {
	const config = JSON.parse(await fs.readFile(process.argv[2], 'utf8')) as RunnerConfig;
	if (config.schemaVersion !== 1 || typeof config.root !== 'string') { throw Error('HARNESS_CONFIG_SCHEMA'); }
	if (((config.permissions || config.files || config.approve) && typeof config.projectPermissionsBaseline !== 'string') || (config.git && typeof config.repoBaseline !== 'string')) { throw Error('HARNESS_CONFIG_SCHEMA'); }
	let calls = 0;
	const send = (message: unknown): void => { process.stdout.write(JSON.stringify(message) + '\n'); };
	const stopped = new AbortController();
	let gitQueue = Promise.resolve();
	let gitDenied = false;
	// The user's "no" covers that exact call for the rest of the run (or of the turn, in a native session): asking again for
	// the same thing is not a new question. Any other call (another command, another branch) is still asked normally.
	const refused = new Map<string, number>();
	const callKey = (name: string, args: unknown): string => name + '\0' + JSON.stringify(args ?? {});
	const ALREADY_REFUSED = { isError: true, text: 'DENIED: the user already refused this exact action in this run. Do something else or report it.' };
	let budgetEpoch = 0;
	const currentEpoch = async (): Promise<number> => {
		if (!config.turnEpochs || !config.channel) { return 0; }
		const value = Number(await callToolChannel(config.channel.address, config.channel.token, 'epoch', {}, 5000).catch(() => Number.NaN));
		return Number.isSafeInteger(value) ? value : -1;
	};
	const isRefused = async (key: string): Promise<boolean> => refused.has(key) && refused.get(key) === await currentEpoch();
	const remember = async (key: string, result: { isError: boolean; text: string }): Promise<{ isError: boolean; text: string }> => {
		if (result.text.startsWith('DENIED: the user did not allow it')) { refused.set(key, await currentEpoch()); }
		return result;
	};
	const guard = createCallGuard();
	/** One path for every effectful tool: a refused call and a call stuck in a failure loop are answered without running; the rest is run, classified and remembered. */
	const attempt = async (key: string, run: () => Promise<{ isError: boolean; text: string }>): Promise<{ isError: boolean; text: string }> => {
		if (await isRefused(key)) { return ALREADY_REFUSED; }
		const epoch = await currentEpoch();
		return guard.stopped(key, epoch) ?? await remember(key, guard.record(key, epoch, await run()));
	};
	/** The command budget of a native session restarts with each turn. */
	const nextCall = async (): Promise<number> => {
		const epoch = await currentEpoch();
		if (epoch !== budgetEpoch) { budgetEpoch = epoch; calls = 0; }
		return ++calls;
	};
	const input = readline.createInterface({ input: process.stdin });
	input.on('close', () => { stopped.abort(); void JOBS.stopAll(); void REPAIRS.stopAll(); });
	input.on('line', async line => {
		let request: { id?: unknown; method?: string; params?: { name?: string; arguments?: unknown; protocolVersion?: string } };
		try { request = JSON.parse(line); } catch { return; }
		if (request.id === undefined) { return; }
		const reply = (result: unknown): void => send({ jsonrpc: '2.0', id: request.id, result });
		if (request.method === 'initialize') { return reply({ protocolVersion: request.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'ats-runner', version: '1.0.0' } }); }
		if (request.method === 'tools/list') { return reply({ tools: [TOOL, ...(config.terminal ? [TERMINAL_TOOL] : []), ...(config.jobs ? JOB_TOOLS : []), ...(config.git ? GIT_TOOLS : []), ...(config.files ? [...FILE_TOOLS, REPAIR_TOOL, REPAIR_STATUS_TOOL] : []), ...(config.approve ? [APPROVE_TOOL] : []), ...(config.channel ? EDITOR_TOOLS : []), ...(config.channel ? config.mcpTools ?? [] : []), ...(config.channel && config.delegation ? [DELEGATE_TOOL] : []), ...(config.channel && config.browser ? BROWSER_TOOLS : [])] }); }
		if (request.method === 'ping') { return reply({}); }
		if (request.method === 'tools/call' && config.channel && config.delegation && request.params?.name === DELEGATE_TOOL.name) {
			if (!await permissionsUntouched(config)) { return reply({ isError: true, content: [{ type: 'text', text: 'POLICY_DENIED: project-permissions-changed' }] }); }
			try { return reply(await callToolChannel(config.channel.address, config.channel.token, 'delegate-readonly', request.params.arguments ?? {}, 16 * 60 * 1000)); }
			catch (error) { const message = (error as Error).message; return reply({ isError: true, content: [{ type: 'text', text: /^HARNESS_[A-Z_]+$/.test(message) ? message : 'HARNESS_DELEGATION_FAILED' }] }); }
		}
		if (request.method === 'tools/call' && config.channel && (request.params?.name?.startsWith(MCP_TOOL_PREFIX) || request.params?.name?.startsWith(USER_MCP_TOOL_PREFIX)) && config.mcpTools?.some(tool => tool.name === request.params!.name)) {
			calls++;
			if (!await permissionsUntouched(config)) { return reply({ isError: true, content: [{ type: 'text', text: 'POLICY_DENIED: project-permissions-changed' }] }); }
			try {
				const result = await callToolChannel(config.channel.address, config.channel.token, request.params.name.startsWith(USER_MCP_TOOL_PREFIX) ? 'user-mcp' : 'work-mcp', { name: request.params.name, input: request.params.arguments ?? {} }, 11 * 60 * 1000);
				return reply(result);
			} catch (error) {
				const message = (error as Error).message;
				return reply({ isError: true, content: [{ type: 'text', text: /^HARNESS_[A-Z_]+$/.test(message) ? message : 'HARNESS_MCP_FAILED' }] });
			}
		}
		if (request.method === 'tools/call' && request.params?.name === TOOL.name) {
			const key = callKey(TOOL.name, request.params.arguments);
			const result = await attempt(key, async () => await handleRun(config, request.params!.arguments, await nextCall()));
			return reply({ isError: result.isError, content: [{ type: 'text', text: result.text }] });
		}
		if (request.method === 'tools/call' && config.terminal && request.params?.name === TERMINAL_TOOL.name) {
			const key = callKey(TERMINAL_TOOL.name, request.params.arguments);
			const result = await attempt(key, async () => await handleRun(config, request.params!.arguments, await nextCall(), {}, 'terminal'));
			return reply({ isError: result.isError, content: [{ type: 'text', text: result.text }] });
		}
		if (request.method === 'tools/call' && config.jobs && request.params?.name === 'job_start') {
			const key = callKey('job_start', request.params.arguments);
			const result = await attempt(key, async () => await handleRun(config, request.params!.arguments, await nextCall(), {}, 'job'));
			return reply({ isError: result.isError, content: [{ type: 'text', text: result.text }] });
		}
		if (request.method === 'tools/call' && config.jobs && (request.params?.name === 'job_status' || request.params?.name === 'job_stop')) {
			const result = await handleJob(request.params.name, request.params.arguments);
			return reply({ isError: result.isError, content: [{ type: 'text', text: result.text }] });
		}
		if (request.method === 'tools/call' && config.git && GIT_TOOLS.some(tool => tool.name === request.params?.name)) {
			calls++;
			// A provider can issue several MCP calls concurrently. Git state transitions must be serialized.
			const task = gitQueue.then(async () => {
				if (gitDenied) {
					const result = { isError: true, text: 'POLICY_DENIED: prior-git-denial' };
					await fs.appendFile(config.logDirectory + '/commands.jsonl', JSON.stringify({ at: new Date().toISOString(), tool: request.params!.name, isError: true, outcome: 'POLICY_DENIED' }) + '\n').catch(() => undefined);
					return result;
				}
				const key = callKey(request.params!.name!, request.params!.arguments);
				const result = await attempt(key, () => handleGit(config, request.params!.name!, request.params!.arguments, {}, stopped.signal));
				// An integrity refusal (config or hooks changed, a permission rule) ends git for the run; input refusals can be fixed.
				if (endsGitDelivery(result.text)) { gitDenied = true; }
				return result;
			});
			gitQueue = task.then(() => undefined, () => undefined);
			const result = await task;
			return reply({ isError: result.isError, content: [{ type: 'text', text: result.text }] });
		}
		if (request.method === 'tools/call' && config.files && request.params?.name === REPAIR_STATUS_TOOL.name) {
			const result = await handleRepairStatus(request.params.arguments);
			return reply({ isError: result.isError, content: [{ type: 'text', text: result.text }] });
		}
		if (request.method === 'tools/call' && config.files && request.params?.name === REPAIR_TOOL.name) {
			calls++;
			const key = callKey(REPAIR_TOOL.name, request.params.arguments);
			const result = await attempt(key, () => handleRepair(config, request.params!.arguments, calls));
			return reply({ isError: result.isError, content: [{ type: 'text', text: result.text }] });
		}
		if (request.method === 'tools/call' && config.files && FILE_TOOLS.some(tool => tool.name === request.params?.name)) {
			calls++;
			const key = callKey(request.params!.name!, request.params!.arguments);
			const result = await attempt(key, () => handleFiles(config, request.params!.name!, request.params!.arguments));
			return reply({ isError: result.isError, content: [{ type: 'text', text: result.text }] });
		}
		if (request.method === 'tools/call' && config.approve && request.params?.name === APPROVE_TOOL.name) {
			// No turn is counted: the CLI asks, not the agent. A refused prompt is answered from memory, like any refused call.
			const prompt = (request.params.arguments ?? {}) as { tool_name?: unknown; input?: unknown };
			const key = callKey(APPROVE_TOOL.name, { tool_name: prompt.tool_name, input: prompt.input });
			const decision: PromptDecision = await isRefused(key) ? { behavior: 'deny', message: ALREADY_REFUSED.text } : await handleApprove(config, prompt);
			if (decision.behavior === 'deny') { await remember(key, { isError: true, text: decision.message }); }
			return reply({ content: [{ type: 'text', text: JSON.stringify(decision) }] });
		}
		if (request.method === 'tools/call' && config.channel && config.browser && BROWSER_TOOLS.some(tool => tool.name === request.params?.name)) {
			calls++;
			// Pages load slowly and the user may be answering a site approval: the channel waits as long as an approval does.
			const text = await callToolChannel(config.channel.address, config.channel.token, 'browser', { name: request.params!.name, input: request.params!.arguments ?? {} }, 11 * 60 * 1000).then(value => String(value), (error: Error) => /^HARNESS_[A-Z_]+/.test(error.message) ? error.message.slice(0, 200) : 'HARNESS_BROWSER_FAILED');
			return reply({ isError: /^(HARNESS_|POLICY_DENIED|DENIED)/.test(text), content: [{ type: 'text', text }] });
		}
		const editor = EDITOR_TOOLS.find(tool => tool.name === request.params?.name);
		if (request.method === 'tools/call' && editor && config.channel) {
			calls++;
			const text = await callToolChannel(config.channel.address, config.channel.token, 'editor', { name: editor.name, input: request.params!.arguments ?? {} }).then(value => String(value), (error: Error) => error.message);
			return reply({ isError: text.startsWith('HARNESS_') || text.startsWith('POLICY_DENIED'), content: [{ type: 'text', text }] });
		}
		send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
	});
}

if (process.argv[1] && /ats-runner\.(js|ts)$/.test(process.argv[1])) { void main().catch(() => process.exit(1)); }
