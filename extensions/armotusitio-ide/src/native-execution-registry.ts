/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * What this IDE window is running right now (audit P06): verification tasks, agents, workflows and delegated children, with the
 * local backpressure and idleness rules that every launch path shares. In-memory only; cross-window exclusion is the shared fence.
 */
import type { AgentExecution } from './native-agent-execution.ts';
import type { WorkflowRun } from './native-agent-workflow.ts';
import type { NativeHarness } from './native-harness.ts';
import type { AgentDraft } from './native-providers.ts';
import type { SharedExecutionFence } from './native-shared-fence.ts';

/** A writer that may delegate read-only children; they stop with it. */
export interface DelegationParent<Folder> {
	draft: AgentDraft;
	folder: Folder;
	fence: SharedExecutionFence;
	environment: NodeJS.ProcessEnv;
	children: Set<AgentExecution>;
	pending: Set<Promise<void>>;
	stopping: boolean;
}

/** An IDE window may run at most this many provider-intensive operations at once. */
export const MAX_CONCURRENT_PROVIDERS = 2;

export class ExecutionRegistry<Folder> {
	/** Verification tasks by workspace folder URI. */
	readonly running = new Map<string, { engine: NativeHarness; taskId: string }>();
	/** Agents and workflows by canonical project root; `pending` ones are reserved before their async launch. */
	readonly runningAgents = new Map<string, AgentExecution>();
	readonly pendingAgents = new Set<string>();
	readonly runningWorkflows = new Map<string, WorkflowRun>();
	readonly pendingWorkflows = new Set<string>();
	readonly childExecutions = new Set<AgentExecution>();
	pendingChildren = 0;
	readonly delegationParents = new Map<string, DelegationParent<Folder>>();

	/** Provider-intensive operations running or being launched in this window. */
	providerSlots(): number {
		return this.runningAgents.size + this.pendingAgents.size + this.runningWorkflows.size + this.pendingWorkflows.size + this.childExecutions.size + this.pendingChildren;
	}

	assertProviderCapacity(): void {
		if (this.providerSlots() >= MAX_CONCURRENT_PROVIDERS) { throw Error('HARNESS_PROVIDER_CAPACITY_REACHED'); }
	}

	/** Nothing of this window runs, or is about to, in the project (`root`) or its folder (`folderUri`). */
	assertIdle(root: string, folderUri: string): void {
		if (this.runningAgents.has(root) || this.pendingAgents.has(root) || this.runningWorkflows.has(root) || this.pendingWorkflows.has(root) || this.running.has(folderUri)) {
			throw Error('HARNESS_ALREADY_RUNNING');
		}
	}
}
