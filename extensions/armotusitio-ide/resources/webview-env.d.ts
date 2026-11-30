/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** Globals of the webview pages: the host bridge, and the CommonJS module scope esbuild bundles (and the renderer tests shim). */
declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };
declare function require(id: string): any;
declare const module: { exports: unknown };
/**
 * JSON the extension posted to a webview (state, labels, entries). The host validates and redacts it; the page renders it as
 * received. No shared schema exists for these payloads yet, so they stay loosely typed at this one, named boundary.
 */
type HostData = any;
