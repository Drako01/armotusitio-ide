/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The extensions as Lola's own checks (master plan L9). A fixed table says which read-only extension tool runs when the
 * change touches what; Lola calls it herself, without a model, and keeps the result as evidence. A check whose extension
 * is missing, or whose arguments the project did not configure, is "not run" with the reason: never "passed". The
 * project can configure arguments or switch a check off in `.armotusitio/checks.json`.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import type { ExtensionServers } from './native-extension-mcp.ts';

export type CheckMoment = 'start' | 'plan' | 'done' | 'pull-request';
export interface CheckSpec {
	id: string;
	tool: string;
	moment: CheckMoment;
	/** True when the check applies to this change. */
	applies(changed: readonly string[], facts: { android?: boolean }): boolean;
	/** Arguments the tool needs that only the project can give (from `.armotusitio/checks.json`). */
	configured?: readonly string[];
	/** Arguments Lola can fill with data she already has. */
	args?(changed: readonly string[], task: string): Record<string, unknown>;
	/** A done goal is not done without it when it applies. */
	required?: boolean;
}

const code = (file: string): boolean => /\.(ts|tsx|js|jsx|mjs|cjs|go|py|java|kt|cs|php|rb|rs)$/i.test(file);

/** The fixed table of section L9. */
export const EXTENSION_CHECKS: readonly CheckSpec[] = [
	{ id: 'migrations', tool: 'persistivo_analyze_migrations', moment: 'done', required: true, configured: ['engine', 'version', 'directory'], applies: changed => changed.some(file => /(?:^|\/)migrations?\/.+\.sql$/i.test(file)) },
	{ id: 'contract', tool: 'contractivo_analyze_contract', moment: 'done', required: true, configured: ['file'], applies: changed => changed.some(file => /(?:^|\/)(?:openapi|swagger)[^/]*\.(?:ya?ml|json)$/i.test(file)) },
	{ id: 'pipelines', tool: 'orquestivo_analyze_pipelines', moment: 'done', required: true, applies: changed => changed.some(file => file.startsWith('.github/workflows/')) },
	{ id: 'scenarios', tool: 'saturivo_check_scenarios', moment: 'done', applies: changed => changed.some(file => /(?:^|\/)(?:\.saturivo|scenarios?)\/.+\.(?:ya?ml|json)$/i.test(file)) },
	{ id: 'impact', tool: 'noditrivo_analyze_change_impact', moment: 'done', applies: changed => changed.some(code), args: changed => ({ files: changed.filter(code).slice(0, 200) }) },
	{ id: 'review', tool: 'probato_review_changes', moment: 'pull-request', applies: changed => changed.length > 0 },
	{ id: 'machine', tool: 'indizivo_diagnose_project', moment: 'start', applies: () => true },
	{ id: 'android', tool: 'vivativo_check_android_setup', moment: 'start', applies: (_changed, facts) => !!facts.android },
	{ id: 'context', tool: 'vinculivo_project_context', moment: 'plan', applies: () => true, args: (_changed, task) => ({ task: task.slice(0, 2000) }) }
];

export interface CheckResult {
	id: string;
	tool: string;
	status: 'passed' | 'findings' | 'failed' | 'not-run';
	reason?: string;
	/** Server (extension) that ran it, for the evidence. */
	server?: string;
	summary?: string;
	required: boolean;
}

/** `.armotusitio/checks.json`: `{ "off": ["impact"], "args": { "migrations": { "engine": "postgres", ... } } }`. */
export interface ChecksConfig { off?: string[]; args?: Record<string, Record<string, unknown>> }

export async function readChecksConfig(root: string): Promise<ChecksConfig> {
	try {
		const value = JSON.parse(await fs.readFile(path.join(root, '.armotusitio', 'checks.json'), 'utf8')) as ChecksConfig;
		return { ...(Array.isArray(value.off) ? { off: value.off.filter(item => typeof item === 'string') } : {}), ...(value.args && typeof value.args === 'object' ? { args: value.args } : {}) };
	} catch { return {}; }
}

/** The checks that apply at `moment`, minus the ones the project switched off. */
export function plannedChecks(moment: CheckMoment, changed: readonly string[], config: ChecksConfig, facts: { android?: boolean } = {}): CheckSpec[] {
	return EXTENSION_CHECKS.filter(check => check.moment === moment && !config.off?.includes(check.id) && check.applies(changed, facts));
}

/** Fixed judgment of a tool result: an error fails; a positive count of critical, blocking or high findings is "findings". */
export function judge(result: { isError?: boolean; structuredContent?: unknown }): CheckResult['status'] {
	if (result.isError) { return 'failed'; }
	const counts: number[] = [];
	const visit = (value: unknown, depth: number): void => {
		if (!value || typeof value !== 'object' || depth > 3) { return; }
		for (const [key, item] of Object.entries(value)) {
			if (typeof item === 'number' && /^(?:critical|blocking|high|errors?)(?:count)?$/i.test(key)) { counts.push(item); }
			else { visit(item, depth + 1); }
		}
	};
	visit(result.structuredContent, 0);
	return counts.some(count => count > 0) ? 'findings' : 'passed';
}

interface ToolCallResult { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> }
export type ToolCaller = (launch: ExtensionServers['entries'][string], tool: string, args: Record<string, unknown>) => Promise<ToolCallResult>;

/** A minimal MCP stdio client: initialize, one `tools/call`, then the server is stopped. */
export const callExtensionTool: ToolCaller = (launch, tool, args) => new Promise((resolve, reject) => {
	if (launch.type !== 'stdio') { reject(Error('HARNESS_EXTENSION_CHECK_TRANSPORT')); return; }
	const child = spawn(launch.command, launch.args ?? [], { env: { ...process.env, ...launch.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
	const timer = setTimeout(() => { child.kill(); reject(Error('HARNESS_EXTENSION_CHECK_TIMEOUT')); }, 120_000);
	let buffer = '';
	const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
	child.stdout.setEncoding('utf8').on('data', chunk => {
		buffer += chunk;
		let index: number;
		while ((index = buffer.indexOf('\n')) >= 0) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (!line) { continue; }
			let message: { id?: number; result?: ToolCallResult; error?: { message?: string } };
			try { message = JSON.parse(line); } catch { continue; }
			if (message.id === 1) {
				send({ method: 'notifications/initialized' });
				send({ id: 2, method: 'tools/call', params: { name: tool, arguments: args } });
			} else if (message.id === 2) {
				clearTimeout(timer);
				child.kill();
				if (message.error) { resolve({ isError: true, content: [{ type: 'text', text: message.error.message ?? 'error' }] }); } else { resolve(message.result ?? {}); }
			}
		}
	});
	child.once('error', error => { clearTimeout(timer); reject(error); });
	send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'armotusitio-lola', version: '1' } } });
});

/** Runs the planned checks against the official extension servers of this window. */
export async function runExtensionChecks(checks: readonly CheckSpec[], servers: ExtensionServers, input: { changed: readonly string[]; task?: string; config: ChecksConfig; call?: ToolCaller }): Promise<CheckResult[]> {
	const call = input.call ?? callExtensionTool;
	const results: CheckResult[] = [];
	for (const check of checks) {
		const base = { id: check.id, tool: check.tool, required: !!check.required };
		const server = Object.keys(servers.tools).find(name => servers.tools[name][check.tool] !== undefined);
		if (!server) { results.push({ ...base, status: 'not-run', reason: 'extension not installed or not enabled' }); continue; }
		// Only read-only tools: anything else is never run by Lola on her own.
		if (servers.tools[server][check.tool] !== true) { results.push({ ...base, status: 'not-run', reason: 'tool is not read-only' }); continue; }
		const configured = input.config.args?.[check.id] ?? {};
		const missing = (check.configured ?? []).filter(name => configured[name] === undefined);
		if (missing.length) { results.push({ ...base, server, status: 'not-run', reason: 'configure ' + missing.join(', ') + ' in .armotusitio/checks.json' }); continue; }
		try {
			const result = await call(servers.entries[server], check.tool, { ...check.args?.(input.changed, input.task ?? ''), ...configured });
			const text = result.content?.find(item => item.type === 'text')?.text ?? '';
			results.push({ ...base, server, status: judge(result), ...(text ? { summary: text.slice(0, 1500) } : {}) });
		} catch (error) {
			results.push({ ...base, server, status: 'not-run', reason: error instanceof Error ? error.message : 'error' });
		}
	}
	return results;
}

/** The evidence section of the delivery, and whether a required check keeps the goal from being done. */
export function checksEvidence(results: readonly CheckResult[]): { markdown: string; blocking: CheckResult[] } {
	const label: Record<CheckResult['status'], string> = { 'passed': 'sin problemas', 'findings': 'con hallazgos', 'failed': 'fall\u00f3', 'not-run': 'no corrido' };
	const markdown = results.length ? ['## Controles de Lola (extensiones)', ...results.map(result => '- ' + result.tool + (result.server ? ' (' + result.server + ')' : '') + ': ' + label[result.status] + (result.reason ? ' \u2014 ' + result.reason : '') + (result.summary ? '\n  ' + result.summary.split('\n')[0].slice(0, 300) : ''))].join('\n') : '';
	return { markdown, blocking: results.filter(result => result.required && result.status !== 'passed') };
}
