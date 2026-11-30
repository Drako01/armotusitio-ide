/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** The VS Code API, injected by the extension so tests can pass a fake; typed by the real `vscode.d.ts` (audit P07). */
export type VsCode = typeof import('vscode');
