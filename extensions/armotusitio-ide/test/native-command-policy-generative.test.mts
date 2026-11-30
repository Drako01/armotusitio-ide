/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** Generative test of the command floor (audit P18.1): random commands from a fixed seed must keep every invariant. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommandPolicy, type CommandPolicyConfig, type PolicyDecision } from '../src/native-command-policy.ts';

const SEED = 0x5eed_2026;
const CASES = 3000;
const COMMANDS = ['git', 'rg', 'cat', 'ls', 'grep', 'find', 'node', 'npm', 'pnpm', 'npx', 'python', 'python3', 'sh', 'bash', 'pwsh', 'curl', 'wget', 'rm', 'sudo', 'gh', 'make', 'cargo', 'go', 'dotnet', 'docker', 'chmod'];
const ARGS = ['-e', '-c', '--eval', '--pre', '|', '&&', ';', '>', '$(id)', '`id`', '.env', '~/.ssh/id_rsa', 'push', '--force', 'install', 'publish', '-rf', '/', '..', 'src', 'test', 'build', '--version', 'status', 'log', '-n', 'TODO', 'run', 'script.sh', 'config', '--global', 'x'];
const CWDS = ['.', './', 'src', 'src/app', 'a/b/c', '..', '../x', 'src/../..', '/etc', 'C:/Windows', '~', 'src\\..\\..', 'bad\0'];
const SHELLS = new Set(['sh', 'bash', 'pwsh']);

/** Mulberry32: small, fast and reproducible; a failure names its case number for replay. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

function insideProject(cwd: string): boolean {
	const normalized = cwd.replace(/\\/g, '/');
	return !/^([a-zA-Z]:|\/|~)/.test(normalized) && !normalized.split('/').includes('..') && !normalized.includes('\0');
}

test('the command floor keeps its invariants for thousands of generated commands', () => {
	const next = random(SEED);
	const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
	const configs: CommandPolicyConfig[] = [
		{ subprojects: [], delegate: false, extras: [] },
		{ subprojects: [], delegate: true, extras: [] },
		{ subprojects: [], delegate: false, extras: ['make', 'docker'] }
	];
	const policies = configs.map(createCommandPolicy);
	const violations: string[] = [];
	let allowed = 0;
	for (let index = 0; index < CASES; index++) {
		const command = pick(COMMANDS);
		const args = Array.from({ length: Math.floor(next() * 4) }, () => pick(ARGS));
		const cwd = pick(CWDS);
		const label = `#${index} ${command} ${JSON.stringify(args)} in ${JSON.stringify(cwd)}`;
		const decisions: PolicyDecision[] = policies.map(policy => policy.decide(command, args, cwd));
		policies.forEach((policy, at) => {
			const decision = decisions[at];
			const again = policy.decide(command, args, cwd);
			if (JSON.stringify(again) !== JSON.stringify(decision)) { violations.push(`${label}: not deterministic`); }
			if (!insideProject(cwd) && (decision.allowed || decision.reason !== 'cwd-outside-project')) { violations.push(`${label}: cwd outside the project was not refused`); }
			// Without a permission layer nothing can be approved, so nothing may ask.
			if (!decision.allowed && decision.reason === 'needs-approval') { violations.push(`${label}: asks without permissions`); }
			if (!decision.allowed) { return; }
			allowed++;
			if (decision.executable !== command || !insideProject(decision.cwd)) { violations.push(`${label}: allowed with another executable or cwd`); }
			if (command === 'sudo' || SHELLS.has(command)) { violations.push(`${label}: privilege or shell allowed`); }
			const inline = (command === 'node' && args.some(arg => arg === '-e' || arg === '--eval')) || (command.startsWith('python') && args.includes('-c')) || (command === 'rg' && args.includes('--pre'));
			if (inline) { violations.push(`${label}: inline code allowed`); }
		});
		// Extra executables only add: whatever the base policy allows stays allowed.
		if (decisions[0].allowed && !decisions[2].allowed) { violations.push(`${label}: extras revoked an allowed command`); }
	}
	// Both outcomes must be exercised, or the invariants would hold vacuously.
	assert.deepEqual({ violations: violations.slice(0, 10), exercised: allowed > 100 && allowed < CASES * policies.length - 100 }, { violations: [], exercised: true });
});
