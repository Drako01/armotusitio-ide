/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Real ports of the goal orchestrator (blocks L, M, O): guarded agent runs with the command tool server, the project's
 * gates and metric run through the same command policy, git state, and feed items. No `vscode` here: the integration
 * injects the guarded launcher and the user prompts.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentOutcome } from './native-agent-execution.ts';
import type { NativeProvider } from './native-providers.ts';
import type { ActivityFeed, ActivityItem } from './native-activity-feed.ts';
import { captureWorkingTree, diffWorkingTree, type RunDiffSummary } from './native-run-diff.ts';
import { createCommandPolicy, type CommandPolicyConfig } from './native-command-policy.ts';
import { runCommand } from './native-command-runner.ts';
import { surfaceDetail, type ExecSurfaceGuard } from './native-exec-surfaces.ts';
import { parseMetric } from './native-goal-metric.ts';
import { captureRefs, editConflicts, gitBlockers } from './native-user-activity.ts';
import { gitOutput } from './native-git.ts';
import type { GoalPorts } from './native-orchestrator.ts';
import type { GoalCharter } from './native-goal.ts';
import type { DecisionForm } from './native-decision-form.ts';
import type { GoalState } from './native-goal-journal.ts';
import type { DoneItem } from './native-dod.ts';
import type { GoalRole } from './native-roles.ts';
import { selectNativeWave, type Gate } from './native-harness.ts';

export interface GoalRuntimeDeps {
	/** Project root the goal works in (the user's checkout, or the delivery worktree). */
	root: string;
	projectName: string;
	charter: GoalCharter;
	/** The guarded launcher of the integration: trust, fence, lease, quota and the `ats-runner` tool server. */
	launch(request: { provider: NativeProvider; readOnly: boolean; instruction: string; resumeSession?: string; maxTurns: number }): Promise<AgentOutcome>;
	/** Verification gates of the project as commands; empty when the project's own Harness verifies. */
	gates: Gate[];
	policy: CommandPolicyConfig;
	/** Executable surfaces the user accepted (audit P02): a gate or metric whose definition changed is refused; nobody can be asked mid-goal. */
	surfaces?: ExecSurfaceGuard;
	env: NodeJS.ProcessEnv;
	logDirectory: string;
	ask(questions: string[]): Promise<string[] | undefined>;
	feed?: ActivityFeed;
	goalId: string;
	definitionOfDone: DoneItem[];
	stopRequested(): 'pause' | 'stop' | undefined;
	/** Project-relative files the user saved in the editor; cleared when a step starts (block O). */
	userSaved?: Set<string>;
	/** After each accepted step of a branch delivery, the orchestrator commits it. */
	afterStep?(state: GoalState): Promise<void>;
}

/** Unified diff of a step: `git diff` for tracked files and the content of new files, for the integrity guards. */
export async function stepPatch(root: string, diff: RunDiffSummary): Promise<string> {
	const parts: string[] = [];
	for (const file of diff.files) {
		if (file.change === 'added') {
			const content = await fs.readFile(path.join(root, file.path), 'utf8').catch(() => '');
			parts.push('diff --git a/' + file.path + ' b/' + file.path + '\nnew file mode 100644\n--- /dev/null\n+++ b/' + file.path + '\n' + content.split('\n').slice(0, 5000).map(line => '+' + line).join('\n'));
		} else {
			parts.push((await gitOutput(root, ['diff', '--no-ext-diff', 'HEAD', '--', file.path]).catch(() => Buffer.alloc(0))).toString('utf8'));
		}
	}
	return parts.join('\n');
}

const STATE_LABEL: Record<GoalState['status'], ActivityItem['state']> = { queued: 'queued', running: 'running', paused: 'paused', waiting: 'paused', blocked: 'blocked', completed: 'completed', failed: 'failed', cancelled: 'cancelled', interrupted: 'interrupted' };

/** Feed items for a goal and its steps (block AC): one line each, actions on the goal. */
export function goalActivityItems(state: GoalState, projectName: string): ActivityItem[] {
	const id = 'goal:' + state.goalId;
	const at = Date.parse(state.updatedAt);
	const waiting = state.status === 'waiting';
	const current = state.steps.at(-1);
	const metrics = state.steps.map(step => step.metric).filter((value): value is number => value !== undefined);
	const active = ['running', 'waiting', 'queued'].includes(state.status);
	return [
		{
			id, kind: 'goal', project: projectName, title: state.charter.objective.split('\n')[0].slice(0, 120), state: STATE_LABEL[state.status], startedAt: Date.parse(state.steps[0]?.startedAt ?? state.updatedAt), updatedAt: at, origin: 'this-window',
			...(waiting ? { needs: 'answer' as const } : state.status === 'blocked' ? { needs: 'decision' as const } : {}),
			...(current ? { step: { index: state.steps.length, total: Math.max(state.steps.length, state.charter.budget.maxRuns), label: current.title, ...(current.role ? { agent: current.role } : {}) } } : {}),
			detail: [state.baseline !== undefined ? 'm\u00e9trica ' + state.baseline + ' → ' + (metrics.at(-1) ?? state.baseline) : '', state.reason ?? ''].filter(Boolean).join(' · '),
			actions: waiting ? ['answer', 'stop'] : active ? ['open', 'stop'] : state.status === 'paused' || state.status === 'interrupted' || state.status === 'blocked' ? ['continue', 'open'] : ['open']
		},
		...state.steps.slice(-5).map((step): ActivityItem => ({
			id: id + ':' + step.index, parentId: id, kind: 'step', project: projectName, title: step.title, startedAt: Date.parse(step.startedAt), updatedAt: Date.parse(step.endedAt ?? step.startedAt), origin: 'this-window',
			state: step.status === 'running' ? 'running' : step.status === 'done' ? 'completed' : step.status === 'rejected' ? 'blocked' : 'failed',
			...(step.rejection ? { detail: step.rejection.join(', ').slice(0, 200) } : step.metric !== undefined ? { detail: 'm\u00e9trica ' + step.metric } : {}), actions: []
		}))
	];
}

export function createGoalPorts(deps: GoalRuntimeDeps): GoalPorts {
	const policy = createCommandPolicy(deps.policy);
	let handedOver = 0;
	const runPolicy = async (command: string, args: string[], cwd: string) => {
		const decision = policy.decide(command, args, cwd);
		// A gate or metric command still goes through the floor: configuration never bypasses it.
		if (decision.allowed === false) { return { exitCode: 1, output: 'POLICY_DENIED: ' + decision.reason, timedOut: false }; }
		const changed = await deps.surfaces?.check(command, args);
		if (changed) { return { exitCode: 1, output: ['POLICY_DENIED: exec-surface-changed', ...surfaceDetail(changed.changes), 'Next: report these files; the user reviews them and runs the command from the chat, which shows them for approval.'].join('\n'), timedOut: false }; }
		return runCommand({ root: deps.root, cwd: decision.cwd, command, args, env: deps.env, logDirectory: deps.logDirectory, timeoutSec: 1800 });
	};
	return {
		async runAgent(request: { role: GoalRole; provider: NativeProvider; instruction: string; readOnly: boolean; resumeSession?: string }) {
			const before = request.readOnly ? undefined : await captureWorkingTree(deps.root);
			if (!request.readOnly) { deps.userSaved?.clear(); }
			const agent = await deps.launch({ provider: request.provider, readOnly: request.readOnly, instruction: request.instruction, maxTurns: deps.charter.budget.maxTurnsPerRun, ...(request.resumeSession ? { resumeSession: request.resumeSession } : {}) });
			const diff = before ? diffWorkingTree(before, await captureWorkingTree(deps.root)) : { available: true, files: [], count: 0 };
			return { agent, diff, patch: before ? await stepPatch(deps.root, diff) : '' };
		},
		async verify() {
			if (!deps.gates.length) { return { status: 'skipped' as const, gates: [] }; }
			const status = new Map<string, 'passed' | 'failed'>();
			while (status.size < deps.gates.length) {
				const ready = deps.gates.filter(gate => !status.has(gate.id) && (gate.dependsOn ?? []).every(id => status.has(id)));
				if (!ready.length) { throw Error('HARNESS_DEPENDENCY_UNRESOLVED'); }
				const runnable = ready.filter(gate => {
					if (gate.dependsOn?.some(id => status.get(id) === 'failed')) { status.set(gate.id, 'failed'); return false; }
					return true;
				});
				const wave = runnable[0]?.parallelSafe === true ? selectNativeWave(runnable) : runnable.slice(0, 1);
				const settled = await Promise.allSettled(wave.map(gate => runPolicy(gate.executable, gate.args, gate.cwd ?? '.')));
				settled.forEach((result, index) => status.set(wave[index].id, result.status === 'fulfilled' && result.value.exitCode === 0 ? 'passed' : 'failed'));
			}
			const gates = deps.gates.map(gate => ({ id: gate.id, status: status.get(gate.id)! }));
			return { status: gates.every(gate => gate.status === 'passed') ? 'passed' as const : 'failed' as const, gates };
		},
		...(deps.charter.metric ? {
			async measure() {
				const metric = deps.charter.metric!;
				const result = await runPolicy(metric.command, metric.args, metric.cwd);
				return parseMetric(metric.parse, result.output);
			}
		} : {}),
		refs: () => captureRefs(deps.root),
		blockers: () => gitBlockers(deps.root),
		ask: questions => deps.ask(questions),
		publish(state) {
			if (deps.feed) {
				const items = goalActivityItems(state, deps.projectName);
				const ids = new Set(items.map(item => item.id));
				deps.feed.retain(item => !item.id.startsWith('goal:' + state.goalId) || ids.has(item.id));
				items.forEach(item => deps.feed!.publish(item));
			}
			// Publish runs after every journal entry; each accepted step is handed over exactly once.
			const last = state.steps.at(-1);
			if (deps.afterStep && last?.status === 'done' && last.index !== handedOver) { handedOver = last.index; void deps.afterStep(state); }
		},
		now: () => Date.now(),
		stopRequested: () => deps.stopRequested(),
		userConflicts: files => deps.userSaved ? editConflicts(files, deps.userSaved) : [],
		definitionOfDone: deps.definitionOfDone
	};
}

/** The coverage metric command of the project the request names (or the only Go project). */
function coverageMetric(text: string, ecosystems: ReadonlyArray<{ path: string; ecosystem: string }>): GoalCharter['metric'] | undefined {
	const go = ecosystems.find(project => project.ecosystem === 'go' && (text.includes(project.path) || ecosystems.length === 1)) ?? ecosystems.find(project => project.ecosystem === 'go');
	return go ? { command: 'go', args: ['test', './...', '-count=1', '-cover'], cwd: go.path, parse: 'go-coverage' } : undefined;
}

export type GoalOptions = ReturnType<typeof inferGoalOptions>;

/**
 * Charter options from the decision form (L1). Each field the assistant filled wins; a field it left out falls back to
 * the words matched by `inferGoalOptions`, which stays as the last resort (master plan 2.1).
 */
export function formGoalOptions(form: Pick<DecisionForm, 'target' | 'allowProduction' | 'delivery' | 'task'> | undefined, inferred: GoalOptions, ecosystems: ReadonlyArray<{ path: string; ecosystem: string }> = []): GoalOptions {
	if (!form) { return inferred; }
	const metric = form.target !== undefined ? inferred.metric ?? coverageMetric((form.task ?? '').toLowerCase(), ecosystems) : inferred.metric;
	const target = form.target ?? inferred.target;
	return {
		...(target !== undefined ? { target } : {}),
		allowProduction: form.allowProduction ?? inferred.allowProduction,
		...(metric ? { metric } : {}),
		publish: form.delivery ? form.delivery === 'pull-request' : inferred.publish
	};
}

/** Charter options inferred from a plain instruction: a coverage target, "without touching production", the metric command. */
export function inferGoalOptions(objective: string, ecosystems: ReadonlyArray<{ path: string; ecosystem: string }>): { target?: number; allowProduction: boolean; metric?: GoalCharter['metric']; publish: boolean } {
	const text = objective.toLowerCase();
	const coverage = /cobertura|coverage/.test(text);
	const target = coverage ? Number(/(\d{1,3}(?:[.,]\d+)?)\s*%/.exec(text)?.[1].replace(',', '.')) : NaN;
	const allowProduction = !/sin tocar (el )?(c\u00f3digo de )?producci\u00f3n|without touching production|no production/.test(text);
	const metric = coverage ? coverageMetric(text, ecosystems) : undefined;
	// The request asks for the delivery itself: push the branch and open the pull request when the goal is done.
	const publish = /\bPRs?\b/.test(objective) || /pull\s*requests?|\bpush\b|sub[i\u00ed]\s+(?:los\s+cambios|la\s+rama)/i.test(objective);
	return { ...(Number.isFinite(target) ? { target } : {}), allowProduction, ...(metric ? { metric } : {}), publish };
}
