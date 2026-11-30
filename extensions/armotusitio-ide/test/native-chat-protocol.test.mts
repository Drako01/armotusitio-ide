/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import { oneOf, parseChatMessage } from '../src/chat-protocol.ts';

test('only a known action made of plain data crosses the webview boundary (audit P09)', () => {
	const polluted = JSON.parse('{"action":"send","text":"hola","attachments":{"__proto__":{"admin":true}}}');
	let deep: unknown = 'x';
	for (let index = 0; index < 10; index++) { deep = { next: deep }; }
	assert.deepStrictEqual([
		parseChatMessage({ action: 'send', text: 'hola' })?.action,
		parseChatMessage({ action: 'runShell', command: 'rm' }),
		parseChatMessage(['send']),
		parseChatMessage(null),
		parseChatMessage(polluted),
		parseChatMessage({ action: 'send', text: deep }),
		parseChatMessage({ action: 'send', ...Object.fromEntries(Array.from({ length: 20 }, (_, index) => ['f' + index, index])) }),
		[oneOf(['act', 'ask'] as const, 'act'), oneOf(['act', 'ask'] as const, 'ACT'), oneOf(['act'] as const, 1)]
	], ['send', undefined, undefined, undefined, undefined, undefined, undefined, [true, false, false]]);
});
