/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { harnessErrorCode, hasRecoveryHint, recoveryHint, setErrorLog } from '../src/native-error-catalog.ts';

test('every HARNESS_* code in the sources has its own recovery hint, never the generic fallback', async () => {
	const source = path.join(import.meta.dirname, '..', 'src');
	const codes = new Set<string>();
	for (const file of await fs.readdir(source)) {
		if (!file.endsWith('.ts')) { continue; }
		// Complete codes only: prefixes such as 'HARNESS_PROVIDER_' are built into full codes elsewhere.
		for (const match of (await fs.readFile(path.join(source, file), 'utf8')).matchAll(/'(HARNESS_[A-Z_]*[A-Z])'/g)) { codes.add(match[1]); }
	}
	codes.delete('HARNESS_OPERATION_FAILED');
	const missing = [...codes].filter(code => !hasRecoveryHint(code)).sort();
	assert.deepEqual({ missing, enough: codes.size > 200 }, { missing: [], enough: true });
	const t = (text: string, ...args: string[]) => text.replace(/\{(\d+)\}/g, (_, index) => args[Number(index)]);
	assert.match(recoveryHint(t, 'HARNESS_PROVIDER_QUOTA_EXCEEDED'), /cupo local/);
	assert.match(recoveryHint(t, 'HARNESS_NOT_A_REAL_CODE'), /podés reintentar/);
});


test('HTTP MCP errors have actionable, distinct recovery hints without leaking credentials', () => {
	const t = (message: string, ...args: string[]) => message.replace(/\{(\d+)\}/g, (_, index) => args[Number(index)]);
	const expectations: Array<[string, RegExp]> = [
		['HARNESS_MCP_HTTP_URL', /HTTPS|HTTP local/],
		['HARNESS_MCP_HTTP_HEADERS', /Authorization/],
		['HARNESS_MCP_HTTP_STATUS', /respuesta de error/]
	];
	for (const [code, expected] of expectations) {
		assert.equal(hasRecoveryHint(code), true, `Missing hint for ${code}`);
		const hint = recoveryHint(t, code);
		assert.match(hint, expected);
		assert.doesNotMatch(hint, /podés reintentar/);
	}
	assert.equal(new Set(expectations.map(([code]) => recoveryHint(t, code))).size, expectations.length);
});


test('document attachment errors have specific recovery guidance', () => {
	const t = (message: string, ...args: string[]) => message.replace(/\{(\d+)\}/g, (_, index) => args[Number(index)]);
	const codes = [
		'HARNESS_ATTACHMENT_BUSY', 'HARNESS_ATTACHMENT_FORMAT', 'HARNESS_ATTACHMENT_INVALID',
		'HARNESS_ATTACHMENT_LIMIT', 'HARNESS_DOCUMENT_CANCELLED', 'HARNESS_DOCUMENT_INVALID',
		'HARNESS_DOCUMENT_NO_TEXT', 'HARNESS_DOCUMENT_TEXT_LIMIT', 'HARNESS_DOCUMENT_TIMEOUT',
		'HARNESS_DOCUMENT_WORKER_EXIT', 'HARNESS_DOCUMENT_WORKER_FAILED',
		'HARNESS_NOTEBOOK_INVALID', 'HARNESS_PDF_INVALID', 'HARNESS_PDF_PAGE_LIMIT'
	];
	for (const code of codes) {
		assert.equal(hasRecoveryHint(code), true, code);
		const hint = recoveryHint(t, code);
		assert.ok(hint.length > 20, code);
		assert.doesNotMatch(hint, /La conversaci\u00f3n se conserva/, code);
	}
	assert.notEqual(recoveryHint(t, 'HARNESS_DOCUMENT_TIMEOUT'), recoveryHint(t, 'HARNESS_DOCUMENT_WORKER_FAILED'));
	assert.notEqual(recoveryHint(t, 'HARNESS_ATTACHMENT_FORMAT'), recoveryHint(t, 'HARNESS_ATTACHMENT_LIMIT'));
});

/** A Node system error, as `fs` throws it: the message carries the private path, `code` says what failed. */
function systemError(code: string, message: string): NodeJS.ErrnoException {
	return Object.assign(Error(message), { code, syscall: 'scandir' });
}

test('system errors get their own code and hint instead of the generic failure', () => {
	const t = (message: string, ...args: string[]) => message.replace(/\{(\d+)\}/g, (_, index) => args[Number(index)]);
	const codes = ['EPERM', 'EACCES', 'ENOSPC', 'EBUSY', 'ECONNRESET', 'EWHATEVER'].map(errno => harnessErrorCode(systemError(errno, errno + ': F:\\private\\.evidence')));
	assert.deepEqual(codes, ['HARNESS_SYSTEM_PERMISSION_DENIED', 'HARNESS_SYSTEM_PERMISSION_DENIED', 'HARNESS_SYSTEM_DISK_FULL', 'HARNESS_SYSTEM_FILE_BUSY', 'HARNESS_SYSTEM_NETWORK', 'HARNESS_OPERATION_FAILED']);
	assert.match(recoveryHint(t, 'HARNESS_SYSTEM_PERMISSION_DENIED'), /permisos/);
});

test('the real cause of a failure goes to the error log once, redacted, and never into the shown code', () => {
	const lines: string[] = [];
	setErrorLog(line => lines.push(line));
	try {
		const locked = systemError('EPERM', 'EPERM: operation not permitted, scandir \'F:\\rumbelia\\.evidence\' token=abc123');
		assert.equal(harnessErrorCode(locked), 'HARNESS_SYSTEM_PERMISSION_DENIED');
		harnessErrorCode(locked);
		harnessErrorCode(Error('HARNESS_TIMEOUT'));
		assert.equal(lines.length, 1);
		assert.match(lines[0], /^HARNESS_SYSTEM_PERMISSION_DENIED \u2190 Error EPERM \(scandir\): EPERM: operation not permitted, scandir 'F:\\rumbelia\\.evidence' token=\[redacted\]/);
	} finally { setErrorLog(undefined); }
});
