/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/* Scripted assistants for Act: the read-only decision turn ends with the route the test wants (fixtures only). */
import type { TaskRoute } from '../src/native-task-router.ts';

export const routeBlock = (route: TaskRoute, summary = 'Pedido', files: readonly string[] = []): string =>
	'```harness-route\n' + JSON.stringify({ route, summary, files }) + '\n```';

/** `output` as a scripted assistant answers: an Act decision turn gets `route` appended unless the output already decided. */
export function decided(output: string, instruction: string, route: TaskRoute = 'edit'): string {
	return instruction.includes('```harness-route') && !output.includes('```harness-route') ? output + '\n\n' + routeBlock(route) : output;
}
