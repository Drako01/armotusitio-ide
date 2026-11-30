/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { VsCode } from '../src/host-types.ts';

/** Any part of a type may be left out and fake functions may return simplified values; member names stay checked. */
export type FakeOf<T> = T extends (...args: never[]) => unknown ? (...args: any[]) => unknown : T extends object ? { [K in keyof T]?: FakeOf<T[K]> } : T;

/** The fake VS Code API of a test: only the members it provides exist, checked against the real typings. */
export function fakeVsCode(partial: FakeOf<VsCode>): VsCode {
	return partial as VsCode;
}
