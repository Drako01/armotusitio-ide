/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as vscode from 'vscode';
import * as path from 'node:path';
import { listWorktrees, createWorktree } from './git.ts';
import { indexProject, summary } from './context.ts';
async function chooseProject(projects: any) { const all = await projects(); if (all.length === 1) { return all[0]; } return (await vscode.window.showQuickPick<vscode.QuickPickItem & { project: any }>(all.map((p: any) => ({ label: p.profile.name, description: p.profile.root, project: p })), { placeHolder: vscode.l10n.t('Eleg\u00ed el proyecto') }))?.project; }
function trust() { if (!vscode.workspace.isTrusted) { vscode.window.showWarningMessage(vscode.l10n.t('Esta acci\u00f3n requiere un workspace de confianza.')); return false; } return true; }
async function runTool(project: any, name: any, args: any, label: any) {
	const task = new vscode.Task({ type: 'ats-ide-tool', name }, project.folder, label, 'ArmoTuSitio IDE', new vscode.ProcessExecution(name, args, { cwd: project.profile.root }));
	task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.New };
	await vscode.tasks.executeTask(task);
}
function register(context: any, projects: any) {
	function add(name: any, callback: any) { context.subscriptions.push(vscode.commands.registerCommand('atsIde.' + name, callback)); }
	add('worktrees', async () => { const p = await chooseProject(projects); if (!p) { return; } try { const entries = await listWorktrees(p.profile.root); await vscode.window.showQuickPick(entries.map((e: any) => ({ label: e.branch || '(detached)', description: e.worktree })), { title: vscode.l10n.t('Worktrees de Git ({0})', String(entries.length)) }); } catch (e: any) { vscode.window.showErrorMessage(e.message); } });
	add('createWorktree', async () => {
		if (!trust()) { return; } const p = await chooseProject(projects); if (!p) { return; }
		const branch = await vscode.window.showInputBox({ prompt: vscode.l10n.t('Rama del nuevo worktree (por ejemplo feat/RED-123)'), validateInput: (value: any) => /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,120}$/.test(value) && !value.includes('..') ? null : vscode.l10n.t('Nombre de rama de Git no v\u00e1lido') });
		if (!branch) { return; }
		const base = path.join(p.profile.root, '.ats-worktrees');
		const create = vscode.l10n.t('Crear');
		if (await vscode.window.showWarningMessage(vscode.l10n.t('\u00bfCrear el worktree aislado {0} en {1}?', branch, base), { modal: true }, create) !== create) { return; }
		try { const target = await createWorktree(p.profile.root, base, branch); vscode.window.showInformationMessage(vscode.l10n.t('Worktree creado: {0}', target)); } catch (e: any) { vscode.window.showErrorMessage(e.message); }
	});
	add('context', async () => {
		const p = await chooseProject(projects); if (!p) { return; }
		const indexed = await indexProject(p.profile.root);
		const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: '# ' + p.profile.name + ' \u2014 Context inventory\n\nFiles indexed: ' + indexed.files.length + (indexed.truncated ? ' (limit reached)' : '') + '\n\nExtensions: ' + summary(indexed) + '\n\n## Files\n' + indexed.files.map((f: any) => '- `' + f + '`').join('\n') });
		await vscode.window.showTextDocument(doc);
	});
	add('github', async () => {
		if (!trust()) { return; } const p = await chooseProject(projects); if (!p) { return; }
		const action = await vscode.window.showQuickPick([{ label: vscode.l10n.t('Pull requests'), args: ['pr', 'list', '--repo', p.profile.repo] }, { label: vscode.l10n.t('Ejecuciones recientes de workflows'), args: ['run', 'list', '--repo', p.profile.repo, '--limit', '15'] }, { label: vscode.l10n.t('Estado del repositorio'), args: ['repo', 'view', p.profile.repo] }], { placeHolder: vscode.l10n.t('Comando de GitHub de solo lectura') });
		if (action) { await runTool(p, 'gh', action.args, 'ATS GitHub: ' + action.label); }
	});
	add('n8n', async () => {
		const url = vscode.workspace.getConfiguration('atsHarness').get('n8nUrl', 'http://127.0.0.1:5678');
		let parsed; try { parsed = new URL(url); } catch { vscode.window.showErrorMessage(vscode.l10n.t('La URL de n8n no es v\u00e1lida.')); return; }
		if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) { vscode.window.showErrorMessage(vscode.l10n.t('La URL de n8n no es segura: us\u00e1 http o https y sin credenciales.')); return; }
		await vscode.env.openExternal(vscode.Uri.parse(parsed.toString()));
	});
	add('agent', async () => {
		if (!trust()) { return; } const p = await chooseProject(projects); if (!p) { return; }
		const provider = await vscode.window.showQuickPick(['codex', 'claude'], { placeHolder: vscode.l10n.t('Eleg\u00ed una CLI instalada y autenticada') });
		if (!provider) { return; }
		const prompt = await vscode.window.showInputBox({ prompt: vscode.l10n.t('Tarea para enviar a {0}', String(provider)), ignoreFocusOut: true, validateInput: (value: string) => value.length > 4000 ? vscode.l10n.t('La tarea admite hasta {0} caracteres.', '4000') : undefined });
		if (!prompt?.trim()) { return; }
		const args = provider === 'codex' ? ['exec', prompt] : ['-p', prompt];
		if (await vscode.window.showWarningMessage(provider + ' will execute within ' + p.profile.name + ' and may modify files. Review its permissions and scope.', { modal: true }, 'Run agent') !== 'Run agent') { return; }
		await runTool(p, provider, args, 'ATS Agent: ' + provider);
	});
}
export { register };
