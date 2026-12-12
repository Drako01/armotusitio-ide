/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Declarative permissions (plan r6): `allow` / `ask` / `deny` rules from the user file, the project file and a preset.
 * They only ever decide INSIDE the immovable floor of `native-command-policy.ts`. Invalid files fail closed: requests are denied
 * until the file is repaired, and the problem is reported in `warnings`. No `vscode` dependency, so the tool server process can load it too.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { safeStorage, withFileLock } from './native-durable-fs.ts';
import type { NoRememberReason, PermissionDecision, PermissionPreset, PermissionRequest, PermissionSource, PermissionVerdict } from './native-permissions-types.ts';

export interface PermissionSet {
	readonly preset: PermissionPreset;
	readonly warnings: string[];
	decide(request: PermissionRequest): PermissionVerdict;
	describe(): string[];
	/** The rule texts of both layers by decision, for the context package (R6). */
	rules(): Record<PermissionDecision, string[]>;
}
export type Translator = (text: string, ...args: string[]) => string;

const MAX_FILE_BYTES = 16 * 1024;
const MAX_RULES = 200;
const MAX_RULE_LENGTH = 300;
/** Longest subject matched; a longer one is denied outright, because a truncated match could skip a deny rule. */
const MAX_SUBJECT_LENGTH = 2048;
const FILE_KEYS = new Set(['version', 'preset', 'allow', 'ask', 'deny', 'projects']);
const SECTION_KEYS = new Set(['allow', 'ask', 'deny']);
const DECISIONS: readonly PermissionDecision[] = ['deny', 'ask', 'allow'];
const PRESETS: readonly PermissionPreset[] = ['readonly', 'dev', 'trusted'];
/**
 * Shell tools that only read or print: the policy runs them without a question (after checking their paths and output
 * flags) and the readonly preset allows them. Shared with the command policy floor.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'pwd', 'echo', 'which', 'tree', 'du', 'sort', 'uniq',
	'cut', 'file', 'stat', 'diff', 'basename', 'dirname', 'date', 'find', 'realpath', 'true']);
const READONLY_COMMANDS = new Set(['git', 'rg', 'dir', 'type', 'whoami', 'hostname', ...READ_ONLY_TOOLS]);
/**
 * Cloud, container and HTTP CLIs: they act outside the project with the user's own credentials, so each call is the user's
 * decision. Shared with the command policy floor; a family rule is never offered for them (`gh pr *` would include merge).
 */
export const EXTERNAL_CLIS: ReadonlySet<string> = new Set(['gh', 'aws', 'az', 'gcloud', 'docker', 'podman', 'kubectl', 'helm', 'terraform', 'vercel', 'netlify', 'firebase', 'flyctl', 'heroku', 'curl', 'wget']);
/** Flags that make a runtime execute the code given on the command line instead of a file. */
const INLINE = new Map<string, readonly string[]>([['node', ['-e', '--eval', '-p', '--print', '-r', '--require', '--import']], ['python', ['-c']], ['python3', ['-c']], ['py', ['-c']],
['ruby', ['-e']], ['perl', ['-e', '-E']], ['php', ['-r']], ['deno', ['eval']], ['bun', ['-e', '--eval']]]);
/** Shells and how each one takes inline code: `bash -c`, `powershell -Command`, `cmd /c`. A Map: a command named `constructor` is not a shell. */
const SHELL_INLINE = new Map<string, readonly string[]>([['bash', ['-c']], ['sh', ['-c']], ['zsh', ['-c']], ['pwsh', ['-c', '-command']], ['powershell', ['-c', '-command']], ['cmd', ['/c', '/k']]]);
const POWERSHELL_SETUP = new Set(['-noprofile', '-noninteractive', '-nologo']);

/**
 * The inline code a command runs (`node -e CODE`, `python -c CODE`, `powershell -NoProfile -Command CODE`, `cmd /c CODE`),
 * or `undefined` when it runs no inline code. Such a call is approved once, with the whole code on the card, and never
 * remembered: the next snippet is different code.
 */
export function inlineCode(command: string, args: readonly string[]): string | undefined {
	const name = commandName(command);
	const flags = INLINE.get(name);
	if (flags) {
		const index = args.findIndex(arg => flags.some(flag => flag.startsWith('--')
			? arg === flag || arg.startsWith(flag + '=')
			: flag.startsWith('-') ? /^-[^-]/.test(arg) && arg.slice(1).includes(flag.slice(1)) : arg === flag));
		if (index < 0) { return undefined; }
		const attached = args[index].includes('=') ? args[index].slice(args[index].indexOf('=') + 1) : undefined;
		return attached ?? args.slice(index + 1).join(' ');
	}
	const shell = SHELL_INLINE.get(name);
	if (!shell) { return undefined; }
	let index = 0;
	while (index < args.length && POWERSHELL_SETUP.has(args[index].toLowerCase())) { index++; }
	return shell.includes(args[index]?.toLowerCase() ?? '') ? args.slice(index + 1).join(' ') : undefined;
}
const INFO_FLAGS = new Set(['--version', '-v', '-V', '--help', '-h']);

/** `glob` is empty for a bare git rule, which applies in every project. */
interface Rule { readonly text: string; readonly kind: PermissionRequest['kind']; readonly glob: string }
const GIT_KINDS = new Set<string>(['git_commit', 'git_push', 'git_branch_create', 'git_pr_upsert', 'git_fetch']);
/**
 * Git tools whose "always" answer is remembered, per project. A PR is included: the user who opts in for a project accepts
 * that the agent opens and updates its PRs there without a card; the tool still refuses secrets, other bases and closed PRs.
 */
const REMEMBERED_GIT_KINDS = new Set<string>(['git_commit', 'git_push', 'git_branch_create', 'git_fetch', 'git_pr_upsert']);
type Layer = Record<PermissionDecision, Rule[]>;

const defaultTranslator: Translator = (text, ...args) => text.replace(/\{(\d+)\}/g, (_, index) => args[Number(index)] ?? '');
const emptyLayer = (): Layer => ({ allow: [], ask: [], deny: [] });

/** Lowercase executable name without Windows launcher extensions; shared with the command policy floor. */
export function commandName(command: string): string {
	return command.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

/** `*` matches any run of characters (including `/`); everything else is literal. Iterative with a single backtrack point: O(n*m), no RegExp. */
export function globMatches(glob: string, subject: string): boolean {
	let g = 0, s = 0, star = -1, resume = 0;
	while (s < subject.length) {
		if (g < glob.length && glob[g] === '*') { star = g++; resume = s; } else if (g < glob.length && glob[g] === subject[s]) { g++; s++; } else if (star >= 0) { g = star + 1; s = ++resume; } else { return false; }
	}
	while (g < glob.length && glob[g] === '*') { g++; }
	return g === glob.length;
}

/** Parses one rule of the shared grammar; `undefined` when it is not valid. */
function parseRule(text: unknown): Rule | undefined {
	if (typeof text !== 'string' || !text || text.length > MAX_RULE_LENGTH || /[\u0000-\u001f\u007f]/.test(text)) { return undefined; }
	if (GIT_KINDS.has(text)) { return { text, kind: text as PermissionRequest['kind'], glob: '' }; }
	const match = /^(run|edit|mcp|web|git_commit|git_push|git_branch_create|git_pr_upsert|git_fetch):(.+)$/.exec(text);
	if (!match) { return undefined; }
	return { text, kind: match[1] as PermissionRequest['kind'], glob: GIT_KINDS.has(match[1]) ? projectKey(match[2]) : match[2] };
}

/** The project glob a scoped git rule (`git_push:c:/work/app`) is limited to; `undefined` for every other rule. */
export function gitRuleScope(text: string): string | undefined {
	const rule = parseRule(text);
	return rule && GIT_KINDS.has(rule.kind) && rule.glob ? rule.glob : undefined;
}

/** How a project root is written in a scoped git rule: `/` separators, no trailing slash, lowercase on Windows (case-insensitive paths). */
export function projectKey(root: string, platform: NodeJS.Platform = process.platform): string {
	const key = root.replace(/\\/g, '/').replace(/\/+$/, '');
	return platform === 'win32' ? key.toLowerCase() : key;
}

const normalizePath = (value: string): string => value.replace(/\\/g, '/').replace(/^(\.\/)+/, '');

/** The string rules match against, per request kind. */
function subjectOf(request: PermissionRequest, root: string): { kind: PermissionRequest['kind']; subject: string } {
	switch (request.kind) {
		case 'run': return { kind: 'run', subject: [commandName(request.command), ...request.args].join(' ') };
		case 'edit': return { kind: 'edit', subject: normalizePath(request.path) };
		case 'mcp': return { kind: 'mcp', subject: request.server + '/' + request.tool };
		case 'web': return { kind: 'web', subject: request.host };
		default: return { kind: request.kind, subject: projectKey(root) };
	}
}

/**
 * Parses one file. `projectKeyFor` (user file only) also takes the rules of `projects[projectKeyFor]`; every project section
 * is validated, so a broken one fails the whole file closed, like any other invalid rule.
 */
function parseFile(raw: string, allowAllow: boolean, label: string, t: Translator, warnings: string[], projectKeyFor?: string): Layer | undefined {
	const invalid = (why: string): undefined => { warnings.push(t('El archivo de permisos {0} se ignor\u00f3: {1}.', label, why)); return undefined; };
	let data: unknown;
	try { data = JSON.parse(raw); } catch { return invalid(t('no es JSON v\u00e1lido')); }
	if (!data || typeof data !== 'object' || Array.isArray(data)) { return invalid(t('debe ser un objeto')); }
	const record = data as Record<string, unknown>;
	if (record.version !== 1) { return invalid(t('versi\u00f3n no soportada')); }
	const unknown = Object.keys(record).find(key => !FILE_KEYS.has(key));
	if (unknown) { return invalid(t('clave desconocida "{0}"', unknown)); }
	if (record.preset !== undefined && !PRESETS.includes(record.preset as PermissionPreset)) { return invalid(t('preset desconocido')); }
	const layer = emptyLayer();
	/** Adds one section's lists to `into`; the reason it is invalid otherwise. */
	const readSection = (section: Record<string, unknown>, into: Layer | undefined): string | undefined => {
		let total = 0;
		for (const decision of DECISIONS) {
			const list = section[decision];
			if (list === undefined) { continue; }
			if (!Array.isArray(list)) { return t('"{0}" debe ser una lista', decision); }
			total += list.length;
			if (total > MAX_RULES) { return t('m\u00e1s de {0} reglas', String(MAX_RULES)); }
			for (const entry of list) {
				const rule = parseRule(entry);
				if (!rule) { return t('regla inv\u00e1lida'); }
				into?.[decision].push(rule);
			}
		}
		return undefined;
	};
	const topProblem = readSection(record, layer);
	if (topProblem) { return invalid(topProblem); }
	if (record.projects !== undefined) {
		// A cloned repository must not carry per-project grants either: only the user's own file has this section.
		if (!allowAllow) { return invalid(t('clave desconocida "{0}"', 'projects')); }
		if (!record.projects || typeof record.projects !== 'object' || Array.isArray(record.projects)) { return invalid(t('"{0}" debe ser un objeto', 'projects')); }
		for (const [key, section] of Object.entries(record.projects as Record<string, unknown>)) {
			if (!section || typeof section !== 'object' || Array.isArray(section) || Object.keys(section).some(name => !SECTION_KEYS.has(name))) { return invalid(t('secci\u00f3n de proyecto inv\u00e1lida')); }
			const problem = readSection(section as Record<string, unknown>, key === projectKeyFor ? layer : undefined);
			if (problem) { return invalid(problem); }
		}
	}
	if (!allowAllow && layer.allow.length) {
		warnings.push(t('El archivo de permisos {0} intenta permitir comandos; un proyecto solo puede pedir confirmaci\u00f3n o denegar. Se ignoraron esas reglas.', label));
		layer.allow = [];
	}
	return layer;
}

/** Reads one permissions file without following symlinks and within the size bound; missing file means no rules. */
async function readLayer(file: string, allowAllow: boolean, label: string, t: Translator, warnings: string[], projectKeyFor?: string): Promise<{ layer?: Layer; preset?: PermissionPreset; invalid?: boolean }> {
	let handle: fs.FileHandle | undefined;
	try {
		for (const target of [path.dirname(file), file]) {
			const stat = await fs.lstat(target);
			if (stat.isSymbolicLink()) { warnings.push(t('El archivo de permisos {0} se ignor\u00f3: es un enlace simb\u00f3lico.', label)); return { invalid: true }; }
		}
		const stat = await fs.lstat(file);
		if (!stat.isFile() || stat.size > MAX_FILE_BYTES) { warnings.push(t('El archivo de permisos {0} se ignor\u00f3: no es un archivo regular o supera los 16 KiB.', label)); return { invalid: true }; }
		handle = await fs.open(file, 'r');
		const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead > MAX_FILE_BYTES) { warnings.push(t('El archivo de permisos {0} se ignor\u00f3: supera los 16 KiB.', label)); return { invalid: true }; }
		const raw = buffer.subarray(0, bytesRead).toString('utf8');
		const layer = parseFile(raw, allowAllow, label, t, warnings, projectKeyFor);
		const preset = layer ? (JSON.parse(raw) as { preset?: PermissionPreset }).preset : undefined;
		return { layer, preset, invalid: !layer };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return {}; }
		warnings.push(t('El archivo de permisos {0} no se pudo leer.', label));
		return { invalid: true };
	} finally { await handle?.close(); }
}

/** What a preset says when no rule matched. Dependency changes are resolved by the policy from `preset` (see `dependencyDecision`; always `ask` unless readonly). */
function presetDecision(preset: PermissionPreset, request: PermissionRequest): PermissionDecision {
	switch (request.kind) {
		case 'edit': return preset === 'readonly' ? 'deny' : 'allow';
		// An external server runs code the IDE cannot inspect: no preset allows it without a rule.
		case 'mcp':
		case 'web': return preset === 'readonly' ? 'deny' : 'ask';
		case 'git_commit': return preset === 'readonly' ? 'deny' : preset === 'trusted' ? 'allow' : 'ask';
		case 'git_fetch': return preset === 'readonly' ? 'deny' : 'allow';
		case 'git_push':
		case 'git_branch_create':
		case 'git_pr_upsert': return preset === 'readonly' ? 'deny' : 'ask';
		case 'run': {
			if (preset !== 'readonly') { return 'allow'; }
			const name = commandName(request.command);
			return READONLY_COMMANDS.has(name) || (request.args.length > 0 && request.args.every(arg => INFO_FLAGS.has(arg))) ? 'allow' : 'deny';
		}
	}
}

/** Decision for a package install/update that the floor classified as `dependency-change` and no explicit rule covered. */
export function dependencyDecision(preset: PermissionPreset): PermissionDecision {
	return preset === 'readonly' ? 'deny' : 'ask';
}

function createPermissionSet(root: string, preset: PermissionPreset, project: Layer, user: Layer, warnings: string[], invalid = false): PermissionSet {
	const layers: Array<{ source: PermissionSource; layer: Layer }> = [{ source: 'project', layer: project }, { source: 'user', layer: user }];
	const find = (decision: PermissionDecision, kind: PermissionRequest['kind'], subject: string) => {
		for (const { source, layer } of layers) {
			// A bare git rule (empty glob) covers every project; a scoped one only the projects its glob matches.
			// The most specific (longest) matching rule is reported: the decision is the same, but callers such as the
			// external CLI check can tell an exact `run:aws ...` rule from a blanket `run:*`.
			const rule = layer[decision].filter(candidate => candidate.kind === kind && ((GIT_KINDS.has(kind) && !candidate.glob) || globMatches(candidate.glob, subject)))
				.reduce<Rule | undefined>((best, candidate) => !best || candidate.text.length > best.text.length ? candidate : best, undefined);
			if (rule) { return { source, rule: rule.text }; }
		}
		return undefined;
	};
	const texts = (decision: PermissionDecision): string[] => [...project[decision], ...user[decision]].map(rule => rule.text);
	return {
		preset,
		warnings,
		decide(request) {
			if (invalid) { return { decision: 'deny', source: 'default' }; }
			const { kind, subject } = subjectOf(request, root);
			if (subject.length > MAX_SUBJECT_LENGTH) { return { decision: 'deny', source: 'default' }; }
			// A deny anywhere wins first, so a weaker layer can never turn a stronger deny into an ask.
			for (const decision of DECISIONS) {
				const hit = find(decision, kind, subject);
				if (hit) { return { decision, ...hit }; }
			}
			return { decision: presetDecision(preset, request), source: 'preset' };
		},
		describe() {
			return ['preset ' + preset, ...DECISIONS.filter(decision => texts(decision).length).map(decision => decision + ': ' + texts(decision).join(', '))];
		},
		rules: () => ({ deny: texts('deny'), ask: texts('ask'), allow: texts('allow') })
	};
}

export async function loadPermissions(root: string, home: string = os.homedir(), t: Translator = defaultTranslator, options: { preset?: PermissionPreset } = {}): Promise<PermissionSet> {
	const warnings: string[] = [];
	const user = await readLayer(path.join(home, '.armotusitio', 'permissions.json'), true, '~/.armotusitio/permissions.json', t, warnings, projectKey(root));
	const project = await readLayer(path.join(root, '.armotusitio', 'permissions.json'), false, '.armotusitio/permissions.json', t, warnings);
	if (user.invalid || project.invalid) { warnings.push(t('Se denegaron las acciones hasta que se repare el archivo de permisos.')); }
	return createPermissionSet(root, options.preset ?? user.preset ?? 'dev', project.layer ?? emptyLayer(), user.layer ?? emptyLayer(), warnings, user.invalid || project.invalid);
}

/** The user file as a JSON object (`{ version: 1 }` when missing); anything unsafe or unparsable throws `PERMISSIONS_FILE_UNSAFE`. */
async function readUserFile(file: string): Promise<Record<string, unknown>> {
	try {
		for (const target of [path.dirname(file), file]) {
			if ((await fs.lstat(target)).isSymbolicLink()) { throw Error('PERMISSIONS_FILE_UNSAFE'); }
		}
		const stat = await fs.lstat(file);
		if (!stat.isFile() || stat.size > MAX_FILE_BYTES) { throw Error('PERMISSIONS_FILE_UNSAFE'); }
		const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { throw Error('PERMISSIONS_FILE_UNSAFE'); }
		if (!parseFile(JSON.stringify(parsed), true, file, defaultTranslator, [])) { throw Error('PERMISSIONS_FILE_UNSAFE'); }
		return parsed as Record<string, unknown>;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return { version: 1 }; }
		throw error instanceof SyntaxError ? Error('PERMISSIONS_FILE_UNSAFE') : error;
	}
}

/** Appends a rule to the USER file (never the project one): atomic replace, no duplicates, the rest of the JSON preserved. */
export async function addUserRule(rule: string, decision: PermissionDecision, home: string = os.homedir(), projectRoot?: string): Promise<void> {
	if (!parseRule(rule) || !DECISIONS.includes(decision)) { throw Error('PERMISSIONS_INVALID_RULE'); }
	const directory = path.join(home, '.armotusitio');
	const file = path.join(directory, 'permissions.json');
	await safeStorage(directory);
	await withFileLock(file + '.lock', async () => {
		const data = await readUserFile(file);
		// With a project, the rule goes to that project's section of the user file and applies nowhere else.
		let section: Record<string, unknown> = data;
		if (projectRoot) {
			const projects = data.projects ?? {};
			if (!projects || typeof projects !== 'object' || Array.isArray(projects)) { throw Error('PERMISSIONS_FILE_UNSAFE'); }
			const key = projectKey(projectRoot);
			const existing = (projects as Record<string, unknown>)[key] ?? {};
			if (!existing || typeof existing !== 'object' || Array.isArray(existing)) { throw Error('PERMISSIONS_FILE_UNSAFE'); }
			section = existing as Record<string, unknown>;
			data.projects = { ...(projects as Record<string, unknown>), [key]: section };
		}
		const current = section[decision];
		if (current !== undefined && !Array.isArray(current)) { throw Error('PERMISSIONS_FILE_UNSAFE'); }
		const list = (current as unknown[] | undefined) ?? [];
		if (list.includes(rule)) { return; }
		const total = DECISIONS.reduce((sum, key) => sum + (Array.isArray(section[key]) ? (section[key] as unknown[]).length : 0), 0);
		if (total + 1 > MAX_RULES) { throw Error('PERMISSIONS_TOO_MANY_RULES'); }
		section[decision] = [...list, rule];
		await writeUserFile(directory, file, { ...data, version: 1 });
	});
}

/** Atomic replace of the user file: a crash leaves either the old or the new content, never a partial one. */
async function writeUserFile(directory: string, file: string, data: Record<string, unknown>): Promise<void> {
	await fs.mkdir(directory, { recursive: true });
	const temporary = file + '.' + process.pid + '.' + Date.now() + '.tmp';
	try {
		const raw = JSON.stringify(data, null, 2) + '\n';
		if (Buffer.byteLength(raw) > MAX_FILE_BYTES) { throw Error('PERMISSIONS_FILE_UNSAFE'); }
		await fs.writeFile(temporary, raw, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
		await fs.rename(temporary, file);
	} catch (error) {
		await fs.rm(temporary, { force: true });
		throw error;
	}
}

/** One rule of the USER file with where it applies: every project (`project` undefined) or the project with that key. */
export interface UserRule { rule: string; decision: PermissionDecision; project?: string }

/** Every rule of the USER file, global ones first, for listing and revoking; a missing file has none. */
export async function listUserRules(home: string = os.homedir()): Promise<UserRule[]> {
	const data = await readUserFile(path.join(home, '.armotusitio', 'permissions.json'));
	const fromSection = (section: unknown, project?: string): UserRule[] => !section || typeof section !== 'object' ? [] : DECISIONS.flatMap(decision => {
		const list = (section as Record<string, unknown>)[decision];
		return Array.isArray(list) ? list.filter((rule): rule is string => typeof rule === 'string').map(rule => ({ rule, decision, ...(project ? { project } : {}) })) : [];
	});
	const projects = data.projects && typeof data.projects === 'object' ? Object.entries(data.projects as Record<string, unknown>) : [];
	return [...fromSection(data), ...projects.flatMap(([key, section]) => fromSection(section, key))];
}

/**
 * Removes a rule from the USER file: from the global lists and, with `project` (a `projectKey`), from that project's section.
 * `false` when it was in neither. The rest of the JSON is preserved.
 */
export async function removeUserRule(rule: string, home: string = os.homedir(), project?: string): Promise<boolean> {
	const directory = path.join(home, '.armotusitio');
	const file = path.join(directory, 'permissions.json');
	await safeStorage(directory);
	return withFileLock(file + '.lock', async () => {
		const data = await readUserFile(file);
		const projects = data.projects as Record<string, Record<string, unknown>> | undefined;
		const sections = [data, ...(project && projects?.[project] ? [projects[project]] : [])];
		let removed = false;
		for (const section of sections) {
			for (const decision of DECISIONS) {
				const current = section[decision];
				if (current === undefined) { continue; }
				if (!Array.isArray(current)) { throw Error('PERMISSIONS_FILE_UNSAFE'); }
				if (current.includes(rule)) { section[decision] = current.filter(entry => entry !== rule); removed = true; }
			}
		}
		if (removed) { await writeUserFile(directory, file, data); }
		return removed;
	});
}

/** Install subcommands that only restore what the project's lockfile already pins when no package is named. */
const LOCKFILE_INSTALLS = new Map<string, readonly string[]>([['npm', ['ci', 'install', 'i']], ['pnpm', ['install', 'i']], ['yarn', ['install']],
['bun', ['install', 'i']], ['composer', ['install']], ['uv', ['sync']], ['poetry', ['install']]]);

/**
 * `pnpm install`, `npm ci`, `composer install`...: options only, no package. It installs nothing the project did not
 * already choose, so the user may remember it per project; naming a package (`pnpm add zod`) is still asked each time.
 */
function lockfileInstall(name: string, args: readonly string[]): boolean {
	return !!LOCKFILE_INSTALLS.get(name)?.includes(args[0]?.toLowerCase() ?? '') && args.slice(1).every(arg => arg.startsWith('-'));
}

/** Package managers and launchers that can install dependencies or run another executable: their approvals are per action. */
function installsOrLaunches(request: Extract<PermissionRequest, { kind: 'run' }>): boolean {
	const name = commandName(request.command);
	const sub = request.args[0]?.toLowerCase() ?? '';
	if (lockfileInstall(name, request.args)) { return false; }
	if (['npm', 'pnpm', 'yarn', 'bun', 'npx', 'pnpx', 'bunx', 'pip', 'pip3', 'pipx', 'uv', 'poetry', 'conda', 'composer', 'gem', 'bundle'].includes(name) &&
		!(['npm', 'pnpm', 'yarn', 'bun'].includes(name) && ['test', 'run', 'lint', 'typecheck'].includes(sub))) { return true; }
	if (['python', 'python3', 'py'].includes(name) && sub === '-m' && ['pip', 'twine', 'ensurepip', 'http.server', 'venv'].includes(request.args[1])) { return true; }
	return (name === 'go' && ['get', 'install'].includes(sub)) || (name === 'cargo' && ['install', 'add', 'remove', 'update'].includes(sub)) ||
		(name === 'dotnet' && ['add', 'remove', 'tool', 'nuget'].includes(sub));
}

/** Why an action cannot be remembered (shown on its card); `undefined` when `suggestRule` has a rule for it. */
export function whyNotRemembered(request: PermissionRequest, root?: string): NoRememberReason | undefined {
	if (suggestRule(request, root)) { return undefined; }
	if (request.kind === 'run' && inlineCode(request.command, request.args) !== undefined) { return 'inline'; }
	if (request.kind === 'edit') { return 'irreversible'; }
	if (request.kind === 'git_pr_upsert') { return 'publication'; }
	return request.kind === 'run' && installsOrLaunches(request) ? 'dependency' : 'inexact';
}

/**
 * Exact rule for a repeatable action; an empty value means "always" must not be offered. Commit, push and branch creation
 * are remembered only for the project they were approved in (`root`); without a root they are never remembered.
 */
export function suggestRule(request: PermissionRequest, root?: string): string {
	if (REMEMBERED_GIT_KINDS.has(request.kind)) {
		const key = root ? projectKey(root) : '';
		const rule = request.kind + ':' + key;
		// The glob grammar has no escaping: a root containing `*` or control characters cannot be written as an exact rule.
		return key && !/[*\u0000-\u001f\u007f]/.test(key) && rule.length <= MAX_RULE_LENGTH ? rule : '';
	}
	if (request.kind === 'mcp') {
		const rule = 'mcp:' + request.server + '/' + request.tool;
		return /^[A-Za-z0-9_.-]+$/.test(request.server) && /^[A-Za-z0-9_.-]+$/.test(request.tool) && rule.length <= MAX_RULE_LENGTH ? rule : '';
	}
	if (request.kind === 'web') { return /^[a-z0-9][a-z0-9.-]*$/.test(request.host) ? 'web:' + request.host : ''; }
	if (request.kind !== 'run' || request.args.length === 0) { return ''; }
	if (installsOrLaunches(request) || inlineCode(request.command, request.args) !== undefined) { return ''; }
	// No escaping syntax exists in the glob grammar. Refuse metacharacters, empty arguments and argument-boundary ambiguity.
	const parts = [commandName(request.command), ...request.args];
	if (parts.some(part => !part || /[\s*?\u0000-\u001f\u007f]/.test(part))) { return ''; }
	const rule = 'run:' + parts.join(' ');
	return rule.length <= MAX_RULE_LENGTH ? rule : '';
}

/** Subcommands whose next word picks what runs (`pnpm run lint`, `python -m pytest`): the family keeps that word. */
const FAMILY_SELECTORS = new Set(['run', 'run-script', 'exec', '-m', 'x', 'tool']);

/**
 * The family of an exact command rule: the executable and its subcommand with any arguments (`run:cargo test *`,
 * `run:pnpm run lint *`, `run:python -m pytest *`), so the user does not approve every variant by hand. Empty when the
 * exact rule is not offered either, or for external CLIs, whose subcommand families mix reads with changes.
 */
export function familyRule(request: PermissionRequest, root?: string): string {
	if (request.kind !== 'run' || !suggestRule(request, root) || EXTERNAL_CLIS.has(commandName(request.command))) { return ''; }
	const width = FAMILY_SELECTORS.has(request.args[0].toLowerCase()) ? 2 : 1;
	const prefix = request.args.slice(0, width);
	// The family is a real generalization only when the subcommand is a word, not a value or a path outside the project.
	if (prefix.length < width || prefix.some(word => !/^-{0,2}[A-Za-z0-9][\w.:/@-]*$/.test(word) || word.split(/[\\/]/).includes('..'))) { return ''; }
	const rule = 'run:' + [commandName(request.command), ...prefix].join(' ') + ' *';
	return rule.length <= MAX_RULE_LENGTH ? rule : '';
}

/** Inspection commands whose exact rule may be remembered for every project: none runs project code, reads secrets or changes anything. */
const GLOBAL_SAFE_SUBCOMMANDS = new Map<string, readonly string[]>([['docker', ['ps', 'images', 'version', 'info']], ['terraform', ['version']], ['kubectl', ['version']]]);

/** Whether the "every project" answer may be offered: only exact rules of those commands, never git, edits or anything that runs project code. */
export function globalRuleAllowed(request: PermissionRequest, root?: string): boolean {
	return request.kind === 'run' && !!suggestRule(request, root) && request.args.length === 1 && GLOBAL_SAFE_SUBCOMMANDS.get(commandName(request.command))?.includes(request.args[0]) === true;
}

/** Validates the raw `atsHarness.permissionsPreset` setting; `undefined` lets the permission files decide. */
export function configuredPreset(value: unknown): PermissionPreset | undefined {
	return PRESETS.find(preset => preset === value);
}
