/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Executable surfaces (audit P02/P05): the files that decide what an allowed command actually runs. `pnpm test` is allowed by
 * name, but its meaning lives in `package.json#scripts`; `pnpm install` runs whatever the lockfile resolves. An agent that can
 * edit files could otherwise turn an allowed name into arbitrary code. The IDE keeps the digests the user last accepted in
 * its own storage (outside the project) and asks again, naming the files, when a command would run a changed definition.
 *
 * Project sources and tests are deliberately not pinned: editing and testing them is the agent's normal work. Only the
 * operating system sandbox (P01) contains what that code does.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { commandName, READ_ONLY_TOOLS } from './native-permissions.ts';
import { writeDurable } from './native-durable-fs.ts';

/** `run`: what defines a build, test or task command; `install`: what an install resolves and executes. */
export type SurfaceKind = 'run' | 'install';
type Surfaces = Record<string, string>;
export interface SurfaceCheck {
	/** Project-relative files (with the part that matters, e.g. `package.json (scripts)`) changed since the user accepted them. */
	changes: string[];
	/** Record the current content as accepted, after the user approved the command that runs it. */
	accept(): Promise<void>;
}
export interface ExecSurfaceGuard {
	/** `undefined` when the command runs no project definition or nothing changed. */
	check(command: string, args: readonly string[]): Promise<SurfaceCheck | undefined>;
	checkBatch(commands: readonly { executable: string; args: readonly string[] }[]): Promise<Array<SurfaceCheck | undefined>>;
}

/** Files whose whole content defines what a task runs (task runners, build scripts, test bootstraps, package manager hooks). */
const RUN_FILES = ['Makefile', 'makefile', 'GNUmakefile', 'justfile', 'Justfile', 'Taskfile.yml', 'Taskfile.yaml', 'conftest.py', 'noxfile.py', 'tox.ini',
	'pyproject.toml', 'setup.py', 'build.rs', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'pom.xml', 'gradlew', 'gradlew.bat',
	'mvnw', 'mvnw.cmd', 'Rakefile', 'Directory.Build.props', 'Directory.Build.targets', '.npmrc', '.yarnrc.yml', '.pnpmfile.cjs',
	'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml', 'deno.json', 'deno.jsonc', 'bunfig.toml'];
/** Wrapper launchers and the files that choose what they download and run (the Gradle or Maven distribution). */
const WRAPPER_FILES = ['gradle/wrapper/gradle-wrapper.properties', 'gradle/wrapper/gradle-wrapper.jar', '.mvn/wrapper/maven-wrapper.properties', '.mvn/wrapper/maven-wrapper.jar'];
/** Tool configurations that are themselves code, loaded by an allowed command (`vitest`, `eslint`, `pnpm build`...). */
const RUN_CONFIG = /^(?:vitest|vite|jest|playwright|eslint|prettier|babel|webpack|rollup|svelte|astro|next|nuxt|tailwind|postcss|stylelint|commitlint|lint-staged)\.config\.[cm]?[jt]s$|^\.(?:eslintrc|prettierrc|babelrc|stylelintrc|lintstagedrc)\.[cm]?js$/i;
/** Files an install resolves or executes. */
const INSTALL_FILES = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'pnpm-workspace.yaml', '.npmrc', '.yarnrc.yml',
	'.pnpmfile.cjs', 'composer.lock', 'Gemfile', 'Gemfile.lock', 'requirements.txt', 'requirements-dev.txt', 'poetry.lock', 'uv.lock', 'Pipfile', 'Pipfile.lock', 'Cargo.lock', 'pubspec.yaml', 'pubspec.lock', 'deno.lock'];
/** JSON manifests: each kind pins only its own sections, so a version bump does not ask before `pnpm test`. */
const MANIFEST_SECTIONS: Record<string, Record<SurfaceKind, readonly string[]>> = {
	'package.json': {
		run: ['scripts'],
		install: ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'overrides', 'resolutions', 'pnpm', 'workspaces', 'packageManager']
	},
	'composer.json': { run: ['scripts'], install: ['require', 'require-dev', 'repositories', 'scripts'] }
};
const MAX_FOLDERS = 64;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** Which surfaces a command depends on; `undefined` for read-only tools, git, gh and version or help probes. */
export function surfaceKind(command: string, args: readonly string[]): SurfaceKind | undefined {
	const name = commandName(command);
	if (READ_ONLY_TOOLS.has(name) || name === 'git' || name === 'rg' || name === 'gh') { return undefined; }
	if (args.length === 1 && /^--?(?:v|version|h|help)$/i.test(args[0])) { return undefined; }
	const words = args.filter(arg => !arg.startsWith('-'));
	const sub = words[0];
	if (PACKAGE_MANAGERS.has(name) && ((name === 'yarn' && !words.length) || ['install', 'i', 'ci', 'add', 'update', 'up', 'upgrade'].includes(sub))) { return 'install'; }
	if ((name === 'uv' && sub === 'sync') || (name === 'poetry' && sub === 'install') || (name === 'bundle' && (!sub || sub === 'install')) ||
		(name === 'composer' && ['install', 'update'].includes(sub)) || (['pip', 'pip3'].includes(name) && sub === 'install') ||
		(['python', 'python3', 'py'].includes(name) && args[0] === '-m' && args[1] === 'pip' && args[2] === 'install')) { return 'install'; }
	return 'run';
}

function digest(bytes: Buffer | string): string { return createHash('sha256').update(bytes).digest('hex'); }

/** Digest of a file, or of the part of a JSON manifest that matters for `kind`; `undefined` when absent. */
async function surfaceDigest(file: string, kind: SurfaceKind, sections?: readonly string[]): Promise<string | undefined> {
	let stat;
	try { stat = await fs.lstat(file); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
		throw error;
	}
	if (stat.isSymbolicLink()) { return 'link:' + digest(await fs.readlink(file)); }
	if (!stat.isFile()) { return undefined; }
	if (stat.size > MAX_FILE_BYTES) { return 'size:' + stat.size + ':' + stat.mtimeMs; }
	const bytes = await fs.readFile(file);
	if (!sections) { return digest(bytes); }
	try {
		const manifest = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
		return digest(kind + JSON.stringify(sections.map(section => [section, manifest[section] ?? null])));
	} catch {
		// A manifest that does not parse cannot be judged by section: any change of it counts.
		return digest(bytes);
	}
}

/** Project-relative folders to inspect: the root plus each subproject, bounded and never outside the project. */
function surfaceFolders(folders: readonly string[]): string[] {
	const normalized = ['.', ...folders].map(folder => folder.replace(/\\/g, '/').replace(/\/+$/, '') || '.')
		.filter(folder => !/^(?:[a-zA-Z]:|\/)/.test(folder) && !folder.split('/').includes('..'));
	return [...new Set(normalized)].slice(0, MAX_FOLDERS);
}

/** Current digests of every surface, keyed `<kind>:<relative path>`. */
export async function captureExecSurfaces(root: string, folders: readonly string[]): Promise<Surfaces> {
	const surfaces: Surfaces = {};
	for (const folder of surfaceFolders(folders)) {
		const directory = path.join(root, folder);
		const names = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT' || error.code === 'ENOTDIR') { return [] as string[]; }
			throw error;
		});
		const relative = (name: string): string => folder === '.' ? name : folder + '/' + name;
		const add = async (kind: SurfaceKind, name: string, sections?: readonly string[]): Promise<void> => {
			const value = await surfaceDigest(path.join(directory, name), kind, sections);
			if (value) { surfaces[kind + ':' + relative(name)] = value; }
		};
		// Names come from the listing, matched without case: Windows and macOS resolve `makefile` and `Makefile` to one file.
		const listed = (wanted: readonly string[]): string[] => names.filter(name => wanted.some(item => item.toLowerCase() === name.toLowerCase()));
		for (const name of [...listed(RUN_FILES), ...names.filter(name => RUN_CONFIG.test(name))]) { await add('run', name); }
		for (const name of WRAPPER_FILES) { await add('run', name); }
		for (const name of listed(INSTALL_FILES)) { await add('install', name); }
		for (const [manifestName, sections] of Object.entries(MANIFEST_SECTIONS)) {
			for (const name of listed([manifestName])) {
				await add('run', name, sections.run);
				await add('install', name, sections.install);
			}
		}
	}
	return surfaces;
}

interface Baseline { schemaVersion: 1; surfaces: Surfaces }

async function readBaseline(file: string): Promise<Surfaces | undefined> {
	let raw: string;
	try { raw = await fs.readFile(file, 'utf8'); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
		throw error;
	}
	const value = JSON.parse(raw) as Baseline;
	if (value?.schemaVersion !== 1 || !value.surfaces || typeof value.surfaces !== 'object' ||
		!Object.entries(value.surfaces).every(([key, digest]) => /^(?:run|install):/.test(key) && typeof digest === 'string')) {
		throw Error('HARNESS_EXEC_SURFACES_INVALID');
	}
	return value.surfaces;
}

async function writeBaseline(file: string, surfaces: Surfaces): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	await writeDurable(file, { schemaVersion: 1, surfaces } satisfies Baseline, false, 4 * 1024 * 1024);
}

/** How a changed key reads on the user's card. */
function describe(key: string): string {
	const [kind, ...rest] = key.split(':');
	const file = rest.join(':');
	const name = file.split('/').pop()!.toLowerCase();
	const sections = MANIFEST_SECTIONS[name];
	return sections ? file + ' (' + (kind === 'run' ? sections.run.join(', ') : 'dependencies') + ')' : file;
}

/**
 * Record the current surfaces as accepted when nothing is recorded yet. Called before an agent starts, so the first
 * baseline is the state the user had, never one an agent produced.
 */
export async function ensureExecSurfaceBaseline(root: string, folders: readonly string[], file: string): Promise<void> {
	if (await readBaseline(file) === undefined) { await writeBaseline(file, await captureExecSurfaces(root, folders)); }
}

/** The guard every command path shares: runner tools, Claude's native Bash, Codex approvals and verification gates. */
export function createExecSurfaceGuard(root: string, folders: readonly string[], file: string): ExecSurfaceGuard {
	return {
		async check(command, args) { return (await this.checkBatch([{ executable: command, args }]))[0]; },
		async checkBatch(commands) {
			const kinds = commands.map(({ executable, args }) => surfaceKind(executable, args));
			if (!kinds.some(Boolean)) { return kinds.map(() => undefined); }
			const [current, accepted] = await Promise.all([captureExecSurfaces(root, folders), readBaseline(file)]);
			if (!accepted) { await writeBaseline(file, current); return kinds.map(() => undefined); }
			const keys = new Set([...Object.keys(current), ...Object.keys(accepted)]);
			const checks = new Map<SurfaceKind | undefined, SurfaceCheck>();
			for (const kind of new Set(kinds)) {
				if (!kind) { continue; }
				const changed = [...keys].filter(key => key.startsWith(kind + ':') && current[key] !== accepted[key]).sort();
				if (!changed.length) { continue; }
				checks.set(kind, {
					changes: changed.map(describe),
					async accept() {
						const latest = { ...(await readBaseline(file) ?? {}) };
						for (const key of changed) {
							if (current[key] === undefined) { delete latest[key]; } else { latest[key] = current[key]; }
						}
						await writeBaseline(file, latest);
					}
				});
			}
			return kinds.map(kind => checks.get(kind));
		}
	};
}

/** Most changed surfaces a card names; the rest are summarized (an approval card carries few detail lines). */
export const MAX_SURFACES = 6;

/** The names a card carries: at most `MAX_SURFACES`, the last one summarizing the rest. */
export function cardSurfaces(changes: readonly string[]): string[] {
	return changes.length <= MAX_SURFACES ? [...changes] : [...changes.slice(0, MAX_SURFACES - 1), '+' + (changes.length - MAX_SURFACES + 1) + ' more'];
}

/** The lines a card shows for changed surfaces. */
export function surfaceDetail(changes: readonly string[]): string[] {
	return ['changed since you last approved what this command runs:', ...cardSurfaces(changes).map(change => '  ' + change)];
}
