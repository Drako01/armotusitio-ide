/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Lola's memory (master plan R5, R6, R10). Each conversation keeps a ledger of its tasks on disk, with fixed states and
 * fixed transitions, so continuing a stopped task never needs understanding: the assistant names the task id and the
 * ledger checks it exists here. Every decision leaves one line in the decision log, from which the metrics and the
 * learning notebook come. The context package gives the assistant the facts it needs to decide, built from data and not
 * from summaries of Lola's own.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withFileLock, writeDurable } from './native-durable-fs.ts';
import type { Grant, Need } from './native-decision-form.ts';

export type LedgerStatus = 'new' | 'charter' | 'running' | 'waiting-permission' | 'waiting-answer' | 'stopped' | 'resumed' | 'completed' | 'cancelled';

/** The only allowed moves (R5): nothing else changes a task's state. */
const TRANSITIONS: Readonly<Record<LedgerStatus, readonly LedgerStatus[]>> = {
	'new': ['charter', 'running', 'cancelled'],
	'charter': ['running', 'cancelled', 'stopped'],
	'running': ['waiting-permission', 'waiting-answer', 'stopped', 'completed', 'cancelled'],
	'waiting-permission': ['running', 'stopped', 'cancelled'],
	'waiting-answer': ['running', 'stopped', 'cancelled'],
	'stopped': ['resumed', 'cancelled'],
	'resumed': ['running', 'stopped', 'cancelled'],
	'completed': [],
	'cancelled': []
};
const OPEN_STATUSES: readonly LedgerStatus[] = ['new', 'charter', 'running', 'waiting-permission', 'waiting-answer', 'stopped', 'resumed'];

export interface LedgerTask {
	id: string;
	kind: 'goal' | 'edit';
	status: LedgerStatus;
	task: string;
	goalId?: string;
	branch?: string;
	lastCommit?: string;
	stepsDone: number;
	grants: Grant[];
	needs: Need[];
	/** Exact reason of the last stop, shown to the assistant as is. */
	stopReason?: string;
	createdAt: string;
	updatedAt: string;
}
interface LedgerFile { version: 1; conversationId: string; tasks: LedgerTask[] }

const SAFE_ID = /^[\w.-]{1,120}$/;
const MAX_TASKS = 200;

/** A storage folder, or how to find it when it is only known later (the project's real path). */
export type StorageRoot = string | (() => Promise<string>);
const resolveRoot = async (root: StorageRoot): Promise<string> => typeof root === 'string' ? root : root();

export class TaskLedger {
	private readonly storage: StorageRoot;
	private readonly now: () => Date;
	constructor(storage: StorageRoot, now: () => Date = () => new Date()) { this.storage = storage; this.now = now; }

	private async file(conversationId: string): Promise<string> {
		if (!SAFE_ID.test(conversationId)) { throw Error('HARNESS_LEDGER_BAD_ID'); }
		return path.join(await resolveRoot(this.storage), 'ledger', conversationId + '.json');
	}

	async list(conversationId: string): Promise<LedgerTask[]> {
		const raw = await fs.readFile(await this.file(conversationId), 'utf8').catch(() => undefined);
		if (!raw) { return []; }
		try {
			const value = JSON.parse(raw) as LedgerFile;
			return Array.isArray(value.tasks) ? value.tasks : [];
		} catch { return []; }
	}

	async get(conversationId: string, id: string): Promise<LedgerTask | undefined> {
		return (await this.list(conversationId)).find(task => task.id === id || task.goalId === id);
	}

	private async update<T>(conversationId: string, change: (tasks: LedgerTask[]) => T): Promise<T> {
		const file = await this.file(conversationId);
		await fs.mkdir(path.dirname(file), { recursive: true });
		return withFileLock(file + '.lock', async () => {
			const tasks = await this.list(conversationId);
			const result = change(tasks);
			const kept = tasks.length > MAX_TASKS ? [...tasks.filter(task => OPEN_STATUSES.includes(task.status)), ...tasks.filter(task => !OPEN_STATUSES.includes(task.status)).slice(-MAX_TASKS)] : tasks;
			await writeDurable(file, { version: 1, conversationId, tasks: kept } satisfies LedgerFile, false);
			return result;
		});
	}

	/** Records a new task in state `new`. */
	async open(conversationId: string, input: { kind: LedgerTask['kind']; task: string; goalId?: string; branch?: string; needs?: Need[]; grants?: Grant[] }): Promise<LedgerTask> {
		const at = this.now().toISOString();
		const task: LedgerTask = { id: 'task-' + randomUUID().slice(0, 8), kind: input.kind, status: 'new', task: input.task.slice(0, 8000), stepsDone: 0, grants: input.grants ?? [], needs: input.needs ?? [], createdAt: at, updatedAt: at, ...(input.goalId ? { goalId: input.goalId } : {}), ...(input.branch ? { branch: input.branch } : {}) };
		await this.update(conversationId, tasks => { tasks.push(task); });
		return task;
	}

	/**
	 * Moves a task to `status` when the transition is allowed, merging the facts given. Returns the task, or undefined when
	 * it does not exist or the move is not allowed (the ledger never jumps states).
	 */
	async move(conversationId: string, id: string, status: LedgerStatus, facts: Partial<Pick<LedgerTask, 'goalId' | 'branch' | 'lastCommit' | 'stepsDone' | 'stopReason' | 'grants' | 'needs' | 'task'>> = {}): Promise<LedgerTask | undefined> {
		return this.update(conversationId, tasks => {
			const task = tasks.find(item => item.id === id || item.goalId === id);
			if (!task || (task.status !== status && !TRANSITIONS[task.status].includes(status))) { return undefined; }
			Object.assign(task, facts, { status, updatedAt: this.now().toISOString() });
			if (status !== 'stopped' && status !== 'waiting-permission' && status !== 'waiting-answer' && facts.stopReason === undefined) { delete task.stopReason; }
			return { ...task };
		});
	}

	/** True when `id` is an open task of this conversation: the only `continues` Lola accepts (R2). */
	async continuable(conversationId: string, id: string): Promise<LedgerTask | undefined> {
		const task = await this.get(conversationId, id);
		return task && ['stopped', 'waiting-permission', 'waiting-answer', 'resumed', 'charter'].includes(task.status) ? task : undefined;
	}
}

/** Outcome of the second opinion (R4). */
export type SecondOpinion = 'agree' | 'disagree' | 'skipped' | 'unavailable';
/** Which rung of the failure ladder produced the decision (R3). */
export type DecisionRung = 'first' | 'corrected' | 'lola' | 'other-provider' | 'buttons' | 'words' | 'none';
export interface DecisionEvent {
	at: string;
	conversationId: string;
	provider: string;
	rung: DecisionRung;
	errors?: string[];
	route?: string;
	continues?: string;
	needs?: string[];
	delivery?: string;
	grantsAccepted?: number;
	grantsRejected?: number;
	secondOpinion?: SecondOpinion;
	disagreements?: string[];
	action: string;
	reason?: string;
}

const LOG_MAX_BYTES = 5 * 1024 * 1024;

/** Append-only decision log (R10): one JSON line per decision, rotated once at 5 MB. */
export class RouteDecisionLog {
	private readonly storage: StorageRoot;
	constructor(storage: StorageRoot) { this.storage = storage; }
	async file(): Promise<string> { return path.join(await resolveRoot(this.storage), 'decisions.jsonl'); }

	async record(event: DecisionEvent): Promise<void> {
		const file = await this.file();
		await fs.mkdir(path.dirname(file), { recursive: true });
		const size = await fs.stat(file).then(stat => stat.size, () => 0);
		if (size > LOG_MAX_BYTES) { await fs.rename(file, file + '.1').catch(() => undefined); }
		await fs.appendFile(file, JSON.stringify(event) + '\n', 'utf8');
	}

	async read(limit = 1000): Promise<DecisionEvent[]> {
		const raw = await fs.readFile(await this.file(), 'utf8').catch(() => '');
		return raw.split('\n').filter(Boolean).slice(-limit).flatMap(line => { try { return [JSON.parse(line) as DecisionEvent]; } catch { return []; } });
	}
}

/** Facts of the moment that a decision depends on; every value is data the Harness already has. */
export interface ContextFacts {
	tasks: readonly LedgerTask[];
	recentUserMessages: ReadonlyArray<{ id: string; text: string }>;
	charter?: string;
	rules?: { allow: readonly string[]; deny: readonly string[]; ask: readonly string[] };
	extensions?: readonly string[];
	git?: { branch?: string; merging?: boolean; dirty?: boolean };
	/** Goals running now in this project, one line each with their state (L6). */
	goals?: readonly string[];
	examples?: readonly string[];
	preferences?: readonly string[];
}

/** The context package (R6): ids, states, exact stop reasons and rules, so the assistant can decide without Lola understanding. */
export function contextPackage(facts: ContextFacts): string {
	const lines: string[] = ['<harness-context>'];
	const open = facts.tasks.filter(task => OPEN_STATUSES.includes(task.status));
	lines.push(open.length ? 'Tasks of this conversation that can continue (use the id in "continues"):' : 'No task of this conversation is open.');
	for (const task of open.slice(-10)) {
		lines.push('- ' + task.id + ' [' + task.status + ']' + (task.branch ? ' branch ' + task.branch : '') + ': ' + task.task.replace(/\s+/g, ' ').slice(0, 300) + (task.stopReason ? ' | stopped because: ' + task.stopReason.slice(0, 300) : ''));
	}
	if (facts.recentUserMessages.length) {
		lines.push('Recent user messages (quote them exactly in "grants"):');
		for (const message of facts.recentUserMessages.slice(-5)) { lines.push('- ' + message.id + ': ' + message.text.replace(/\s+/g, ' ').slice(0, 300)); }
	}
	if (facts.charter) { lines.push('Current charter: ' + facts.charter.slice(0, 600)); }
	if (facts.rules) { lines.push('User rules. allow: ' + (facts.rules.allow.join(', ') || '-') + '; ask: ' + (facts.rules.ask.join(', ') || '-') + '; deny: ' + (facts.rules.deny.join(', ') || '-')); }
	if (facts.extensions?.length) { lines.push('Extensions available: ' + facts.extensions.join(', ')); }
	if (facts.goals?.length) { lines.push('Goals running now:', ...facts.goals.map(item => '- ' + item)); }
	if (facts.git) { lines.push('Git: branch ' + (facts.git.branch ?? 'unknown') + (facts.git.merging ? ', merge in progress' : '') + (facts.git.dirty ? ', uncommitted changes' : '')); }
	if (facts.preferences?.length) { lines.push('Approved user preferences:', ...facts.preferences.map(item => '- ' + item)); }
	if (facts.examples?.length) { lines.push('Similar confirmed past decisions:', ...facts.examples.map(item => '- ' + item)); }
	lines.push('</harness-context>');
	return lines.join('\n');
}
