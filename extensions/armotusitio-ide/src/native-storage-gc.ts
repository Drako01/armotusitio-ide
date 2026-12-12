/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Garbage collector of a project's Harness storage (audit R2). Old run folders (`runs/`, with their command logs)
 * are removed by age and count, and expired result-cache entries by their own expiry. It never touches a run of this
 * window, anything with recent activity (another window may be using it) or a name it does not recognize.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface StorageGcPolicy {
	/** Runs older than this are removed. */
	maxAgeMs: number;
	/** Beyond this many runs, the oldest are removed even when young. */
	keepNewest: number;
	/** Nothing with activity this recent is removed. */
	minIdleMs: number;
}
const DAY = 24 * 3600 * 1000;
export const DEFAULT_STORAGE_GC_POLICY: StorageGcPolicy = { maxAgeMs: 14 * DAY, keepNewest: 100, minIdleMs: DAY };
export interface StorageGcResult { removedRuns: number; removedCacheEntries: number; freedBytes: number }

/** `<ms>-<hex>` (chat and agent runs) or `motor-<ms>-<hex>` (/motor); the timestamp is when the run started. */
const RUN_NAME = /^(?:motor-)?(?<started>\d{13})-[0-9a-f]{6,16}$/;
const CACHE_NAME = /^[0-9a-f]{64}\.json$/;

/** Bytes under `target`, without following links. */
export async function size(target: string): Promise<number> {
	const stat = await fs.lstat(target).catch(() => undefined);
	if (!stat) { return 0; }
	if (!stat.isDirectory()) { return stat.size; }
	const entries = await fs.readdir(target).catch(() => [] as string[]);
	return (await Promise.all(entries.map(entry => size(path.join(target, entry))))).reduce((total, value) => total + value, 0);
}

/** The latest moment a run showed activity: its start, its folder or its command log. */
async function lastActivity(folder: string, started: number): Promise<number> {
	const times = await Promise.all([folder, path.join(folder, 'logs'), path.join(folder, 'logs', 'commands.jsonl')].map(item => fs.stat(item).then(stat => stat.mtimeMs, () => 0)));
	return Math.max(started, ...times);
}

async function collectRuns(directory: string, active: ReadonlySet<string>, now: number, policy: StorageGcPolicy): Promise<{ removed: number; freed: number }> {
	const names = await fs.readdir(directory).catch(() => [] as string[]);
	const runs: Array<{ folder: string; started: number }> = [];
	for (const name of names) {
		const started = Number(RUN_NAME.exec(name)?.groups?.started);
		const folder = path.join(directory, name);
		// A linked or unrecognized entry is never followed nor removed.
		if (!started || !(await fs.lstat(folder).catch(() => undefined))?.isDirectory()) { continue; }
		runs.push({ folder, started });
	}
	runs.sort((left, right) => right.started - left.started);
	let removed = 0, freed = 0;
	for (const [index, run] of runs.entries()) {
		if (active.has(run.folder)) { continue; }
		const tooOld = now - run.started > policy.maxAgeMs;
		const tooMany = index >= policy.keepNewest;
		if (!tooOld && !tooMany) { continue; }
		if (now - await lastActivity(run.folder, run.started) < policy.minIdleMs) { continue; }
		const bytes = await size(run.folder);
		await fs.rm(run.folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
		removed++; freed += bytes;
	}
	return { removed, freed };
}

async function collectCache(directory: string, now: number): Promise<{ removed: number; freed: number }> {
	const names = (await fs.readdir(directory).catch(() => [] as string[])).filter(name => CACHE_NAME.test(name));
	let removed = 0, freed = 0;
	for (const name of names) {
		const file = path.join(directory, name);
		const stat = await fs.lstat(file).catch(() => undefined);
		if (!stat?.isFile()) { continue; }
		const expires = await fs.readFile(file, 'utf8').then(raw => (JSON.parse(raw) as { expires?: unknown }).expires, () => undefined);
		// An unreadable entry is a miss for the cache too; an entry without a numeric expiry is left alone.
		if (typeof expires !== 'number' || expires > now) { continue; }
		await fs.rm(file, { force: true });
		removed++; freed += stat.size;
	}
	return { removed, freed };
}

/** Collect one project's storage folder (`native-harness/<project digest>`). */
export async function collectHarnessStorage(projectStorage: string, options: { active?: ReadonlySet<string>; now?: number; policy?: StorageGcPolicy } = {}): Promise<StorageGcResult> {
	const now = options.now ?? Date.now();
	const runs = await collectRuns(path.join(projectStorage, 'runs'), options.active ?? new Set(), now, options.policy ?? DEFAULT_STORAGE_GC_POLICY);
	const cache = await collectCache(path.join(projectStorage, 'cache'), now);
	return { removedRuns: runs.removed, removedCacheEntries: cache.removed, freedBytes: runs.freed + cache.freed };
}
