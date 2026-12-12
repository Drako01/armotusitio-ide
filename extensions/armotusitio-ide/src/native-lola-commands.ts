/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * `/lola`: what Lola learned and how her decisions go (master plan A1-A3, L7, teachers), with the user's controls:
 * confirm, discard or delete an example, approve or reject a preference one by one, export, delete everything and
 * ask for the weekly class. Everything shown comes from local data; nothing here asks a model except `clase`.
 */
import type { LolaPorts } from './native-chat-session.ts';
import { shadowAccuracy, trainingSet } from './native-lola-notebook.ts';
import type { DecisionEvent } from './native-task-ledger.ts';

type Translate = (text: string, ...args: string[]) => string;

/** L7: how decisions went, from the decision log: rungs of the ladder, second-opinion disagreements and nothing-ran turns. */
export function decisionHealth(events: readonly DecisionEvent[]): { total: number; first: number; corrected: number; lola: number; other: number; none: number; disagreements: number; topNeeds: Array<[string, number]> } {
	const count = (rung: string) => events.filter(event => event.rung === rung).length;
	const needs = new Map<string, number>();
	for (const event of events) { for (const need of event.needs ?? []) { needs.set(need, (needs.get(need) ?? 0) + 1); } }
	return {
		total: events.length, first: count('first'), corrected: count('corrected'), lola: count('lola'), other: count('other-provider'), none: count('none'),
		disagreements: events.filter(event => event.secondOpinion === 'disagree').length,
		topNeeds: [...needs.entries()].sort((left, right) => right[1] - left[1]).slice(0, 5)
	};
}

export async function runLolaCommand(words: readonly string[], lola: LolaPorts | undefined, lesson: () => Promise<string | undefined>, t: Translate, denials: ReadonlyArray<[string, number]> = []): Promise<string> {
	const notebook = lola?.notebook;
	if (!lola || !notebook) { return t('Lola no est\u00e1 disponible en esta ventana.'); }
	const [action, verb, id] = words;
	if (action === 'clase') {
		const summary = await lesson();
		return summary ?? t('No hubo clase: no hay casos nuevos de esta semana, el aprendizaje est\u00e1 apagado, el chat est\u00e1 ocupado o se lleg\u00f3 al tope diario de llamadas.');
	}
	if (action === 'preferencias' && (verb === 'aprobar' || verb === 'rechazar') && id) {
		return await notebook.decidePreference(id, verb === 'aprobar' ? 'approved' : 'rejected') ? t('Listo.') : t('No encontr\u00e9 esa preferencia.');
	}
	if (action === 'ejemplo' && id && (verb === 'confirmar' || verb === 'descartar' || verb === 'borrar')) {
		const done = verb === 'borrar' ? await notebook.remove(id) : await notebook.label(id, verb === 'confirmar' ? 'confirmed' : 'descartado');
		return done ? t('Listo.') : t('No encontr\u00e9 ese ejemplo.');
	}
	if (action === 'borrar' && verb === 'todo') { await notebook.clear(); return t('Borr\u00e9 todo lo que aprendi\u00f3 Lola en este proyecto.'); }
	const book = await notebook.read();
	if (action === 'exportar' && verb === 'entrenamiento') {
		const lines = trainingSet(book.examples);
		return lines ? t('Ejemplos confirmados para entrenar el modelo propio de Lola (uno por l\u00ednea, ya sin secretos):') + '\n\n```jsonl\n' + lines.slice(0, 60_000) + '\n```' : t('Todav\u00eda no hay ejemplos confirmados para entrenar.');
	}
	if (action === 'exportar') { return '```json\n' + JSON.stringify({ examples: book.examples, preferences: book.preferences, lessons: book.lessons }, undefined, 2).slice(0, 60_000) + '\n```'; }
	const by = (label: string) => book.examples.filter(item => item.label === label).length;
	const shadow = shadowAccuracy(book.examples);
	const local = shadowAccuracy(book.examples, 'local');
	const health = decisionHealth(await lola.log.read());
	const proposed = book.preferences.filter(item => item.status === 'proposed');
	return [
		t('Lo que aprendi\u00f3 Lola en este proyecto: {0} ejemplos ({1} confirmados, {2} dudosos, {3} descartados); {4} de pr\u00e1ctica de las maestras.', String(book.examples.length), String(by('confirmed')), String(by('dudoso')), String(by('descartado')), String(book.examples.filter(item => item.source === 'practice').length)),
		...(local.measured ? [t('Su modelo local, en sombra, acert\u00f3 la ruta {0} de {1} veces.', String(local.right), String(local.measured))] : []),
		shadow.measured ? t('En sombra acert\u00f3 la ruta {0} de {1} veces (no decide nada todav\u00eda).', String(shadow.right), String(shadow.measured)) : t('En sombra todav\u00eda no hay casos confirmados para medir.'),
		t('Decisiones: {0}. Al primer intento: {1}; corregidas por la misma IA: {2}; por la otra IA: {3}; sin decisi\u00f3n: {4}; desacuerdos de la doble opini\u00f3n: {5}.', String(health.total), String(health.first), String(health.corrected), String(health.other), String(health.none), String(health.disagreements)),
		...(health.topNeeds.length ? [t('Permisos m\u00e1s pedidos: {0}.', health.topNeeds.map(([need, count]) => need + ' (' + count + ')').join(', '))] : []),
		...(health.lola ? [t('Lola decidi\u00f3 sola {0} veces, donde ya hab\u00eda demostrado acertar.', String(health.lola))] : []),
		...(denials.length ? [t('Comandos que m\u00e1s se negaron: {0}. Si los us\u00e1s seguido, permitilos con /permisos.', denials.map(([command, count]) => command + ' (' + count + ')').join(', '))] : []),
		...(proposed.length ? [t('Preferencias propuestas (aprob\u00e1 con /lola preferencias aprobar ID):'), ...proposed.map(item => '- ' + item.id + ': ' + item.text)] : []),
		...(book.lessons.length ? [t('\u00daltima clase: {0}', book.lessons.at(-1)!.summary)] : []),
		t('Comandos: /lola clase, /lola ejemplo confirmar|descartar|borrar ID, /lola exportar, /lola exportar entrenamiento, /lola borrar todo.')
	].join('\n');
}
