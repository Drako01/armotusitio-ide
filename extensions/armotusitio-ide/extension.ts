/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as vscode from 'vscode';
import { detect, command, validatePlan } from './src/core.ts';
import { register as registerIntegrations } from './src/integrations.ts';
import { registerHome } from './src/home.ts';
import { registerActivity } from './src/activity.ts';
import { registerMcp } from './src/mcp.ts';
import { registerChat } from './src/chat.ts';
import { readProvider, selectProvider } from './src/provider.ts';
import { registerNativeHarness } from './src/native-integration.ts';
import { createActivityFeed } from './src/native-activity-feed.ts';
import { createExtension } from './src/extension-host.ts';

const extension = createExtension(vscode, { detect, command, validatePlan, registerIntegrations, registerHome, registerActivity, registerMcp, registerChat, readProvider, selectProvider, registerNativeHarness, createActivityFeed });

/** Extension entry point: VS Code calls it once per window. */
export function activate(context: vscode.ExtensionContext): void {
	extension.activate(context);
}

/** Nothing to release: every disposable is registered on the extension context. */
export function deactivate(): void { }
