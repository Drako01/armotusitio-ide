/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Delivery (block R, decision D7). Work happens in a managed worktree on `harness/<slug>`, created from the base commit,
 * so the user's checkout and uncommitted changes are never touched. Only the orchestrator commits; a `branch-and-pr` charter
 * then pushes and opens the pull request through the structured git tools, under the user's permissions.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { managedGit } from './native-worktree-checkpoint.ts';
import type { DoneResult } from './native-dod.ts';
import type { GoalState } from './native-goal-journal.ts';
import type { Spec } from './native-roles.ts';

export interface Delivery {
	root: string; branch: string; base: string; worktree: string;
	/** Branch the user was on when the goal started, the base of its pull request; absent on a detached HEAD. */
	baseBranch?: string;
}

const git = (root: string, args: string[]) => managedGit(root, args, { failure: 'HARNESS_WORKTREE_GIT_FAILED', maxBuffer: 4 * 1024 * 1024 });

/** `harness/<slug>`: lowercase ASCII words of the objective, bounded. */
export function deliverySlug(objective: string): string {
	const slug = objective.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '');
	return slug || 'objetivo';
}

/** A new branch and worktree from the base commit; the user's checkout is not modified. */
export async function createDelivery(root: string, storage: string, objective: string): Promise<Delivery> {
	const base = await git(root, ['rev-parse', '--verify', 'HEAD']);
	const baseBranch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => undefined);
	let branch = 'harness/' + deliverySlug(objective);
	for (let suffix = 2; await git(root, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch]).then(() => true, () => false); suffix++) { branch = 'harness/' + deliverySlug(objective) + '-' + suffix; }
	await fs.mkdir(storage, { recursive: true, mode: 0o700 });
	const worktree = path.join(await fs.realpath(storage), branch.replace('/', '-'));
	await git(root, ['worktree', 'add', '-b', branch, worktree, base]);
	return { root, branch, base, worktree: await fs.realpath(worktree), ...(baseBranch ? { baseBranch } : {}) };
}

/** Where a goal on the user's own branch can go back to (R8): the commit it started from and, with uncommitted work, a stash commit of it. */
export interface RestorePoint { branch?: string; head: string; ref: string; work?: string }

/**
 * R8: before a goal works on the current branch, its starting point is kept under `refs/harness/restore/<id>` without touching
 * the tree or the index. Uncommitted work is saved with `git stash create` (a commit nothing references, kept by the ref).
 * During a merge with unresolved files git cannot make that commit; the point then keeps the HEAD only and says so.
 * A repository without commits has no point to keep.
 */
export async function saveRestorePoint(root: string, id: string): Promise<RestorePoint | undefined> {
	const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => undefined);
	if (!head) { return undefined; }
	const branch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => undefined);
	const work = await git(root, ['stash', 'create', 'harness restore point ' + id]).catch(() => '') || undefined;
	const ref = 'refs/harness/restore/' + id.replace(/[^a-z0-9-]/gi, '-');
	await git(root, ['update-ref', ref, work ?? head]);
	return { head, ref, ...(branch ? { branch } : {}), ...(work ? { work } : {}) };
}

/** A structured git tool bound to the delivery's worktree, with its guards and permission cards. */
export type DeliveryGitTool = (name: 'git_push' | 'git_pr_upsert', input: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;
export interface PublishedDelivery { pushed: boolean; pullRequest?: string; /** Tool refusal or failure, as the tool reported it. */ error?: string }

/**
 * Push the delivery branch and open or update its pull request against the branch the user started from. A detached
 * start has no base to assume: the branch is pushed and the result says so. Nothing is forced and nothing is merged.
 */
export async function publishDelivery(delivery: Delivery, tool: DeliveryGitTool, pullRequest: { title: string; body: string }): Promise<PublishedDelivery> {
	const pushed = await tool('git_push', {});
	if (pushed.isError) { return { pushed: false, error: pushed.text }; }
	if (!delivery.baseBranch) { return { pushed: true, error: 'no-base-branch' }; }
	const opened = await tool('git_pr_upsert', { base: delivery.baseBranch, title: pullRequest.title, body: pullRequest.body });
	return opened.isError ? { pushed: true, error: opened.text } : { pushed: true, pullRequest: opened.text };
}

/** One Conventional Commit for what the step changed; nothing is committed when nothing changed. */
export async function commitStep(delivery: Delivery, message: string): Promise<string | undefined> {
	await git(delivery.worktree, ['add', '-A']);
	if (!(await git(delivery.worktree, ['diff', '--cached', '--name-only']))) { return undefined; }
	await git(delivery.worktree, ['commit', '--no-verify', '-m', message]);
	return git(delivery.worktree, ['rev-parse', 'HEAD']);
}

/** Commit message in the project's format (Conventional Commits by default). */
export function commitMessage(kind: 'feat' | 'fix' | 'test' | 'refactor' | 'chore', title: string): string {
	return kind + ': ' + title.replace(/\s+/g, ' ').trim().replace(/^./, char => char.toLowerCase()).slice(0, 72);
}

/** Files the branch changed, to check before integrating it into the user's checkout. */
export async function deliveryFiles(delivery: Delivery): Promise<string[]> {
	return (await git(delivery.root, ['diff', '--name-only', delivery.base, delivery.branch])).split('\n').filter(Boolean);
}

/**
 * Accept: fast-forward the user's branch when nothing the delivery touches has uncommitted user changes.
 * Otherwise nothing is integrated and the user is offered the pull request (never a stash, never a discard).
 */
export async function acceptDelivery(delivery: Delivery): Promise<{ integrated: boolean; conflicts: string[] }> {
	const touched = new Set(await deliveryFiles(delivery));
	// Raw output: trimming would eat the leading status column of the first entry.
	const status = await managedGit(delivery.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { failure: 'HARNESS_WORKTREE_GIT_FAILED', maxBuffer: 4 * 1024 * 1024, raw: true });
	const dirty = status.split('\0').map(entry => entry.slice(3)).filter(Boolean);
	const conflicts = dirty.filter(file => touched.has(file));
	if (conflicts.length) { return { integrated: false, conflicts }; }
	await git(delivery.root, ['merge', '--ff-only', delivery.branch]);
	await discardDelivery(delivery, false);
	return { integrated: true, conflicts: [] };
}

/** Discard: remove the worktree and, unless it was integrated, the branch. The user's changes are not touched. */
export async function discardDelivery(delivery: Delivery, deleteBranch = true): Promise<void> {
	await git(delivery.root, ['worktree', 'remove', '--force', delivery.worktree]);
	if (deleteBranch) { await git(delivery.root, ['branch', '-D', delivery.branch]); }
}

export interface DeliveryContent { state: GoalState; spec?: Spec; done?: DoneResult[]; files: string[]; reviewNotes?: string[]; card?: string }

/** The delivery package: what was done and why, criteria with evidence, the Definition of Done, metrics and pending work. */
export function deliveryPackage(content: DeliveryContent): string {
	const { state } = content;
	const metrics = state.steps.map(step => step.metric).filter((value): value is number => value !== undefined);
	const lines = [
		'# Entrega: ' + state.charter.objective.split('\n')[0].slice(0, 120), '',
		'**Estado:** ' + state.status + (state.reason ? ' (' + state.reason + ')' : ''), '',
		'## Qu\u00e9 se hizo', ...state.steps.map(step => '- ' + step.title + (step.provider ? ' (' + step.provider + ')' : '') + ' — ' + step.status + (step.metric === undefined ? '' : ' · m\u00e9trica ' + step.metric)), ''
	];
	if (state.baseline !== undefined) { lines.push('## M\u00e9tricas', '- Antes: ' + state.baseline, '- Despu\u00e9s: ' + (metrics.at(-1) ?? state.baseline), ''); }
	if (content.spec?.criteria.length) { lines.push('## Criterios de aceptaci\u00f3n', ...content.spec.criteria.map(criterion => '- ' + criterion.id + ': ' + criterion.then), ''); }
	if (content.done) { lines.push('## Definici\u00f3n de Terminado', ...content.done.map(item => '- ' + ({ passed: '\u2705', failed: '\u274c', 'not-applicable': '\u2796', pending: '\u23f3' }[item.status]) + ' ' + item.title + (item.evidence ? ' — ' + item.evidence : '') + (item.reason ? ' — ' + item.reason : '')), ''); }
	if (content.reviewNotes?.length) { lines.push('## Revisi\u00f3n', ...content.reviewNotes.map(note => '- ' + note), ''); }
	const assumptions = [...state.charter.assumptions, ...(content.spec?.assumptions ?? [])];
	if (assumptions.length) { lines.push('## Supuestos', ...assumptions.map(item => '- ' + item), ''); }
	if (content.spec?.risks.length) { lines.push('## Riesgos residuales', ...content.spec.risks.map(item => '- ' + item), ''); }
	lines.push('## Archivos cambiados', ...content.files.map(file => '- `' + file + '`'), '', '## C\u00f3mo probarlo', '- Revis\u00e1 el diff de la rama y corr\u00e9 las verificaciones del proyecto.');
	return lines.join('\n') + '\n';
}

/** Pull request description following the project rules (for example, only the key of the card that the PR closes). */
export function pullRequestDescription(content: DeliveryContent): string {
	const summary = content.state.steps.filter(step => step.status === 'done').map(step => '- ' + step.title).join('\n');
	return (content.card ? content.card + '\n\n' : '') + '## Resumen\n' + (summary || '- ' + content.state.charter.objective.slice(0, 200)) + '\n\n## Verificaci\u00f3n\n' +
		(content.done ?? []).map(item => '- ' + item.title + ': ' + item.status).join('\n') + '\n';
}
