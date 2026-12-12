/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { askLocalModel, localModelEndpoint } from '../src/native-local-model.ts';
import { preferredProvider, type AgentMetric } from '../src/native-agent-metrics.ts';
import { topDenials } from '../src/native-chat-commands.ts';
import { saveRestorePoint } from '../src/native-delivery.ts';
import { provenGuess, trainingSet, type NotebookExample } from '../src/native-lola-notebook.ts';
import { parseDesign } from '../src/native-roles.ts';
import { recoveryAction } from '../src/native-error-catalog.ts';

const t = (text: string, ...args: string[]): string => text.replace(/\{(\d)\}/g, (_, index: string) => args[Number(index)] ?? '');

test('A4: the local model only runs on this machine and only guesses', async () => {
	const endpoint = localModelEndpoint('http://127.0.0.1:11434', 'qwen2.5:3b')!;
	const answer = 'ok\n```harness-route\n{"route":"goal","summary":"fix the tests"}\n```';
	const fetcher = (async () => new Response(JSON.stringify({ response: answer }))) as typeof fetch;
	const failing = (async () => { throw Error('down'); }) as typeof fetch;
	assert.deepEqual({
		remote: localModelEndpoint('https://models.example.com', 'x'), off: localModelEndpoint('', 'x'), url: endpoint.url.href,
		route: (await askLocalModel(endpoint, 'arregla las pruebas', fetcher))?.route, down: await askLocalModel(endpoint, 'x', failing)
	}, { remote: undefined, off: undefined, url: 'http://127.0.0.1:11434/api/generate', route: 'goal', down: undefined });
});

test('L7: the provider with fewer failures in a role wins once both have history; otherwise the fallback', () => {
	const runs = (provider: 'claude' | 'codex', passed: number, failed: number): AgentMetric[] => [...Array(passed).fill('passed'), ...Array(failed).fill('failed')]
		.map((status, index) => ({ id: provider + index, at: '', provider, role: 'implementer', status, durationMs: 1, truncated: false }));
	assert.deepEqual([
		preferredProvider([...runs('claude', 3, 3), ...runs('codex', 6, 0)], 'implementer', 'claude'),
		preferredProvider([...runs('claude', 3, 3), ...runs('codex', 2, 0)], 'implementer', 'claude')
	], [{ provider: 'codex', basis: 'history' }, { provider: 'claude', basis: 'default' }]);
});

test('L7: the most denied commands of the latest runs are counted', async () => {
	const runs = await fs.mkdtemp(path.join(os.tmpdir(), 'ats-denials-'));
	await fs.mkdir(path.join(runs, '1', 'logs'), { recursive: true });
	const row = (command: string, args: string[], denied?: string) => JSON.stringify({ at: '2026-12-11T00:00:00Z', command, args, ...(denied ? { denied } : {}) });
	await fs.writeFile(path.join(runs, '1', 'logs', 'commands.jsonl'), [row('python', ['scripts/preflight.py'], 'script-file'), row('python', ['scripts/preflight.py'], 'script-file'), row('gh', ['pr'], 'external-cli'), row('go', ['test'])].join('\n'));
	assert.deepEqual(await topDenials(runs), [['python scripts/preflight.py', 2], ['gh pr', 1]]);
});

test('R8: work on the current branch keeps a restore point of the head and of uncommitted work', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ats-restore-'));
	const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
	git('init', '-q'); await fs.writeFile(path.join(root, 'a.txt'), 'one'); git('add', '.'); git('commit', '-qm', 'one');
	await fs.writeFile(path.join(root, 'a.txt'), 'two');
	const point = await saveRestorePoint(root, 'goal-1');
	assert.deepEqual({ kept: git('rev-parse', point!.ref) === point!.work, tree: await fs.readFile(path.join(root, 'a.txt'), 'utf8'), head: point!.head === git('rev-parse', 'HEAD') }, { kept: true, tree: 'two', head: true });
	assert.equal(await saveRestorePoint(await fs.mkdtemp(path.join(os.tmpdir(), 'ats-empty-')).then(empty => { execFileSync('git', ['init', '-q'], { cwd: empty }); return empty; }), 'x'), undefined);
});

test('A4 training lines carry only confirmed real examples; L6 fixes map known codes to commands', () => {
	const example = (label: NotebookExample['label'], source: NotebookExample['source']): NotebookExample => ({ id: label, at: '', request: 'subi la rama', route: 'goal', delivery: 'pull-request', label, source });
	assert.deepEqual({
		lines: trainingSet([example('confirmed', 'real'), example('dudoso', 'real'), example('confirmed', 'practice')]),
		trust: recoveryAction(t, 'HARNESS_UNTRUSTED_WORKSPACE')?.command, disk: recoveryAction(t, 'HARNESS_SYSTEM_DISK_FULL')?.command, none: recoveryAction(t, 'HARNESS_TIMEOUT')
	}, { lines: '{"prompt":"subi la rama","completion":{"route":"goal","delivery":"pull-request"}}', trust: 'workbench.trust.manage', disk: 'atsHarness.cleanup', none: undefined });
});

test('L8: the architect proposes which AI does each task; anything else is dropped', () => {
	const design = parseDesign('```harness-design\n' + JSON.stringify({ tasks: [{ id: 'T1', title: 'api', files: ['a.ts'], dependsOn: [], provider: 'codex' }, { id: 'T2', title: 'ui', files: ['b.ts'], dependsOn: ['T1'], provider: 'gpt' }] }) + '\n```');
	assert.deepEqual(design?.tasks.map(task => task.provider ?? null), ['codex', null]);
});

test('A3/A4: Lola decides only with enough measured cases and at least the assistants\' accuracy', () => {
	const example = (index: number, label: NotebookExample['label'], shadow: NotebookExample['route']): NotebookExample => ({ id: String(index), at: '', request: 'r', route: 'edit', label, source: 'real', shadow });
	const right = Array.from({ length: 30 }, (_, index) => example(index, 'confirmed', 'edit'));
	assert.deepEqual({
		proven: provenGuess([...right, example(99, 'descartado', 'edit')], 'shadow'),
		few: provenGuess(right.slice(0, 10), 'shadow'),
		worse: provenGuess([...right.slice(0, 20), ...Array.from({ length: 10 }, (_, index) => example(50 + index, 'confirmed', 'answer'))], 'shadow')
	}, { proven: true, few: false, worse: false });
});
