/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Fails when a VS Code window message, quick pick or input box shows a literal string instead of `vscode.l10n.t` (audit P21).
 * It reads each `vscode.window.show*(...)` call on its line: a quoted text with words that is not inside `t(`/`l10n.t(` is loose.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const root = import.meta.dirname;
const CALL = /vscode\.window\.show(?:Information|Warning|Error)Message|vscode\.window\.show(?:QuickPick|InputBox)/;
/** Visible option keys and the message argument; identifiers, ids and code-like values are not prose. */
const LITERAL = /(?:show(?:Information|Warning|Error)Message\(\s*|(?:title|placeHolder|prompt):\s*)(?<quote>['"`])(?<text>(?:(?!\k<quote>).)*[A-Za-z\u00c0-\u024f]{3,}(?:(?!\k<quote>).)*)\k<quote>/g;

async function sources(): Promise<string[]> {
	const files = (await readdir(path.join(root, 'src'), { recursive: true })).filter(file => file.endsWith('.ts')).map(file => path.join('src', file));
	return [...files, 'extension.ts'];
}

const loose: string[] = [];
for (const file of await sources()) {
	const lines = (await readFile(path.join(root, file), 'utf8')).split('\n');
	lines.forEach((line, index) => {
		if (!CALL.test(line)) { return; }
		for (const match of line.matchAll(LITERAL)) {
			// An upper-case identifier such as a variable name placeholder (`APP_E2E_DSN`) is an example value, not prose,
			// and a template made only of interpolated values carries no text of its own.
			const prose = match.groups!.text.replace(/\$\{[^}]*\}/g, '').replace(/\\n/g, ' ');
			if (/^[A-Z0-9_]+$/.test(match.groups!.text) || !/[A-Za-z\u00c0-\u024f]{3,}/.test(prose)) { continue; }
			loose.push(`${file}:${index + 1}: ${match.groups!.text.slice(0, 80)}`);
		}
	});
}
if (loose.length) {
	console.error('Visible strings must go through vscode.l10n.t:\n' + loose.join('\n'));
	process.exit(1);
}
