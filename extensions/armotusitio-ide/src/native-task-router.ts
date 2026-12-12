/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Route of an Act request. The assistant reads the request with the whole conversation and decides how it is handled;
 * the Harness, which has no model, only distributes that decision to its existing paths and enforces their limits. A
 * decision never grants a permission: the composer mode, the permission broker and the scope check below still apply.
 */
import { DECISION_FORM_CONTRACT, normalizeFile as normalize, parseDecisionForm, type DecisionForm, type TaskRoute } from './native-decision-form.ts';
import { isSensitiveGitPath } from './native-git-tools.ts';

export type { TaskRoute };
/** The routing decision is the decision form (R1); the original fields keep their meaning. */
export type TaskRouting = DecisionForm;

/** Appended to the read-only turn of an Act request: the assistant decides, it does not implement in this turn. */
export const ROUTE_CONTRACT = DECISION_FORM_CONTRACT;

const ROUTE_BLOCK = /```harness-route[ \t]*\r?\n[\s\S]*?\r?\n```/g;

/** The assistant's decision, or undefined when its answer carries no valid `harness-route` block. */
export function parseRouteDecision(answer: string): TaskRouting | undefined {
	return parseDecisionForm(answer).form;
}

/** The answer as the user reads it: the decision block is for the Harness. */
export function withoutRouteBlock(answer: string): string {
	return answer.replace(ROUTE_BLOCK, '').trim();
}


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
