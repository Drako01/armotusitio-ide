/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_SWEEP_POLICY, markOwner, sweepHarness, sweepHarnessBranches, sweepSummary } from '../src/native-storage-sweep.ts';

const DAY = 24 * 3600 * 1000;

async function age(target: string, days: number): Promise<void> {
	const time = new Date(Date.now() - days * DAY);
	await fs.utimes(target, time, time);
}

async function fixture(): Promise<{ root: string; storage: string; home: string; temp: string; state: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sweep-test-'));
	const [storage, home, temp, state] = ['project', 'home', 'temp', 'state'].map(name => path.join(root, name));
	await Promise.all([storage, home, temp, state].map(folder => fs.mkdir(folder, { recursive: true })));
	return { root, storage, home, temp, state };
}

test('3.6: finished old goals, ended tasks, idle marked temp folders and extra permission backups are collected; the rest stays', async () => {
	const { root, storage, home, temp, state } = await fixture();
	try {
		const goals = path.join(storage, 'goals');
		await fs.mkdir(goals, { recursive: true });
		const journal = async (id: string, status: string, days: number) => { const file = path.join(goals, id + '.jsonl'); await fs.writeFile(file, JSON.stringify({ type: 'state', status }) + '\n'); await age(file, days); };
		await journal('goal-old-done', 'completed', 40);
		await journal('goal-old-blocked', 'blocked', 40);
		await journal('goal-new-done', 'completed', 2);
		const tasks = path.join(storage, 'tasks');
		await fs.mkdir(tasks);
		await fs.writeFile(path.join(tasks, 'a.json'), JSON.stringify({ attempts: [{ status: 'passed', endedAt: new Date(Date.now() - 40 * DAY).toISOString() }] }));
		await fs.writeFile(path.join(tasks, 'b.json'), JSON.stringify({ attempts: [] }));
		const marked = path.join(temp, 'ats-sandbox-1');
		const unmarked = path.join(temp, 'ats-other');
		await fs.mkdir(marked); await fs.mkdir(unmarked);
		await markOwner(marked, 'sandbox');
		await age(path.join(marked, '.ats-owner'), 5); await age(marked, 5); await age(unmarked, 5);
		const config = path.join(home, '.armotusitio');
		await fs.mkdir(config);
		await fs.writeFile(path.join(config, 'permissions.json'), '{}');
		for (const [index, name] of ['permissions.json.bak', 'permissions.json.bak2', 'permissions.json.bak3', 'permissions.json.bak4'].entries()) { const file = path.join(config, name); await fs.writeFile(file, '{}'); await age(file, 10 - index); }

		const options = { projectStorages: [storage], stateDirectory: state, home, tempDirectory: temp, policy: { ...DEFAULT_SWEEP_POLICY, goalKeepNewest: 1 }, git: async () => '' };
		const preview = await sweepHarness({ ...options, dryRun: true });
		const report = await sweepHarness(options);
		const names = (items: typeof report.items) => items.map(item => item.kind + ':' + path.basename(item.target)).sort();
		assert.deepStrictEqual(names(preview.items), names(report.items));
		assert.deepStrictEqual(names(report.items), ['goal:goal-old-done.jsonl', 'permission-backup:permissions.json.bak', 'task:a.json', 'temp:ats-sandbox-1']);
		assert.deepStrictEqual(sweepSummary(report).map(item => item.kind + '=' + item.count).sort(), ['goal=1', 'permission-backup=1', 'task=1', 'temp=1']);
		assert.deepStrictEqual(await Promise.all([path.join(goals, 'goal-old-blocked.jsonl'), unmarked, path.join(config, 'permissions.json')].map(item => fs.stat(item).then(() => true, () => false))), [true, true, true]);
		assert.match(await fs.readFile(path.join(state, 'gc.jsonl'), 'utf8'), /"rule":"goal finished over 30 days ago"/);
	} finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('3.6: an idle worktree with work found nowhere else is saved as a patch before it goes; an unreadable one stays', async () => {
	const { root, storage, home, temp, state } = await fixture();
	try {
		const parent = path.join(home, '.armotusitio', 'wt', 'abc', 'deliveries');
		const dirty = path.join(parent, 'wt-dirty');
		const broken = path.join(parent, 'wt-broken');
		await fs.mkdir(dirty, { recursive: true }); await fs.mkdir(broken);
		await age(dirty, 10); await age(broken, 10);
		const answers: Record<string, string> = { status: ' M file.ts\n', log: '', diff: 'diff --git a/file.ts b/file.ts\n', 'rev-parse': '' };
		const git = async (cwd: string, args: string[]) => {
			if (cwd === broken) { throw Error('not a repository'); }
			return answers[args[0]] ?? '';
		};
		const report = await sweepHarness({ projectStorages: [storage], stateDirectory: state, home, tempDirectory: temp, git });
		assert.deepStrictEqual(report.items.map(item => [item.kind, path.basename(item.target), item.salvaged ? path.basename(item.salvaged) : undefined]), [['worktree', 'wt-dirty', 'wt-dirty.patch']]);
		assert.deepStrictEqual(report.kept.map(item => path.basename(item.target)), ['wt-broken']);
		assert.match(await fs.readFile(path.join(home, '.armotusitio', 'wt', 'abc', 'salvaged', 'wt-dirty.patch'), 'utf8'), /diff --git/);
	} finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('3.6: only local harness/ branches without commits of their own go; current, active, others and remotes stay', async () => {
	const deleted: string[] = [];
	const git = async (_cwd: string, args: string[]) => {
		if (args[0] === 'branch' && args[1] === '--show-current') { return 'harness/current\n'; }
		if (args[0] === 'for-each-ref') { return args[2].includes('remotes') ? 'origin/harness/pushed\n' : 'harness/empty\nharness/work\nharness/current\nharness/active\n'; }
		if (args[0] === 'log') { return args[2] === 'harness/work' ? 'abc123\n' : ''; }
		if (args[0] === 'branch' && args[1] === '-D') { deleted.push(args[2]); return ''; }
		return '';
	};
	const report = await sweepHarnessBranches('/repo', new Set(['harness/active']), { git });
	assert.deepStrictEqual({ deleted, kept: report.kept.map(item => item.target) }, { deleted: ['harness/empty'], kept: ['harness/work', 'origin/harness/pushed'] });
});
