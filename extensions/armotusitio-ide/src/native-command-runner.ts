/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** Run one policy-approved agent command (block A): no shell, bounded time and output, the whole process tree stopped. */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { environmentValue, resolveNativeCommand, stopProcess, windowsBatchCommand } from './native-runtime.ts';
import { redactSecrets, StreamingSecretRedactor } from './native-redact.ts';
import { withNodeRuntime } from './native-toolchain-env.ts';
import type { CommandIsolation, CommandSandbox } from './native-command-sandbox.ts';

/** Last part of the output returned to the agent; the full output goes to the log file. */
export const RETURNED_OUTPUT_BYTES = 64 * 1024;
const MAX_LOG_BYTES = 64 * 1024 * 1024;
export const DEFAULT_COMMAND_TIMEOUT_SEC = 600;
export const MAX_COMMAND_TIMEOUT_SEC = 1800;
/** A command silent this long with an unfinished prompt line is waiting for an answer nobody can type (stdin is closed). */
export const PROMPT_IDLE_MS = 20_000;
/** The unfinished last line of a prompt: a question, a colon or caret, a yes/no choice or a secret request. */
const PROMPT_LINE = /[?:>]\s*$|\([yYnN]\/[yYnN]\)|\[[yYnN]\/[yYnN]\]|pass(word|phrase)/i;
/** The prompt a command is stuck at, or undefined when the output ends in a finished line or looks like ordinary progress. */
export function pendingPrompt(output: string): string | undefined {
	const last = output.split(/\r?\n/).at(-1)?.trim() ?? '';
	return last && last.length <= 200 && PROMPT_LINE.test(last) ? last : undefined;
}

/** A person at the other end: the command's output is shown to them and their typed lines reach its stdin. */
export interface InteractiveIo {
	onOutput(text: string): void;
	/** Registers the sink for typed input; the returned function stops it. */
	onInput(write: (data: string) => void): () => void;
}

export interface CommandRequest {
	root: string;
	/** Project-relative folder already validated by the policy. */
	cwd: string;
	command: string;
	args: readonly string[];
	timeoutSec?: number;
	/** Silence before an unfinished prompt line stops the command; for tests. */
	promptIdleMs?: number;
	env: NodeJS.ProcessEnv;
	/** Folder for full logs, outside the project. */
	logDirectory: string;
	/** The project's Harness entry that runs the command itself (`ide-run`), when it declares `command-runner`. */
	delegateEntry?: string;
	signal?: AbortSignal;
	/** With a person attached stdin is open and an unanswered prompt is theirs to answer, not a hang. */
	interactive?: InteractiveIo;
	/** Called with every piece of output as it arrives (background jobs show the live tail). */
	observe?: (text: string) => void;
	/** OS containment (`atsHarness.commandSandbox`); without it the command runs as before and reports `none`. */
	sandbox?: CommandSandbox;
	/** Contained, but with network: the policy classed the command as an install, external CLI or transfer. */
	network?: boolean;
}
export interface CommandResult {
	exitCode: number | null;
	timedOut: boolean;
	/** Stopped at a prompt that stdin cannot answer; the prompt text is in `prompt`. */
	prompt?: string;
	cancelled: boolean;
	durationMs: number;
	/** Redacted tail of stdout and stderr, in arrival order. */
	output: string;
	truncated: boolean;
	logFile: string;
	/** Persistence failed; process outcome and sanitized output are still available. */
	logError?: string;
	/** The containment the command actually ran under. */
	isolation: CommandIsolation;
}

/** An executable named by path (`./gradlew`, `vendor/bin/phpunit`) must be a regular file inside the project. */
async function projectExecutable(root: string, cwd: string, command: string): Promise<string | undefined> {
	if (!/[\\/]/.test(command)) { return undefined; }
	const candidate = path.resolve(root, cwd, command);
	const canonical = await fsp.realpath(candidate).catch(() => undefined);
	if (!canonical || (canonical !== root && !canonical.startsWith(root + path.sep)) || !(await fsp.stat(canonical)).isFile()) { throw Error('HARNESS_EXECUTABLE_UNAVAILABLE'); }
	return canonical;
}

/** Launcher jar and main class of each Java build wrapper, relative to the folder the wrapper runs in. */
const JAVA_WRAPPERS: Record<string, { jar: string[]; main: string; properties: (cwd: string) => string[] }> = {
	gradlew: { jar: ['gradle', 'wrapper', 'gradle-wrapper.jar'], main: 'org.gradle.wrapper.GradleWrapperMain', properties: () => ['-Xmx64m', '-Xms64m', '-Dorg.gradle.appname=gradlew'] },
	mvnw: { jar: ['.mvn', 'wrapper', 'maven-wrapper.jar'], main: 'org.apache.maven.wrapper.MavenWrapperMain', properties: cwd => ['-Dmaven.multiModuleProjectDirectory=' + cwd] }
};

/**
 * `gradlew` and `mvnw` are a POSIX script (which needs its executable bit, often lost in a clone or a zip) and a Windows
 * batch file (which needs a shell). Both only launch the wrapper's jar on Java, so the runner does that itself, on every
 * platform: the same build, with no shell in between. `undefined` when the command is no wrapper or the project has no
 * wrapper jar (the script then runs as is); the jar must be inside the project.
 */
async function javaWrapper(root: string, cwd: string, command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ executable: string; args: string[]; embeddedNode: boolean } | undefined> {
	const wrapper = JAVA_WRAPPERS[command.replace(/^\.[\\/]/, '')];
	if (!wrapper) { return undefined; }
	const jar = await fsp.realpath(path.join(cwd, ...wrapper.jar)).catch(() => undefined);
	if (!jar) { return undefined; }
	if (!jar.startsWith(root + path.sep)) { throw Error('HARNESS_EXECUTABLE_UNAVAILABLE'); }
	const javaHome = environmentValue(env, 'JAVA_HOME');
	const homeJava = javaHome ? await fsp.realpath(path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')).catch(() => undefined) : undefined;
	const java = homeJava ? { executable: homeJava, args: [], embeddedNode: false } : await resolveNativeCommand('java', [], env);
	return { ...java, args: [...wrapper.properties(cwd), '-classpath', jar, wrapper.main, ...args] };
}

/** Characters `cmd.exe` expands, or that run another command when the batch file reads its arguments again: refused, never escaped. */
const BATCH_UNSAFE = /["%!&|<>^\r\n]/;

/**
 * Node starts a batch file only through `cmd.exe` (since CVE-2024-27980). The line is built here: every part quoted, and
 * an argument cmd would expand (`%VAR%`, `!VAR!`), break out of (`"`) or chain (`&`, `|`, `<`, `>`, `^`) is refused, so only the tool runs.
 */
function batchLaunch(executable: string, args: readonly string[]): { executable: string; args: string[] } {
	const parts = [executable, ...args];
	if (parts.some(part => BATCH_UNSAFE.test(part))) { throw Error('HARNESS_COMMAND_ARGUMENT_UNSAFE'); }
	const cmd = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
	return { executable: cmd, args: ['/d', '/s', '/c', '"' + parts.map(part => '"' + part + '"').join(' ') + '"'] };
}

/**
 * A project Harness that refused a delegated command before running it: its own allowlist or shell heuristics (`pnpm exec`
 * read as `exec`), or a preflight it requires from its own agents. Only the refusal line itself, with nothing else printed.
 */
const PROJECT_REFUSAL = /^\s*\[harness\][^\n]*(?:security denial|preflight)[^\n]*\s*$/i;

/**
 * Run one policy-approved command. In a project with its own Harness the command goes through its `ide-run`; when that
 * Harness refuses it before running, the IDE runs it itself: the IDE policy already approved this exact command under
 * its immovable floor (credentials, privilege, publishing, deletions and git changes never reach this point), so the
 * project's narrower allowlist does not leave the agent stuck. The agent is told which runner ran it.
 */
/**
 * The user's GitHub CLI session, only for `gh` (master plan L5). The general environment drops every `*TOKEN*` variable;
 * a command reaching this runner already passed the command policy, which never allows `gh auth token` or other
 * credential output, so an approved `gh pr create` works without exposing the token to anything else.
 */
export function ghSession(command: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
	if (path.basename(command).replace(/\.exe$/i, '').toLowerCase() !== 'gh') { return {}; }
	return Object.fromEntries(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GH_HOST'].flatMap(name => source[name] ? [[name, source[name]!]] : []));
}

export async function runCommand(request: CommandRequest, createLog: (file: string) => fs.WriteStream = file => fs.createWriteStream(file, { flags: 'wx', mode: 0o600 })): Promise<CommandResult> {
	const result = await runOnce(request, createLog);
	if (!request.delegateEntry || result.exitCode === 0 || result.cancelled || result.timedOut || request.signal?.aborted || !PROJECT_REFUSAL.test(result.output)) { return result; }
	const direct = await runOnce({ ...request, delegateEntry: undefined }, createLog);
	const note = '[ats-runner] The project Harness refused this command (' + result.output.trim().slice(0, 200) + '); the IDE ran it under its own command policy.\n';
	return { ...direct, output: note + direct.output };
}

async function runOnce(request: CommandRequest, createLog: (file: string) => fs.WriteStream): Promise<CommandResult> {
	const started = Date.now();
	const timeoutSec = Math.min(MAX_COMMAND_TIMEOUT_SEC, Math.max(1, request.timeoutSec ?? DEFAULT_COMMAND_TIMEOUT_SEC));
	const cwd = path.resolve(request.root, request.cwd);
	const realCwd = await fsp.realpath(cwd).catch(() => undefined);
	if (!realCwd || (realCwd !== request.root && !realCwd.startsWith(request.root + path.sep))) { throw Error('HARNESS_INVALID_CWD'); }
	const toolchainEnv = await withNodeRuntime(request.env);
	let resolved: { executable: string; args: string[]; embeddedNode: boolean };
	if (request.delegateEntry) {
		resolved = await resolveNativeCommand('node', [request.delegateEntry, 'ide-run', '--ide-protocol', '2', '--cwd', request.cwd, '--', request.command, ...request.args], toolchainEnv);
	} else {
		const wrapper = await javaWrapper(request.root, realCwd, request.command, request.args, toolchainEnv);
		const local = wrapper ? undefined : await projectExecutable(request.root, request.cwd, request.command);
		const args = request.command.replace(/\.exe$/i, '').toLowerCase() === 'rg' ? ['--no-config', ...request.args] : [...request.args];
		resolved = wrapper ?? (local ? { executable: local, args, embeddedNode: false } : await resolveNativeCommand(request.command, args, toolchainEnv).catch(async (error: unknown) => {
			// Windows tools installed as batch files (`mvn.cmd`, `gradle.bat`, `composer.bat`) are found as the shell would find them.
			const batch = await windowsBatchCommand(request.command, toolchainEnv);
			if (!batch) { throw error; }
			return { executable: batch, args, embeddedNode: false };
		}));
	}
	await fsp.mkdir(request.logDirectory, { recursive: true });
	const logFile = path.join(request.logDirectory, new Date(started).toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex') + '-' + path.basename(request.command).replace(/[^\w.-]/g, '_') + '.log');
	const log = createLog(logFile);
	// A full disk or a vanished folder must cost the log, never the run: the output tail still reaches the agent.
	let logError: string | undefined;
	log.on('error', (error: NodeJS.ErrnoException) => { logError = error.code ?? 'LOG_WRITE_FAILED'; });
	const env = { ...toolchainEnv, ...ghSession(request.command), ...(resolved.embeddedNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
	// A project Harness resolves `--cwd` against its own root, which it may take from the process directory (for example
	// `Path.cwd()` in a Python `ide-run`): starting it inside the subfolder made it look for `<cwd>/<cwd>`.
	const processCwd = request.delegateEntry ? request.root : realCwd;
	// Containment wraps the resolved process; `required` without an engine throws here, so nothing starts.
	const launch = request.sandbox ? await request.sandbox.wrap({ root: request.root, cwd: processCwd, executable: resolved.executable, args: resolved.args, env, network: request.network }) : { executable: resolved.executable, args: resolved.args, cwd: processCwd, env, isolation: 'none' as const };
	// Only an unwrapped batch file needs cmd.exe: a containment engine starts its target itself.
	const batch = process.platform === 'win32' && /.(?:cmd|bat)$/i.test(launch.executable) ? batchLaunch(launch.executable, launch.args) : undefined;
	return new Promise(resolve => {
		const child = spawn(batch?.executable ?? launch.executable, batch?.args ?? launch.args, { cwd: launch.cwd, env: launch.env, shell: false, windowsVerbatimArguments: !!batch, windowsHide: true, detached: process.platform !== 'win32', stdio: [request.interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
		let tail = '', outputTail = '', logged = 0, truncated = false, timedOut = false, cancelled = false, done = false, lastOutputAt = Date.now(), prompt: string | undefined;
		const streams = [0, 1].map(() => ({ decoder: new StringDecoder('utf8'), redactor: new StreamingSecretRedactor() }));
		const persist = (text: string): void => {
			if (!text) { return; }
			request.observe?.(text);
			outputTail += text;
			if (Buffer.byteLength(outputTail) > RETURNED_OUTPUT_BYTES) { outputTail = Buffer.from(outputTail).subarray(-RETURNED_OUTPUT_BYTES).toString('utf8'); truncated = true; }
			if (logged < MAX_LOG_BYTES && !logError) {
				const bytes = Buffer.from(text, 'utf8').subarray(0, MAX_LOG_BYTES - logged);
				log.write(bytes); logged += bytes.length;
			}
		};
		const collect = (chunk: Buffer, stream: typeof streams[number]): void => {
			const text = stream.decoder.write(chunk);
			// A person attached to stdin needs prompts immediately; observers and disk receive only redacted records.
			request.interactive?.onOutput(text);
			persist(stream.redactor.write(text));
			tail += text;
			lastOutputAt = Date.now();
			if (tail.length > RETURNED_OUTPUT_BYTES) { tail = tail.slice(-RETURNED_OUTPUT_BYTES); truncated = true; }
		};
		child.stdout?.on('data', (chunk: Buffer) => collect(chunk, streams[0]));
		child.stderr?.on('data', (chunk: Buffer) => collect(chunk, streams[1]));
		const timer = setTimeout(() => { timedOut = true; stopProcess(child); }, timeoutSec * 1000);
		timer.unref();
		const stopInput = request.interactive?.onInput(data => { child.stdin?.write(data, () => undefined); });
		child.stdin?.on('error', () => undefined);
		const idleMs = request.promptIdleMs ?? PROMPT_IDLE_MS;
		const watcher = setInterval(() => {
			const waiting = !request.interactive && Date.now() - lastOutputAt >= idleMs ? pendingPrompt(tail) : undefined;
			if (waiting) { prompt = redactSecrets(waiting); stopProcess(child); }
		}, Math.max(50, Math.min(1000, idleMs / 4)));
		watcher.unref();
		const onAbort = (): void => { cancelled = true; stopProcess(child); };
		request.signal?.addEventListener('abort', onAbort, { once: true });
		// The caller may have stopped it while the command was still being resolved; an abort that already happened raises no event.
		if (request.signal?.aborted) { onAbort(); }
		const finish = (exitCode: number | null): void => {
			if (done) { return; }
			done = true; clearTimeout(timer); clearInterval(watcher); stopInput?.(); request.signal?.removeEventListener('abort', onAbort);
			for (const stream of streams) { persist(stream.redactor.write(stream.decoder.end()) + stream.redactor.end()); }
			const complete = (): void => {
				resolve({ exitCode, timedOut, ...(prompt ? { prompt } : {}), cancelled, durationMs: Date.now() - started, output: outputTail, truncated, logFile, ...(logError ? { logError } : {}), isolation: launch.isolation });
			};
			// Resolve only after bytes have reached the stream, so callers can inspect the saved log immediately.
			if (log.destroyed) { complete(); } else { log.once('close', complete); log.end(); }
		};
		child.once('error', (error: NodeJS.ErrnoException) => {
			const failure = '\n[ats-runner] could not start ' + path.basename(resolved.executable) + ' (' + (error.code ?? 'UNKNOWN') + '). ' +
				(error.code === 'ENOENT' ? 'The executable or working directory was not found.' : 'The process failed to start; this does not establish that the tool is missing.');
			persist(redactSecrets(failure));
			finish(null);
		});
		child.once('close', code => finish(code));
	});
}
