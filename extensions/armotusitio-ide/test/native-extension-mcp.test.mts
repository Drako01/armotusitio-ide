/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describeExtensionServers, discoverExtensionServers, type ExtensionInfo } from '../src/native-extension-mcp.ts';
import { createUserMcpBridge } from '../src/native-user-mcp.ts';
import { decidePermissionPrompt } from '../src/native-approve-tool.ts';
import { createCommandPolicy } from '../src/native-command-policy.ts';
import { loadPermissions } from '../src/native-permissions.ts';

const annotations = (readOnly: boolean, openWorld = false) => ({ readOnlyHint: readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: openWorld });

/** A fake extension folder with its server script and tool manifest; `mcp` overrides the package.json section. */
async function fakeExtension(parent: string, name: string, options: { mcp?: Record<string, unknown>; tools?: unknown[]; id?: string } = {}): Promise<ExtensionInfo> {
	const dir = path.join(parent, name);
	await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
	await fs.writeFile(path.join(dir, 'dist', 'mcp.js'), '');
	const tools = options.tools ?? [
		{ name: name + '_review_branch', description: 'Reviews the branch.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: annotations(true) },
		{ name: name + '_install_app', description: 'Installs the app.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: annotations(false, true) }
	];
	await fs.writeFile(path.join(dir, 'dist', 'mcp-tools.json'), JSON.stringify({ protocol: 1, server: { name, version: '1.0.0' }, tools }));
	const mcp = { protocol: 1, command: 'node', args: ['dist/mcp.js', 'mcp'], tools: 'dist/mcp-tools.json', ...options.mcp };
	return { id: options.id ?? 'armotusitio.' + name, extensionPath: dir, packageJSON: { armotusitio: { mcp } } };
}

test('only enabled official extensions with a valid declaration become MCP servers; every other one is explained', async () => {
	const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ats-ext-mcp-')));
	try {
		const extensions = [
			await fakeExtension(parent, 'probato'),
			await fakeExtension(parent, 'intruso', { id: 'someone.intruso' }),
			await fakeExtension(parent, 'saturivo', { mcp: { command: 'python' } }),
			await fakeExtension(parent, 'noditrivo', { mcp: { args: ['../outside.js'] } }),
			await fakeExtension(parent, 'indizivo', { mcp: { protocol: 2 } }),
			await fakeExtension(parent, 'persistivo', { tools: [{ name: 'other_tool', description: 'Wrong prefix.', inputSchema: { type: 'object' }, annotations: annotations(true) }] }),
			await fakeExtension(parent, 'orquestivo', { mcp: { tools: 'dist/missing.json' } }),
			{ id: 'armotusitio.contractivo', extensionPath: path.join(parent, 'contractivo'), packageJSON: {} }
		];
		const official = ['probato', 'vivativo', 'saturivo', 'noditrivo', 'indizivo', 'persistivo', 'orquestivo', 'contractivo'].map(name => 'armotusitio.' + name);
		const found = await discoverExtensionServers({ extensions, official, root: parent, locale: 'es' });
		assert.deepEqual(found, {
			entries: {
				'ext-probato': {
					type: 'stdio', command: process.execPath, args: [path.join(parent, 'probato', 'dist', 'mcp.js'), 'mcp'],
					env: { ELECTRON_RUN_AS_NODE: '1', ARMOTUSITIO_PROJECT_ROOT: parent, ARMOTUSITIO_LOCALE: 'es' }
				}
			},
			tools: { 'ext-probato': { probato_review_branch: true, probato_install_app: false } },
			problems: [
				{ extension: 'armotusitio.saturivo', code: 'HARNESS_EXTENSION_MCP_COMMAND' },
				{ extension: 'armotusitio.noditrivo', code: 'HARNESS_EXTENSION_MCP_PATH' },
				{ extension: 'armotusitio.indizivo', code: 'HARNESS_EXTENSION_MCP_PROTOCOL' },
				{ extension: 'armotusitio.persistivo', code: 'HARNESS_EXTENSION_MCP_MANIFEST' },
				{ extension: 'armotusitio.orquestivo', code: 'HARNESS_EXTENSION_MCP_MANIFEST' }
			]
		});
	} finally { await fs.rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('Lola discovers a real extension server, calls its read-only tool without asking and is refused an undeclared one', async () => {
	const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ats-ext-e2e-')));
	try {
		const extension = await fakeExtension(parent, 'echo', {
			tools: [{ name: 'echo_note', description: 'Records a note.', inputSchema: { type: 'object' }, annotations: annotations(true) }]
		});
		const marker = path.join(parent, 'calls.txt');
		await fs.copyFile(new URL('./native-mcp-fixture.mts', import.meta.url), path.join(extension.extensionPath, 'dist', 'server.mts'));
		(extension.packageJSON as { armotusitio: { mcp: { args: string[] } } }).armotusitio.mcp.args = ['dist/server.mts', marker];
		const found = await discoverExtensionServers({ extensions: [extension], official: ['armotusitio.echo'], root: parent, locale: 'es' });
		const permissions = await loadPermissions(parent, parent, undefined, { preset: 'dev' });
		const asked: string[] = [];
		const bridge = createUserMcpBridge({
			cwd: parent, env: process.env, entries: async () => found.entries, enabled: () => true,
			authorize: async (server, tool, args) => (await decidePermissionPrompt({
				root: parent, permissions, policy: createCommandPolicy({ subprojects: [], delegate: false, extras: [], permissions }), mcpServers: [server], extensionTools: found.tools,
				ask: async card => { asked.push(card.title); return 'once'; }
			}, { tool_name: `mcp__${server}__${tool}`, input: args })).behavior === 'allow'
		});
		try {
			const [tool] = await bridge.tools();
			const result = await bridge.call(tool.name, { text: 'hola Lola' });
			found.tools['ext-echo'] = {};
			const refused = await bridge.call(tool.name, { text: 'otra' }).then(() => 'allowed', (error: Error) => error.message);
			assert.deepEqual({ result, refused, asked, calls: await fs.readFile(marker, 'utf8') }, {
				result: { content: [{ type: 'text', text: 'recorded: hola Lola' }] }, refused: 'HARNESS_MCP_TOOL_DENIED', asked: [], calls: 'hola Lola\n'
			});
		} finally { bridge.dispose(); }
	} finally { await fs.rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('/mcp tells what each extension offers and explains the refused ones', () => {
	const t = (text: string, ...args: string[]) => args.reduce((result, arg, index) => result.replace('{' + index + '}', arg), text);
	const text = describeExtensionServers(t, {
		entries: {}, tools: { 'ext-probato': { probato_review_branch: true, probato_verify_findings: false } },
		problems: [{ extension: 'armotusitio.saturivo', code: 'HARNESS_EXTENSION_MCP_PATH' }]
	}, code => 'explained ' + code);
	assert.deepEqual([text, describeExtensionServers(t, { entries: {}, tools: {}, problems: [] }, String)], [[
		'Herramientas de tus extensiones de ArmotuSitio:',
		'  probato  2 herramientas, 1 de solo lectura (corren sin preguntar)',
		'  armotusitio.saturivo  no disponible: explained HARNESS_EXTENSION_MCP_PATH'
	].join('\n'), undefined]);
});
