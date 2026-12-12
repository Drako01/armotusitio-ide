/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The chat webview → extension protocol (audit P09): the single list of actions both sides share, and the boundary check
 * every message passes before it is dispatched. Field meaning (an id, a digest, a provider) is still checked by each
 * handler; this module refuses what no handler should ever see: unknown actions, non-objects and prototype keys.
 */

export const CHAT_ACTIONS = [
	'ready', 'draft', 'expandChat', 'sidebarChat', 'project', 'mcpCheck', 'providerCheck', 'mcpConfigure', 'mcpChangeKey', 'mcpEnable', 'mcpSettings',
	'openTasks', 'setupCheck', 'complete', 'openLink', 'dictate', 'openFile', 'checkpoints', 'checkpointDiff', 'sessions', 'send', 'approve', 'continue', 'retryReview',
	'discard', 'goal', 'approval', 'question', 'questionSkip', 'inlineDiff', 'openDiff', 'revertFile', 'unqueue', 'resumeSuspended', 'editSuspended',
	'discardSuspended', 'rewind', 'openHome', 'fix', 'cancel', 'provider', 'accounts', 'account', 'model', 'sandbox', 'mode', 'effort', 'reset'
] as const;
export type ChatAction = typeof CHAT_ACTIONS[number];
/** One message the chat webview sends; each handler narrows the fields it reads. */
export interface ChatWebviewMessage { readonly action: ChatAction; readonly [field: string]: unknown }

const ACTIONS: ReadonlySet<string> = new Set(CHAT_ACTIONS);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_FIELDS = 16;
const MAX_DEPTH = 6;

/** No prototype key anywhere and bounded nesting: a message is plain data. */
function plain(value: unknown, depth: number): boolean {
	if (value === null || typeof value !== 'object') { return true; }
	if (depth > MAX_DEPTH) { return false; }
	if (Array.isArray(value)) { return value.every(item => plain(item, depth + 1)); }
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) { return false; }
	return Object.keys(value).every(key => !FORBIDDEN_KEYS.has(key) && plain((value as Record<string, unknown>)[key], depth + 1));
}

/** The message when it is a known action made of plain data; `undefined` otherwise (the caller drops it). */
export function parseChatMessage(value: unknown): ChatWebviewMessage | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) { return undefined; }
	const action = (value as { action?: unknown }).action;
	if (typeof action !== 'string' || !ACTIONS.has(action) || Object.keys(value).length > MAX_FIELDS || !plain(value, 0)) { return undefined; }
	return value as ChatWebviewMessage;
}

/** `value` is one of `values`: the narrowing form of `values.includes(value)` for fields of a message. */
export function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
	return typeof value === 'string' && (values as readonly string[]).includes(value);
}
