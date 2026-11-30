/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import { isThrottled, isUnauthenticated, isUnknownSession } from '../src/runtime/provider-errors.ts';

test('one classifier reads structured codes and each provider\'s wording the same way (audit P15)', () => {
	const throttled = ['RUNTIME_RATE_LIMITED', 'Claude AI usage limit reached|1764460800', 'You have hit your usage limit', 'HTTP 429', 'Fable 5.1 requires usage credits', 'Too Many Requests'];
	const unknown = ['No conversation found with session ID: 1234', 'thread not found', 'unknown thread id'];
	const unauthenticated = ['RUNTIME_UNAUTHENTICATED', 'Not logged in · Please run /login', 'not authenticated'];
	assert.deepStrictEqual({
		throttled: throttled.map(isThrottled), unknown: unknown.map(isUnknownSession), unauthenticated: unauthenticated.map(isUnauthenticated),
		// Ordinary failures and something quoted deep inside a long output are not misread.
		plain: [isThrottled('build failed'), isThrottled(undefined), isThrottled('x'.repeat(5000) + ' rate limit'), isUnknownSession('compile error'), isUnauthenticated('logged in using OAuth')]
	}, { throttled: throttled.map(() => true), unknown: unknown.map(() => true), unauthenticated: unauthenticated.map(() => true), plain: [false, false, false, false, false] });
});
