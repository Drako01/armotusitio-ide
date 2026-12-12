/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Typed, validated reads of the `atsHarness.*` settings the native Harness uses (audit P10). One rule for every setting:
 * an invalid value fails loudly with its own `HARNESS_*` code (each with a recovery hint), never a silent fallback.
 * Settings that a repository must not lower are read from the user scope only.
 */
import type { Uri } from 'vscode';
import type { VsCode } from './host-types.ts';
import { parseWriterIsolation, type IsolationLevel } from './native-isolation.ts';
import { validEffort, validModel, MAX_AGENT_TURNS, type NativeEffort, type NativeProvider } from './native-providers.ts';
import { configuredPreset } from './native-permissions.ts';
import type { PermissionPreset } from './native-permissions-types.ts';
import { validateProviderBudgetPolicy, type ProviderBudgetPolicy } from './native-provider-quota.ts';
import { COMMAND_SANDBOX_MODES, type CommandSandboxMode } from './native-command-sandbox.ts';

/** The range `package.json` declares for `atsHarness.promptBudgetKiB`. */
const MIN_PROMPT_KIB = 13;
const MAX_PROMPT_KIB = 256;

/** The only part of the VS Code API the settings read. */
export type SettingsHost = { readonly workspace: Pick<VsCode['workspace'], 'getConfiguration'> };

export class HarnessSettings {
	private readonly vscode: SettingsHost;

	constructor(vscode: SettingsHost) { this.vscode = vscode; }

	private section(scope?: Uri) { return this.vscode.workspace.getConfiguration('atsHarness', scope); }

	/** Daily provider launches (`0` = no cap), per project folder. */
	providerCallsPer24h(scope?: Uri): number {
		const limit: unknown = this.section(scope).get('providerCallsPer24h', 0);
		if (!Number.isSafeInteger(limit) || (limit as number) < 0 || (limit as number) > 1000) { throw Error('HARNESS_PROVIDER_QUOTA_POLICY_INVALID'); }
		return limit as number;
	}

	/** Daily token and cost budget of a project folder. */
	providerBudget(scope?: Uri): ProviderBudgetPolicy {
		const settings = this.section(scope);
		return validateProviderBudgetPolicy({ maxTokensPer24h: settings.get('providerTokensPer24h', 0), maxCostUsdPer24h: settings.get('providerCostUsdPer24h', 0) });
	}

	/** Minimum confinement a writer must have; user-level, so a repository cannot lower it. */
	writerIsolation(): IsolationLevel { return parseWriterIsolation(this.section().get('writerIsolation', 'tool-allowlist')); }

	/** Opt-in, user-level: a repository cannot enable external writers for itself. */
	coordinatedWriters(): boolean { return this.section().get<boolean>('coordinatedProjectWriters', false) === true; }

	/** Verification gates and instructions inferred for projects without their own Harness. */
	detectProjectCommands(): boolean { return this.section().get<boolean>('detectProjectCommands', true) === true; }

	/** Model chosen for a provider (`atsHarness.<provider>Model`); empty keeps the CLI default. */
	model(provider: NativeProvider): string | undefined {
		const model: unknown = this.section().get(provider + 'Model', '');
		if (model === '') { return undefined; }
		if (!validModel(model)) { throw Error('HARNESS_PROVIDER_MODEL_INVALID'); }
		return model;
	}

	/** Reasoning effort selected for a provider; empty preserves its CLI configuration. */
	effort(provider: NativeProvider): NativeEffort | undefined {
		const effort: unknown = this.section().get(provider + 'Effort', '');
		if (effort === '') { return undefined; }
		if (!validEffort(provider, effort)) { throw Error('HARNESS_PROVIDER_EFFORT_INVALID'); }
		return effort;
	}

	/** Implementer turn budget (decision D4). */
	implementerMaxTurns(): number {
		const turns: unknown = this.section().get('implementerMaxTurns', 50);
		if (!Number.isSafeInteger(turns) || (turns as number) < 10 || (turns as number) > MAX_AGENT_TURNS) { throw Error('HARNESS_AGENT_TURNS_INVALID'); }
		return turns as number;
	}

	/** Prompt budget in bytes (`atsHarness.promptBudgetKiB`); a value outside the supported range fails instead of silently becoming 64. */
	promptBudgetBytes(): number {
		const kib: unknown = this.section().get('promptBudgetKiB', 64);
		if (!Number.isSafeInteger(kib) || (kib as number) < MIN_PROMPT_KIB || (kib as number) > MAX_PROMPT_KIB) { throw Error('HARNESS_PROMPT_BUDGET_INVALID'); }
		return (kib as number) * 1024;
	}

	/** `atsHarness.commandSandbox` (audit P01); an unknown value fails loudly instead of running commands unisolated. */
	commandSandbox(): CommandSandboxMode {
		const mode: unknown = this.section().get('commandSandbox', 'auto');
		if (!COMMAND_SANDBOX_MODES.some(known => known === mode)) { throw Error('HARNESS_COMMAND_SANDBOX_INVALID'); }
		return mode as CommandSandboxMode;
	}

	/** `atsHarness.agentCommands.allow`: user extras, always inside the IDE floor. */
	commandExtras(): string[] {
		const extras: unknown = this.section().get('agentCommands.allow', []);
		return Array.isArray(extras) ? extras.filter((entry): entry is string => typeof entry === 'string' && entry.length <= 200).slice(0, 50) : [];
	}

	/** `atsHarness.permissionsPreset` (user scope); `undefined` lets the permission files decide. */
	permissionsPreset(): PermissionPreset | undefined { return configuredPreset(this.section().get('permissionsPreset')); }

	/** Codex read-only subagents: user scope only (`globalValue`), so a repository cannot opt in. */
	codexReadOnlySubagents(): boolean { return this.section().inspect?.('codexReadOnlySubagents')?.globalValue === true; }

	/** The Harness master switch. */
	enabled(): boolean { return this.section().get<boolean>('enabled', true) !== false; }

	/** Raw `atsHarness.agentTransport` (`structured`, `native`, `auto`); `parseTransportSetting` judges it. */
	agentTransport(): unknown { return this.section().get('agentTransport', 'auto'); }

	/** `direct` keeps every Act request on the direct writer; anything else lets compound requests start a goal. */
	actRouting(): string { return this.section().get<string>('actRouting', 'auto'); }

	/** Second opinion (master plan R4) on decisions with impact; off until the user's real test. */
	decisionSecondOpinion(): boolean { return this.section().get<boolean>('decisionSecondOpinion', false) === true; }

	/** Lola's notebook (A1): local only; any value other than `off` keeps it on. */
	learning(): boolean { return this.section().get<string>('learning', 'on') !== 'off'; }

	/** Daily cap of teaching calls (teachers): `on` is 20, `off` is 0, a number is that cap. */
	teachingCallsPerDay(): number {
		const value: unknown = this.section().get('learningTeaching', 'on');
		if (value === 'off') { return 0; }
		return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 20;
	}

	/** Lola's own local model in shadow (A4): an address on this machine and a model name; empty is off. */
	localModel(): { url: string; model: string } {
		return { url: this.section().get<string>('localModelUrl', '') ?? '', model: this.section().get<string>('localModelName', '') ?? '' };
	}

	/** Lola's collector: `auto`, `ask` or `off`. */
	storageCleanup(): 'auto' | 'ask' | 'off' {
		const value = this.section().get<string>('storageCleanup', 'auto');
		return value === 'ask' || value === 'off' ? value : 'auto';
	}

	/** Every verified change gets an independent read-only review unless the user turned it off. */
	independentReview(): boolean { return this.section().get<boolean>('independentReview', true) !== false; }

	/** End-to-end gates join the verification only when the user enabled them. */
	verifyE2e(): boolean { return this.section().get<boolean>('verifyE2e', false) === true; }

	/** Extra protected branch patterns. */
	protectedBranches(): string[] {
		const value: unknown = this.section().get('protectedBranches', []);
		return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
	}
}
