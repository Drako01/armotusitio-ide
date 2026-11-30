/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectHarnessStorage } from '../src/native-storage-gc.ts';

const DAY = 24 * 3600 * 1000;

test('old and excess runs and expired cache entries are collected; active, recent and unknown entries stay (audit R2)', async () => {
	const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'ats-gc-'));
	try {
		const now = Date.now();
		const runs = path.join(storage, 'runs');
		const run = async (name: string, ageDays: number) => {
			const folder = path.join(runs, name);
			await fs.mkdir(path.join(folder, 'logs'), { recursive: true });
			await fs.writeFile(path.join(folder, 'logs', 'commands.jsonl'), '{}\n');
			const time = new Date(now - ageDays * DAY);
			for (const item of [path.join(folder, 'logs', 'commands.jsonl'), path.join(folder, 'logs'), folder]) { await fs.utimes(item, time, time); }
			return folder;
		};
		const id = (ageDays: number, suffix: string) => String(now - ageDays * DAY) + '-' + suffix;
		await run(id(30, 'aaaaaaaaaaaa'), 30);
		await run('motor-' + id(20, 'bbbbbbbb'), 20);
		const active = await run(id(40, 'cccccccccccc'), 40);
		// Started long ago but its log was written a moment ago: another window may still be running it.
		await run(id(25, 'dddddddddddd'), 0);
		await run(id(1, 'eeeeeeeeeeee'), 1);
		await run(id(2, 'ffffffffffff'), 2);
		await run(id(3, '111111111111'), 3);
		await fs.mkdir(path.join(runs, 'notes'));
		const cache = path.join(storage, 'cache');
		await fs.mkdir(cache);
		await fs.writeFile(path.join(cache, 'a'.repeat(64) + '.json'), JSON.stringify({ sealed: '', expires: now - 1 }));
		await fs.writeFile(path.join(cache, 'b'.repeat(64) + '.json'), JSON.stringify({ sealed: '', expires: now + DAY }));
		await fs.writeFile(path.join(cache, 'README.txt'), 'keep');
		const result = await collectHarnessStorage(storage, { active: new Set([active]), now, policy: { maxAgeMs: 14 * DAY, keepNewest: 3, minIdleMs: DAY } });
		assert.deepEqual({
			removedRuns: result.removedRuns, removedCacheEntries: result.removedCacheEntries, freed: result.freedBytes > 0,
			runs: (await fs.readdir(runs)).sort(), cache: (await fs.readdir(cache)).sort()
		}, {
			// The newest three stay by count; the 30- and 20-day runs go by age; active, busy and `notes` stay.
			removedRuns: 2, removedCacheEntries: 1, freed: true,
			runs: [id(1, 'eeeeeeeeeeee'), id(2, 'ffffffffffff'), id(25, 'dddddddddddd'), id(3, '111111111111'), id(40, 'cccccccccccc'), 'notes'].sort(),
			cache: ['README.txt', 'b'.repeat(64) + '.json']
		});
	} finally { await fs.rm(storage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
