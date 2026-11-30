/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The services the native Harness composition root (`registerNativeHarness`) owns and injects (audit P06). One declaration:
 * each extracted unit takes the `Pick` of what it uses, so a shared dependency is typed once.
 */
import type { VsCode } from './host-types.ts';
import type { HarnessSettings } from './native-settings.ts';
import type { ExecutionRegistry } from './native-execution-registry.ts';
import type { KeychainDevSecrets } from './native-dev-secrets.ts';
import type { EditorBackend } from './native-editor-tools.ts';
import type { McpServerStore } from './native-mcp-servers.ts';
import type { CommandPolicyConfig } from './native-command-policy.ts';
import type { PermissionPreset } from './native-permissions-types.ts';
import type { BudgetStatus, ProviderBudgetPolicy } from './native-provider-quota.ts';
import type { SharedExecutionFence } from './native-shared-fence.ts';
import type { AgentOutcome, AgentExecution } from './native-agent-execution.ts';
import type { inspectHarnessAuthority } from './native-authority.ts';
import type { detectEcosystems } from './native-ecosystems.ts';
import type { IsolationLevel } from './native-isolation.ts';
import type { AgentDraft, AgentRole, NativeEffort, NativeProvider } from './native-providers.ts';
import type { ExecSurfaceGuard } from './native-exec-surfaces.ts';
import type { ResultCache } from './native-result-cache.ts';
import type { DoctorCheck, Exec } from './native-machine-doctor.ts';
import type { NativeHarness } from './native-harness.ts';
import type { GoalIntegration } from './native-goal-integration.ts';
import type { NativeChatTransport } from './native-agent-transport.ts';
import type { ProviderAvailability } from './native-agent-planner.ts';
import type { ProjectGuide } from './native-project-guidance.ts';
import type { ProjectSkill } from './native-project-skills.ts';
import type { SessionRole } from './runtime/contracts.ts';
import type { ChatRunHooks, TurnTransport } from './native-chat-session.ts';
import type { ApprovalAsk } from './native-approval.ts';
import type { createToolServerFactory } from './native-tool-server-factory.ts';
import type { createGuardedLauncher } from './native-guarded-launcher.ts';

/** Values the extension injects whose shape is not modelled yet (extension context, controller, workspace folders). */
export type Host = any;

export interface HarnessServices {
	vscode: VsCode;
	context: Host;
	controller: Host;
	settings: HarnessSettings;
	executions: ExecutionRegistry<Host>;
	devSecrets: KeychainDevSecrets;
	editorBackend: EditorBackend;
	mcpServers: McpServerStore;
	/** Live probes of each provider CLI's own web search, cached per window. */
	searchSupport: Map<NativeProvider, Promise<boolean>>;
	assertIdle(root: string, folder: Host): void;
	assertProviderCapacity(): void;
	authorized(folder: Host): boolean;
	coordinatedWriters(): boolean;
	ensureTrust(): boolean;
	execSurfacesFile(root: string): string;
	finishedInTerminal(): string;
	metricsDirectory(root: string): string;
	nativeTransport(provider: NativeProvider, canAsk: boolean): Promise<boolean>;
	permissionsPreset(): PermissionPreset | undefined;
	policyConfigOf(root: string): Promise<{ policy: CommandPolicyConfig; authority: Awaited<ReturnType<typeof inspectHarnessAuthority>>; subprojects: Awaited<ReturnType<typeof detectEcosystems>>; delegate: boolean }>;
	profileEnvironment(root: string, provider: NativeProvider): Promise<((base: NodeJS.ProcessEnv) => NodeJS.ProcessEnv) | undefined>;
	projectKeyOf(root: string): string;
	providerBudget(folder: Host): ProviderBudgetPolicy;
	providerCallsPer24h(folder: Host): number;
	recordSpend(folder: Host, root: string, provider: NativeProvider, fence: SharedExecutionFence, outcome: AgentOutcome): Promise<void>;
	requiredWriterIsolation(): IsolationLevel;
	selectNode(): Promise<boolean>;
	surfaceFoldersOf(policy: CommandPolicyConfig): string[];
	warnNearBudget(root: string, folder: Host, provider: NativeProvider): Promise<void>;
	nativeChat: NativeChatTransport;
	goalIntegration: GoalIntegration;
	/** Providers already told, once per window, that the chat uses the structured transport. */
	transportWarned: Set<NativeProvider>;
	prepareToolServer: ReturnType<typeof createToolServerFactory>;
	runGuardedAgent: ReturnType<typeof createGuardedLauncher>;
	commandExtras(): string[];
	detectProjectCommandsEnabled(): boolean;
	doctorFor(root: string, quick?: boolean): Promise<DoctorCheck[]>;
	draftOf(root: string, provider: NativeProvider, role: AgentRole, instruction: string, extra?: Pick<AgentDraft, 'maxTurns' | 'resumeSession' | 'nativeSubagents'>): AgentDraft;
	engineFor(root: string): NativeHarness;
	implementerMaxTurns(): number;
	nativeTurn(root: string, provider: NativeProvider, role: SessionRole, text: string, transport: TurnTransport, hooks: { message?: (text: string) => void; step?: ChatRunHooks['step']; approval?: ApprovalAsk; question?: ChatRunHooks['question']; notice?: ChatRunHooks['notice'] }): () => Promise<AgentExecution>;
	projectReferences(guides: ProjectGuide[], skills: ProjectSkill[]): string;
	promptBudgetBytes(): number;
	providerAvailability(root: string, folder: Host): Promise<ProviderAvailability[]>;
	servicePreflight(root: string): Promise<boolean>;
	surfaceGuardOf(root: string, policy: CommandPolicyConfig): ExecSurfaceGuard;
	toolCheckpointStorage(root: string): string;
	budgetStatus(root: string, folder: Host): Promise<BudgetStatus>;
	/** Pick an authorized folder (a project Harness folder only when `allowProjectAgent`) and its verification engine. */
	choose(requested?: string, allowProjectAgent?: boolean): Promise<{ folder: Host; engine: NativeHarness } | undefined>;
	chooseProjectHarness(requested?: string): Promise<Host | undefined>;
	modelFor(provider: NativeProvider): string | undefined;
	effortFor(provider: NativeProvider): NativeEffort | undefined;
	providerSlots(): number;
	/** IDE-owned system commands (doctor checks, ephemeral environments), never run by an agent. */
	systemExec: Exec;
	webSearchKey(root: string): string;
	webSearchOn(root: string): boolean;
	showError(error: unknown): void;
	/** The gate result cache of a project (Redis when configured, disk otherwise). */
	resultCache(root: string): Promise<ResultCache>;
}
