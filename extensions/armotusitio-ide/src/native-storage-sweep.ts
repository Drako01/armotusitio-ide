/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Lola's collector (master plan 3.6). It extends `collectHarnessStorage` (runs and cache) to everything else the Harness
 * creates: goal journals, engine tasks, chat checkpoints, agent worktrees, `harness/` branches, marked temporary folders
 * and permission backups. Fixed rules only:
 *   1. It removes only what carries the Harness ownership mark (`.ats-owner`) or lives in the Harness's own folders.
 *   2. Never anything active or with activity in the last day.
 *   3. Never loses work: a worktree or branch with work found nowhere else is saved as a patch first, or kept.
 *   4. Never follows links.  5. One window at a time (lock).  6. Every removal leaves a line in `gc.jsonl`.
 * `dryRun` returns the same report without removing anything, so "Lola: Limpiar" shows exactly what it will do.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { collectHarnessStorage, size } from './native-storage-gc.ts';
import { tryFileLock } from './native-durable-fs.ts';

const DAY = 24 * 3600 * 1000;
const OWNER_FILE = '.ats-owner';

export interface SweepPolicy {
	minIdleMs: number;
	goalMaxAgeMs: number; goalKeepNewest: number;
	taskMaxAgeMs: number;
	checkpointMaxAgeMs: number;
	worktreeIdleMs: number;
	tempIdleMs: number;
	permissionBackupsKept: number;
}
export const DEFAULT_SWEEP_POLICY: SweepPolicy = {
	minIdleMs: DAY, goalMaxAgeMs: 30 * DAY, goalKeepNewest: 50, taskMaxAgeMs: 30 * DAY, checkpointMaxAgeMs: 14 * DAY,
	worktreeIdleMs: 7 * DAY, tempIdleMs: 2 * DAY, permissionBackupsKept: 3
};

export type SweepKind = 'run' | 'cache' | 'goal' | 'task' | 'checkpoint' | 'worktree' | 'branch' | 'temp' | 'permission-backup';
export interface SweepItem { kind: SweepKind; target: string; rule: string; bytes: number; salvaged?: string }
export interface SweepReport { items: SweepItem[]; kept: Array<{ target: string; reason: string }>; freedBytes: number; dryRun: boolean; skipped?: 'locked' }

/** Who created a folder outside the Harness storage, for what and when (rule 1). */
export interface OwnerMark { by: 'armotusitio-harness'; purpose: string; task?: string; at: string }

export async function markOwner(folder: string, purpose: string, task?: string): Promise<void> {
	const mark: OwnerMark = { by: 'armotusitio-harness', purpose, ...(task ? { task } : {}), at: new Date().toISOString() };
	await fs.writeFile(path.join(folder, OWNER_FILE), JSON.stringify(mark), { encoding: 'utf8', mode: 0o600 });
}

async function readOwner(folder: string): Promise<OwnerMark | undefined> {
	try {
		const value = JSON.parse(await fs.readFile(path.join(folder, OWNER_FILE), 'utf8')) as OwnerMark;
		return value?.by === 'armotusitio-harness' ? value : undefined;
	} catch { return undefined; }
}

/** Latest modification of the folder and its direct children (cheap and enough to see recent activity). */
async function lastActivity(target: string): Promise<number> {
	const stat = await fs.lstat(target).catch(() => undefined);
	if (!stat) { return 0; }
	if (!stat.isDirectory()) { return stat.mtimeMs; }
	const entries = await fs.readdir(target).catch(() => [] as string[]);
	const times = await Promise.all(entries.slice(0, 200).map(entry => fs.lstat(path.join(target, entry)).then(item => item.mtimeMs, () => 0)));
	return Math.max(stat.mtimeMs, ...times);
}

const isRealDirectory = async (target: string): Promise<boolean> => !!(await fs.lstat(target).catch(() => undefined))?.isDirectory();

type Git = (cwd: string, args: string[]) => Promise<string>;
/** Plain git with a timeout; any failure is an error the caller turns into "keep". */
const runGit: Git = (cwd, args) => new Promise((resolve, reject) => {
	const child = spawn('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
	let stdout = '';
	const timer = setTimeout(() => child.kill(), 30_000);
	child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
	child.once('error', error => { clearTimeout(timer); reject(error); });
	child.once('close', code => { clearTimeout(timer); if (code === 0) { resolve(stdout); } else { reject(Error('git ' + args[0] + ' exited ' + code)); } });
});

interface Context { now: number; policy: SweepPolicy; dryRun: boolean; report: SweepReport; git: Git }

async function remove(context: Context, item: SweepItem): Promise<void> {
	if (!context.dryRun) { await fs.rm(item.target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
	context.report.items.push(item);
}

const TERMINAL_GOAL = new Set(['completed', 'failed', 'cancelled']);

/** Goal journals (`<id>.jsonl` and files named after the goal): finished, old and beyond the newest ones. */
async function sweepGoals(directory: string, active: ReadonlySet<string>, context: Context): Promise<void> {
	const names = await fs.readdir(directory).catch(() => [] as string[]);
	const journals: Array<{ id: string; mtime: number; status?: string }> = [];
	for (const name of names.filter(item => /^[a-z0-9-]{1,64}\.jsonl$/.test(item))) {
		const file = path.join(directory, name);
		const stat = await fs.lstat(file).catch(() => undefined);
		if (!stat?.isFile()) { continue; }
		const lines = (await fs.readFile(file, 'utf8').catch(() => '')).trim().split('\n').reverse();
		let status: string | undefined;
		for (const line of lines) { try { const entry = JSON.parse(line) as { type?: string; status?: string }; if (entry.type === 'state' && entry.status) { status = entry.status; break; } } catch { /* A torn line is skipped. */ } }
		journals.push({ id: name.slice(0, -6), mtime: stat.mtimeMs, status });
	}
	journals.sort((left, right) => right.mtime - left.mtime);
	for (const [index, journal] of journals.entries()) {
		if (index < context.policy.goalKeepNewest || active.has(journal.id) || !TERMINAL_GOAL.has(journal.status ?? '') || context.now - journal.mtime < context.policy.goalMaxAgeMs) { continue; }
		for (const name of names.filter(item => item === journal.id + '.jsonl' || item.startsWith(journal.id + '.') || item === journal.id)) {
			const target = path.join(directory, name);
			if ((await fs.lstat(target).catch(() => undefined))?.isSymbolicLink()) { continue; }
			await remove(context, { kind: 'goal', target, rule: 'goal finished over 30 days ago', bytes: await size(target) });
		}
	}
}

/** Engine tasks (`tasks/<id>.json`) whose last attempt ended over 30 days ago; a pending task is never touched. */
async function sweepTasks(directory: string, context: Context): Promise<void> {
	for (const name of (await fs.readdir(directory).catch(() => [] as string[])).filter(item => item.endsWith('.json'))) {
		const file = path.join(directory, name);
		const stat = await fs.lstat(file).catch(() => undefined);
		if (!stat?.isFile()) { continue; }
		const task = await fs.readFile(file, 'utf8').then(raw => JSON.parse(raw) as { attempts?: Array<{ status?: string; endedAt?: string }> }, () => undefined);
		const last = task?.attempts?.at(-1);
		const ended = last?.endedAt ? Date.parse(last.endedAt) : NaN;
		if (!last || last.status === 'running' || !Number.isFinite(ended) || context.now - ended < context.policy.taskMaxAgeMs) { continue; }
		await remove(context, { kind: 'task', target: file, rule: 'task ended over 30 days ago', bytes: stat.size });
	}
}

/** Chat checkpoints older than 14 days, except those of the open conversations. */
async function sweepCheckpoints(directory: string, openConversations: ReadonlySet<string>, context: Context): Promise<void> {
	for (const name of await fs.readdir(directory).catch(() => [] as string[])) {
		const target = path.join(directory, name);
		const stat = await fs.lstat(target).catch(() => undefined);
		if (!stat || stat.isSymbolicLink() || [...openConversations].some(id => name.includes(id))) { continue; }
		if (context.now - await lastActivity(target) < context.policy.checkpointMaxAgeMs) { continue; }
		await remove(context, { kind: 'checkpoint', target, rule: 'checkpoint over 14 days old', bytes: await size(target) });
	}
}

/**
 * Agent worktrees (`~/.armotusitio/wt/<key>/<kind>/wt-<id>`): idle for 7 days and not used by an active task. Uncommitted
 * changes and commits found on no branch are saved as a patch next to them first; when the patch cannot be written, the
 * worktree stays (rule 3).
 */
async function sweepWorktrees(base: string, active: ReadonlySet<string>, context: Context): Promise<void> {
	for (const key of await fs.readdir(base).catch(() => [] as string[])) {
		for (const kind of ['deliveries', 'isolated']) {
			const parent = path.join(base, key, kind);
			for (const name of (await fs.readdir(parent).catch(() => [] as string[])).filter(item => item.startsWith('wt-'))) {
				const target = path.join(parent, name);
				if (!await isRealDirectory(target) || active.has(target)) { continue; }
				if (context.now - await lastActivity(target) < context.policy.worktreeIdleMs) { continue; }
				let salvaged: string | undefined;
				try {
					const dirty = (await context.git(target, ['status', '--porcelain=v1'])).trim();
					const orphan = (await context.git(target, ['log', '--format=%H', 'HEAD', '--not', '--branches', '--remotes'])).trim();
					if (dirty || orphan) {
						const patch = (orphan ? await context.git(target, ['format-patch', '--stdout', 'HEAD~' + orphan.split('\n').length + '..HEAD']).catch(() => '') : '') + (dirty ? await context.git(target, ['diff', 'HEAD', '--binary']) : '');
						salvaged = path.join(base, key, 'salvaged', name + '.patch');
						if (!context.dryRun) { await fs.mkdir(path.dirname(salvaged), { recursive: true }); await fs.writeFile(salvaged, patch, 'utf8'); }
					}
				} catch {
					context.report.kept.push({ target, reason: 'could not check or save its work' });
					continue;
				}
				const bytes = await size(target);
				if (!context.dryRun) {
					const common = (await context.git(target, ['rev-parse', '--git-common-dir']).catch(() => '')).trim();
					const repository = common ? path.dirname(path.resolve(target, common)) : undefined;
					if (repository) { await context.git(repository, ['worktree', 'remove', '--force', target]).catch(() => undefined); }
					await fs.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
					if (repository) { await context.git(repository, ['worktree', 'prune']).catch(() => undefined); }
				}
				context.report.items.push({ kind: 'worktree', target, rule: 'worktree idle for 7 days', bytes, ...(salvaged ? { salvaged } : {}) });
			}
		}
	}
}

/**
 * Local `harness/` branches of a repository that hold no commit of their own (every commit is on another branch or on the
 * remote). Never the current branch, never one an active task uses, never a branch without the `harness/` prefix. Remote
 * branches are never deleted: they are only listed in the report.
 */
export async function sweepHarnessBranches(repository: string, active: ReadonlySet<string>, options: { dryRun?: boolean; git?: Git } = {}): Promise<SweepReport> {
	const git = options.git ?? runGit;
	const report: SweepReport = { items: [], kept: [], freedBytes: 0, dryRun: !!options.dryRun };
	const current = (await git(repository, ['branch', '--show-current']).catch(() => '')).trim();
	const branches = (await git(repository, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/harness/']).catch(() => '')).split('\n').map(item => item.trim()).filter(Boolean);
	for (const branch of branches) {
		if (!branch.startsWith('harness/') || branch === current || active.has(branch)) { continue; }
		const own = await git(repository, ['log', '--format=%H', branch, '--not', '--exclude=refs/heads/' + branch, '--branches', '--remotes']).catch(() => undefined);
		if (own === undefined) { report.kept.push({ target: branch, reason: 'could not compare it' }); continue; }
		if (own.trim()) { report.kept.push({ target: branch, reason: 'has commits found nowhere else' }); continue; }
		if (!options.dryRun) { await git(repository, ['branch', '-D', branch]); }
		report.items.push({ kind: 'branch', target: branch, rule: 'branch without commits of its own', bytes: 0 });
	}
	const remote = (await git(repository, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/harness/']).catch(() => '')).split('\n').map(item => item.trim()).filter(Boolean);
	for (const branch of remote) { report.kept.push({ target: branch, reason: 'remote branch: only the user deletes it' }); }
	return report;
}

/** Temporary folders the Harness marked, idle for 2 days. Unmarked folders are never touched. */
async function sweepTemp(directory: string, context: Context): Promise<void> {
	for (const name of (await fs.readdir(directory).catch(() => [] as string[])).filter(item => item.startsWith('ats-'))) {
		const target = path.join(directory, name);
		if (!await isRealDirectory(target) || !await readOwner(target)) { continue; }
		if (context.now - await lastActivity(target) < context.policy.tempIdleMs) { continue; }
		await remove(context, { kind: 'temp', target, rule: 'marked temporary folder idle for 2 days', bytes: await size(target) });
	}
}

/** `permissions.json.bak*` beyond the newest three. `permissions.json` itself is never touched. */
async function sweepPermissionBackups(directory: string, context: Context): Promise<void> {
	const backups: Array<{ target: string; mtime: number; bytes: number }> = [];
	for (const name of (await fs.readdir(directory).catch(() => [] as string[])).filter(item => /^permissions\.json\.bak\d*$/.test(item))) {
		const target = path.join(directory, name);
		const stat = await fs.lstat(target).catch(() => undefined);
		if (stat?.isFile()) { backups.push({ target, mtime: stat.mtimeMs, bytes: stat.size }); }
	}
	backups.sort((left, right) => right.mtime - left.mtime);
	for (const backup of backups.slice(context.policy.permissionBackupsKept)) { await remove(context, { kind: 'permission-backup', target: backup.target, rule: 'beyond the newest 3 backups', bytes: backup.bytes }); }
}

export interface SweepInput {
	/** `native-harness/<project digest>` of each open project. */
	projectStorages: readonly string[];
	activeRuns?: ReadonlySet<string>;
	activeGoals?: ReadonlySet<string>;
	activeWorktrees?: ReadonlySet<string>;
	openConversations?: ReadonlySet<string>;
	/** Folder holding the lock and `gc.jsonl` (the extension's global storage). */
	stateDirectory: string;
	home?: string;
	tempDirectory?: string;
	now?: number;
	policy?: SweepPolicy;
	dryRun?: boolean;
	git?: Git;
}

/** One full pass of Lola's collector over everything in the table of section 3.6. */
export async function sweepHarness(input: SweepInput): Promise<SweepReport> {
	const report: SweepReport = { items: [], kept: [], freedBytes: 0, dryRun: !!input.dryRun };
	await fs.mkdir(input.stateDirectory, { recursive: true });
	const lock = await tryFileLock(path.join(input.stateDirectory, 'gc.lock'));
	if (!lock) { return { ...report, skipped: 'locked' }; }
	try {
		const context: Context = { now: input.now ?? Date.now(), policy: input.policy ?? DEFAULT_SWEEP_POLICY, dryRun: !!input.dryRun, report, git: input.git ?? runGit };
		const home = input.home ?? os.homedir();
		for (const storage of input.projectStorages) {
			if (!input.dryRun) {
				const result = await collectHarnessStorage(storage, { ...(input.activeRuns ? { active: input.activeRuns } : {}), now: context.now });
				if (result.removedRuns) { report.items.push({ kind: 'run', target: path.join(storage, 'runs'), rule: result.removedRuns + ' old runs', bytes: 0 }); }
				if (result.removedCacheEntries) { report.items.push({ kind: 'cache', target: path.join(storage, 'cache'), rule: result.removedCacheEntries + ' expired cache entries', bytes: 0 }); }
				report.freedBytes += result.freedBytes;
			}
			await sweepGoals(path.join(storage, 'goals'), input.activeGoals ?? new Set(), context);
			await sweepTasks(path.join(storage, 'tasks'), context);
			await sweepCheckpoints(path.join(storage, 'chat-tool-checkpoints'), input.openConversations ?? new Set(), context);
		}
		await sweepWorktrees(path.join(home, '.armotusitio', 'wt'), input.activeWorktrees ?? new Set(), context);
		await sweepTemp(input.tempDirectory ?? os.tmpdir(), context);
		await sweepPermissionBackups(path.join(home, '.armotusitio'), context);
		report.freedBytes += report.items.reduce((total, item) => total + item.bytes, 0);
		if (!input.dryRun && report.items.length) {
			const at = new Date(context.now).toISOString();
			await fs.appendFile(path.join(input.stateDirectory, 'gc.jsonl'), report.items.map(item => JSON.stringify({ at, ...item })).join('\n') + '\n', 'utf8');
		}
		return report;
	} finally { await lock.release(); }
}

/** One line per kind for the report the user confirms: what, how many and how much space. */
export function sweepSummary(report: SweepReport): Array<{ kind: SweepKind; count: number; bytes: number }> {
	const byKind = new Map<SweepKind, { count: number; bytes: number }>();
	for (const item of report.items) {
		const entry = byKind.get(item.kind) ?? { count: 0, bytes: 0 };
		entry.count++; entry.bytes += item.bytes;
		byKind.set(item.kind, entry);
	}
	return [...byKind.entries()].map(([kind, value]) => ({ kind, ...value }));
}
