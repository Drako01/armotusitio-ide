/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Lola's own language model (master plan A4), in shadow: a small model the user serves on this machine (Ollama or a
 * llama.cpp server with the same `/api/generate` shape) fills the same decision form, and Lola only records what it
 * proposed, to measure it against the outcome. It never decides. The request never leaves the machine: only loopback
 * addresses are accepted. Training happens outside the IDE with the confirmed examples `/lola exportar entrenamiento` writes.
 */
import { DECISION_FORM_CONTRACT, parseDecisionForm, type DecisionForm } from './native-decision-form.ts';

/** Longest wait for the local model; a slow model only loses its shadow guess. */
const LOCAL_TIMEOUT_MS = 20_000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The local model the user configured, or undefined when it is off or its address is not on this machine. */
export function localModelEndpoint(url: string, model: string): { url: URL; model: string } | undefined {
	if (!url.trim() || !/^[\w.:/-]{1,100}$/.test(model)) { return undefined; }
	try {
		const parsed = new URL('/api/generate', url);
		return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOOPBACK.has(parsed.hostname) ? { url: parsed, model } : undefined;
	} catch { return undefined; }
}

/** The local model's form for a request (A4 shadow); undefined when it does not answer in time or answers an invalid form. */
export async function askLocalModel(endpoint: { url: URL; model: string }, request: string, fetcher: typeof fetch = fetch): Promise<DecisionForm | undefined> {
	try {
		const response = await fetcher(endpoint.url, {
			method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS),
			body: JSON.stringify({ model: endpoint.model, stream: false, prompt: DECISION_FORM_CONTRACT + '\n\nUser request:\n' + request.slice(0, 4000) })
		});
		if (!response.ok) { return undefined; }
		const body = await response.json() as { response?: unknown };
		return typeof body.response === 'string' ? parseDecisionForm(body.response).form : undefined;
	} catch { return undefined; }
}
