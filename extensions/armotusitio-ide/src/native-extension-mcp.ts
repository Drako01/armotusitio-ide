/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * MCP servers of the ArmotuSitio extensions. An official, active extension declares its server in `package.json`
 * (`armotusitio.mcp`, built with `@armotusitio/mcp-kit`); the IDE starts it with its own Node, only from a file inside the
 * extension, and trusts the static tool manifest to know which tools exist and which ones only read.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { McpLaunch } from './native-mcp-servers.ts';

/** Contract versions between the IDE and an extension server that this IDE understands. */
const PROTOCOLS = new Set([1]);
const MAX_MANIFEST_BYTES = 256 * 1024;
const SERVER_NAME = /^[a-z][a-z0-9]{0,26}$/;
const TOOL_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
/** Server names of the extensions in this run; `ext-` keeps them apart from the user's own servers. */
export const EXTENSION_SERVER_PREFIX = 'ext-';

/** The part of `vscode.Extension` discovery needs; `vscode.extensions.all` lists only enabled extensions. */
export interface ExtensionInfo { id: string; extensionPath: string; packageJSON: unknown }

export interface ExtensionServers {
	entries: Record<string, McpLaunch>;
	/** Declared tools of each server: `true` when the tool only reads and never leaves the computer. */
	tools: Record<string, Record<string, boolean>>;
	/** Official extensions whose declaration was refused, with the reason. */
	problems: Array<{ extension: string; code: string }>;
}

interface Declaration { protocol?: unknown; command?: unknown; args?: unknown; tools?: unknown }
interface ManifestTool { name?: unknown; annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown; openWorldHint?: unknown } }

/** A file inside the extension folder, after links; anything else is refused. */
async function insideExtension(directory: string, relative: unknown, code: string): Promise<string> {
	if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) { throw Error(code); }
	const real = await fs.realpath(path.join(directory, relative)).catch(() => { throw Error(code); });
	const fromRoot = path.relative(await fs.realpath(directory), real);
	if (!fromRoot || fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) { throw Error(code); }
	return real;
}

async function readManifest(directory: string, declared: unknown): Promise<{ server: string; tools: Record<string, boolean> }> {
	const code = 'HARNESS_EXTENSION_MCP_MANIFEST';
	const file = await insideExtension(directory, declared, code);
	if ((await fs.stat(file)).size > MAX_MANIFEST_BYTES) { throw Error(code); }
	const manifest = JSON.parse(await fs.readFile(file, 'utf8')) as { protocol?: unknown; server?: { name?: unknown }; tools?: ManifestTool[] };
	const server = manifest.server?.name;
	if (!PROTOCOLS.has(manifest.protocol as number) || typeof server !== 'string' || !SERVER_NAME.test(server) || !Array.isArray(manifest.tools)) { throw Error(code); }
	const tools: Record<string, boolean> = {};
	for (const tool of manifest.tools) {
		const hints = tool.annotations;
		if (typeof tool.name !== 'string' || !TOOL_NAME.test(tool.name) || !tool.name.startsWith(server + '_') || Object.hasOwn(tools, tool.name)
			|| typeof hints?.readOnlyHint !== 'boolean' || typeof hints.destructiveHint !== 'boolean' || typeof hints.openWorldHint !== 'boolean') { throw Error(code); }
		tools[tool.name] = hints.readOnlyHint && !hints.destructiveHint && !hints.openWorldHint;
	}
	return { server, tools };
}

/** The extension servers this window may use: enabled official extensions only, each declaration checked. A server does not need its extension activated. */
export async function discoverExtensionServers(options: { extensions: readonly ExtensionInfo[]; official: readonly string[]; root: string; locale: string }): Promise<ExtensionServers> {
	const official = new Set(options.official.map(id => id.toLowerCase()));
	const found: ExtensionServers = { entries: {}, tools: {}, problems: [] };
	for (const extension of options.extensions) {
		const declaration = (extension.packageJSON as { armotusitio?: { mcp?: Declaration } } | undefined)?.armotusitio?.mcp;
		if (!official.has(extension.id.toLowerCase()) || !declaration) { continue; }
		try {
			if (!PROTOCOLS.has(declaration.protocol as number)) { throw Error('HARNESS_EXTENSION_MCP_PROTOCOL'); }
			const args = declaration.args;
			if (declaration.command !== 'node' || !Array.isArray(args) || !args.length || !args.every(arg => typeof arg === 'string')) { throw Error('HARNESS_EXTENSION_MCP_COMMAND'); }
			const script = await insideExtension(extension.extensionPath, args[0], 'HARNESS_EXTENSION_MCP_PATH');
			const manifest = await readManifest(extension.extensionPath, declaration.tools);
			const name = EXTENSION_SERVER_PREFIX + manifest.server;
			if (found.entries[name]) { throw Error('HARNESS_EXTENSION_MCP_MANIFEST'); }
			// The IDE's own Node runs the server: never an executable the extension names.
			found.entries[name] = {
				type: 'stdio', command: process.execPath, args: [script, ...args.slice(1)],
				env: { ELECTRON_RUN_AS_NODE: '1', ARMOTUSITIO_PROJECT_ROOT: options.root, ARMOTUSITIO_LOCALE: options.locale }
			};
			found.tools[name] = manifest.tools;
		} catch (error) {
			const code = error instanceof Error && /^HARNESS_EXTENSION_MCP_[A-Z]+$/.test(error.message) ? error.message : 'HARNESS_EXTENSION_MCP_MANIFEST';
			found.problems.push({ extension: extension.id, code });
		}
	}
	return found;
}

/** The window facts discovery reads; `vscode` satisfies it. */
export interface ExtensionHost {
	workspace: { isTrusted: boolean };
	env: { appRoot: string; language: string };
	extensions: { all: readonly ExtensionInfo[] };
}

/** Servers of the official extensions in this window, read fresh so installs and updates apply at once; none in an untrusted folder. */
export async function windowExtensionServers(host: ExtensionHost, root: string): Promise<ExtensionServers> {
	if (!host.workspace.isTrusted || !host.env?.appRoot || !host.extensions?.all) { return { entries: {}, tools: {}, problems: [] }; }
	// The product's own list of official extensions; when it cannot be read, no extension is trusted.
	const official: unknown = await fs.readFile(path.join(host.env.appRoot, 'product.json'), 'utf8')
		.then(text => (JSON.parse(text) as { autoUpdateBuiltinExtensionsByDefault?: unknown }).autoUpdateBuiltinExtensionsByDefault).catch(() => undefined);
	return discoverExtensionServers({ extensions: host.extensions.all, official: Array.isArray(official) ? official.filter(id => typeof id === 'string') : [], root, locale: host.env.language });
}

/** The `/mcp` section about the extensions: what each one offers and, for a refused one, what to do. */
export function describeExtensionServers(t: (text: string, ...args: string[]) => string, found: ExtensionServers, explain: (code: string) => string): string | undefined {
	const servers = Object.entries(found.tools);
	if (!servers.length && !found.problems.length) { return undefined; }
	return [
		t('Herramientas de tus extensiones de ArmotuSitio:'),
		...servers.map(([server, tools]) => {
			const names = Object.keys(tools);
			return '  ' + server.slice(EXTENSION_SERVER_PREFIX.length) + '  ' + t('{0} herramientas, {1} de solo lectura (corren sin preguntar)', String(names.length), String(names.filter(name => tools[name]).length));
		}),
		...found.problems.map(problem => '  ' + problem.extension + '  ' + t('no disponible') + ': ' + explain(problem.code))
	].join('\n');
}
