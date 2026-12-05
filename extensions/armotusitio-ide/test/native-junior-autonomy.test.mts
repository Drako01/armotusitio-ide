/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/* Pure contracts of the one-prompt flow: intent routing, failure classification, evidence and honest delivery states. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRouteDecision, scopeOverrun, withoutRouteBlock } from '../src/native-task-router.ts';
import { classifyGateFailure, failureSignature, gateKind, outputTail, REPAIRABLE, validEvidence, type EvidenceEntry } from '../src/native-task-evidence.ts';
import { classifyRun, validRunOutcome } from '../src/native-run-outcome.ts';
import { evaluateDefinitionOfDone, proposeDefinitionOfDone } from '../src/native-dod.ts';
import type { AgentOutcome } from '../src/native-agent-execution.ts';

const agent = (status: AgentOutcome['status']): AgentOutcome => ({ status, exitCode: status === 'passed' ? 0 : 1, durationMs: 1, output: 'Informe', truncated: false });
const diff = (count: number) => ({ available: true, files: Array.from({ length: count }, (_, index) => ({ path: 'f' + index, change: 'modified' as const, preexisting: false })), count });

test('the assistant decides the route: only a valid harness-route block counts, and its prose never runs', () => {
	const route = (answer: string) => parseRouteDecision(answer);
	const block = (value: string) => 'Entendido.\n\n```harness-route\n' + value + '\n```';
	assert.deepEqual({
		edit: route(block('{"route":"edit","summary":"Renombrar total","files":["./src\\\\cart.ts","src/ui/"]}')),
		goal: route(block('{"route":"goal","summary":"App de clientes"}')),
		answer: route(block('{"route":"answer","summary":"Pregunta"}'))?.route,
		// The last valid block wins; an invalid route, a missing summary or broken JSON is no decision at all.
		last: route(block('{"route":"answer","summary":"a"}') + '\n' + block('{"route":"edit","summary":"b"}'))?.route,
		unknown: route(block('{"route":"deploy","summary":"x"}')),
		noSummary: route(block('{"route":"edit"}')),
		broken: route(block('{"route":"edit",')),
		prose: route('route: edit')
	}, {
		edit: { route: 'edit', reasons: ['Renombrar total'], files: ['src/cart.ts', 'src/ui/'] },
		goal: { route: 'goal', reasons: ['App de clientes'] },
		answer: 'answer', last: 'edit', unknown: undefined, noSummary: undefined, broken: undefined, prose: undefined
	});
	assert.equal(withoutRouteBlock(block('{"route":"answer","summary":"a"}')), 'Entendido.');
});

test('a direct edit is held when it changes files it did not announce or delicate ones; secrets always count', () => {
	assert.deepEqual({
		inside: scopeOverrun(['src/cart.ts', 'src/ui/'], ['src/cart.ts', 'src/ui/button.tsx']),
		outside: scopeOverrun(['src/cart.ts'], ['src/cart.ts', 'src/other.ts']),
		noScope: scopeOverrun([], ['src/any.ts', 'db/migrations/001.sql']),
		announcedMigration: scopeOverrun(['db/migrations/'], ['db/migrations/002.sql']),
		announcedSecret: scopeOverrun(['.env'], ['.env', 'config/.env.local']),
		ci: scopeOverrun(['src/*'], ['.github/workflows/release.yml', 'src/a.ts'])
	}, {
		inside: { outside: [], delicate: [] },
		outside: { outside: ['src/other.ts'], delicate: [] },
		noScope: { outside: [], delicate: ['db/migrations/001.sql'] },
		announcedMigration: { outside: [], delicate: [] },
		announcedSecret: { outside: [], delicate: ['.env', 'config/.env.local'] },
		ci: { outside: [], delicate: ['.github/workflows/release.yml'] }
	});
});

test('J-05/J-14/J-16: failures are classified from observed output; environment causes are never "repaired" as code', () => {
	const failure = (id: string, output: string, exitCode: number | null = 1) => classifyGateFailure({ id, exitCode, output }).failure;
	assert.deepEqual({
		ts: failure('typecheck', 'src/a.ts(3,1): error TS2322: Type string is not assignable to number'),
		test: failure('test', 'not ok 1 - suma\n# fail 1'),
		lintByKind: failure('lint', 'something odd'),
		service: failure('test', 'Error: connect ECONNREFUSED 127.0.0.1:5432'),
		dependency: failure('test', `Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod' imported from src/a.ts`),
		relativeImport: failure('typecheck', `error TS2307: Cannot find module './missing' or its corresponding type declarations.`),
		toolchain: failure('test', `'pnpm' is not recognized as an internal or external command`),
		permission: failure('test', 'EACCES: permission denied, open /etc/x'),
		projectPath: failure('test', `Error: Cannot find module 'C:\\app\\test'\n  code: 'MODULE_NOT_FOUND'`),
		brokenInstall: failure('typecheck', `[UNKNOWN] UNKNOWN: unknown error, open 'F:\\app\\node_modules\\.pnpm\\ms\\package.json'`),
		lockedInstall: failure('lint', `EBUSY: resource busy or locked, rename 'node_modules/.pnpm/x'`),
		killed: failure('test', 'partial output', null),
		other: failure('custom', 'exit 2')
	}, { ts: 'syntax-typecheck', test: 'test-failure', lintByKind: 'syntax-typecheck', service: 'service-down', dependency: 'dependency-missing', relativeImport: 'syntax-typecheck', toolchain: 'toolchain', permission: 'permission-denied', projectPath: 'test-failure', brokenInstall: 'dependency-missing', lockedInstall: 'dependency-missing', killed: 'environment', other: 'unknown' });
	assert.equal(classifyGateFailure({ id: 'test', exitCode: 1, output: 'FAIL src/a.test.ts' }, true).failure, 'regression');
	assert.deepEqual([...REPAIRABLE].sort(), ['regression', 'syntax-typecheck', 'test-failure']);
	assert.deepEqual(['test-api', 'typecheck', 'lint-web-2', 'e2e', 'unit'].map(gateKind), ['test', 'typecheck', 'lint', 'e2e', 'other']);
});

test('J-14: the stall signature ignores durations and counts but changes with the failing assertion', () => {
	const one = classifyGateFailure({ id: 'test', exitCode: 1, output: 'FAIL suma expected 3 received 4 (12 ms)' });
	const sameButSlower = classifyGateFailure({ id: 'test', exitCode: 1, output: 'FAIL suma expected 3 received 4 (97 ms)' });
	const different = classifyGateFailure({ id: 'test', exitCode: 1, output: 'FAIL resta expected 1 received 2' });
	assert.equal(failureSignature([one]), failureSignature([sameButSlower]));
	assert.notEqual(failureSignature([one]), failureSignature([different]));
	assert.ok(outputTail('x'.repeat(5000)).length <= 3001);
	assert.ok(!outputTail('token=ghp_' + 'a'.repeat(36)).includes('a'.repeat(36)));
});

test('J-16/JUN-003: a completed run is "verified" only when gates ran and passed; skipped never becomes passed', () => {
	assert.deepEqual([
		classifyRun({ agent: agent('passed'), verification: 'passed', diff: diff(1) }).assurance,
		classifyRun({ agent: agent('passed'), verification: 'skipped', diff: diff(1) }).assurance,
		classifyRun({ agent: agent('passed'), verification: 'skipped', diff: diff(0) }).assurance,
		classifyRun({ agent: agent('passed'), verification: 'failed', diff: diff(1) }).kind
	], ['verified', 'unverified', undefined, 'failed']);
	// Stored histories: an older outcome without assurance stays valid; an assurance on a non-completed kind is rejected.
	assert.ok(validRunOutcome({ kind: 'completed', diff: diff(1) }));
	assert.ok(!validRunOutcome({ kind: 'failed', diff: diff(1), assurance: 'verified' }));
	const evidence: EvidenceEntry[] = [{ gate: 'test', kind: 'test', status: 'passed', source: 'ide-gate', exitCode: 0 }];
	assert.ok(validEvidence(evidence));
	assert.ok(!validEvidence([{ gate: 'x', kind: 'test', status: 'green', source: 'ide-gate' }]));
	assert.ok(!validEvidence([{ gate: 'x', kind: 'test', status: 'passed', source: 'model' }]));
});

test('JUN-009: build-lint needs a static gate, and stability needs three independent runs instead of one PASS', () => {
	const items = proposeDefinitionOfDone({ subprojects: [{ path: '.', ecosystem: 'node' }], hasMigrations: false, hasApiContract: false, hasUi: false });
	const status = (evidence: Parameters<typeof evaluateDefinitionOfDone>[1], id: string) => evaluateDefinitionOfDone(items, evidence).results.find(item => item.id === id)?.status;
	assert.equal(status({ gates: [{ id: 'test', status: 'passed' }] }, 'build-lint'), 'pending');
	assert.equal(status({ gates: [{ id: 'test', status: 'passed' }, { id: 'typecheck', status: 'passed' }] }, 'build-lint'), 'passed');
	assert.equal(status({ gates: [{ id: 'lint', status: 'cancelled' }] }, 'build-lint'), 'failed');
	assert.equal(status({ gates: [{ id: 'test', status: 'passed' }] }, 'stability'), 'pending');
	assert.equal(status({ gates: [{ id: 'test', status: 'passed' }], stableRuns: 1 }, 'stability'), 'pending');
	assert.equal(status({ gates: [{ id: 'test', status: 'passed' }], stableRuns: 3 }, 'stability'), 'passed');
	assert.equal(status({ gates: [{ id: 'test', status: 'passed' }], stableRuns: 3, flakyTests: ['suma'] }, 'stability'), 'failed');
	assert.equal(items.find(item => item.id === 'stability')?.mandatory, false);
});

test('the gate classifier reuses the shared tool classifier only where it is unambiguous', () => {
	const failure = (output: string) => classifyGateFailure({ id: 'test', exitCode: 1, output }).failure;
	assert.deepEqual({
		lockfile: failure('ERR_PNPM_OUTDATED_LOCKFILE Cannot install with frozen-lockfile'),
		disk: failure('ENOSPC: no space left on device'),
		policy: failure('POLICY_DENIED: npm install left'),
		// An HTTP assertion is a code defect, not a network outage, and a missing fixture is not a missing tool.
		statusAssertion: failure('not ok 3 - expected 200, received 503'),
		fixture: failure(`FAIL: ENOENT: no such file or directory, open 'fixture.json'`)
	}, { lockfile: 'dependency-missing', disk: 'environment', policy: 'permission-denied', statusAssertion: 'test-failure', fixture: 'test-failure' });
});
