/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { withFileLock, writeFileDurable } from '../src/native-durable-fs.ts';

async function withFolder(work: (folder: string) => Promise<void>): Promise<void> {
	const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'ats-durable-'));
	try { await work(folder); } finally { await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

test('a lock whose pid is alive but whose heartbeat stopped (a reused pid, an older format) is taken over; a fresh one is respected (audit P12)', async () => {
	await withFolder(async folder => {
		const reused = path.join(folder, 'reused.lock');
		// The older chat format held `<pid>:<token>`; here the pid is this very process, so a pid-only check would wait forever.
		await fs.writeFile(reused, process.pid + ':old-token');
		const old = new Date(Date.now() - 120_000);
		await fs.utimes(reused, old, old);
		const ran = await withFileLock(reused, async () => 'ran', { waitMs: 200 });
		const fresh = path.join(folder, 'fresh.lock');
		await fs.writeFile(fresh, JSON.stringify({ owner: 'someone', pid: process.pid }));
		const busy = await withFileLock(fresh, async () => 'ran', { waitMs: 100 }).catch((error: Error) => error.message);
		assert.deepStrictEqual({ ran, released: await fs.access(reused).then(() => true, () => false), busy }, { ran: 'ran', released: false, busy: 'HARNESS_CHAT_STATE_BUSY' });
	});
});

test('a durable write replaces the whole file, leaves no temporary file and refuses an oversized record', async () => {
	await withFolder(async folder => {
		const file = path.join(folder, 'state.json');
		await writeFileDurable(file, 'first');
		await writeFileDurable(file, 'second');
		const tooLarge = await writeFileDurable(file, 'x'.repeat(10), { maxBytes: 5, tooLarge: 'HARNESS_TEST_TOO_LARGE' }).catch((error: Error) => error.message);
		assert.deepStrictEqual({ content: await fs.readFile(file, 'utf8'), files: await fs.readdir(folder), tooLarge }, { content: 'second', files: ['state.json'], tooLarge: 'HARNESS_TEST_TOO_LARGE' });
	});
});
