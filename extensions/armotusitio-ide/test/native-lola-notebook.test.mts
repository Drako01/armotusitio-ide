/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { LolaNotebook, RouteClassifier, shadowAccuracy, type NotebookExample } from '../src/native-lola-notebook.ts';
import { decisionHealth } from '../src/native-lola-commands.ts';

async function withNotebook(work: (notebook: LolaNotebook) => Promise<void>): Promise<void> {
	const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'ats-notebook-'));
	try { await work(new LolaNotebook(storage)); } finally { await fs.rm(storage, { recursive: true, force: true }); }
}

test('A1: a decision is saved as dudoso with secrets masked; only the outcome or the user settles it', () => withNotebook(async notebook => {
	await notebook.remember({ conversationId: 'c1', request: 'deploy with token ghp_abcdefghijklmnopqrstuvwxyz0123456789', form: { route: 'goal', reasons: ['x'], reason: 'big task' } });
	const second = await notebook.remember({ conversationId: 'c1', request: 'fix the header', form: { route: 'edit', reasons: ['x'] } });
	const settled = await notebook.settle('c1', 'confirmed');
	const book = await notebook.read();
	assert.deepStrictEqual({ settled: settled?.id, labels: book.examples.map(item => item.label), masked: !book.examples[0].request.includes('ghp_abcdefghij') }, { settled: second.id, labels: ['dudoso', 'confirmed'], masked: true });
}));

test('A2: similar confirmed requests and approved preferences come back; practice never counts as real', () => withNotebook(async notebook => {
	const real = await notebook.remember({ conversationId: 'c', request: 'yo te autorizo a hacerlo', form: { route: 'goal', reasons: ['x'], continues: 'goal-1' } });
	await notebook.label(real.id, 'confirmed');
	await notebook.applyLesson('```harness-lesson\n{"summary":"Lola aprendi\u00f3 que autorizar contin\u00faa","practice":[{"request":"dale, te autorizo","route":"goal"}],"exam":[{"request":"segu\u00ed con eso","route":"goal"}],"preferences":["siempre fusiona con merge commit"]}\n```');
	const book = await notebook.read();
	const preference = book.preferences[0];
	await notebook.decidePreference(preference.id, 'approved');
	assert.deepStrictEqual({
		similar: await notebook.similar('te autorizo'),
		preferences: await notebook.approvedPreferences(),
		sources: book.examples.map(item => item.source + ':' + item.label),
		lesson: book.lessons.at(-1)?.summary
	}, {
		similar: ['"yo te autorizo a hacerlo" -> route goal, continued the stopped task'],
		preferences: ['siempre fusiona con merge commit'],
		sources: ['real:confirmed', 'practice:dudoso', 'exam-proposed:dudoso'],
		lesson: 'Lola aprendi\u00f3 que autorizar contin\u00faa'
	});
}));

test('teachers: the daily cap stops classes once reached', () => withNotebook(async notebook => {
	assert.deepStrictEqual([await notebook.takeTeachingCall(2), await notebook.takeTeachingCall(2), await notebook.takeTeachingCall(2), await notebook.takeTeachingCall(0)], [true, true, false, false]);
}));

test('A3: the classifier learns the route from confirmed examples only and is measured in shadow', () => {
	const example = (request: string, route: NotebookExample['route'], label: NotebookExample['label'] = 'confirmed', source: NotebookExample['source'] = 'real'): NotebookExample => ({ id: request, at: '', request, route, label, source });
	const model = RouteClassifier.train([
		example('que hace esta funcion', 'answer'), example('explicame el error', 'answer'), example('por que falla el test', 'answer'),
		example('arregla el boton del header', 'edit'), example('cambia el color del boton', 'edit'),
		example('crea la aplicacion completa con backend y frontend', 'goal'), example('migra todo el proyecto a postgres con pruebas', 'goal'),
		example('arregla el boton', 'goal', 'descartado'), example('arregla el boton', 'goal', 'confirmed', 'exam')
	]);
	assert.deepStrictEqual([model.predict('arregla el color del header').route, model.predict('explicame que hace').route, model.size], ['edit', 'answer', 7]);
	assert.deepStrictEqual(shadowAccuracy([{ ...example('a', 'edit'), shadow: 'edit' }, { ...example('b', 'goal'), shadow: 'edit' }, { ...example('c', 'goal', 'confirmed', 'practice'), shadow: 'goal' }]), { measured: 2, right: 1 });
});

test('L7: decision health counts the ladder rungs, disagreements and the most requested needs', () => {
	const event = (rung: string, extra: object = {}) => ({ at: '', conversationId: 'c', provider: 'claude', rung: rung as 'first', action: 'x', ...extra });
	assert.deepStrictEqual(decisionHealth([event('first', { needs: ['git-push', 'pull-request'] }), event('corrected', { needs: ['git-push'] }), event('none', { secondOpinion: 'disagree' })]), {
		total: 3, first: 1, corrected: 1, lola: 0, other: 0, none: 1, disagreements: 1, topNeeds: [['git-push', 2], ['pull-request', 1]]
	});
});
