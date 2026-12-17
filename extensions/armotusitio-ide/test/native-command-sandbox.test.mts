/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	buildCodexSandboxArguments, buildProjectBubblewrapArguments, buildProjectSeatbeltProfile, createCommandSandbox, hostSandboxEngines,
	type SandboxEngine, type SandboxTarget
} from '../src/native-command-sandbox.ts';
import { runCommand } from '../src/native-command-runner.ts';
import { needsNetwork } from '../src/native-command-policy.ts';

const target: SandboxTarget = { root: '/work/app', cwd: '/work/app/web', executable: '/usr/bin/node', args: ['--test'], env: { PATH: '/usr/bin' } };

test('each engine confines writes to the project, cuts the network and hides credential folders', () => {
	assert.deepEqual({
		bubblewrap: buildProjectBubblewrapArguments(target, ['/home/u/.ssh']),
		seatbelt: buildProjectSeatbeltProfile('/work/app', '/private/tmp', ['/Users/u/.ssh']).split('\n'),
		codex: buildCodexSandboxArguments({ ...target, root: 'C:\\work\\app "x"' })
	}, {
		bubblewrap: ['--die-with-parent', '--new-session', '--unshare-all', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/home/u/.ssh', '--bind', '/work/app', '/work/app', '--chdir', '/work/app/web', '--', '/usr/bin/node', '--test'],
		seatbelt: ['(version 1)', '(allow default)', '(deny network*)', '(deny file-write*)', '(allow file-write* (subpath "/work/app") (subpath "/private/tmp") (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/tty"))', '(deny file-read* (subpath "/Users/u/.ssh"))'],
		codex: ['sandbox', '-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.writable_roots=["C:\\\\work\\\\app \\"x\\""]', '--', '/usr/bin/node', '--test']
	});
});

test('off never isolates or probes, auto falls back visibly, required refuses, and each sandbox probes its engines once', async () => {
	let probes = 0;
	const engine = (available: boolean): SandboxEngine => ({ name: 'bubblewrap', available: async () => { probes++; return available; }, wrap: async item => ({ ...item, args: ['wrapped', ...item.args], isolation: 'bubblewrap' }) });
	const isolation = async (mode: 'off' | 'auto' | 'required', engines: SandboxEngine[]) => createCommandSandbox(mode, engines).wrap(target).then(launch => launch.isolation, (error: Error) => error.message);
	const available = createCommandSandbox('auto', [engine(true)]);
	await available.wrap(target); await available.wrap(target);
	assert.deepEqual({
		off: await isolation('off', [engine(true)]), auto: await isolation('auto', [engine(false)]), required: await isolation('required', [engine(false)]),
		chosen: await isolation('required', [engine(false), engine(true)]), probedOnce: probes, invalid: (() => { try { createCommandSandbox('maybe' as 'off', []); return 'accepted'; } catch (error) { return (error as Error).message; } })()
	}, { off: 'none', auto: 'none', required: 'HARNESS_COMMAND_SANDBOX_UNAVAILABLE', chosen: 'bubblewrap', probedOnce: 5, invalid: 'HARNESS_COMMAND_SANDBOX_INVALID' });
});

test('with the host engine a command writes inside the project only and has no network', async t => {
	// The temp folder stays writable for build tools, so the project and the outside folder must live elsewhere.
	const build = path.resolve(import.meta.dirname, '..', '..', '..', '.build');
	await fs.mkdir(build, { recursive: true });
	const base = await fs.mkdtemp(path.join(build, 'ats-sandbox-'));
	try {
		const fixtureHome = path.join(base, 'fixture-home');
		const engines = hostSandboxEngines(process.platform, process.env, fixtureHome);
		const available = (await Promise.all(engines.map(engine => engine.available()))).some(Boolean);
		if (!available) { t.skip('no containment engine on this host'); return; }
		await fs.mkdir(path.join(fixtureHome, '.aws'), { recursive: true });
		await fs.mkdir(path.join(base, 'project'));
		const root = await fs.realpath(path.join(base, 'project'));
		const outside = path.join(base, 'outside.txt');
		const script = `const fs=require('fs');const r=[];const t=(n,f)=>{try{f();r.push(n+':ok')}catch(e){r.push(n+':denied')}};t('inside',()=>fs.writeFileSync('inside.txt','a'));t('outside',()=>fs.writeFileSync(${JSON.stringify(outside)},'a'));require('net').connect(443,'example.com').on('connect',()=>{r.push('network:ok');console.log(r.join(' '));process.exit(0)}).on('error',()=>{r.push('network:denied');console.log(r.join(' '))})`;
		const result = await runCommand({ root, cwd: '.', command: 'node', args: ['-e', script], env: process.env, logDirectory: path.join(base, 'logs'), sandbox: createCommandSandbox('required', engines) });
		assert.deepEqual({ output: result.output.trim().split('\n').at(-1), isolated: result.isolation !== 'none' }, { output: 'inside:ok outside:denied network:denied', isolated: true });
	} finally { await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('installs, external CLIs and gh keep the network inside the containment; builds and tests stay offline under required', () => {
	const networked = { ...target, network: true };
	assert.deepEqual({
		bubblewrap: buildProjectBubblewrapArguments(networked, []).slice(0, 4), seatbelt: buildProjectSeatbeltProfile('/work/app', '/private/tmp', [], true).includes('(deny network*)'),
		codex: buildCodexSandboxArguments(networked).includes('sandbox_workspace_write.network_access=true'),
		needs: [['npm', ['install']], ['gh', ['pr', 'view', '1']], ['C:/tools/gh.exe', ['pr', 'checks']], ['docker', ['pull', 'x']], ['npm', ['test']], ['go', ['test', './...']]].map(([command, args]) => needsNetwork(command as string, args as string[]))
	}, {
		bubblewrap: ['--die-with-parent', '--new-session', '--unshare-all', '--share-net'], seatbelt: false, codex: true,
		needs: [true, true, true, true, false, false]
	});
});
