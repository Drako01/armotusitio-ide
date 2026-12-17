/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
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

test('a lock still being written (created, record not yet in it) is never taken over; one left empty by a crash is', async () => {
	await withFolder(async folder => {
		const writing = path.join(folder, 'writing.lock');
		await fs.writeFile(writing, '');
		const busy = await withFileLock(writing, async () => 'ran', { waitMs: 100 }).catch((error: Error) => error.message);
		const crashed = path.join(folder, 'crashed.lock');
		await fs.writeFile(crashed, '');
		const old = new Date(Date.now() - 10_000);
		await fs.utimes(crashed, old, old);
		const ran = await withFileLock(crashed, async () => 'ran', { waitMs: 200 });
		assert.deepStrictEqual({ busy, ran, kept: await fs.readFile(writing, 'utf8') }, { busy: 'HARNESS_CHAT_STATE_BUSY', ran: 'ran', kept: '' });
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

test('a transient Windows rename failure retries the same durable write and keeps the old record until replacement', { skip: process.platform !== 'win32' }, async t => {
	await withFolder(async folder => {
		const file = path.join(folder, 'state.json');
		await fs.writeFile(file, 'old');
		const rename = fs.rename;
		const sources: string[] = [];
		t.mock.method(fs, 'rename', async (source: string, target: string) => {
			sources.push(source);
			assert.strictEqual(await fs.readFile(target, 'utf8'), 'old');
			if (sources.length === 1) { throw Object.assign(new Error('File in use'), { code: 'EPERM' }); }
			await rename(source, target);
		});
		await writeFileDurable(file, 'new');
		assert.deepStrictEqual(sources, [sources[0], sources[0]]);
		assert.strictEqual(await fs.readFile(file, 'utf8'), 'new');
		assert.deepStrictEqual(await fs.readdir(folder), ['state.json']);
	});
});
