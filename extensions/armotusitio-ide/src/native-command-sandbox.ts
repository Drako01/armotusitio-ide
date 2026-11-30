/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * OS containment for the agent's commands (audit P01): the project is writable, the rest of the disk is read-only and
 * the usual credential folders are hidden. The network is cut only under `required`, and even then not for installs,
 * external CLIs and `gh`, whose job is reaching it. One engine per host: Linux bubblewrap, macOS
 * Seatbelt and, on Windows, the restricted-token sandbox of the installed Codex CLI. `required` never runs a
 * command without an engine; `auto` runs it unisolated and says so; `off` keeps the previous behavior.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sbpl, systemFile } from './native-os-sandbox.ts';
import { resolveNativeCommand } from './native-runtime.ts';

export type CommandSandboxMode = 'off' | 'auto' | 'required';
export const COMMAND_SANDBOX_MODES: readonly CommandSandboxMode[] = ['off', 'auto', 'required'];
export type SandboxEngineName = 'bubblewrap' | 'seatbelt' | 'codex-windows';
/** What a command ran under; `none` is reported too, so the user always sees the isolation actually applied. */
export type CommandIsolation = SandboxEngineName | 'none';

/** One resolved command, before containment. */
export interface SandboxTarget {
	root: string;
	cwd: string;
	executable: string;
	args: readonly string[];
	env: NodeJS.ProcessEnv;
	/** The command's job needs the network (an approved install or external CLI): the disk stays contained, the network is not cut. */
	network?: boolean;
}
/** The process to start instead of the resolved command. */
export interface SandboxedLaunch {
	executable: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	isolation: CommandIsolation;
}
/** The runner's view: contain one command, or refuse it when containment is required and unavailable. */
export interface CommandSandbox {
	wrap(target: SandboxTarget): Promise<SandboxedLaunch>;
}
/** A containment backend for one host. */
export interface SandboxEngine {
	readonly name: SandboxEngineName;
	available(): Promise<boolean>;
	wrap(target: SandboxTarget): Promise<SandboxedLaunch>;
}

/** Home folders that hold credentials of common tools; hidden from contained commands when they exist. */
const CREDENTIAL_FOLDERS = ['.ssh', '.aws', '.azure', '.gnupg', '.docker', '.kube', '.config/gh', '.config/gcloud', '.codex', '.claude'];

async function existingCredentialFolders(home: string): Promise<string[]> {
	const found = await Promise.all(CREDENTIAL_FOLDERS.map(async name => {
		const folder = path.join(home, name);
		return (await fs.stat(folder).catch(() => undefined))?.isDirectory() ? folder : undefined;
	}));
	return found.filter((folder): folder is string => !!folder);
}

/** bubblewrap: read-only system, writable project, private /tmp, no network, credential folders replaced by empty ones. */
export function buildProjectBubblewrapArguments(target: Omit<SandboxTarget, 'env'>, hidden: readonly string[]): string[] {
	return [
		'--die-with-parent', '--new-session', '--unshare-all', ...(target.network ? ['--share-net'] : []),
		'--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
		...hidden.flatMap(folder => ['--tmpfs', folder]),
		'--bind', target.root, target.root,
		'--chdir', target.cwd,
		'--', target.executable, ...target.args
	];
}

/** Seatbelt: everything allowed except network, writes outside the project and temp, and reading credential folders. */
export function buildProjectSeatbeltProfile(root: string, temp: string, hidden: readonly string[], network = false): string {
	return [
		'(version 1)',
		'(allow default)',
		...(network ? [] : ['(deny network*)']),
		'(deny file-write*)',
		'(allow file-write* (subpath ' + sbpl(root) + ') (subpath ' + sbpl(temp) + ') (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/tty"))',
		...hidden.map(folder => '(deny file-read* (subpath ' + sbpl(folder) + '))')
	].join('\n');
}

/** Codex `sandbox` arguments: workspace writes limited to the project root; network off unless the command needs it. */
export function buildCodexSandboxArguments(target: Omit<SandboxTarget, 'env'>): string[] {
	// JSON string escapes are valid TOML basic-string escapes, so the root is quoted exactly.
	return ['sandbox', '-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.writable_roots=[' + JSON.stringify(target.root) + ']',
		...(target.network ? ['-c', 'sandbox_workspace_write.network_access=true'] : []), '--', target.executable, ...target.args];
}

function bubblewrapEngine(home: string): SandboxEngine {
	const binary = systemFile(['/usr/bin/bwrap', '/bin/bwrap']);
	return {
		name: 'bubblewrap',
		available: async () => !!await binary,
		async wrap(target) {
			const wrapper = await binary;
			if (!wrapper) { throw Error('HARNESS_COMMAND_SANDBOX_UNAVAILABLE'); }
			return { executable: wrapper, args: buildProjectBubblewrapArguments(target, await existingCredentialFolders(home)), cwd: target.cwd, env: target.env, isolation: 'bubblewrap' };
		}
	};
}

function seatbeltEngine(home: string): SandboxEngine {
	const binary = systemFile(['/usr/bin/sandbox-exec']);
	return {
		name: 'seatbelt',
		available: async () => !!await binary,
		async wrap(target) {
			const wrapper = await binary;
			if (!wrapper) { throw Error('HARNESS_COMMAND_SANDBOX_UNAVAILABLE'); }
			const profile = buildProjectSeatbeltProfile(target.root, await fs.realpath(os.tmpdir()), await existingCredentialFolders(home), target.network);
			return { executable: wrapper, args: ['-p', profile, '--', target.executable, ...target.args], cwd: target.cwd, env: target.env, isolation: 'seatbelt' };
		}
	};
}

function codexWindowsEngine(env: NodeJS.ProcessEnv): SandboxEngine {
	// The probe runs once per runner: an installed Codex CLI with the `sandbox` command.
	let probe: Promise<boolean> | undefined;
	const available = () => probe ??= (async () => {
		const codex = await resolveNativeCommand('codex', ['sandbox', '--help'], env).catch(() => undefined);
		if (!codex) { return false; }
		return promisify(execFile)(codex.executable, codex.args, { env: codex.embeddedNode ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env, timeout: 15_000, windowsHide: true }).then(() => true, () => false);
	})();
	return {
		name: 'codex-windows',
		available,
		async wrap(target) {
			if (!await available()) { throw Error('HARNESS_COMMAND_SANDBOX_UNAVAILABLE'); }
			const codex = await resolveNativeCommand('codex', buildCodexSandboxArguments(target), target.env);
			return { executable: codex.executable, args: codex.args, cwd: target.cwd, env: codex.embeddedNode ? { ...target.env, ELECTRON_RUN_AS_NODE: '1' } : target.env, isolation: 'codex-windows' };
		}
	};
}

/** The engines this host can offer, best first. */
export function hostSandboxEngines(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): SandboxEngine[] {
	if (platform === 'linux') { return [bubblewrapEngine(home)]; }
	if (platform === 'darwin') { return [seatbeltEngine(home)]; }
	if (platform === 'win32') { return [codexWindowsEngine(env)]; }
	return [];
}

/** Contain commands per `atsHarness.commandSandbox`; the first available engine wins and is chosen once. */
export function createCommandSandbox(mode: CommandSandboxMode, engines: readonly SandboxEngine[]): CommandSandbox {
	if (!COMMAND_SANDBOX_MODES.includes(mode)) { throw Error('HARNESS_COMMAND_SANDBOX_INVALID'); }
	let chosen: Promise<SandboxEngine | undefined> | undefined;
	const engine = () => chosen ??= (async () => {
		for (const candidate of engines) { if (await candidate.available()) { return candidate; } }
		return undefined;
	})();
	const unisolated = (target: SandboxTarget): SandboxedLaunch => ({ executable: target.executable, args: [...target.args], cwd: target.cwd, env: target.env, isolation: 'none' });
	return {
		async wrap(target) {
			if (mode === 'off') { return unisolated(target); }
			const selected = await engine();
			if (selected) { return selected.wrap(target); }
			if (mode === 'required') { throw Error('HARNESS_COMMAND_SANDBOX_UNAVAILABLE'); }
			return unisolated(target);
		}
	};
}
