/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The decision form (Lola master plan, R1). The assistant reads the request with the whole conversation and fills a form
 * with fixed fields; the Harness, which has no model, only validates it like a JSON document (type, length, allowed
 * values) and never interprets free text. The instructions the assistant receives and the validator are generated from
 * the same field table, so they never drift. Unknown fields are ignored; invalid fields produce an exact error list that is
 * returned to the assistant for correction (R3). A form never grants a permission by itself: grants are checked against
 * the user's own messages (R2) and every need still goes through the permission rules.
 */
import { harnessBlock } from './native-roles.ts';

const DECISION_FORM_VERSION = 2;

export type TaskRoute = 'answer' | 'edit' | 'goal';
export type Delivery = 'current-branch' | 'new-branch' | 'pull-request';
/** Permissions a task can ask for; `run:<command>` names one command line. */
export type Need = 'git-fetch' | 'git-merge' | 'git-commit' | 'git-push' | 'pull-request' | 'network' | 'dependency' | `run:${string}`;
/** A permission the user gave in the chat, quoted so the Harness can check it without understanding it (R2). */
export interface Grant { permission: Need; quote: string; messageId?: string }

export interface DecisionForm {
	route: TaskRoute;
	/** What the assistant understood, shown to the user as the visible assumption. */
	reasons: string[];
	/** Files or folders an edit announced it will change; the run is held when it changes others. */
	files?: string[];
	/** The whole task, written by the assistant with everything discussed; it runs instead of the raw last message. */
	task?: string;
	/** Id of a stopped task of this conversation that this message continues. */
	continues?: string;
	needs?: Need[];
	delivery?: Delivery;
	branch?: string;
	grants?: Grant[];
	/** Why the assistant decided this. It never decides anything: it is kept so Lola can learn (teachers, A1). */
	reason?: string;
	target?: number;
	allowProduction?: boolean;
	commits?: boolean;
	skills?: string[];
	/** Version the assistant declared, when it declared one. */
	version?: number;
}

const ROUTES: readonly TaskRoute[] = ['answer', 'edit', 'goal'];
const DELIVERIES: readonly Delivery[] = ['current-branch', 'new-branch', 'pull-request'];
const FIXED_NEEDS = ['git-fetch', 'git-merge', 'git-commit', 'git-push', 'pull-request', 'network', 'dependency'] as const;
const RUN_NEED = /^run:[^\r\n]{1,300}$/;
const BRANCH = /^(?!-)(?!.*\.\.)[\w./-]{1,120}$/;
const ID = /^[\w.:-]{1,120}$/;
const SKILL = /^[a-z0-9][a-z0-9-]{0,60}$/;

const isNeed = (value: unknown): value is Need => typeof value === 'string' && ((FIXED_NEEDS as readonly string[]).includes(value) || RUN_NEED.test(value));
const text = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= max;
/** Project-relative path with forward slashes and no leading `./`. */
export const normalizeFile = (file: string): string => file.trim().replace(/\\/g, '/').replace(/^\.\//, '');

interface FieldSpec {
	/** One line for the assistant's instructions. */
	describe: string;
	/** Error for an invalid value, or undefined when it is valid. */
	check(value: unknown): string | undefined;
}

/** The single source of truth of the form: instructions and validation both come from here. */
const FIELDS: Readonly<Record<string, FieldSpec>> = {
	route: { describe: '"answer", "edit" or "goal" (required)', check: value => ROUTES.includes(value as TaskRoute) ? undefined : 'must be one of ' + ROUTES.join(', ') },
	// Kept as lenient as the original route block: a long summary is cut and invalid file entries are dropped.
	summary: { describe: 'what the user wants, in one sentence (required)', check: value => typeof value === 'string' && value.trim() ? undefined : 'must be a non-empty string' },
	files: { describe: 'paths or folders an edit will change', check: value => Array.isArray(value) ? undefined : 'must be a list of paths' },
	task: { describe: 'for "edit" and "goal": the complete task with everything agreed in the conversation, so it can run without reading the chat (at most 8000 characters)', check: value => text(value, 8000) ? undefined : 'must be a non-empty string of at most 8000 characters' },
	continues: { describe: 'only when this message continues a stopped task listed in the context: its exact id', check: value => typeof value === 'string' && ID.test(value) ? undefined : 'must be a task id from the context' },
	needs: { describe: 'permissions the task will need, from: ' + FIXED_NEEDS.join(', ') + ', or "run:<command>"', check: value => Array.isArray(value) && value.length <= 30 && value.every(isNeed) ? undefined : 'must be a list of: ' + FIXED_NEEDS.join(', ') + ' or "run:<command>"' },
	delivery: { describe: '"current-branch", "new-branch" or "pull-request"', check: value => DELIVERIES.includes(value as Delivery) ? undefined : 'must be one of ' + DELIVERIES.join(', ') },
	branch: { describe: 'branch name for the delivery, when the user named one', check: value => typeof value === 'string' && BRANCH.test(value) ? undefined : 'must be a valid branch name' },
	grants: { describe: 'only when the user explicitly gave a permission in their own message: [{"permission":"git-push","quote":"exact words of the user","messageId":"id from the context"}]', check: value => Array.isArray(value) && value.length <= 10 && value.every(item => !!item && typeof item === 'object' && isNeed((item as Grant).permission) && text((item as Grant).quote, 500) && ((item as Grant).messageId === undefined || (typeof (item as Grant).messageId === 'string' && ID.test((item as Grant).messageId!)))) ? undefined : 'must be a list of {permission, quote, messageId?} with a valid permission and the exact quote' },
	reason: { describe: 'one sentence on why you decided this (at most 300 characters)', check: value => text(value, 300) ? undefined : 'must be one sentence of at most 300 characters' },
	target: { describe: 'coverage goal in percent, only when the user asked for one', check: value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 100 ? undefined : 'must be a number between 1 and 100' },
	allowProduction: { describe: 'true only when the user explicitly allowed touching production code', check: value => typeof value === 'boolean' ? undefined : 'must be true or false' },
	commits: { describe: 'true when the user asked for commits', check: value => typeof value === 'boolean' ? undefined : 'must be true or false' },
	skills: { describe: 'engineering rule sets that apply, by id', check: value => Array.isArray(value) && value.length <= 20 && value.every(item => typeof item === 'string' && SKILL.test(item)) ? undefined : 'must be a list of skill ids' },
	version: { describe: 'the form version, ' + DECISION_FORM_VERSION, check: value => typeof value === 'number' && Number.isInteger(value) && value > 0 ? undefined : 'must be a positive integer' }
};

/** The instructions appended to the read-only decision turn, generated from the field table. */
export const DECISION_FORM_CONTRACT = [
	'Act mode: you decide how this request is handled; the IDE then runs the work with its own agents and enforces permissions. Do not modify files in this turn and do not include a harness-plan block.',
	'Read only what you need to decide. If the message is a question or needs no change, answer it fully. If it needs a focused change, say in one or two sentences what you understood and will change, without implementing it. If it is a large deliverable with several parts (an application or system, several layers, a list of deliverables), say so in one or two sentences.',
	'Short replies such as "yes", "go on" or "I authorize you" usually continue the stopped task in the context: say so with "continues" and write the full task again in "task".',
	'End with exactly one harness-route block. Fields (only "route" and "summary" are required; omit what does not apply):',
	...Object.entries(FIELDS).map(([name, spec]) => '- ' + name + ': ' + spec.describe),
	'```harness-route\n{"version":' + DECISION_FORM_VERSION + ',"route":"edit","summary":"what the user wants, in one sentence","task":"the complete task","files":["src/example.ts"],"reason":"why"}\n```'
].join('\n');

export interface FormResult { form?: DecisionForm; errors: string[] }

/** Validates a parsed block. Unknown fields are ignored; each invalid field gives one exact error. */
export function validateDecisionForm(value: Record<string, unknown> | undefined): FormResult {
	if (!value) { return { errors: ['missing harness-route block with a JSON object'] }; }
	const errors: string[] = [];
	for (const [name, spec] of Object.entries(FIELDS)) {
		const present = value[name] !== undefined && value[name] !== null;
		if (!present) {
			if (name === 'route' || name === 'summary') { errors.push(name + ': required'); }
			continue;
		}
		const error = spec.check(value[name]);
		if (error) { errors.push(name + ': ' + error); }
	}
	if (value.continues !== undefined && value.route === 'answer') { errors.push('continues: an "answer" cannot continue a task'); }
	if (errors.length) { return { errors }; }
	const files = (value.files as unknown[] | undefined)?.filter((file): file is string => text(file, 500)).slice(0, 100).map(normalizeFile);
	const form: DecisionForm = {
		route: value.route as TaskRoute,
		reasons: [(value.summary as string).trim().slice(0, 500)],
		...(files?.length ? { files } : {}),
		...(value.task !== undefined ? { task: (value.task as string).trim() } : {}),
		...(value.continues !== undefined ? { continues: value.continues as string } : {}),
		...(value.needs !== undefined ? { needs: [...new Set(value.needs as Need[])] } : {}),
		...(value.delivery !== undefined ? { delivery: value.delivery as Delivery } : {}),
		...(value.branch !== undefined ? { branch: value.branch as string } : {}),
		...(value.grants !== undefined ? { grants: (value.grants as Grant[]).map(grant => ({ permission: grant.permission, quote: grant.quote, ...(grant.messageId ? { messageId: grant.messageId } : {}) })) } : {}),
		...(value.reason !== undefined ? { reason: (value.reason as string).trim() } : {}),
		...(value.target !== undefined ? { target: value.target as number } : {}),
		...(value.allowProduction !== undefined ? { allowProduction: value.allowProduction as boolean } : {}),
		...(value.commits !== undefined ? { commits: value.commits as boolean } : {}),
		...(value.skills !== undefined ? { skills: value.skills as string[] } : {}),
		...(value.version !== undefined ? { version: value.version as number } : {})
	};
	return { form, errors: [] };
}

/** Reads and validates the form in an assistant answer. */
export function parseDecisionForm(answer: string): FormResult {
	return validateDecisionForm(harnessBlock(answer, 'route'));
}

/** The correction request of the first rung of the ladder (R3): the exact errors, nothing to interpret. */
export function correctionRequest(errors: readonly string[]): string {
	return ['Your harness-route block is missing or invalid. Do not change your decision, only fix the block. Errors:', ...errors.map(error => '- ' + error), 'Reply with only the corrected block.', '```harness-route\n{"version":' + DECISION_FORM_VERSION + ',"route":"...","summary":"..."}\n```'].join('\n');
}

/** A user message the grant can quote: role and id are fixed data, no interpretation. */
export interface QuotableMessage { id: string; role: string; text: string; at: string }

const squash = (value: string): string => value.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Checks each grant against the user's own messages (R2): the quote must appear, by plain text comparison, in a message
 * written by the user after `since` (the last grant already used). Quotes from files, command output, tools or the
 * assistant itself never count, which also stops instructions injected through project files.
 */
export function verifyGrants(grants: readonly Grant[] | undefined, messages: readonly QuotableMessage[], since?: string): { accepted: Grant[]; rejected: Array<{ grant: Grant; reason: string }> } {
	const accepted: Grant[] = [];
	const rejected: Array<{ grant: Grant; reason: string }> = [];
	const users = messages.filter(message => message.role === 'user' && (!since || message.at > since));
	for (const grant of grants ?? []) {
		const quote = squash(grant.quote);
		if (quote.length < 2) { rejected.push({ grant, reason: 'quote-too-short' }); continue; }
		const candidates = grant.messageId ? users.filter(message => message.id === grant.messageId) : users;
		if (grant.messageId && !candidates.length) { rejected.push({ grant, reason: 'message-not-from-user' }); continue; }
		if (candidates.some(message => squash(message.text).includes(quote))) { accepted.push(grant); }
		else { rejected.push({ grant, reason: 'quote-not-found' }); }
	}
	return { accepted, rejected };
}

/** Delivery and git needs: the fields with effect outside the machine or hard to undo (R4). */
const IMPACT_NEEDS: readonly Need[] = ['git-push', 'pull-request', 'git-merge'];

/** True when the form proposes something that deserves a second, independent opinion (R4). */
export function needsSecondOpinion(form: DecisionForm, context: { dirty?: boolean } = {}): boolean {
	return !!form.grants?.length
		|| form.delivery === 'pull-request'
		|| (form.delivery === 'current-branch' && !!context.dirty)
		|| !!form.needs?.some(need => IMPACT_NEEDS.includes(need));
}

const gitNeeds = (form: DecisionForm): string => (form.needs ?? []).filter(need => need.startsWith('git-') || need === 'pull-request').sort().join(',');
const grantSet = (form: DecisionForm): string => [...new Set((form.grants ?? []).map(grant => grant.permission))].sort().join(',');

/** The critical fields where the two opinions disagree (R4); empty when they agree. */
export function disagreements(first: DecisionForm, second: DecisionForm): string[] {
	const fields: Array<[string, (form: DecisionForm) => string]> = [
		['route', form => form.route], ['continues', form => form.continues ?? ''], ['grants', grantSet],
		['delivery', form => form.delivery ?? ''], ['needs', gitNeeds]
	];
	return fields.filter(([, read]) => read(first) !== read(second)).map(([name]) => name);
}

/** The text the task runs with: the assistant's full task when it wrote one, the raw message otherwise (compatibility). */
export function taskText(form: DecisionForm | undefined, rawMessage: string): string {
	return form?.task?.trim() || rawMessage;
}
