/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Route of an Act request. The assistant reads the request with the whole conversation and decides how it is handled;
 * the Harness, which has no model, only distributes that decision to its existing paths and enforces their limits. A
 * decision never grants a permission: the composer mode, the permission broker and the scope check below still apply.
 */
import { harnessBlock } from './native-roles.ts';
import { isSensitiveGitPath } from './native-git-tools.ts';

export type TaskRoute = 'answer' | 'edit' | 'goal';
export interface TaskRouting {
	route: TaskRoute;
	/** What the assistant understood, shown to the user as the visible assumption. */
	reasons: string[];
	/** Files or folders an edit announced it will change; the run is held when it changes others. */
	files?: string[];
}

/** Appended to the read-only turn of an Act request: the assistant decides, it does not implement in this turn. */
export const ROUTE_CONTRACT = [
	'Act mode: you decide how this request is handled; the IDE then runs the work with its own agents and enforces permissions. Do not modify files in this turn and do not include a harness-plan block.',
	'Read only what you need to decide. If the message is a question or needs no change, answer it fully. If it needs a focused change, say in one or two sentences what you understood and will change, without implementing it. If it is a large deliverable with several parts (an application or system, several layers, a list of deliverables), say so in one or two sentences.',
	'End with exactly one block. "route" is "answer", "edit" or "goal"; "files" lists the paths or folders an edit will change:',
	'```harness-route\n{"route":"edit","summary":"what the user wants, in one sentence","files":["src/example.ts"]}\n```'
].join('\n');

const ROUTES: ReadonlySet<string> = new Set(['answer', 'edit', 'goal']);
const ROUTE_BLOCK = /```harness-route[ \t]*\r?\n[\s\S]*?\r?\n```/g;

/** The assistant's decision, or undefined when its answer carries no valid `harness-route` block. */
export function parseRouteDecision(answer: string): TaskRouting | undefined {
	const value = harnessBlock(answer, 'route');
	if (!value || !ROUTES.has(value.route as string) || typeof value.summary !== 'string' || !value.summary.trim()) { return undefined; }
	const files = Array.isArray(value.files) ? value.files.filter((file): file is string => typeof file === 'string' && !!file.trim() && file.length <= 500).slice(0, 100).map(normalize) : [];
	return { route: value.route as TaskRoute, reasons: [value.summary.trim().slice(0, 500)], ...(files.length ? { files } : {}) };
}

/** The answer as the user reads it: the decision block is for the Harness. */
export function withoutRouteBlock(answer: string): string {
	return answer.replace(ROUTE_BLOCK, '').trim();
}

const normalize = (file: string): string => file.trim().replace(/\\/g, '/').replace(/^\.\//, '');

/** Database migrations, schemas, CI workflows and environment files: a direct edit that did not announce them is held. */
const DELICATE = /(?:^|\/)(?:\.github\/workflows\/|migrations?\/|prisma\/schema\.prisma$|schema\.sql$|\.env(?:\.[^/]*)?$)/i;

/** True when `file` is one of the announced files or inside an announced folder (a trailing `*` is a folder too). */
function announced(file: string, scope: readonly string[]): boolean {
	return scope.some(entry => {
		const base = entry.replace(/\*.*$/, '').replace(/\/+$/, '');
		return !!base && (file === base || file.startsWith(base + '/'));
	});
}

/**
 * What a direct edit changed beyond what the assistant announced: files outside the announced scope (only when it
 * announced one) and delicate files it did not announce. Secrets are always reported, announced or not.
 */
export function scopeOverrun(scope: readonly string[], changed: readonly string[]): { outside: string[]; delicate: string[] } {
	const outside: string[] = [];
	const delicate: string[] = [];
	for (const raw of changed) {
		const file = normalize(raw);
		const isAnnounced = announced(file, scope);
		if (isSensitiveGitPath(file) || (DELICATE.test(file) && !isAnnounced)) { delicate.push(file); }
		else if (scope.length && !isAnnounced) { outside.push(file); }
	}
	return { outside, delicate };
}
