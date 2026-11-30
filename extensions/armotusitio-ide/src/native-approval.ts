/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Approval requests of the tool server (plan r6). When a permission verdict is `ask`, `ats-runner` sends the request through
 * the run's channel to the extension, which shows a card in the chat and answers with the user's choice. Anything other than
 * an explicit yes (no channel, no UI, timeout, cancellation, error) is a denial: this module fails closed.
 */
import { callToolChannel } from './native-tool-server.ts';
import { familyRule, globalRuleAllowed, suggestRule, whyNotRemembered } from './native-permissions.ts';
import { redactSecrets } from './native-redact.ts';
import { MAX_SURFACES, surfaceDetail } from './native-exec-surfaces.ts';
import type { ApprovalAnswer, ApprovalRequest, PermissionRequest } from './native-permissions-types.ts';

/** Without an answer the request is denied after this long. */
export const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
export const APPROVAL_ANSWERS: readonly ApprovalAnswer[] = ['once', 'task', 'session', 'always', 'family', 'global', 'deny'];
/** Answers that reach beyond this one action; each needs a rule to remember. */
export const REMEMBERING_ANSWERS: readonly ApprovalAnswer[] = ['task', 'session', 'always', 'family', 'global'];
/** Longest command line a card shows in full (in lines of 300 characters); a longer one is refused instead of shown cut. */
export const MAX_SHOWN_COMMAND = 3000;

/** What the tool server asks; the extension assigns the id. */
export type ApprovalDraft = Omit<ApprovalRequest, 'id'>;
/** The structured fields the extension derives the "always" rule from; the runner's own `rule` is only a hint and is never trusted. */
export interface ApprovalSubject {
	host?: string; server?: string; tool?: string; command?: string; args?: string[]; cwd?: string; path?: string; repo?: string; branch?: string; from?: string; base?: string; prTitle?: string; prBody?: string; action?: string;
	/** Executable surfaces (`package.json (scripts)`, `Makefile`...) changed since the user last approved what a command runs (audit P02). */
	surfaces?: string[];
}
export type ApprovalAsk = (request: ApprovalDraft & ApprovalSubject) => Promise<ApprovalAnswer>;

const MAX_PENDING_ARGS = 100;
/** Longest PR description the git tool accepts and an approval card carries; long enough for a summary, test plan and checklist. */
export const MAX_PR_BODY_LENGTH = 8000;

/** The permission request an approval is about, rebuilt from structured fields; `undefined` when they are missing or malformed. */
function subjectRequest(draft: Partial<ApprovalDraft> & ApprovalSubject): PermissionRequest | undefined {
	switch (draft.kind) {
		case 'run': {
			const { command, args, cwd } = draft;
			if (typeof command !== 'string' || !command || (cwd !== undefined && typeof cwd !== 'string') || !Array.isArray(args) || args.length > MAX_PENDING_ARGS ||
				!args.every(arg => typeof arg === 'string') || [command, ...args].join(' ').length > MAX_SHOWN_COMMAND) { return undefined; }
			return { kind: 'run', command, args, cwd: cwd ?? '.' };
		}
		case 'edit': return typeof draft.path === 'string' && draft.path ? { kind: 'edit', path: draft.path } : undefined;
		case 'web': return typeof draft.host === 'string' && draft.host.length > 0 && draft.host.length <= 253 ? { kind: 'web', host: draft.host } : undefined;
		case 'mcp': return [draft.server, draft.tool].every(value => typeof value === 'string' && value.length > 0 && value.length <= 100) ? { kind: 'mcp', server: draft.server!, tool: draft.tool! } : undefined;
		case 'git_commit': return { kind: 'git_commit', branch: '', files: [], message: '' };
		case 'git_push': return { kind: 'git_push', branch: '', remote: '' };
		case 'git_fetch': return { kind: 'git_fetch', remote: '' };
		case 'git_branch_create': {
			if (![draft.repo, draft.branch, draft.from].every(value => typeof value === 'string' && value.length > 0 && value.length <= 250)) { return undefined; }
			return { kind: 'git_branch_create', repo: draft.repo!, branch: draft.branch!, from: draft.from! };
		}
		case 'git_pr_upsert': {
			if (![draft.repo, draft.branch, draft.base, draft.prTitle].every(value => typeof value === 'string' && value.length > 0 && value.length <= 250) ||
				typeof draft.prBody !== 'string' || draft.prBody.length > MAX_PR_BODY_LENGTH || !/^(?:create|update #[1-9][0-9]*)$/.test(draft.action ?? '')) { return undefined; }
			return { kind: 'git_pr_upsert', repo: draft.repo!, branch: draft.branch!, base: draft.base!, title: draft.prTitle!, body: draft.prBody };
		}
		default: return undefined;
	}
}

/**
 * A value that can be shown as an approval card, or `undefined`. The extension validates what the runner process sends and
 * computes the "always" rule itself from the structured subject (a runner could otherwise show one thing and persist another).
 * An empty `rule` means the action cannot be remembered. A command's lines are rebuilt from the same subject so card and rule agree.
 * `root` is the project the run belongs to, known by the extension: git approvals are remembered only for it.
 */
export function parseApprovalDraft(value: unknown, root?: string): ApprovalDraft | undefined {
	const draft = (value ?? {}) as Partial<ApprovalDraft> & ApprovalSubject;
	if (typeof draft.title !== 'string' || !Array.isArray(draft.detail) || draft.detail.length > 12 || !draft.detail.every(line => typeof line === 'string')) { return undefined; }
	const request = subjectRequest(draft);
	if (!request) { return undefined; }
	const surfaces = draft.surfaces;
	if (surfaces !== undefined && (request.kind !== 'run' || !Array.isArray(surfaces) || !surfaces.length || surfaces.length > MAX_SURFACES ||
		!surfaces.every(item => typeof item === 'string' && item.length > 0 && item.length <= 300))) { return undefined; }
	// A command is shown whole (inline code, a compound line): what the user approves is exactly what runs.
	const detail = request.kind === 'run'
		? [...([request.command, ...request.args].join(' ').match(/[\s\S]{1,300}/g) ?? ['']).map((part, index) => (index ? '\u2026 ' : 'command: ') + part), 'cwd: ' + request.cwd.slice(0, 300), ...(surfaces ? surfaceDetail(surfaces) : [])]
		: request.kind === 'git_branch_create'
			? ['repository: ' + request.repo, 'new branch: ' + request.branch, 'from: ' + request.from]
			: request.kind === 'git_pr_upsert'
				? ['repository: ' + request.repo, 'head: ' + request.branch, 'base: ' + request.base, 'action: ' + draft.action, 'title: ' + request.title,
				...((request.body.match(/[\s\S]{1,300}/g) ?? ['']).map((part, index) => 'body ' + (index + 1) + ': ' + part))]
				: draft.detail.map(line => line.slice(0, 400));
	// Accepting a config change of the repository is about this run only: it is never remembered.
	// A changed definition is approved as shown, once: a remembered rule must never pre-approve content nobody has seen.
	const suggested = draft.action === 'repo-drift' || surfaces ? '' : suggestRule(request, root);
	const rule = redactSecrets(suggested) === suggested ? suggested : '';
	const noRemember = rule ? undefined : whyNotRemembered(request, root) ?? 'inexact';
	const family = rule ? familyRule(request, root) : '';
	return {
		kind: request.kind, title: redactSecrets(draft.title.slice(0, 200)), rule, detail: detail.map(redactSecrets), ...(noRemember ? { noRemember } : {}),
		...(rule && globalRuleAllowed(request, root) ? { global: true } : {}), ...(family && redactSecrets(family) === family ? { family } : {}),
		...(draft.action === 'repo-drift' ? { drift: true } : {})
	};
}

/** Asks through the run's channel. The client waits slightly longer than the extension, which answers `deny` on its own timeout. */
export function channelApprover(channel: { address: string; token: string }, timeoutMs = APPROVAL_TIMEOUT_MS): ApprovalAsk {
	return async request => {
		const answer = await callToolChannel(channel.address, channel.token, 'approval', request, timeoutMs + 5000);
		return APPROVAL_ANSWERS.includes(answer as ApprovalAnswer) ? answer as ApprovalAnswer : 'deny';
	};
}

/** `undefined` when the user approved; otherwise the `DENIED: <reason>` text the model receives. */
export async function requestApproval(ask: ApprovalAsk | undefined, request: ApprovalDraft & ApprovalSubject): Promise<string | undefined> {
	if (!ask) { return 'DENIED: this run has no way to ask the user'; }
	try {
		const answer = await ask(request);
		// The extension owns the rule (it rebuilds it with the project root) and only offers a reaching answer when one exists,
		// so a reaching answer still needs an exact local rule: nothing permanent is ever granted for an action that cannot be remembered.
		return answer === 'once' || answer === 'task' || answer === 'session' || ((answer === 'always' || answer === 'family' || answer === 'global') && !!request.rule) ? undefined : 'DENIED: the user did not allow it';
	} catch (error) {
		return (error as Error).message === 'HARNESS_TIMEOUT' ? 'DENIED: the user did not answer in time' : 'DENIED: the approval could not be requested';
	}
}
