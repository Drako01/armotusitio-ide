/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { contextPackage, RouteDecisionLog, TaskLedger } from '../src/native-task-ledger.ts';

async function withStorage(work: (storage: string) => Promise<void>): Promise<void> {
	const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'ats-ledger-'));
	try { await work(storage); } finally { await fs.rm(storage, { recursive: true, force: true }); }
}

test('R5: tasks move only through the fixed transitions and survive a reload', () => withStorage(async storage => {
	const ledger = new TaskLedger(storage);
	const task = await ledger.open('conv-1', { kind: 'goal', task: 'merge dev into main', goalId: 'goal-7', branch: 'harness/merge' });
	const moves = [
		(await ledger.move('conv-1', task.id, 'completed'))?.status,
		(await ledger.move('conv-1', task.id, 'running'))?.status,
		(await ledger.move('conv-1', 'goal-7', 'stopped', { stopReason: 'git fetch needs permission', stepsDone: 2 }))?.status
	];
	const reloaded = await new TaskLedger(storage).get('conv-1', task.id);
	assert.deepStrictEqual({ moves, status: reloaded?.status, stop: reloaded?.stopReason, steps: reloaded?.stepsDone }, { moves: [undefined, 'running', 'stopped'], status: 'stopped', stop: 'git fetch needs permission', steps: 2 });
}));

test('R2/R5: only an open task of the same conversation can be continued', () => withStorage(async storage => {
	const ledger = new TaskLedger(storage);
	const task = await ledger.open('conv-1', { kind: 'goal', task: 'x' });
	await ledger.move('conv-1', task.id, 'running');
	await ledger.move('conv-1', task.id, 'stopped', { stopReason: 'policy' });
	const form = { route: 'goal' as const, reasons: ['x'], continues: task.id };
	assert.deepStrictEqual([
		(await ledger.continuable('conv-1', form.continues))?.id,
		await ledger.continuable('conv-2', form.continues),
		await ledger.continuable('conv-1', 'task-unknown')
	], [task.id, undefined, undefined]);
	await assert.rejects(ledger.list('../escape'), /HARNESS_LEDGER_BAD_ID/);
}));

test('R10: the decision log appends one line per decision', () => withStorage(async storage => {
	const log = new RouteDecisionLog(storage);
	await log.record({ at: '2026-12-11T00:00:00Z', conversationId: 'c', provider: 'claude', rung: 'first', route: 'goal', action: 'goal-started' });
	await log.record({ at: '2026-12-11T00:01:00Z', conversationId: 'c', provider: 'codex', rung: 'corrected', errors: ['delivery: bad'], action: 'edit-started' });
	assert.deepStrictEqual((await log.read()).map(event => event.rung), ['first', 'corrected']);
}));

test('R6: the context package lists open tasks with ids, exact stop reasons and quotable messages', () => {
	const text = contextPackage({
		tasks: [
			{ id: 'task-1', kind: 'goal', status: 'stopped', task: 'merge branches', stopReason: 'git fetch denied', stepsDone: 1, grants: [], needs: [], createdAt: '', updatedAt: '', branch: 'harness/x' },
			{ id: 'task-2', kind: 'edit', status: 'completed', task: 'done', stepsDone: 1, grants: [], needs: [], createdAt: '', updatedAt: '' }
		],
		recentUserMessages: [{ id: 'm9', text: 'Yo te autorizo' }],
		git: { branch: 'main', merging: true }
	});
	assert.match(text, /- task-1 \[stopped\] branch harness\/x: merge branches \| stopped because: git fetch denied/);
	assert.doesNotMatch(text, /task-2/);
	assert.match(text, /- m9: Yo te autorizo/);
	assert.match(text, /Git: branch main, merge in progress/);
});
