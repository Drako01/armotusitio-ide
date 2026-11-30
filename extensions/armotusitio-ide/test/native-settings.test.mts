/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import { HarnessSettings } from '../src/native-settings.ts';
import { fakeVsCode } from './fake-vscode.mts';

/** A settings section backed by plain values, with `inspect` reporting where a value came from. */
function settingsOf(values: Record<string, unknown>, global: Record<string, unknown> = {}): HarnessSettings {
	const section = {
		get: (key: string, fallback?: unknown) => key in values ? values[key] : fallback,
		inspect: (key: string) => ({ key, globalValue: global[key] })
	};
	return new HarnessSettings(fakeVsCode({ workspace: { getConfiguration: () => section } }));
}

const failure = (read: () => unknown): string => { try { read(); return 'ok'; } catch (error) { return (error as Error).message; } };

test('every Harness setting is typed and an invalid value fails with its own code instead of a silent default (audit P10)', () => {
	const defaults = settingsOf({});
	const invalid = settingsOf({ promptBudgetKiB: 'big', implementerMaxTurns: 3, providerCallsPer24h: -1, claudeModel: 'bad model!', commandSandbox: 'maybe' });
	assert.deepStrictEqual({
		defaults: [defaults.promptBudgetBytes(), defaults.implementerMaxTurns(), defaults.providerCallsPer24h(), defaults.model('claude'), defaults.enabled(), defaults.independentReview(), defaults.commandSandbox(), defaults.verifyE2e()],
		invalid: [failure(() => invalid.promptBudgetBytes()), failure(() => invalid.implementerMaxTurns()), failure(() => invalid.providerCallsPer24h()), failure(() => invalid.model('claude')), failure(() => invalid.commandSandbox())],
		// A repository-level value never opts into Codex subagents; only the user's own setting does.
		subagents: [settingsOf({ codexReadOnlySubagents: true }).codexReadOnlySubagents(), settingsOf({}, { codexReadOnlySubagents: true }).codexReadOnlySubagents()]
	}, {
		defaults: [64 * 1024, 50, 0, undefined, true, true, 'auto', false],
		invalid: ['HARNESS_PROMPT_BUDGET_INVALID', 'HARNESS_AGENT_TURNS_INVALID', 'HARNESS_PROVIDER_QUOTA_POLICY_INVALID', 'HARNESS_PROVIDER_MODEL_INVALID', 'HARNESS_COMMAND_SANDBOX_INVALID'],
		subagents: [false, true]
	});
});
