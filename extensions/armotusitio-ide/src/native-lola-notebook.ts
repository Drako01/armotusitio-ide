/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Lola's notebook (master plan 4.1). Everything stays on the user's computer, secrets are masked before saving, and the
 * user can list, export and delete it.
 *   A1  every validated decision becomes an example: `dudoso` until the outcome or the user confirms it.
 *   A2  similar confirmed requests and the preferences the user approved travel with the next decision.
 *   A3  a small local classifier of the route learns only from confirmed examples and runs in shadow: it never acts.
 *   Teachers  Claude and Codex explain (`reason`), write practice variants (never used to measure) and propose exam cases
 *             (counted only after the user approves them), within a daily call cap.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { redactSecrets } from './native-redact.ts';
import { harnessBlock } from './native-roles.ts';
import { withFileLock, writeDurable } from './native-durable-fs.ts';
import type { DecisionForm, TaskRoute } from './native-decision-form.ts';
import type { StorageRoot } from './native-task-ledger.ts';

export type ExampleLabel = 'confirmed' | 'dudoso' | 'descartado';
/** `real` comes from use; `practice` from a teacher (never in the exam); `exam` was approved by the user for measuring. */
export type ExampleSource = 'real' | 'practice' | 'exam' | 'exam-proposed';
export interface NotebookExample {
	id: string;
	at: string;
	conversationId?: string;
	request: string;
	route: TaskRoute;
	continues?: boolean;
	delivery?: string;
	needs?: string[];
	reason?: string;
	provider?: string;
	label: ExampleLabel;
	source: ExampleSource;
	/** The other teacher agreed on the same form (worth double when confirmed). */
	teachersAgree?: boolean;
	/** What the shadow classifier predicted for this request, to measure it against the outcome. */
	shadow?: TaskRoute;
	/** What Lola's own local model proposed in shadow (A4). */
	local?: TaskRoute;
}
export interface Preference { id: string; text: string; status: 'proposed' | 'approved' | 'rejected'; at: string }
interface NotebookFile { version: 1; examples: NotebookExample[]; preferences: Preference[]; teaching: { day: string; calls: number }; lessons: Array<{ at: string; summary: string }> }

const MAX_EXAMPLES = 5000;
const MAX_REQUEST = 1000;
const ROUTES: readonly TaskRoute[] = ['answer', 'edit', 'goal'];
const empty = (): NotebookFile => ({ version: 1, examples: [], preferences: [], teaching: { day: '', calls: 0 }, lessons: [] });

/** Words of a request, lowercased and without accents, for similarity and the classifier. */
export function words(text: string): string[] {
	return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
}

export class LolaNotebook {
	private readonly storage: StorageRoot;
	private readonly now: () => Date;
	constructor(storage: StorageRoot, now: () => Date = () => new Date()) { this.storage = storage; this.now = now; }

	private async file(): Promise<string> { return path.join(typeof this.storage === 'string' ? this.storage : await this.storage(), 'lola-notebook.json'); }

	async read(): Promise<NotebookFile> {
		const raw = await fs.readFile(await this.file(), 'utf8').catch(() => undefined);
		if (!raw) { return empty(); }
		try { return { ...empty(), ...JSON.parse(raw) as NotebookFile }; } catch { return empty(); }
	}

	private async update<T>(change: (book: NotebookFile) => T): Promise<T> {
		const file = await this.file();
		await fs.mkdir(path.dirname(file), { recursive: true });
		return withFileLock(file + '.lock', async () => {
			const book = await this.read();
			const result = change(book);
			if (book.examples.length > MAX_EXAMPLES) { book.examples = book.examples.slice(-MAX_EXAMPLES); }
			await writeDurable(file, book, false, 32 * 1024 * 1024);
			return result;
		});
	}

	/** A1: a validated decision, saved as `dudoso` with the secrets masked. */
	async remember(input: { conversationId?: string; request: string; form: DecisionForm; provider?: string; source?: ExampleSource; teachersAgree?: boolean; shadow?: TaskRoute; local?: TaskRoute }): Promise<NotebookExample> {
		const example: NotebookExample = {
			id: randomUUID(), at: this.now().toISOString(), request: redactSecrets(input.request).slice(0, MAX_REQUEST), route: input.form.route,
			label: 'dudoso', source: input.source ?? 'real',
			...(input.conversationId ? { conversationId: input.conversationId } : {}),
			...(input.form.continues ? { continues: true } : {}),
			...(input.form.delivery ? { delivery: input.form.delivery } : {}),
			...(input.form.needs?.length ? { needs: input.form.needs } : {}),
			...(input.form.reason ? { reason: redactSecrets(input.form.reason).slice(0, 300) } : {}),
			...(input.provider ? { provider: input.provider } : {}),
			...(input.teachersAgree !== undefined ? { teachersAgree: input.teachersAgree } : {}),
			...(input.shadow ? { shadow: input.shadow } : {}),
			...(input.local ? { local: input.local } : {})
		};
		await this.update(book => { book.examples.push(example); });
		return example;
	}

	/**
	 * Labels the latest open example of a conversation by its outcome: a finished task confirms it, a cancelled one
	 * discards it. Only the outcome or the user confirms; a teacher never does (teachers' limit 1).
	 */
	async settle(conversationId: string, outcome: 'confirmed' | 'descartado', routes?: readonly TaskRoute[]): Promise<NotebookExample | undefined> {
		return this.update(book => {
			const example = [...book.examples].reverse().find(item => item.conversationId === conversationId && item.label === 'dudoso' && item.source === 'real' && (!routes || routes.includes(item.route)));
			if (example) { example.label = outcome; }
			return example ? { ...example } : undefined;
		});
	}

	/** Stores a late shadow prediction without changing the example's outcome or recreating a removed example. */
	async recordLocalGuess(id: string, route: TaskRoute): Promise<void> {
		await this.update(book => {
			const example = book.examples.find(item => item.id === id);
			if (example) { example.local = route; }
		});
	}

	/** The user's own correction or confirmation of one example (from the notebook view). */
	async label(id: string, label: ExampleLabel): Promise<boolean> {
		return this.update(book => { const example = book.examples.find(item => item.id === id); if (example) { example.label = label; } return !!example; });
	}

	async remove(id: string): Promise<boolean> {
		return this.update(book => { const before = book.examples.length; book.examples = book.examples.filter(item => item.id !== id); return book.examples.length !== before; });
	}

	async clear(): Promise<void> { await this.update(book => { book.examples = []; book.preferences = []; book.lessons = []; }); }

	/** A2: the most similar confirmed real requests, as one line each for the context package. */
	async similar(request: string, limit = 3): Promise<string[]> {
		const asked = new Set(words(request));
		if (!asked.size) { return []; }
		const book = await this.read();
		return book.examples
			.filter(item => item.label === 'confirmed' && (item.source === 'real' || item.source === 'exam'))
			.map(item => { const own = new Set(words(item.request)); const common = [...own].filter(word => asked.has(word)).length; return { item, score: common / (own.size + asked.size - common || 1) }; })
			.filter(entry => entry.score >= 0.2)
			.sort((left, right) => right.score - left.score)
			.slice(0, limit)
			.map(({ item }) => '"' + item.request.replace(/\s+/g, ' ').slice(0, 160) + '" -> route ' + item.route + (item.continues ? ', continued the stopped task' : '') + (item.delivery ? ', delivery ' + item.delivery : ''));
	}

	async approvedPreferences(): Promise<string[]> {
		return (await this.read()).preferences.filter(item => item.status === 'approved').map(item => item.text);
	}

	async decidePreference(id: string, status: 'approved' | 'rejected'): Promise<boolean> {
		return this.update(book => { const item = book.preferences.find(entry => entry.id === id); if (item) { item.status = status; } return !!item; });
	}

	/** Teachers' daily cap: true and counted when one more teaching call fits today. */
	async takeTeachingCall(cap: number): Promise<boolean> {
		const day = this.now().toISOString().slice(0, 10);
		return this.update(book => {
			if (book.teaching.day !== day) { book.teaching = { day, calls: 0 }; }
			if (book.teaching.calls >= cap) { return false; }
			book.teaching.calls++;
			return true;
		});
	}

	/** The instruction of a class: this week's cases (masked), the shadow mistakes, and the lesson block to fill. */
	async lessonRequest(sinceDays = 7): Promise<string | undefined> {
		const since = new Date(this.now().getTime() - sinceDays * 86_400_000).toISOString();
		const cases = (await this.read()).examples.filter(item => item.at >= since && item.source === 'real').slice(-40);
		if (!cases.length) { return undefined; }
		return [
			'You are teaching Lola, the rule-based controller of this IDE, how this user asks for things. Do not change any file.',
			'Cases of this week (request -> decision, label, shadow guess when it differed):',
			...cases.map(item => '- "' + item.request.replace(/\s+/g, ' ').slice(0, 200) + '" -> ' + item.route + (item.continues ? ' (continues)' : '') + ' [' + item.label + ']' + (item.shadow && item.shadow !== item.route ? ' shadow guessed ' + item.shadow : '')),
			'Reply with a short summary in plain Spanish for the user, then exactly one block:',
			'```harness-lesson\n{"summary":"what Lola learned and where she failed","practice":[{"request":"another way to say a confirmed request","route":"edit"}],"exam":[{"request":"a hard real-looking case","route":"goal"}],"preferences":["a stable preference of the user, if any"]}\n```'
		].join('\n');
	}

	/**
	 * Stores a teacher's lesson: practice variants as `practice` (dudoso, never measured), exam cases as `exam-proposed`
	 * (counted only once the user approves), preferences as `proposed`. Nothing here grants a permission.
	 */
	async applyLesson(answer: string): Promise<{ summary?: string; practice: number; exam: number; preferences: number }> {
		const block = harnessBlock(answer, 'lesson');
		const items = (value: unknown) => Array.isArray(value) ? value.filter((item): item is { request: string; route: TaskRoute } => !!item && typeof item.request === 'string' && item.request.trim().length > 1 && ROUTES.includes(item.route)).slice(0, 20) : [];
		const practice = items(block?.practice);
		const exam = items(block?.exam);
		const preferences = Array.isArray(block?.preferences) ? block.preferences.filter((item): item is string => typeof item === 'string' && item.trim().length > 3 && item.length <= 300).slice(0, 5) : [];
		const summary = typeof block?.summary === 'string' ? redactSecrets(block.summary).slice(0, 2000) : undefined;
		const at = this.now().toISOString();
		await this.update(book => {
			for (const [source, list] of [['practice', practice], ['exam-proposed', exam]] as const) {
				for (const item of list) { book.examples.push({ id: randomUUID(), at, request: redactSecrets(item.request).slice(0, MAX_REQUEST), route: item.route, label: 'dudoso', source }); }
			}
			for (const text of preferences) { if (!book.preferences.some(item => item.text === text)) { book.preferences.push({ id: randomUUID(), text: redactSecrets(text), status: 'proposed', at }); } }
			if (summary) { book.lessons.push({ at, summary }); book.lessons = book.lessons.slice(-52); }
		});
		return { ...(summary ? { summary } : {}), practice: practice.length, exam: exam.length, preferences: preferences.length };
	}
}

/**
 * A3: multinomial naive Bayes over the words of confirmed examples, for the route only. Practice examples weigh half,
 * confirmed examples both teachers agreed on weigh double. It predicts in shadow; `confident` is false below the margin.
 */
export class RouteClassifier {
	private readonly counts = new Map<TaskRoute, Map<string, number>>();
	private readonly totals = new Map<TaskRoute, number>();
	private readonly priors = new Map<TaskRoute, number>();
	private readonly vocabulary = new Set<string>();
	private trained = 0;

	static train(examples: readonly NotebookExample[]): RouteClassifier {
		const model = new RouteClassifier();
		for (const example of examples) {
			const weight = example.source === 'practice' ? 0.5 : example.label === 'confirmed' ? (example.teachersAgree ? 2 : 1) : 0;
			if (!weight || example.source === 'exam' || example.source === 'exam-proposed' || example.label === 'descartado') { continue; }
			model.trained += weight;
			model.priors.set(example.route, (model.priors.get(example.route) ?? 0) + weight);
			const table = model.counts.get(example.route) ?? new Map<string, number>();
			for (const word of words(example.request)) {
				table.set(word, (table.get(word) ?? 0) + weight);
				model.totals.set(example.route, (model.totals.get(example.route) ?? 0) + weight);
				model.vocabulary.add(word);
			}
			model.counts.set(example.route, table);
		}
		return model;
	}

	get size(): number { return this.trained; }

	predict(request: string): { route?: TaskRoute; confident: boolean } {
		if (this.trained < 1) { return { confident: false }; }
		const scores = ROUTES.filter(route => this.priors.has(route)).map(route => {
			const table = this.counts.get(route)!;
			const total = this.totals.get(route) ?? 0;
			const score = Math.log(this.priors.get(route)! / this.trained) + words(request).reduce((sum, word) => sum + Math.log(((table.get(word) ?? 0) + 1) / (total + this.vocabulary.size)), 0);
			return { route, score };
		}).sort((left, right) => right.score - left.score);
		const margin = scores.length > 1 ? scores[0].score - scores[1].score : Infinity;
		return { route: scores[0]?.route, confident: margin > Math.log(3) };
	}
}

/** Fewest measured cases before Lola's own guess may decide (A3, A4). */
const MIN_PROVEN = 30;
/**
 * A3/A4: whether Lola's own guess (the classifier or the local model) has earned the right to decide the route: enough
 * measured cases and at least the assistants' own accuracy on the same notebook (confirmed over confirmed plus discarded).
 */
export function provenGuess(examples: readonly NotebookExample[], guess: 'shadow' | 'local'): boolean {
	const own = shadowAccuracy(examples, guess);
	const real = examples.filter(item => item.source === 'real' && item.label !== 'dudoso');
	const assistants = real.length ? real.filter(item => item.label === 'confirmed').length / real.length : 1;
	return own.measured >= MIN_PROVEN && own.right / own.measured >= assistants;
}

/** Shadow accuracy against the outcome: confirmed real and approved exam cases only, never practice. */
export function shadowAccuracy(examples: readonly NotebookExample[], guess: 'shadow' | 'local' = 'shadow'): { measured: number; right: number } {
	const measured = examples.filter(item => item[guess] && item.label === 'confirmed' && (item.source === 'real' || item.source === 'exam'));
	return { measured: measured.length, right: measured.filter(item => item[guess] === item.route).length };
}

/**
 * A4: the confirmed real examples as training lines (one JSON object per line, prompt and expected form) for tuning a
 * small local model outside the IDE. Requests are already masked when stored; nothing dubious or discarded is included.
 */
export function trainingSet(examples: readonly NotebookExample[]): string {
	return examples.filter(item => item.label === 'confirmed' && item.source === 'real').map(item => JSON.stringify({
		prompt: item.request,
		completion: { route: item.route, ...(item.continues ? { continues: true } : {}), ...(item.delivery ? { delivery: item.delivery } : {}), ...(item.needs ? { needs: item.needs } : {}) }
	})).join('\n');
}
