/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The single classifier of provider failures (audit P15). Structured codes come first (`RUNTIME_*` mapped from Codex's
 * `codexErrorInfo`); provider texts are a fallback for CLIs that only print a message. Every consumer asks here, so a new
 * provider wording is added once and covered by `test/native-provider-errors.test.mts`.
 */

/** Usage limits, throttling and exhausted credits, in a code (`RUNTIME_RATE_LIMITED`) or in a provider's words. */
const THROTTLED = /rate[ _-]?limit|too many requests|usage limit|quota exceeded|requires usage credits|\b429\b/i;
/** A resumed session or thread id the provider no longer knows. */
const UNKNOWN_SESSION = /not found|no (?:such )?(?:conversation|session|thread)|unknown (?:thread|session)|does not exist|invalid (?:thread|session)/i;
/** A CLI without a signed-in account. */
const UNAUTHENTICATED = /RUNTIME_UNAUTHENTICATED|not logged in|not authenticated/i;
/** Texts are judged by their beginning: a long output must not match on something quoted deep inside it. */
const HEAD = 4096;

export function isThrottled(text: string | undefined): boolean { return !!text && THROTTLED.test(text.slice(0, HEAD)); }
export function isUnknownSession(text: string | undefined): boolean { return !!text && UNKNOWN_SESSION.test(text.slice(0, HEAD)); }
export function isUnauthenticated(text: string | undefined): boolean { return !!text && UNAUTHENTICATED.test(text.slice(0, HEAD)); }
