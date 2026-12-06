/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/* Any build tool the project uses starts on Windows and Linux: Java build wrappers and Windows batch-file tools. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCommand } from '../src/native-command-runner.ts';
import { captureExecSurfaces } from '../src/native-exec-surfaces.ts';

async function project(): Promise<string> {
	return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ats-tools-')));
}

test('the Gradle wrapper runs its jar on the project Java, without its script, on every platform', async () => {
	const root = await project();
	try {
		await fs.mkdir(path.join(root, 'android', 'gradle', 'wrapper'), { recursive: true });
		await fs.writeFile(path.join(root, 'android', 'gradle', 'wrapper', 'gradle-wrapper.jar'), 'jar');
		// The script is not executable and could not start on Windows anyway: the runner must not need it.
		await fs.writeFile(path.join(root, 'android', 'gradlew'), '#!/bin/sh\nexit 3\n');
		// A stand-in Java: Node refuses the first JVM option by name, which proves what the runner launched and how.
		const bin = path.join(root, 'jdk', 'bin');
		await fs.mkdir(bin, { recursive: true });
		await fs.copyFile(process.execPath, path.join(bin, process.platform === 'win32' ? 'java.exe' : 'java'));
		const result = await runCommand({ root, cwd: 'android', command: './gradlew', args: ['test'], env: { ...process.env, JAVA_HOME: path.join(root, 'jdk') }, logDirectory: path.join(root, 'logs'), timeoutSec: 30 });
		assert.deepEqual({ failed: result.exitCode !== 0, launchedJava: /-Xmx64m/.test(result.output) }, { failed: true, launchedJava: true });
		const surfaces = Object.keys(await captureExecSurfaces(root, ['android'])).filter(key => key.includes('wrapper'));
		assert.deepEqual(surfaces, ['run:android/gradle/wrapper/gradle-wrapper.jar']);
	} finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('a Windows tool installed as a batch file runs with its arguments intact, and cmd.exe never expands one', { skip: process.platform !== 'win32' }, async () => {
	const root = await project();
	try {
		const tools = path.join(root, 'tools');
		await fs.mkdir(tools);
		await fs.writeFile(path.join(tools, 'buildtool.cmd'), '@echo off\r\necho got [%~1] [%~2]\r\n');
		const env = { ...process.env, PATH: tools + path.delimiter + (process.env.PATH ?? '') };
		const run = (args: string[]) => runCommand({ root, cwd: '.', command: 'buildtool', args, env, logDirectory: path.join(root, 'logs'), timeoutSec: 30 });
		const result = await run(['two words', '--tests=*Smoke*']);
		assert.deepEqual({ exitCode: result.exitCode, output: result.output.trim() }, { exitCode: 0, output: 'got [two words] [--tests=*Smoke*]' });
		for (const unsafe of ['%PATH%', 'a&calc', 'x|more', '"']) { await assert.rejects(run([unsafe]), /HARNESS_COMMAND_ARGUMENT_UNSAFE/); }
	} finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
