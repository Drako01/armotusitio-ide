/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import { checksEvidence, judge, plannedChecks, runExtensionChecks } from '../src/native-extension-checks.ts';

test('L9: the fixed table picks the checks by what the change touches, minus the ones the project switched off', () => {
	const changed = ['db/migrations/001_init.sql', '.github/workflows/ci.yml', 'src/app.ts'];
	assert.deepStrictEqual(plannedChecks('done', changed, { off: ['impact'] }).map(check => check.id), ['migrations', 'pipelines']);
	assert.deepStrictEqual(plannedChecks('start', [], {}, { android: true }).map(check => check.id), ['machine', 'android']);
});

test('L9: an error fails, a positive critical or blocking count is findings, anything else passes', () => {
	assert.deepStrictEqual([
		judge({ isError: true }), judge({ structuredContent: { summary: { critical: 2 } } }), judge({ structuredContent: { summary: { critical: 0, info: 4 } } }), judge({})
	], ['failed', 'findings', 'passed', 'passed']);
});

test('L9: missing extensions and unconfigured arguments are "not run", never passed, and a required one blocks', async () => {
	const servers = {
		entries: { 'ext-orquestivo': { type: 'stdio' as const, command: 'node', args: ['x'] }, 'ext-persistivo': { type: 'stdio' as const, command: 'node', args: ['y'] } },
		tools: { 'ext-orquestivo': { orquestivo_analyze_pipelines: true }, 'ext-persistivo': { persistivo_analyze_migrations: true } },
		problems: []
	};
	const calls: string[] = [];
	const changed = ['migrations/001.sql', '.github/workflows/ci.yml', 'openapi.yaml'];
	const results = await runExtensionChecks(plannedChecks('done', changed, {}), servers, { changed, config: {}, call: async (_launch, tool) => { calls.push(tool); return { structuredContent: { high: 0 }, content: [{ type: 'text', text: 'ok' }] }; } });
	assert.deepStrictEqual(results.map(result => result.id + ':' + result.status + (result.reason ? ':' + result.reason : '')), [
		'migrations:not-run:configure engine, version, directory in .armotusitio/checks.json',
		'contract:not-run:extension not installed or not enabled',
		'pipelines:passed'
	]);
	assert.deepStrictEqual({ calls, blocking: checksEvidence(results).blocking.map(result => result.id) }, { calls: ['orquestivo_analyze_pipelines'], blocking: ['migrations', 'contract'] });
});
