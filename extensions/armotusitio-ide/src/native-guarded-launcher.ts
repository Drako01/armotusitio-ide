/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** The single guarded launch path of every IDE agent (audit P06): trust, authority, capacity, fence, lease, quota, budget and metrics. */
import { currentToolchainEnvironment } from './native-toolchain-env.ts';
import { ensureExecSurfaceBaseline } from './native-exec-surfaces.ts';
import type { ChatStep } from './native-run-steps.ts';
import { reviewAgentDraft, type AgentDraft } from './native-providers.ts';
import { inspectHarnessAuthority } from './native-authority.ts';
import { executeReviewedAgent, type AgentExecution, type AgentOutcome, type ToolServerLaunch } from './native-agent-execution.ts';
import { recordAgentMetric } from './native-agent-metrics.ts';
import { probeWebSearch } from './native-provider-diagnostics.ts';
import { acquireSharedExecutionFence, type SharedExecutionFence } from './native-shared-fence.ts';
import { acquireWriterLease, type WriterLease } from './native-hybrid-writer.ts';
import { meetsWriterIsolation } from './native-isolation.ts';
import { reserveProviderInvocation, assertProviderBudget, budgetEnabled } from './native-provider-quota.ts';
import type { Host, HarnessServices } from './native-harness-services.ts';

/** What the guarded launch path takes from the composition root. */
export type GuardedLaunchDeps = Pick<HarnessServices, 'vscode' | 'controller' | 'devSecrets' | 'executions' | 'searchSupport' | 'assertIdle' | 'assertProviderCapacity' | 'authorized' | 'coordinatedWriters' | 'execSurfacesFile' | 'metricsDirectory' | 'policyConfigOf' | 'profileEnvironment' | 'providerBudget' | 'providerCallsPer24h' | 'recordSpend' | 'requiredWriterIsolation' | 'surfaceFoldersOf' | 'warnNearBudget'>;

/**
 * Single guarded path for every IDE agent launch: trust, writer authority, capacity, shared fence,
 * invocation quota, spend budget and metrics. `afterOutcome` runs while the fence is still held.
 */
export function createGuardedLauncher(deps: GuardedLaunchDeps) {
	const { vscode, controller, devSecrets, executions, searchSupport, assertIdle, assertProviderCapacity, authorized, coordinatedWriters, execSurfacesFile, metricsDirectory, policyConfigOf, profileEnvironment, providerBudget, providerCallsPer24h, recordSpend, requiredWriterIsolation, surfaceFoldersOf, warnNearBudget } = deps;
	return async (folder: Host, draft: AgentDraft, hooks: {
		onStarted?: (execution: AgentExecution) => void;
		onProgress?: (observedBytes: number) => void;
		onMessage?: (text: string) => void;
		/** What the agent is doing, step by step (paths relative to the project, secrets redacted). */
		onStep?: (step: ChatStep) => void;
		/** Aborting before the process exists stops the launch without spawning a provider. */
		signal?: AbortSignal;
		/** Runs under the fence right before the provider starts, so its observations cannot race another IDE agent. */
		beforeLaunch?: () => Promise<void>;
		/** The `ats-runner` command tool server for a writer. */
		toolServer?: ToolServerLaunch;
		/** Native transport (r8): runs the turn on a persistent provider session instead of a one-shot process. */
		execute?: () => Promise<AgentExecution>;
		afterOutcome?: (outcome: AgentOutcome, fence: SharedExecutionFence) => Promise<void>;
	} = {}): Promise<AgentOutcome> => {
		const root = draft.projectRoot;
		if (!authorized(folder)) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
		// A CLI without its own search runs without it, and says so (EC-147).
		if (draft.webSearch) {
			if (!searchSupport.has(draft.provider)) { searchSupport.set(draft.provider, probeWebSearch(draft.provider).catch(() => false)); }
			if (!await searchSupport.get(draft.provider)) {
				const { webSearch: _off, ...rest } = draft;
				draft = rest;
				void vscode.window.showWarningMessage(vscode.l10n.t('B\u00fasqueda web no disponible con {0}: la corrida sigue sin ella.', draft.provider));
			}
		}
		const authority = await inspectHarnessAuthority(root);
		if (authority.reason === 'project-path-unsafe') { throw Error('HARNESS_PROJECT_AUTHORITY_UNSAFE'); }
		// A project Harness keeps writer authority over its checkout unless the user enabled coordinated writers,
		// and even then the engine must acknowledge an exclusive lease below.
		if (!draft.readOnly && !meetsWriterIsolation(draft.provider, requiredWriterIsolation())) { throw Error('HARNESS_AGENT_ISOLATION_INSUFFICIENT'); }
		const hybridWriter = !draft.readOnly && authority.engine === 'project';
		if (hybridWriter && !coordinatedWriters()) { throw Error('HARNESS_HYBRID_WRITER_UNAVAILABLE'); }
		assertIdle(root, folder);
		assertProviderCapacity();
		// Reserve the project before the async provider lookup to prevent parallel launches.
		executions.pendingAgents.add(root); controller.refresh();
		let execution: AgentExecution;
		let fence: SharedExecutionFence | undefined;
		let lease: WriterLease | undefined;
		try {
			fence = await acquireSharedExecutionFence(root, metricsDirectory(root), 'native-agent');
			await fence.assertCurrent();
			// Checked before quota and budget, so a refused or cancelled launch never spends a provider credit.
			// Authority may have changed while waiting for the fence: writers re-check under it.
			if (!draft.readOnly) {
				if ((await inspectHarnessAuthority(root)).engine !== (hybridWriter ? 'project' : 'ide-native')) { throw Error('HARNESS_HYBRID_WRITER_UNAVAILABLE'); }
				// Running the approved plan is the explicit consent to run the project's engine entrypoint.
				if (hybridWriter) { lease = await acquireWriterLease(root, true, () => authorized(folder), fence, hooks.signal); }
			}
			if (hooks.signal?.aborted) { throw Error('HARNESS_CANCELLED_BEFORE_START'); }
			const cap = providerCallsPer24h(folder);
			await assertProviderBudget(metricsDirectory(root), draft.provider, providerBudget(folder), fence);
			// Concurrent child limits are not cumulative invocation limits.
			// Strict cost or daily-call budgets must fail closed without per-child receipts.
			if (draft.nativeSubagents && (budgetEnabled(providerBudget(folder)) || cap > 0)) { throw Error('HARNESS_DELEGATION_BUDGET_UNVERIFIED'); }
			if (cap > 0) { await reserveProviderInvocation(metricsDirectory(root), draft.provider, fence, cap); }
			await warnNearBudget(root, folder, draft.provider);
			if (!authorized(folder)) { throw Error('HARNESS_UNTRUSTED_WORKSPACE'); }
			// The first accepted executable surfaces are the user's state, recorded before any agent can change them (audit P02).
			if (!draft.readOnly) { await ensureExecSurfaceBaseline(root, surfaceFoldersOf((await policyConfigOf(root)).policy), execSurfacesFile(root)); }
			await hooks.beforeLaunch?.();
			await fence.assertCurrent();
			const toolchain = await currentToolchainEnvironment();
			const profile = await profileEnvironment(root, draft.provider);
			const pinnedEnvironment = profile ? profile(toolchain.env) : toolchain.env;
			const parent = { draft: { ...draft }, folder, fence, environment: { ...pinnedEnvironment }, children: new Set<AgentExecution>(), pending: new Set<Promise<void>>(), stopping: false };
			executions.delegationParents.set(root, parent);
			const parentExecution = hooks.execute ? await hooks.execute()
				: await executeReviewedAgent(reviewAgentDraft(draft), draft, undefined, hooks.onProgress && (progress => hooks.onProgress!(progress.observedBytes)), hooks.onMessage, hooks.toolServer, text => devSecrets.redact(text) !== text, hooks.onStep, () => ({ ...pinnedEnvironment }));
			execution = { outcome: parentExecution.outcome, cancel: () => { parent.stopping = true; for (const child of parent.children) { child.cancel(); } parentExecution.cancel(); } };
		} catch (error) {
			executions.delegationParents.delete(root);
			await lease?.release().catch(() => undefined);
			if (fence) { await fence.release(); }
			throw error;
		} finally { executions.pendingAgents.delete(root); }
		executions.runningAgents.set(root, execution); controller.refresh();
		try {
			hooks.onStarted?.(execution);
			const result = await execution.outcome;
			// The engine acknowledges the end of the lease first; a broken lease is reported after the accounting.
			let leaseLost = false;
			const leaseFailure = await lease?.release().then(evidence => { leaseLost = !!evidence.leaseLost; return undefined; }, (error: unknown) => error);
			await recordSpend(folder, root, draft.provider, fence, result);
			try { await recordAgentMetric(metricsDirectory(root), draft.provider, draft.role, result); }
			catch { void vscode.window.showWarningMessage(vscode.l10n.t('No se pudo registrar la m\u00e9trica local del agente.')); }
			if (leaseFailure) { throw leaseFailure; }
			// The run itself is intact; only the engine's own record of the lease is gone, so the work is kept and the user is told.
			if (leaseLost) { void vscode.window.showWarningMessage(vscode.l10n.t('El lease de escritura del Harness del proyecto venci\u00f3 durante la ejecuci\u00f3n. Los cambios se conservaron; revis\u00e1 que el motor no haya corrido nada mientras tanto.')); }
			await hooks.afterOutcome?.(result, fence);
			return result;
		} finally {
			const parent = executions.delegationParents.get(root);
			if (parent) { parent.stopping = true; }
			for (const child of parent?.children ?? []) { child.cancel(); }
			await Promise.allSettled([...(parent?.pending ?? [])]);
			for (const child of parent?.children ?? []) { child.cancel(); }
			await Promise.allSettled([...(parent?.children ?? [])].map(child => child.outcome));
			executions.delegationParents.delete(root);
			await lease?.release().catch(() => undefined); executions.runningAgents.delete(root); await fence.release(); controller.refresh();
		}
	};
}
