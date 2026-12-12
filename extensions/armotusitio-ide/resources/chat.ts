/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/* Lola, the conversational assistant. All content is rendered with textContent; the host owns every effect. */
'use strict';
import type { ChatAction, ChatWebviewMessage } from '../src/chat-protocol.ts';
/** Every message to the extension follows the shared protocol (audit P09): a misspelled action fails to compile. */
const api: { postMessage(message: ChatWebviewMessage): void; getState(): unknown; setState(state: unknown): void } = acquireVsCodeApi();
const { parseMarkdown, parseInline, highlightCode } = require('./markdown.ts');
const { createSuggest } = require('./composer-suggest.ts');

const { safeChatDraft } = require('../src/native-chat-draft.ts');
const app = document.getElementById('app')!;
let L: any = null;
let state: any = null;
const rendered = new Map<string, HTMLElement>();
let ticker: number | undefined;
let suggest: ReturnType<typeof createSuggest> | undefined;
/** Files pasted, dropped or picked for the next message; memory-only until sent, never part of a saved draft. */
let stagedFiles: Array<{ id: number; name: string; mime: string; data: string; size: number }> = [];
let stagedSequence = 0;

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) { node.className = className; }
	if (text !== undefined) { node.textContent = text; }
	return node;
}
function format(template: string, ...args: string[]): string { return template.replace(/\{(\d+)\}/g, (_, index) => args[Number(index)] ?? ''); }
function providerName(provider: string | undefined): string { return provider === 'codex+claude' ? L.collaborative : provider === 'claude' ? L.claude : L.codex; }
/** The selector's choices; "Codex + Claude" is a mode on top of the two providers, not a third provider. */
const PROVIDER_CHOICES = ['codex', 'claude', 'codex+claude'];
function selectedChoice(): string { return state?.chat?.collaboration ? 'codex+claude' : state?.chat?.provider ?? 'codex'; }
/** The mode is only as ready as its least ready provider. */
function choiceInfo(choice: string | undefined): { status: string; version?: string } {
	if (choice !== 'codex+claude') { return (choice && state.providers[choice]) || { status: 'unknown' }; }
	const both = ['codex', 'claude'].map(provider => state.providers[provider] || { status: 'unknown' });
	return both.find(info => info.status !== 'ready') ?? both[0];
}
const providerStatusSymbols: Record<string, string> = { ready: '\u2713', unauthenticated: '!', unavailable: '\u00d7', incompatible: '\u2260', unknown: '?', checking: '\u2026' };
const mcpStatusSymbols: Record<string, string> = { connected: providerStatusSymbols.ready, disconnected: providerStatusSymbols.unavailable, error: providerStatusSymbols.unavailable, checking: providerStatusSymbols.checking };
/** Simple Icons v15.0.0 (CC0); OpenAI and Claude trademarks belong to their respective owners. */
function providerIcon(provider: string): SVGElement {
	const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	icon.setAttribute('viewBox', '0 0 24 24'); icon.setAttribute('class', 'provider-icon'); icon.setAttribute('aria-hidden', 'true');
	const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
	path.setAttribute('d', provider === 'claude'
		? 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z'
		: 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z');
	path.setAttribute('fill', 'currentColor');
	icon.append(path); return icon;
}
/** A decorative 16px line icon drawn in the current text color. */
function lineIcon(className: string, d: string): SVGElement {
	const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	icon.setAttribute('viewBox', '0 0 16 16'); icon.setAttribute('class', className); icon.setAttribute('aria-hidden', 'true');
	const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
	path.setAttribute('d', d);
	path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'currentColor'); path.setAttribute('stroke-width', '1.2'); path.setAttribute('stroke-linecap', 'round'); path.setAttribute('stroke-linejoin', 'round');
	icon.append(path); return icon;
}
/** A speech bubble with a plus: start a new conversation. */
function newChatIcon(): SVGElement { return lineIcon('new-chat-icon', 'M8 1.5a6.5 6.5 0 0 0-5.7 9.63L1.5 14.5l3.37-.8A6.5 6.5 0 1 0 8 1.5ZM8 5v6M5 8h6'); }
/** A microphone: dictate the message by voice. */
function micIcon(): SVGElement { return lineIcon('mic-icon', 'M8 1.5a2 2 0 0 0-2 2v4a2 2 0 0 0 4 0v-4a2 2 0 0 0-2-2ZM4 7.5a4 4 0 0 0 8 0M8 11.5v3M5.5 14.5h5'); }
function elapsed(from: string): string {
	const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(from)) / 1000));
	return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}
function duration(ms: number): string { return ms < 60000 ? Math.round(ms / 1000) + ' s' : Math.floor(ms / 60000) + ' min ' + Math.round((ms % 60000) / 1000) + ' s'; }

const COPIED_FEEDBACK_MS = 1500;
function copyButton(text: string, className: string, label: string): HTMLButtonElement {
	const button = el('button', className, L.copy) as HTMLButtonElement; button.type = 'button'; button.setAttribute('aria-label', label);
	button.addEventListener('click', () => { void navigator.clipboard?.writeText(text).then(() => { button.textContent = L.copied; setTimeout(() => { button.textContent = L.copy; }, COPIED_FEEDBACK_MS); }); });
	return button;
}
/** A project file named in an answer (`src/app.ts:42`, `src/app.ts#L42`): at least one folder, so `console.log` is never a file. */
const FILE_REFERENCE = /^(?<path>(?:[\w.@-]+\/)+[\w.@-]+\.\w+)(?:(?::|#L)(?<line>\d+)(?::\d+)?)?$/;
/** What a click on an inline part opens; the host validates it again. Any other scheme stays inert text. */
function inlineTarget(part: any): { action: 'openLink'; href: string } | { action: 'openFile'; path: string; line?: number } | undefined {
	const source = part.type === 'link' ? part.href : part.type === 'code' ? part.text : undefined;
	if (typeof source !== 'string') { return undefined; }
	if (part.type === 'link' && /^https?:\/\//i.test(source)) { return { action: 'openLink', href: source }; }
	const file = FILE_REFERENCE.exec(source.replace(/^\.\//, ''))?.groups;
	return file ? { action: 'openFile', path: file.path, ...(file.line ? { line: Number(file.line) } : {}) } : undefined;
}
function inlines(target: HTMLElement, parts: any[]): HTMLElement {
	for (const part of parts) {
		if (part.type === 'text') { target.append(document.createTextNode(part.text)); continue; }
		const node = el(part.type === 'link' ? 'span' : part.type, part.type === 'link' ? 'md-link' : undefined, part.text);
		const open = inlineTarget(part);
		if (!open) {
			if (part.type === 'link') { node.title = part.href; }
			target.append(node);
			continue;
		}
		// A real link opens like in Claude or Codex: pages through VS Code's own confirmation, files in the editor.
		const button = el('button', 'inline-link') as HTMLButtonElement; button.type = 'button';
		const where = open.action === 'openLink' ? open.href : open.path + (open.line ? ':' + open.line : '');
		button.title = format(open.action === 'openLink' ? L.openLinkRef : L.openFileRef, where);
		button.setAttribute('aria-label', part.text === where ? button.title : part.text + '. ' + button.title);
		button.addEventListener('click', () => api.postMessage(open));
		button.append(node); target.append(button);
	}
	return target;
}
function markdown(source: string): HTMLElement {
	const root = el('div', 'markdown');
	for (const block of parseMarkdown(source)) {
		if (block.type === 'heading') { root.append(inlines(el('h' + Math.min(6, block.level + 2)), block.inlines)); }
		else if (block.type === 'paragraph') { root.append(inlines(el('p'), block.inlines)); }
		else if (block.type === 'quote') { root.append(inlines(el('blockquote'), block.inlines)); }
		else if (block.type === 'rule') { root.append(el('hr')); }
		else if (block.type === 'list') {
			const list = el(block.ordered ? 'ol' : 'ul');
			for (const item of block.items) { list.append(inlines(el('li'), item)); }
			root.append(list);
		} else if (block.type === 'table') {
			const wrap = el('div', 'table-wrap'); const table = el('table');
			const head = el('tr'); for (const cell of block.header) { head.append(inlines(el('th'), cell)); }
			table.append(head);
			for (const row of block.rows) { const tr = el('tr'); for (const cell of row) { tr.append(inlines(el('td'), cell)); } table.append(tr); }
			wrap.append(table); root.append(wrap);
		} else if (block.type === 'code') {
			const figure = el('div', 'code-block');
			const bar = el('div', 'code-bar'); bar.append(el('span', 'code-lang', block.language || 'text'));
			bar.append(copyButton(block.text, 'link-button', L.copyCode));
			// Colored like the editor reads code; every token is still a text node.
			const code = el('code');
			for (const token of highlightCode(block.language, block.text)) { code.append(token.type === 'text' ? document.createTextNode(token.text) : el('span', 'tok-' + token.type, token.text)); }
			const pre = el('pre'); pre.append(code);
			figure.append(bar, pre); root.append(figure);
		}
	}
	return root;
}

// ---------------------------------------------------------------- layout
function shell(): void {
	app.textContent = '';
	rendered.clear();
	const header = el('header', 'topbar');
	const brand = el('div', 'brand');
	const logo = document.createElement('img'); logo.src = app.dataset.logo ?? ''; logo.alt = ''; logo.width = 24; logo.height = 24;
	const titles = el('div', 'brand-text');
	titles.append(el('h1', undefined, L.title));
	const project = el('select', 'project-select') as HTMLSelectElement; project.id = 'project'; project.setAttribute('aria-label', L.project);
	project.addEventListener('change', () => api.postMessage({ action: 'project', id: project.value }));
	const projectName = el('span', 'project-name'); projectName.id = 'project-name';
	titles.append(project, projectName);
	brand.append(logo, titles);

	const controls = el('div', 'controls');
	const switcher = el('div', 'provider-switch'); switcher.setAttribute('role', 'radiogroup'); switcher.setAttribute('aria-label', L.provider);
	for (const provider of PROVIDER_CHOICES) {
		const button = el('button', 'provider-option') as HTMLButtonElement; button.type = 'button'; button.dataset.provider = provider; button.setAttribute('role', 'radio');
		const status = el('span', 'provider-status'); status.setAttribute('aria-hidden', 'true');
		if (provider === 'codex+claude') { button.classList.add('collaborative'); button.append(providerIcon('codex'), el('span', 'provider-plus', '+'), providerIcon('claude'), status); }
		else { button.append(providerIcon(provider), status); }
		button.addEventListener('click', () => api.postMessage({ action: 'provider', provider }));
		switcher.append(button);
	}
	switcher.addEventListener('keydown', event => {
		if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') { return; }
		const index = PROVIDER_CHOICES.indexOf(selectedChoice());
		const next = PROVIDER_CHOICES[(index + (event.key === 'ArrowRight' ? 1 : PROVIDER_CHOICES.length - 1)) % PROVIDER_CHOICES.length];
		api.postMessage({ action: 'provider', provider: next });
		(switcher.querySelector('[data-provider="' + next + '"]') as HTMLElement)?.focus();
		event.preventDefault();
	});
	const providerIdentity = el('span', 'provider-identity'); providerIdentity.id = 'provider-identity';
	const providers = el('div', 'provider-controls'); providers.append(switcher, providerIdentity);
	const account = el('select', 'account-select') as HTMLSelectElement; account.id = 'account';
	account.addEventListener('change', () => {
		if (account.value === '__manage') { account.value = state?.accounts?.[state?.chat?.provider]?.selected ?? ''; api.postMessage({ action: 'accounts' }); return; }
		api.postMessage({ action: 'account', provider: state?.chat?.provider, profileId: account.value });
	});
	const accountNote = el('span', 'account-note'); accountNote.id = 'account-note'; accountNote.setAttribute('role', 'status');
	const model = el('select', 'model-select') as HTMLSelectElement; model.id = 'model';
	model.addEventListener('change', () => api.postMessage({ action: 'model', provider: state?.chat?.provider, model: model.value }));
	const effort = el('select', 'effort-select') as HTMLSelectElement; effort.id = 'effort';
	effort.addEventListener('change', () => api.postMessage({ action: 'effort', provider: state?.chat?.provider, effort: effort.value }));
	const mode = el('select', 'mode-select') as HTMLSelectElement; mode.id = 'mode';
	for (const [value, label] of [['act', L.modeAct], ['ask', L.modeAsk]]) { const item = el('option', '', label) as HTMLOptionElement; item.value = value; mode.append(item); }
	mode.setAttribute('aria-label', L.mode); mode.title = L.modeHint;
	mode.addEventListener('change', () => api.postMessage({ action: 'mode', mode: mode.value }));
	const sandbox = el('label', 'sandbox-switch'); sandbox.id = 'sandbox-switch'; sandbox.title = L.sandboxHint; sandbox.hidden = true;
	const sandboxBox = el('input') as HTMLInputElement; sandboxBox.type = 'checkbox'; sandboxBox.id = 'sandbox-full'; sandboxBox.setAttribute('role', 'switch');
	sandboxBox.setAttribute('aria-label', L.sandboxFull); sandboxBox.title = L.sandboxHint;
	sandboxBox.addEventListener('change', () => api.postMessage({ action: 'sandbox', full: sandboxBox.checked }));
	const track = el('span', 'switch-track'); track.setAttribute('aria-hidden', 'true');
	track.append(el('span', 'switch-thumb'));
	sandbox.append(sandboxBox, track, el('span', '', L.sandboxFull));
	const mcp = el('button', 'mcp-pill') as HTMLButtonElement; mcp.type = 'button'; mcp.id = 'mcp-pill';
	mcp.setAttribute('aria-expanded', 'false'); mcp.setAttribute('aria-controls', 'mcp-details');
	const mcpStatus = el('span', 'provider-status mcp-status'); mcpStatus.setAttribute('aria-hidden', 'true');
	mcp.append(el('span', 'dot'), el('span', 'mcp-label'), mcpStatus);
	mcp.addEventListener('click', () => toggle('mcp-details', mcp));
	const more = el('button', 'icon-button', '\u22ef') as HTMLButtonElement; more.type = 'button'; more.id = 'menu-button';
	more.setAttribute('aria-label', L.menu); more.title = L.menu; more.setAttribute('aria-expanded', 'false'); more.setAttribute('aria-controls', 'menu');
	more.addEventListener('click', () => toggle('menu', more));
	// Shortcut to the menu's New conversation: same host action and confirmation, one click away.
	const fresh = el('button', 'icon-button new-chat') as HTMLButtonElement; fresh.type = 'button'; fresh.id = 'new-chat';
	fresh.setAttribute('aria-label', L.newChat); fresh.title = L.newChat;
	fresh.append(newChatIcon());
	fresh.addEventListener('click', () => api.postMessage({ action: 'reset' }));
	const quota = el('span', 'quota'); quota.id = 'quota'; quota.hidden = true; quota.setAttribute('role', 'group'); quota.tabIndex = 0;
	quota.append(el('span', 'quota-icon'), el('span', 'quota-text'));
	// The header says who answers and with which account; how this message runs lives next to the composer.
	controls.append(providers, account, accountNote, quota, mcp, fresh, more);
	header.append(brand, controls);

	const details = el('section', 'popover mcp-details'); details.id = 'mcp-details'; details.hidden = true; details.setAttribute('aria-label', L.mcp);
	const menu = el('div', 'popover menu'); menu.id = 'menu'; menu.hidden = true; menu.setAttribute('role', 'group'); menu.setAttribute('aria-label', L.menu);
	for (const [action, label] of [['expandChat', L.expandChat], ['sidebarChat', L.sidebarChat], ['sessions', L.sessions], ['checkpoints', L.checkpoints], ['reset', L.newChat], ['commands', L.commands], ['providerCheck', L.refreshProviders], ['setupCheck', L.setupCheck], ['openTasks', L.openTasks]]) {
		const item = el('button', 'menu-item', label) as HTMLButtonElement; item.type = 'button';
		item.addEventListener('click', () => {
			closePopovers();
			if (action === 'commands') { submit('/comandos'); return; }
			api.postMessage({ action });
		});
		menu.append(item);
	}
	const banner = el('div', 'banner'); banner.id = 'banner'; banner.setAttribute('role', 'status');
	const log = el('main', 'log'); log.id = 'log'; log.setAttribute('role', 'log'); log.setAttribute('aria-live', 'polite'); log.setAttribute('aria-label', L.log); log.tabIndex = 0;
	const thread = el('div', 'thread'); thread.id = 'thread';
	// Live activity sits outside the log region: its clock would otherwise be announced every second.
	const activity = el('section', 'activity'); activity.id = 'activity'; activity.setAttribute('aria-label', L.activity);
	const approvals = el('section', 'approvals'); approvals.id = 'approvals'; approvals.setAttribute('aria-label', L.approvals); approvals.hidden = true;
	const empty = el('section', 'empty'); empty.id = 'empty';
	const announcer = el('div', 'visually-hidden'); announcer.id = 'announcer'; announcer.setAttribute('role', 'status');
	const conversation = el('div', 'conversation'); conversation.append(thread);
	log.append(empty, conversation);

	const form = el('form', 'composer') as HTMLFormElement; form.id = 'composer';
	const box = el('div', 'composer-box');
	const input = el('textarea') as HTMLTextAreaElement; input.id = 'prompt'; input.rows = 1; input.placeholder = L.placeholder;
	input.setAttribute('aria-label', L.placeholder); input.setAttribute('aria-describedby', 'composer-hint');
	const send = el('button', 'send', L.send) as HTMLButtonElement; send.type = 'submit'; send.id = 'send';
	const stop = el('button', 'secondary stop', L.cancel) as HTMLButtonElement; stop.type = 'button'; stop.id = 'stop'; stop.hidden = true;
	stop.addEventListener('click', () => api.postMessage({ action: 'cancel' }));
	const media = el('div', 'pending-media'); media.id = 'pending-media'; media.setAttribute('aria-live', 'polite'); media.hidden = true;
	box.append(input, stop, send);
	// Dictation: the cursor goes to the box first, so Windows voice typing writes the message there.
	if (L.dictation) {
		const mic = el('button', 'secondary dictate') as HTMLButtonElement; mic.type = 'button'; mic.id = 'dictate';
		mic.title = L.dictateHint; mic.setAttribute('aria-label', L.dictate);
		mic.append(micIcon());
		mic.addEventListener('click', () => { input.focus(); api.postMessage({ action: 'dictate' }); });
		box.insertBefore(mic, stop);
	}
	// Mode, model and effort sit under the text, as in Claude and Codex: chosen where the message is written.
	const tools = el('div', 'composer-tools'); tools.setAttribute('role', 'group'); tools.setAttribute('aria-label', L.composerTools);
	// How full the conversation is, from the provider's own numbers, and summarizing whenever the user decides.
	const gauge = el('span', 'context-gauge'); gauge.id = 'context-gauge'; gauge.hidden = true; gauge.setAttribute('role', 'status');
	const compact = el('button', 'link-button compact', L.compact) as HTMLButtonElement; compact.type = 'button'; compact.id = 'compact'; compact.title = L.compactHint;
	compact.addEventListener('click', () => submit('/resumir'));
	tools.append(mode, model, effort, sandbox, gauge, compact, el('p', 'hint', L.keyboard));
	form.append(media, box, tools);
	// Any file type, like a chat with Claude Code or Codex: the host validates and saves it; nothing here asks for confirmation.
	const picker = el('input') as HTMLInputElement; picker.type = 'file'; picker.multiple = true; picker.hidden = true;
	const attach = el('button', 'secondary attach', '+') as HTMLButtonElement; attach.type = 'button'; attach.id = 'attach';
	attach.title = L.attach; attach.setAttribute('aria-label', L.attach);
	attach.addEventListener('click', () => picker.click());
	picker.addEventListener('change', () => { capture([...(picker.files ?? [])]); picker.value = ''; });
	box.prepend(attach, picker);
	input.addEventListener('paste', event => {
		const files = [...(event.clipboardData?.files ?? [])];
		if (!files.length) { return; }
		event.preventDefault();
		capture(files);
	});
	form.addEventListener('dragover', event => { if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); } });
	form.addEventListener('drop', event => {
		const files = [...(event.dataTransfer?.files ?? [])];
		if (!files.length) { return; }
		event.preventDefault();
		capture(files);
	});
	(tools.lastElementChild as HTMLElement).id = 'composer-hint';
	form.addEventListener('submit', event => { event.preventDefault(); submit(input.value); });
	// An unsent message survives the view being hidden or reloaded. Text that looks like a credential is never kept.
	if (state?.project?.id) { input.value = projectDraft(state.project.id); requestAnimationFrame(autosize); }
	input.addEventListener('input', () => retainDraft(input.value));
	suggest = createSuggest(input, form, (message: HostData) => api.postMessage(message), { commands: L.commandsLabel, files: L.filesLabel, commandList: L.commandList });
	input.addEventListener('keydown', event => {
		if (suggest.key(event)) { event.preventDefault(); return; }
		// Esc stops the running task, as in Claude and Codex; the suggestion list and popovers close first.
		if (event.key === 'Escape' && busy() && !state.chat.activity.cancelling) { event.preventDefault(); api.postMessage({ action: 'cancel' }); return; }
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); form.requestSubmit(); }
	});
	input.addEventListener('input', autosize);
	input.addEventListener('input', () => suggest.update());
	input.addEventListener('blur', () => suggest.close());
	// Autonomous goals of the window share the approvals' card language: what runs, its state, open questions and controls.
	const goals = el('section', 'goals'); goals.id = 'goals'; goals.setAttribute('aria-label', L.goals); goals.hidden = true;
	// Opened from the menu: the host answers with a read-only listing; nothing here writes files.
	const checkpoints = el('section', 'goals checkpoints'); checkpoints.id = 'checkpoints'; checkpoints.setAttribute('aria-labelledby', 'checkpoints-title'); checkpoints.hidden = true;
	checkpoints.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); closeCheckpoints(); } });
	// Requests kept after a failure or an interruption: they never run by themselves, the user decides (JUN-011).
	const suspended = el('section', 'goals suspended'); suspended.id = 'suspended'; suspended.setAttribute('aria-label', L.suspendedHint); suspended.hidden = true;
	app.append(header, details, menu, banner, log, approvals, goals, suspended, checkpoints, activity, announcer, form);
	drawStagedFiles();
}
// Registered once: `shell()` runs again whenever the host re-sends labels.
document.addEventListener('keydown', event => {
	if (event.key !== 'Escape') { return; }
	const open = ['mcp-details', 'menu'].find(id => document.getElementById(id)?.hidden === false);
	closePopovers();
	// Return focus to the control that opened the popover (WCAG 2.4.3).
	if (open) { document.getElementById(open === 'menu' ? 'menu-button' : 'mcp-pill')?.focus(); }
});
document.addEventListener('click', event => {
	const target = event.target as HTMLElement;
	if (L && !target.closest('.popover') && !target.closest('#mcp-pill') && !target.closest('#menu-button')) { closePopovers(); }
});
function announceMediaError(text: string): void {
	const announcer = document.getElementById('announcer');
	if (announcer) { announcer.textContent = text; }
}
/** Reads each file as base64 within the limits the host enforces again; a file over a limit is announced, not sent. */
function capture(files: File[]): void {
	if (!state?.trusted) { announceMediaError(L.attachUntrusted); return; }
	const limit = format(L.attachLimit, String(L.maxUploads), String(L.maxUploadBytes / (1024 * 1024)), String(L.maxUploadTotalBytes / (1024 * 1024)));
	let total = stagedFiles.reduce((sum, staged) => sum + staged.size, 0);
	for (const file of files) {
		if (!file.size) { continue; }
		if (stagedFiles.length >= L.maxUploads || file.size > L.maxUploadBytes || total + file.size > L.maxUploadTotalBytes) { announceMediaError(limit); return; }
		total += file.size;
		const id = ++stagedSequence;
		const reader = new FileReader();
		reader.addEventListener('load', () => {
			if (typeof reader.result !== 'string' || !reader.result.startsWith('data:')) { return; }
			stagedFiles = [...stagedFiles, { id, name: file.name.slice(0, 200), mime: file.type, data: reader.result.slice(reader.result.indexOf(',') + 1), size: file.size }];
			drawStagedFiles();
		});
		reader.readAsDataURL(file);
	}
}
function drawStagedFiles(): void {
	const container = document.getElementById('pending-media');
	if (!container) { return; }
	container.textContent = '';
	container.hidden = !stagedFiles.length;
	for (const staged of stagedFiles) {
		const item = el('span', 'pending-file');
		if (staged.mime === 'image/png' || staged.mime === 'image/jpeg' || staged.mime === 'image/gif' || staged.mime === 'image/webp') {
			const image = el('img') as HTMLImageElement;
			image.alt = staged.name;
			image.src = 'data:' + staged.mime + ';base64,' + staged.data;
			image.width = 48; image.height = 48;
			item.append(image);
		}
		item.append(el('span', 'muted', staged.name + ' (' + (staged.size < 1024 * 1024 ? Math.max(1, Math.round(staged.size / 1024)) + ' KB' : (staged.size / (1024 * 1024)).toFixed(1) + ' MB') + ')'));
		const remove = el('button', 'secondary', 'x') as HTMLButtonElement;
		remove.type = 'button';
		remove.setAttribute('aria-label', format(L.attachRemove, staged.name));
		remove.addEventListener('click', () => { stagedFiles = stagedFiles.filter(entry => entry.id !== staged.id); drawStagedFiles(); document.getElementById('prompt')?.focus(); });
		item.append(remove);
		container.append(item);
	}
}
function autosize(): void { const input = document.getElementById('prompt') as HTMLTextAreaElement; input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 240) + 'px'; }
function toggle(id: string, trigger: HTMLElement): void {
	const panel = document.getElementById(id)!; const open = panel.hidden;
	closePopovers();
	panel.hidden = !open; trigger.setAttribute('aria-expanded', String(open));
	if (open) { (panel.querySelector('button') as HTMLElement)?.focus(); }
}
function closePopovers(): void {
	for (const id of ['mcp-details', 'menu']) { const panel = document.getElementById(id); if (panel) { panel.hidden = true; } }
	document.getElementById('mcp-pill')?.setAttribute('aria-expanded', 'false');
	document.getElementById('menu-button')?.setAttribute('aria-expanded', 'false');
}
/** Drafts are scoped by project and mirrored only after the shared credential filter. */
function projectDraft(project: string): string {
	const saved = api.getState() as { drafts?: Record<string, string> } | undefined;
	const value = typeof state?.draft === 'string' ? state.draft : saved?.drafts?.[project];
	return typeof value === 'string' ? safeChatDraft(value, L.maxMessageChars) : '';
}
function retainDraft(value: string, notify = true): void {
	const project = state?.project?.id;
	if (!project) { return; }
	const text = safeChatDraft(value, L.maxMessageChars);
	const saved = api.getState() as { drafts?: Record<string, string> } | undefined;
	api.setState({ drafts: { ...saved?.drafts, [project]: text } });
	state.draft = text;
	if (notify) { api.postMessage({ action: 'draft', project, text }); }
}
function busy(): boolean { return !!state?.chat?.activity; }
function submit(value: string): void {
	const text = value.trim();
	if ((!text && !stagedFiles.length) || !state?.chat) { return; }
	// An oversized message is answered with how many characters to remove; the text stays so it can be trimmed.
	if (text.length > L.maxMessageChars) { api.postMessage({ action: 'send', text }); return; }
	const input = document.getElementById('prompt') as HTMLTextAreaElement; input.value = ''; retainDraft(''); autosize(); suggest?.close();
	const files = stagedFiles.map(({ name, mime, data }) => ({ name, mime, data }));
	api.postMessage({ action: 'send', text: text || L.attachPrompt, ...(files.length ? { files } : {}) });
	stagedFiles = []; drawStagedFiles();
}

// ---------------------------------------------------------------- provider quota
const QUOTA_WARN = 20, QUOTA_CRITICAL = 5;
const quotaLevel = (free: number): 'ok' | 'warn' | 'critical' => free < QUOTA_CRITICAL ? 'critical' : free < QUOTA_WARN ? 'warn' : 'ok';
/** "Sesion 95% libre - reinicia 20:40"; a reset more than a day away also names the weekday. */
function quotaLine(window: { id: string; label: string; usedPercent: number; resetsAt?: number }): string {
	const free = Math.max(0, 100 - window.usedPercent);
	const line = format(L.quotaFree, L.quotaWindow[window.id] ?? window.label, String(Math.round(free)));
	if (!window.resetsAt) { return line; }
	const at = new Date(window.resetsAt * 1000);
	const near = at.getTime() - Date.now() < 20 * 3600 * 1000;
	return line + ' \u00b7 ' + format(L.quotaResets, at.toLocaleString([], near ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' }));
}
/** Shows the shortest window of the active provider, the others in the tooltip; hidden when the provider reported nothing. */
function renderQuota(provider: string | undefined): void {
	const node = document.getElementById('quota')!;
	const windows = ((provider && state.chat?.quota?.[provider]?.windows) || []).filter((window: HostData) => !window.resetsAt || window.resetsAt * 1000 > Date.now());
	node.hidden = !windows.length;
	if (!windows.length) { return; }
	const level = quotaLevel(Math.min(...windows.map((window: HostData) => 100 - window.usedPercent)));
	node.dataset.level = level;
	node.querySelector('.quota-icon')!.textContent = level === 'critical' ? '\u2716' : level === 'warn' ? '\u26a0' : '\u25cf';
	node.querySelector('.quota-text')!.textContent = quotaLine(windows[0]);
	const detail = windows.map(quotaLine).join('\n');
	const text = format(L.quotaTitle, providerName(provider), detail) + (level === 'ok' ? '' : '\n' + L.quotaLevel[level]);
	node.title = text; node.setAttribute('aria-label', text.replace(/\n/g, '. '));
}

// ---------------------------------------------------------------- header state
function renderHeader(): void {
	const select = document.getElementById('project') as HTMLSelectElement;
	const name = document.getElementById('project-name')!;
	select.textContent = '';
	for (const project of state.projects) { const option = el('option', undefined, project.name) as HTMLOptionElement; option.value = project.id; select.append(option); }
	if (state.project) { select.value = state.project.id; }
	select.hidden = state.projects.length < 2; name.hidden = state.projects.length >= 2;
	name.textContent = state.project?.name ?? '';
	(document.getElementById('mode') as HTMLSelectElement).value = state.chatMode === 'ask' ? 'ask' : 'act';
	(document.getElementById('sandbox-full') as HTMLInputElement).checked = !!state.codexFullAccess;
	(document.getElementById('sandbox-switch') as HTMLElement).hidden = state.chat?.provider !== 'codex';
	const selected = state.chat?.provider;
	const choice = state.chat ? selectedChoice() : undefined;
	document.getElementById('provider-identity')!.textContent = choice ? providerName(choice) : L.provider;
	for (const button of document.querySelectorAll<HTMLButtonElement>('.provider-option')) {
		const provider = button.dataset.provider; const info = choiceInfo(provider);
		button.setAttribute('aria-checked', String(provider === choice)); button.tabIndex = provider === choice ? 0 : -1;
		button.disabled = !state.chat;
		button.dataset.status = info.status;
		button.querySelector('.provider-status')!.textContent = providerStatusSymbols[info.status] ?? '?';
		button.title = providerName(provider) + (provider === 'codex+claude' ? ' \u00b7 ' + L.collaborativeHint : '') + ' \u00b7 ' + (L.providerStatus[info.status] || info.status) + (info.version ? ' \u00b7 v' + info.version : '');
		button.setAttribute('aria-label', button.title);
	}
	renderModel(selected);
	renderAccount(selected);
	renderEffort(selected);
	renderQuota(selected);
	const mcp = state.mcp; const pill = document.getElementById('mcp-pill')!;
	pill.dataset.state = mcp.state;
	pill.querySelector('.mcp-label')!.textContent = L.mcp;
	pill.querySelector('.mcp-status')!.textContent = mcpStatusSymbols[mcp.state] ?? providerStatusSymbols.unknown;
	pill.title = L.mcp + ' \u00b7 ' + (L.mcpState[mcp.state] || mcp.state);
	pill.setAttribute('aria-label', pill.title);
	const details = document.getElementById('mcp-details')!; details.textContent = '';
	details.append(el('h2', undefined, L.mcp + ' \u00b7 ' + L.mcpState[mcp.state]));
	const facts = el('dl', 'facts');
	const fact = (term: string, value: string) => { facts.append(el('dt', undefined, term), el('dd', undefined, value)); };
	fact(L.mcpEndpoint, mcp.endpoint);
	if (mcp.state === 'connected') { fact(L.toolsTerm, format(L.mcpTools, String(mcp.tools))); }
	if (mcp.reason) { fact(L.mcpState[mcp.state], L.mcpReason[mcp.reason] || mcp.reason); }
	if (mcp.checkedAt) { fact(L.mcpChecked, new Date(mcp.checkedAt).toLocaleTimeString()); }
	details.append(facts, el('p', 'muted', L.mcpOptional));
	const actions = el('div', 'actions');
	const action = (name: ChatAction, label: string, primary = false) => {
		const button = el('button', primary ? '' : 'secondary', label) as HTMLButtonElement; button.type = 'button';
		button.disabled = mcp.state === 'checking' && name === 'mcpCheck';
		button.addEventListener('click', () => api.postMessage({ action: name })); actions.append(button);
	};
	if (!mcp.enabled && state.trusted) { action('mcpEnable', L.mcpEnable, true); }
	else if (mcp.reason === 'missing-key') { action('mcpConfigure', L.mcpConfigure, true); }
	else if (mcp.reason === 'auth') { action('mcpChangeKey', L.mcpChangeKey, true); }
	action('mcpCheck', L.mcpCheck);
	action('mcpSettings', L.mcpSettings);
	details.append(actions);
}

/** Accounts of the selected provider: the real login state is written in words, never only as a color. */
function renderAccount(provider: string | undefined): void {
	const select = document.getElementById('account') as HTMLSelectElement;
	const info = provider ? state.accounts?.[provider] : undefined;
	select.hidden = !info;
	if (!info) { return; }
	select.textContent = '';
	select.setAttribute('aria-label', format(L.account, providerName(provider)));
	const option = (value: string, label: string) => { const item = el('option', undefined, label) as HTMLOptionElement; item.value = value; select.append(item); };
	option('', L.accountIde);
	for (const account of info.options) { option(account.id, account.alias + ' \u00b7 ' + (L.authState[account.state] ?? account.state)); }
	option('__manage', L.accountManage);
	select.value = info.options.some((account: any) => account.id === info.selected) ? info.selected : '';
	select.disabled = !state.chat || busy();
	select.title = format(L.account, providerName(provider)) + ': ' + (select.selectedOptions[0]?.textContent ?? '');
	// A session keeps the account it started with: say so when the selection now points elsewhere.
	const note = document.getElementById('account-note') as HTMLElement;
	const ran: string | undefined = state.ranWith?.[provider!];
	const name = (id: string) => info.options.find((account: any) => account.id === id)?.alias ?? L.accountIde;
	note.textContent = ran !== undefined && ran !== select.value ? format(L.accountSplit, name(ran), name(select.value)) : '';
}

/** Models of the selected provider; the empty value is the CLI default, named when its configuration says which. */
function renderModel(provider: string | undefined): void {
	const select = document.getElementById('model') as HTMLSelectElement;
	const info = provider ? state.models?.[provider] : undefined;
	select.hidden = !info;
	if (!info) { return; }
	select.textContent = '';
	select.setAttribute('aria-label', format(L.model, providerName(provider)));
	const option = (value: string, label: string) => { const item = el('option', undefined, label) as HTMLOptionElement; item.value = value; select.append(item); };
	option('', info.defaultModel ? format(L.modelDefault, info.defaultModel) : L.modelCliDefault);
	for (const model of info.options) { option(model.id, model.label); }
	// A model set by hand in settings stays visible even when the CLI does not advertise it.
	if (info.selected && !info.options.some((model: any) => model.id === info.selected)) { option(info.selected, info.selected); }
	select.value = info.selected || '';
	select.disabled = !state.chat || busy();
	select.title = format(L.model, providerName(provider)) + ': ' + (select.selectedOptions[0]?.textContent ?? '');
}

/** A separate explicit effort override; empty means the CLI/model's own default. */
function renderEffort(provider: string | undefined): void {
	const select = document.getElementById('effort') as HTMLSelectElement;
	select.hidden = !provider;
	if (!provider) { return; }
	select.textContent = '';
	select.setAttribute('aria-label', format(L.effort, providerName(provider)));
	const option = (value: string, label: string) => {
		const item = el('option', undefined, label) as HTMLOptionElement;
		item.value = value;
		select.append(item);
	};
	option('', L.effortDefault);
	for (const level of ['low', 'medium', 'high', 'xhigh', ...(provider === 'claude' ? ['max'] : [])]) {
		option(level, L.effortShort + ': ' + L.effortLevels[level]);
	}
	select.value = state.efforts?.[provider] || '';
	select.disabled = !state.chat || busy();
	select.title = format(L.effort, providerName(provider)) + ': ' + (select.selectedOptions[0]?.textContent ?? '') + '. ' + L.effortHint;
}

// ---------------------------------------------------------------- messages
function planCard(message: any): HTMLElement {
	const plan = message.plan;
	const card = el('section', 'plan-card'); card.dataset.messageId = message.id; card.setAttribute('aria-label', format(L.plan, String(plan.version)) + ': ' + plan.title);
	const head = el('div', 'plan-head');
	head.append(el('span', 'badge', format(L.plan, String(plan.version))), el('h3', undefined, plan.title));
	card.append(head);
	if (plan.summary) { card.append(markdown(plan.summary)); }
	const section = (title: string, items: string[], ordered = false) => {
		if (!items.length) { return; }
		card.append(el('h4', undefined, title));
		const list = el(ordered ? 'ol' : 'ul');
		for (const item of items) { list.append(inlines(el('li'), parseInline(item))); }
		card.append(list);
	};
	section(L.planSteps, plan.steps, true);
	section(L.planFiles, plan.files);
	section(L.planRisks, plan.risks);
	section(L.planSkills, plan.skills);
	const verification = el('div', 'plan-verification'); card.append(verification);
	card.append(el('div', 'plan-footer'));
	return card;
}
function updatePlanCards(): void {
	const current = state.chat?.plan;
	for (const card of document.querySelectorAll<HTMLElement>('.plan-card')) {
		const latest = current && card.dataset.messageId === current.messageId;
		card.classList.toggle('superseded', !latest);
		const verification = card.querySelector('.plan-verification')!; verification.textContent = '';
		const footer = card.querySelector('.plan-footer')!; footer.textContent = '';
		if (!latest) { footer.append(el('p', 'muted', L.superseded)); continue; }
		verification.append(el('h4', undefined, L.planVerification));
		if (state.chat.verification.length) {
			const list = el('ul', 'commands');
			for (const gate of state.chat.verification) { const item = el('li'); item.append(el('code', undefined, gate.command)); list.append(item); }
			verification.append(list);
		} else { verification.append(el('p', 'muted', L.planNoVerification)); }
		const actions = el('div', 'actions');
		const approve = el('button', 'approve', L.approve) as HTMLButtonElement; approve.type = 'button';
		approve.disabled = !current.approvable;
		const isolation = state.chat.isolation ? ' ' + format(L.isolation, L.isolationLevel[state.chat.isolation.writes] || state.chat.isolation.writes) : '';
		const hint = el('p', 'muted', current.blockedReason || L.approveHint + isolation); hint.id = 'plan-hint-' + current.messageId;
		approve.setAttribute('aria-describedby', hint.id);
		approve.addEventListener('click', () => { if (!approve.disabled) { approve.disabled = true; api.postMessage({ action: 'approve', digest: current.digest }); } });
		const change = el('button', 'secondary', L.requestChanges) as HTMLButtonElement; change.type = 'button';
		change.disabled = busy();
		change.addEventListener('click', () => { const input = document.getElementById('prompt') as HTMLTextAreaElement; input.value = L.requestPrefix; input.focus(); autosize(); });
		actions.append(approve, change);
		footer.append(actions, hint);
	}
}
/** What the outcome means for the user, in one line; runs stored before outcomes existed show none. */
function outcomeHint(outcome: any): string | undefined {
	if (!outcome) { return undefined; }
	// A block always says what to do next, so the user is never left with a dead end.
	if (outcome.kind === 'blocked') { return format(L.outcomeHint.blocked, outcome.reason + (outcome.needs ? ' (' + L.needs[outcome.needs] + ')' : '')) + (outcome.needs ? ' ' + L.needsNext[outcome.needs] : ''); }
	if (outcome.kind === 'unchanged') { return L.outcomeHint.unchanged; }
	return outcome.reason ? L.outcomeHint[outcome.reason] : undefined;
}
function fileButton(label: string, path: string, action: ChatAction, messageId: string): HTMLButtonElement {
	const button = el('button', 'link-button', label) as HTMLButtonElement; button.type = 'button'; button.setAttribute('aria-label', label + ': ' + path);
	button.addEventListener('click', () => api.postMessage({ action, messageId, path }));
	return button;
}
/** Shows or hides one file's change right under it; the first click asks the host, later ones only toggle. */
function inlineDiffToggle(path: string, messageId: string): HTMLButtonElement {
	const button = el('button', 'link-button diff-toggle', L.showDiff) as HTMLButtonElement; button.type = 'button';
	button.setAttribute('aria-expanded', 'false'); button.setAttribute('aria-label', L.showDiff + ': ' + path);
	button.addEventListener('click', () => {
		const shown = button.closest('.run-file')?.querySelector<HTMLElement>('.inline-diff');
		const open = button.getAttribute('aria-expanded') !== 'true';
		button.setAttribute('aria-expanded', String(open));
		button.textContent = open ? L.hideDiff : L.showDiff;
		if (shown) { shown.hidden = !open; return; }
		if (open) { api.postMessage({ action: 'inlineDiff', messageId, path }); }
	});
	return button;
}
/** The change of one file, as the host computed it: +/- lines with a little context, or why it cannot be shown here. */
function renderInlineDiff(data: { messageId: string; path: string; diff: any }): void {
	const row = [...document.querySelectorAll<HTMLElement>('.run-file')].find(item => item.dataset.path === data.path && item.dataset.messageId === data.messageId);
	if (!row || row.querySelector('.inline-diff')) { return; }
	const box = el('div', 'inline-diff');
	box.hidden = row.querySelector('.diff-toggle')?.getAttribute('aria-expanded') !== 'true';
	const diff = data.diff;
	if (diff?.status !== 'ok') { box.append(el('p', 'muted', L.diffStatus[diff?.status] ?? L.diffStatus['too-large'])); row.append(box); return; }
	box.append(el('p', 'muted diff-summary', format(L.diffSummary, String(diff.added), String(diff.removed))));
	const pre = el('pre', 'diff-lines'); pre.setAttribute('aria-label', format(L.diffOf, data.path));
	for (const line of diff.lines) {
		if (line.kind === 'gap') { pre.append(el('span', 'diff-gap', format(L.diffGap, String(line.skipped)))); continue; }
		const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
		const node = el('span', 'diff-' + line.kind);
		node.append(el('span', 'diff-number', String(line.line)), document.createTextNode(sign + ' ' + line.text));
		if (line.kind !== 'context') { node.append(el('span', 'visually-hidden', ' ' + (line.kind === 'add' ? L.diffAdded : L.diffRemoved))); }
		pre.append(node);
	}
	box.append(pre);
	if (diff.truncated) { box.append(el('p', 'muted', L.diffTruncated)); }
	row.append(box);
}
function changedFiles(message: any, current: any): HTMLElement | undefined {
	const diff = message.run?.outcome?.diff;
	if (!diff?.available || !diff.count) { return undefined; }
	const reverted: string[] = message.run.reverted ?? [];
	const canRevert = !!current && current.messageId === message.id && current.discardable;
	const box = el('details', 'run-files');
	box.append(el('summary', undefined, format(L.changedFiles, String(diff.count))));
	const list = el('ul', 'commands');
	for (const file of diff.files) {
		const item = el('li', 'run-file'); item.dataset.path = file.path; item.dataset.messageId = message.id;
		const done = reverted.includes(file.path);
		item.append(el('code', undefined, file.path), el('span', 'muted', ' ' + L.change[file.change] + (file.preexisting ? ' \u00b7 ' + L.preexisting : '') + (done ? ' \u00b7 ' + L.reverted : '')));
		const actions = el('span', 'file-actions');
		if (!done) { actions.append(inlineDiffToggle(file.path, message.id), fileButton(L.viewChanges, file.path, 'openDiff', message.id)); }
		if (!done && canRevert) { actions.append(fileButton(L.revertFile, file.path, 'revertFile', message.id)); }
		item.append(actions);
		list.append(item);
	}
	if (diff.count > diff.files.length) { list.append(el('li', 'muted', format(L.changedMore, String(diff.count - diff.files.length)))); }
	box.append(list);
	return box;
}
/** One line per step: what kind of action, its target and how it ended. Targets are text, never markup. */
function stepList(steps: any[]): HTMLElement {
	const list = el('ol', 'steps');
	list.setAttribute('aria-label', L.steps);
	for (const step of steps) {
		const item = el('li', 'step ' + step.status);
		const label = el('code', 'step-label', step.label); if (step.detail) { label.title = step.detail; }
		item.append(el('span', 'step-icon'), el('span', 'step-kind', L.stepKind[step.kind] || step.kind), label, el('span', 'visually-hidden', L.stepStatus[step.status] || step.status));
		list.append(item);
	}
	return list;
}
/** "Ver evidencia": what the IDE executed, with command, exit code and source; text only, never markup. */
function evidenceList(evidence: any[]): HTMLElement {
	const box = el('details', 'run-files');
	box.append(el('summary', undefined, format(L.evidence, String(evidence.length))));
	const list = el('ul', 'commands');
	for (const entry of evidence) {
		const item = el('li');
		item.append(el('code', undefined, entry.command || entry.gate), el('span', 'muted', ' ' + entry.gate + ' \u00b7 ' + (L.evidenceStatus[entry.status] || entry.status) +
			(typeof entry.exitCode === 'number' ? ' \u00b7 exit ' + entry.exitCode : '') + (entry.source === 'cache' ? ' \u00b7 ' + L.evidenceCache : '') + (entry.reason ? ' \u00b7 ' + entry.reason : '')));
		list.append(item);
	}
	box.append(list);
	return box;
}
function runSummary(run: any, messageId: string): HTMLElement {
	const box = el('div', 'run-summary');
	box.dataset.messageId = messageId;
	const head = el('div', 'run-head');
	const kind = run.outcome?.kind;
	// A completed run says whether the IDE verified it; runs stored before assurance existed keep the plain label.
	const assurance = kind === 'completed' ? run.outcome.assurance : undefined;
	const badge = assurance ? el('span', 'status-badge ' + (assurance === 'verified' ? 'completed' : 'partial'), L.assurance[assurance]) : kind ? el('span', 'status-badge ' + kind, L.outcome[kind] || kind) : el('span', 'status-badge ' + run.status, L.run[run.status] || run.status);
	head.append(badge, el('span', 'muted', (run.planVersion === 0 ? L.directRun : format(L.plan, String(run.planVersion))) + (run.continued ? ' \u00b7 ' + L.continuedRun : '') + (run.repair ? ' \u00b7 ' + format(L.repairAttempt, String(run.repair.attempt), String(run.repair.max)) : '') + ' \u00b7 ' + providerName(run.provider) + ' \u00b7 ' + L.duration + ' ' + duration(run.durationMs)));
	box.append(head);
	const hint = assurance ? L.assuranceHint[assurance] : outcomeHint(run.outcome);
	if (hint) { box.append(el('p', kind === 'failed' || kind === 'blocked' ? 'error-text' : 'muted', hint)); }
	if (run.repairStop) {
		const failures = run.repairStop.failures.map((item: any) => item.gate + ': ' + item.failure).join(', ');
		box.append(el('p', 'error-text', format(L.repairStop[run.repairStop.reason] || run.repairStop.reason, failures)));
	}
	if (assurance && !(run.evidence ?? []).some((entry: any) => (entry.kind === 'e2e' || entry.kind === 'smoke') && entry.status === 'passed')) { box.append(el('p', 'muted', L.acceptanceUnproven)); }
	box.append(el('div', 'run-files-slot'));
	if (run.steps?.length) {
		const summary = el('details', 'run-files');
		summary.append(el('summary', undefined, format(L.stepsSummary, String(run.steps.length))), stepList(run.steps));
		box.append(summary);
	}
	if (run.searches?.length) {
		const searches = el('details', 'run-files');
		searches.append(el('summary', undefined, format(L.searches, String(run.searches.length))));
		const list = el('ul', 'commands');
		for (const query of run.searches) { const item = el('li'); item.append(el('code', undefined, query)); list.append(item); }
		searches.append(list);
		box.append(searches);
	}
	box.append(el('h4', undefined, L.verification));
	if (run.verification.status === 'skipped') { box.append(el('p', 'muted', L.verificationSkipped)); }
	else {
		box.append(gateList(run.verification.gates));
		if (run.verification.error) { box.append(el('p', 'error-text', run.verification.error)); }
	}
	if (run.evidence?.length) { box.append(evidenceList(run.evidence)); }
	box.append(el('div', 'actions run-actions'));
	return box;
}
/** Only the latest run of the latest plan offers Continue or Retry, and only while the session allows it. */
function updateRunActions(): void {
	const current = state.chat?.run;
	for (const box of document.querySelectorAll<HTMLElement>('.run-summary')) {
		const actions = box.querySelector('.run-actions')!; actions.textContent = '';
		if (!current || box.dataset.messageId !== current.messageId) { continue; }
		if (current.continuable) {
			const resume = el('button', 'approve', L.continueRun) as HTMLButtonElement; resume.type = 'button';
			resume.addEventListener('click', () => { resume.disabled = true; api.postMessage({ action: 'continue', messageId: current.messageId }); });
			actions.append(resume);
		}
		if (current.retryable && state.chat.plan) {
			const digest = state.chat.plan.digest;
			const retry = el('button', current.continuable ? 'secondary' : 'approve', L.retry) as HTMLButtonElement; retry.type = 'button';
			retry.addEventListener('click', () => { retry.disabled = true; api.postMessage({ action: 'approve', digest }); });
			actions.append(retry);
		}
		if (current.discardable) {
			const discard = el('button', 'secondary', L.discardRun) as HTMLButtonElement; discard.type = 'button';
			discard.addEventListener('click', () => api.postMessage({ action: 'discard', messageId: current.messageId }));
			actions.append(discard);
		}
		const collaboration = state.chat.collaboration;
		if (collaboration?.reviewRetryable) {
			const review = el('button', 'approve', L.retryReview) as HTMLButtonElement; review.type = 'button';
			review.addEventListener('click', () => { review.disabled = true; api.postMessage({ action: 'retryReview' }); });
			actions.append(review);
		}
		if (collaboration?.turns.length) {
			// Who did what, as recorded by the IDE: role, provider, state and a short result; never model prose.
			const ledger = el('details', 'collaboration-turns'); ledger.append(el('summary', undefined, L.collaborationTurns));
			const list = el('ol');
			for (const turn of collaboration.turns) { list.append(el('li', undefined, (L.collaborationRoles[turn.role] || turn.role) + ' · ' + (turn.provider === 'harness' ? 'Harness' : providerName(turn.provider)) + ' · ' + turn.status + ' · ' + turn.result)); }
			ledger.append(list); actions.append(ledger);
		}
		// Round trip with Inicio (AC): the same run, seen from the control center.
		const home = el('button', 'link-button', L.openHome) as HTMLButtonElement; home.type = 'button';
		home.addEventListener('click', () => api.postMessage({ action: 'openHome' }));
		actions.append(home);
	}
}
function gateList(gates: any[]): HTMLElement {
	const list = el('ul', 'gates');
	for (const gate of gates) {
		const item = el('li', 'gate ' + gate.status);
		item.append(el('span', 'gate-icon'), el('span', 'gate-id', gate.id), el('span', 'gate-status', L.gate[gate.status] || gate.status));
		list.append(item);
	}
	return list;
}
function messageNode(message: any): HTMLElement {
	// A routine notice (a saved rule, an approved review, attachments) is one line that expands, so answers stay easy to find.
	if (message.role === 'notice' && message.routine === true && typeof message.text === 'string') {
		const routine = el('details', 'message notice routine') as HTMLDetailsElement;
		routine.dataset.id = message.id;
		const firstLine = message.text.split('\n', 1)[0];
		routine.append(el('summary', undefined, firstLine.length > 140 ? firstLine.slice(0, 140) + '…' : firstLine), markdown(message.text));
		return routine;
	}
	const node = el('article', 'message ' + message.role + (message.tone ? ' ' + message.tone : ''));
	node.dataset.id = message.id;
	const meta = el('div', 'meta');
	const who = message.role === 'user' ? L.you : message.role === 'notice' ? L.notice : providerName(message.provider || 'claude');
	meta.append(el('span', 'author', who), el('time', 'muted', new Date(message.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
	node.setAttribute('aria-label', who);
	node.append(meta);
	if (message.role === 'user') {
		node.append(el('div', 'bubble', message.text));
		// Go back to this message and change it, as in Claude and Codex; the host confirms and says what happens to files.
		const edit = el('button', 'link-button edit-message', L.editMessage) as HTMLButtonElement; edit.type = 'button';
		edit.setAttribute('aria-label', L.editMessage + ': ' + message.text.slice(0, 60)); edit.title = L.editMessageHint;
		edit.addEventListener('click', () => api.postMessage({ action: 'rewind', messageId: message.id }));
		node.append(edit);
		return node;
	}
	if (message.run) { node.append(runSummary(message.run, message.id)); }
	if (message.text) { node.append(markdown(message.text)); }
	if (message.plan) { node.append(planCard(message)); }
	// A failure with a direct fix offers it; the host only runs fixes its catalog knows.
	if (message.fix && typeof message.fix.label === 'string' && typeof message.fix.code === 'string') {
		const fix = el('button', 'link-button', message.fix.label) as HTMLButtonElement; fix.type = 'button';
		fix.addEventListener('click', () => api.postMessage({ action: 'fix', code: message.fix.code }));
		node.append(fix);
	}
	// A run card without an answer has nothing to copy: no button that does nothing.
	if ((message.role === 'assistant' || message.run) && message.text) {
		node.append(copyButton(message.text, 'link-button copy', L.copyMessage));
	}
	return node;
}
function renderThread(): void {
	const thread = document.getElementById('thread')!;
	const messages = state.chat?.messages ?? [];
	const ids = new Set(messages.map((message: HostData) => message.id));
	if ([...rendered.keys()].some(id => !ids.has(id))) { thread.textContent = ''; rendered.clear(); }
	for (const message of messages) {
		if (rendered.has(message.id)) { continue; }
		const node = messageNode(message); rendered.set(message.id, node); thread.append(node);
	}
	renderStreaming(thread);
	updatePlanCards();
	updateRunActions();
	updateRunFiles();
}
/**
 * The answer being written appears where it will stay, at the end of the conversation, as in Claude and Codex; the final
 * message replaces it. Hidden from screen readers while it changes: the finished message is announced once instead.
 */
function renderStreaming(thread: HTMLElement): void {
	const partial: string | undefined = state.chat?.activity?.partial;
	let node = document.getElementById('streaming');
	if (!partial?.trim()) { node?.remove(); return; }
	if (!node) {
		node = el('article', 'message assistant streaming'); node.id = 'streaming'; node.setAttribute('aria-hidden', 'true');
		const meta = el('div', 'meta'); meta.append(el('span', 'author', providerName(state.chat.activity.provider)), el('span', 'muted typing', L.writing));
		node.append(meta, el('div', 'streaming-body'));
	}
	// Always last, after any message added meanwhile; redrawn only when the text changed.
	if (thread.lastElementChild !== node) { thread.append(node); }
	const body = node.querySelector<HTMLElement>('.streaming-body')!;
	if (body.dataset.text !== partial) { body.dataset.text = partial; body.textContent = ''; body.append(markdown(partial)); }
}
/** Rebuilt only when what it shows changes, so a progress update never takes focus from a button. */
function updateRunFiles(): void {
	const messages = new Map<string, any>((state.chat?.messages ?? []).map((message: HostData) => [message.id, message]));
	for (const box of document.querySelectorAll<HTMLElement>('.run-summary')) {
		const slot = box.querySelector<HTMLElement>('.run-files-slot'); const message = messages.get(box.dataset.messageId ?? '');
		if (!slot || !message) { continue; }
		const current = state.chat.run;
		const signature = JSON.stringify([message.run.reverted, message.run.outcome?.diff?.count, current?.messageId === message.id && current.discardable]);
		if (slot.dataset.signature === signature) { continue; }
		slot.dataset.signature = signature;
		const open = slot.querySelector('details')?.open;
		slot.textContent = '';
		const files = changedFiles(message, current);
		if (files) { (files as HTMLDetailsElement).open = !!open; slot.append(files); }
	}
}
function renderEmpty(): void {
	const empty = document.getElementById('empty')!; empty.textContent = '';
	const show = !!state.chat && !state.chat.messages.length && !state.chat.activity;
	empty.hidden = !show;
	if (!show) { return; }
	// The promise matches the selected mode: Act changes code, Ask never does.
	empty.append(el('h2', undefined, L.emptyTitle), el('p', 'muted', state.chatMode === 'ask' ? L.emptyBodyAsk : L.emptyBodyAct));
	const chips = el('div', 'chips');
	for (const suggestion of L.suggestions) {
		const chip = el('button', 'chip', suggestion) as HTMLButtonElement; chip.type = 'button';
		chip.addEventListener('click', () => submit(suggestion)); chips.append(chip);
	}
	empty.append(chips);
}
let announced = '';
/** Speak only phase changes (start, stage, gate results, end), never timers or byte counters. */
function announce(activity: any): void {
	const queued = state?.chat?.queue?.length ? '. ' + format(L.queued, String(state.chat.queue.length)) : '';
	const phase = !activity ? '' : (activity.kind === 'thinking' ? format(L.thinking, providerName(activity.provider))
		: [L.stage[activity.stage], ...(activity.gates || []).filter((gate: HostData) => gate.status !== 'pending').map((gate: HostData) => gate.id + ': ' + (L.gate[gate.status] || gate.status))].join('. ')) + queued;
	if (phase === announced) { return; }
	announced = phase;
	document.getElementById('announcer')!.textContent = phase || L.idle;
}
function renderActivity(): void {
	const box = document.getElementById('activity')!;
	// Keep the reader's place in the timeline across rebuilds: follow the newest step only when already at the end.
	const before = box.querySelector<HTMLElement>('.steps');
	const following = !before || before.scrollHeight - before.scrollTop - before.clientHeight < 24;
	const scrolled = before?.scrollTop ?? 0;
	box.textContent = '';
	const activity = state.chat?.activity;
	announce(activity);
	window.clearInterval(ticker); ticker = undefined;
	if (!activity) { box.hidden = true; return; }
	box.hidden = false;
	const head = el('div', 'activity-head');
	const spinner = el('span', 'spinner'); spinner.setAttribute('aria-hidden', 'true');
	const title = activity.kind === 'thinking' ? format(L.thinking, providerName(activity.provider)) : (activity.planVersion === 0 ? format(L.executingDirect, providerName(activity.provider)) : format(L.executing, String(activity.planVersion), providerName(activity.provider)));
	const clock = el('span', 'muted clock', elapsed(activity.startedAt)); clock.setAttribute('aria-hidden', 'true');
	head.append(spinner, el('strong', undefined, title), clock);
	box.append(head);
	// The agent's own task list: what it plans, what it is doing now and what it already finished.
	if (activity.todos?.length) {
		const todos = el('ol', 'todos'); todos.setAttribute('aria-label', L.todos);
		const done = activity.todos.filter((todo: any) => todo.status === 'completed').length;
		box.append(el('p', 'todos-head', format(L.todosHead, String(done), String(activity.todos.length))));
		for (const todo of activity.todos) {
			const item = el('li', 'todo ' + todo.status, todo.text);
			item.append(el('span', 'visually-hidden', ' ' + L.todoStatus[todo.status]));
			if (todo.status === 'in_progress') { item.setAttribute('aria-current', 'step'); }
			todos.append(item);
		}
		box.append(todos);
	}
	if (activity.kind === 'executing') {
		const stages = el('ol', 'stages');
		const order = activity.stage === 'repairing' ? ['preparing', 'agent', 'verifying', 'repairing'] : ['preparing', 'agent', 'verifying'];
		const position = order.indexOf(activity.stage);
		for (const [index, stage] of order.entries()) {
			const item = el('li', 'stage ' + (index < position ? 'done' : index === position ? 'current' : 'pending'), L.stage[stage]);
			if (index === position) { item.setAttribute('aria-current', 'step'); }
			stages.append(item);
		}
		box.append(stages);
		if (activity.gates?.length) { box.append(gateList(activity.gates)); }
	}
	if (activity.steps?.length) {
		const timeline = stepList(activity.steps);
		box.append(timeline);
		timeline.scrollTop = following ? timeline.scrollHeight : scrolled;
	}
	const queue: Array<{ id: string; text: string }> = state.chat.queue ?? [];
	if (queue.length) {
		const waiting = el('div', 'queue');
		waiting.append(el('p', 'muted', format(L.queued, String(queue.length)) + ' \u00b7 ' + L.queueHint));
		const list = el('ul', 'commands');
		for (const entry of queue) {
			const item = el('li', 'queued'); item.append(el('span', 'queued-text', entry.text));
			const remove = el('button', 'link-button', L.unqueue) as HTMLButtonElement; remove.type = 'button'; remove.setAttribute('aria-label', L.unqueue + ': ' + entry.text.slice(0, 60));
			remove.addEventListener('click', () => api.postMessage({ action: 'unqueue', id: entry.id }));
			item.append(remove); list.append(item);
		}
		waiting.append(list); box.append(waiting);
	}
	if (activity.observedBytes) { const bytes = el('p', 'muted', format(L.observed, String(Math.round(activity.observedBytes / 1024)))); bytes.setAttribute('aria-hidden', 'true'); box.append(bytes); }
	ticker = window.setInterval(() => { clock.textContent = elapsed(activity.startedAt); }, 1000);
}
let renderedApprovals = '';
/** One keyboard-reachable card per pending tool approval. Rebuilt only when the set changes, so progress updates never steal focus. */
function renderApprovals(): void {
	const box = document.getElementById('approvals')!;
	const pending: any[] = state.chat?.approvals ?? [];
	const questions: any[] = state.chat?.questions ?? [];
	const key = [...pending, ...questions].map(item => item.id).join(',');
	if (key === renderedApprovals) { return; }
	renderedApprovals = key; box.textContent = ''; box.hidden = !pending.length && !questions.length;
	for (const item of pending) {
		const card = el('div', 'approval' + (item.risk ? ' risk-' + item.risk : '')); card.setAttribute('role', 'group'); card.setAttribute('aria-labelledby', 'title-' + item.id); card.setAttribute('aria-describedby', 'rule-' + item.id);
		const title = el('strong', 'approval-title', item.title); title.id = 'title-' + item.id;
		// What, where (detail lines), for how long (the buttons) and how risky: the four things a card must say.
		const risk = el('p', 'approval-risk', item.risk ? L.risk[item.risk] ?? '' : ''); risk.id = 'risk-' + item.id; risk.hidden = !risk.textContent;
		const detail = el('ul', 'approval-detail'); for (const line of item.detail) { detail.append(el('li', undefined, line)); }
		// Without a rule the card says why it can only be allowed once, instead of silently hiding the other options.
		const rule = el('p', 'muted approval-rule', item.rule ? format(L.alwaysRule, item.rule, L.permissionsFile) : (L.noRemember[item.noRemember] ?? '')); rule.id = 'rule-' + item.id;
		if (item.global) { rule.textContent += ' ' + L.globalRule; }
		rule.hidden = !rule.textContent;
		const actions = el('div', 'approval-actions');
		// The family button names what it covers (`cargo test *`), so the user sees how far the answer reaches.
		const family = typeof item.family === 'string' ? format(L.allowFamily, item.family.replace(/^run:/, '')) : '';
		// Allow once and Deny come first so both stay in reach in a narrow panel; wider scopes follow.
		for (const [answer, label, className] of [['once', L.allowOnce, ''], ['deny', L.denyApproval, 'secondary deny'], ['task', L.allowTask, 'secondary'], ['session', L.allowSession, 'secondary'], ['always', L.allowAlways, 'secondary'], ['family', family, 'secondary'], ['global', L.allowGlobal, 'secondary']]) {
			if (answer !== 'once' && answer !== 'deny' && !item.rule) { continue; }
			if (answer === 'global' && !item.global) { continue; }
			if (answer === 'family' && !family) { continue; }
			const button = el('button', className, label) as HTMLButtonElement; button.type = 'button';
			button.addEventListener('click', () => { button.disabled = true; api.postMessage({ action: 'approval', id: item.id, answer }); });
			actions.append(button);
		}
		card.append(title, risk, detail, rule, actions); box.append(card);
	}
	for (const item of questions) { box.append(questionCard(item)); }
	if (pending.length || questions.length) {
		document.getElementById('announcer')!.textContent = pending.length ? pending[0].title : questions[0].questions[0].question;
		(box.querySelector('button, input') as HTMLElement | null)?.focus();
	}
}
let renderedGoals = '';
/** One card per live goal: project and objective, state, pending questions, and pause/stop that act at the next safe point. */
function renderGoals(): void {
	const box = document.getElementById('goals')!;
	const goals: any[] = Array.isArray(state?.goals) ? state.goals : [];
	const key = goals.map(goal => goal.id + ':' + goal.status + ':' + (goal.questions?.length ?? 0)).join(',');
	if (key === renderedGoals) { return; }
	renderedGoals = key; box.textContent = ''; box.hidden = !goals.length;
	for (const goal of goals) {
		const card = el('div', 'approval goal'); card.setAttribute('role', 'group'); card.setAttribute('aria-labelledby', 'goal-title-' + goal.id);
		const title = el('strong', 'approval-title', goal.project + ' \u00b7 ' + goal.objective); title.id = 'goal-title-' + goal.id;
		const status = el('p', 'muted approval-rule', (L.goalStatus[goal.status] ?? goal.status) + (goal.startedAt ? ' \u00b7 ' + format(L.goalSince, new Date(goal.startedAt).toLocaleTimeString()) : ''));
		card.append(title, status);
		if (goal.questions?.length) {
			const questions = el('ul', 'approval-detail'); questions.setAttribute('aria-label', L.goalQuestions);
			for (const question of goal.questions.slice(0, 3)) { questions.append(el('li', undefined, question)); }
			card.append(questions);
		}
		const actions = el('div', 'approval-actions');
		for (const [control, label] of [['pause', L.goalPause], ['stop', L.goalStop]] as const) {
			const button = el('button', 'secondary', label) as HTMLButtonElement; button.type = 'button';
			button.setAttribute('aria-label', label + ': ' + goal.objective);
			// A requested pause or stop cannot be undone from here; the buttons say so by staying disabled.
			button.disabled = goal.status === 'stopping' || (control === 'pause' && goal.status === 'pausing');
			button.addEventListener('click', () => { button.disabled = true; api.postMessage({ action: 'goal', id: goal.id, control }); });
			actions.append(button);
		}
		card.append(actions); box.append(card);
	}
}
let renderedSuspended = '';
function renderSuspended(): void {
	const box = document.getElementById('suspended');
	if (!box) { return; }
	const items: any[] = Array.isArray(state?.chat?.suspended) ? state.chat.suspended : [];
	const key = items.map(item => item.id).join(',') + '|' + busy();
	if (key === renderedSuspended) { return; }
	renderedSuspended = key; box.textContent = ''; box.hidden = !items.length;
	if (!items.length) { return; }
	box.append(el('p', 'muted', format(L.suspended, String(items.length)) + ' \u00b7 ' + L.suspendedHint));
	for (const item of items) {
		const card = el('div', 'approval goal'); card.setAttribute('role', 'group'); card.setAttribute('aria-labelledby', 'suspended-' + item.id);
		const title = el('strong', 'approval-title', item.text); title.id = 'suspended-' + item.id;
		card.append(title, el('p', 'muted approval-rule', (L.suspendedReason[item.reason] ?? item.reason) + (item.attachments ? ' \u00b7 ' + L.suspendedAttachments : '')));
		const actions = el('div', 'approval-actions');
		for (const [action, label, style] of [['resumeSuspended', L.resumeSuspended, 'approve'], ['editSuspended', L.editSuspended, 'secondary'], ['discardSuspended', L.discardSuspended, 'secondary']] as const) {
			const button = el('button', style, label) as HTMLButtonElement; button.type = 'button';
			button.setAttribute('aria-label', label + ': ' + item.text.slice(0, 60));
			// Resuming starts a turn, so it waits like Send does; editing and discarding never run anything.
			button.disabled = action === 'resumeSuspended' && busy();
			button.addEventListener('click', () => { button.disabled = true; api.postMessage({ action, id: item.id }); });
			actions.append(button);
		}
		card.append(actions); box.append(card);
	}
}
function closeCheckpoints(): void {
	const box = document.getElementById('checkpoints');
	if (box && !box.hidden) { box.hidden = true; document.getElementById('menu-button')?.focus(); }
}
/** Tool checkpoints grouped by turn, oldest tool first: what each file did, whether it can be restored, its diff. */
function renderCheckpoints(items: any[]): void {
	const box = document.getElementById('checkpoints')!;
	box.textContent = ''; box.hidden = false;
	const head = el('div', 'approval-actions');
	const title = el('h2', 'approval-title', L.checkpoints); title.id = 'checkpoints-title'; title.tabIndex = -1;
	const close = el('button', 'secondary', L.close) as HTMLButtonElement; close.type = 'button';
	close.addEventListener('click', closeCheckpoints);
	head.append(title, close); box.append(head);
	if (!items.length) { box.append(el('p', 'muted', L.checkpointEmpty)); }
	const turns = new Map<string, any[]>();
	for (const item of items) { turns.set(item.turnId ?? '', [...(turns.get(item.turnId ?? '') ?? []), item]); }
	for (const [turn, group] of turns) {
		const section = el('section', 'checkpoint-turn');
		const heading = el('h3', 'muted', format(L.checkpointTurn, turn ? turn.slice(0, 8) : '\u2014')); heading.id = 'checkpoint-turn-' + (turn || 'legacy');
		section.setAttribute('aria-labelledby', heading.id);
		const list = el('ol', 'checkpoint-list');
		for (const item of [...group].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))) {
			const card = el('li', 'approval goal'); card.setAttribute('aria-labelledby', 'checkpoint-' + item.id);
			const name = el('strong', 'approval-title', '#' + (item.sequence ?? 1) + ' \u00b7 ' + (L.checkpointKind[item.kind] ?? item.kind) + ' \u00b7 ' + item.stepId); name.id = 'checkpoint-' + item.id;
			card.append(name, el('p', 'muted approval-rule', new Date(item.at).toLocaleString()));
			const files = el('ul', 'approval-detail');
			for (const file of item.files) {
				const row = el('li', file.restorable ? undefined : 'checkpoint-conflict', file.path + ' \u00b7 ' + (L.change[file.change] ?? file.change) + ' \u00b7 ' + (file.restorable ? L.checkpointRestorable : L.checkpointConflict) + ' ');
				const diff = el('button', 'secondary', L.checkpointDiff) as HTMLButtonElement; diff.type = 'button';
				diff.setAttribute('aria-label', L.checkpointDiff + ': ' + file.path);
				diff.addEventListener('click', () => api.postMessage({ action: 'checkpointDiff', id: item.id, path: file.path, change: file.change }));
				row.append(diff); files.append(row);
			}
			const actions = el('div', 'approval-actions');
			const restore = el('button', undefined, L.checkpointRestore) as HTMLButtonElement; restore.type = 'button';
			restore.setAttribute('aria-label', L.checkpointRestore + ': ' + item.stepId);
			// The host would refuse the whole restore anyway; saying why beats a button that does nothing.
			if (item.files.some((file: any) => !file.restorable)) {
				restore.disabled = true;
				const why = el('p', 'muted', L.checkpointBlocked); why.id = 'checkpoint-why-' + item.id; restore.setAttribute('aria-describedby', why.id); actions.append(why);
			}
			// One restore path: the chat command confirms, checks the running task and reports in the conversation.
			restore.addEventListener('click', () => { closeCheckpoints(); submit('/checkpoints restaurar ' + item.id); });
			actions.append(restore);
			card.append(files, actions); list.append(card);
		}
		section.append(heading, list); box.append(section);
	}
	title.focus();
}
/** One card per agent question set: options as radio buttons or checkboxes, an optional free answer, answer or skip. */
function questionCard(item: { id: string; questions: any[] }): HTMLElement {
	const card = el('form', 'approval question'); card.setAttribute('aria-label', L.questions);
	const read: Array<() => string[]> = [];
	item.questions.forEach((question, index) => {
		const group = el('fieldset', 'question-group');
		group.append(el('legend', 'approval-title', (question.header ? question.header + ': ' : '') + question.question));
		const name = item.id + '-' + index;
		const inputs: HTMLInputElement[] = [];
		for (const option of question.options) {
			const label = el('label', 'question-option');
			const input = document.createElement('input'); input.type = question.multiSelect ? 'checkbox' : 'radio'; input.name = name; input.value = option.label;
			label.append(input, document.createTextNode(' ' + option.label + (option.description ? ' \u2014 ' + option.description : '')));
			inputs.push(input); group.append(label);
		}
		let other: HTMLInputElement | undefined;
		if (question.allowOther) {
			other = document.createElement('input'); other.type = question.secret ? 'password' : 'text'; other.placeholder = L.questionOther; other.setAttribute('aria-label', L.questionOther); other.maxLength = 2000;
			group.append(other);
		}
		read.push(() => {
			const chosen = inputs.filter(input => input.checked).map(input => input.value);
			const free = other?.value.trim();
			return free ? (question.multiSelect ? [...chosen, free] : [free]) : chosen;
		});
		card.append(group);
	});
	const actions = el('div', 'approval-actions');
	const send = el('button', '', L.questionSend) as HTMLButtonElement; send.type = 'submit';
	const skip = el('button', 'secondary', L.questionSkip) as HTMLButtonElement; skip.type = 'button';
	skip.addEventListener('click', () => { skip.disabled = true; api.postMessage({ action: 'questionSkip', id: item.id }); });
	card.addEventListener('submit', event => {
		event.preventDefault();
		const answers: Record<string, string[]> = Object.fromEntries(item.questions.map((question, index) => [question.id, read[index]()]));
		if (Object.values(answers).some(values => !values.length)) { return; }
		send.disabled = true;
		api.postMessage({ action: 'question', id: item.id, answers });
	});
	actions.append(send, skip); card.append(actions);
	return card;
}
function renderComposer(): void {
	const running = busy();
	const send = document.getElementById('send') as HTMLButtonElement;
	send.textContent = running ? L.queueSend : L.send; send.disabled = !state.chat || (running && (state.chat.queue?.length ?? 0) >= 5);
	const stop = document.getElementById('stop') as HTMLButtonElement;
	stop.hidden = !running; stop.disabled = !!state.chat?.activity?.cancelling;
	stop.textContent = state.chat?.activity?.cancelling ? L.cancelling : L.cancel; stop.title = L.stopHint;
	document.getElementById('composer-hint')!.textContent = running ? L.keyboardBusy : L.keyboard;
	// The host ignores a reset while a task runs: the button says so instead of doing nothing.
	const fresh = document.getElementById('new-chat') as HTMLButtonElement;
	fresh.disabled = !state.chat || running; fresh.title = running ? L.newChatBusy : L.newChat;
	const context = state.chat?.context;
	const gauge = document.getElementById('context-gauge')!;
	const reading = context && context.provider === state.chat.provider && context.window > 0 ? Math.min(100, Math.round(context.used * 100 / context.window)) : undefined;
	gauge.hidden = reading === undefined;
	if (reading !== undefined) {
		gauge.textContent = format(L.contextUsed, String(reading));
		// Same thresholds as the provider quota: what is left decides the warning.
		const level = quotaLevel(100 - reading);
		gauge.dataset.level = level;
		gauge.title = format(L.contextDetail, context.used.toLocaleString(), context.window.toLocaleString()) + (level === 'ok' ? '' : ' ' + L.contextAdvice);
	}
	const compact = document.getElementById('compact') as HTMLButtonElement;
	compact.hidden = !state.chat?.messages?.length;
	compact.disabled = running;
	document.querySelectorAll<HTMLButtonElement>('.edit-message').forEach(button => { button.disabled = running; });
	(document.getElementById('prompt') as HTMLTextAreaElement).disabled = !state.chat;
	const mic = document.getElementById('dictate') as HTMLButtonElement | null;
	if (mic) { mic.disabled = !state.chat; }
	document.getElementById('composer')!.setAttribute('aria-busy', String(running));
	const banner = document.getElementById('banner')!;
	const text = !state.project ? L.noProject : !state.trusted ? L.untrusted : state.chat && !state.chat.writer ? L.hybrid : '';
	banner.textContent = text; banner.hidden = !text;
}
function render(): void {
	const log = document.getElementById('log')!;
	const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
	renderHeader(); renderThread(); renderEmpty(); renderApprovals(); renderGoals(); renderSuspended(); renderActivity(); renderComposer();
	if (pinned) { log.scrollTop = log.scrollHeight; }
}

window.addEventListener('message', event => {
	const data = event.data;
	if (data?.type === 'completions' && data.kind === 'mention') { suggest?.complete(data); return; }
	if (data?.type === 'draft' && data.project === state?.project?.id && typeof data.text === 'string' && L) {
		const input = document.getElementById('prompt') as HTMLTextAreaElement;
		input.value = safeChatDraft(data.text, L.maxMessageChars); retainDraft(input.value, false); autosize(); return;
	}
	if (data?.type === 'inlineDiff' && typeof data.path === 'string' && typeof data.messageId === 'string' && L) { renderInlineDiff(data); return; }
	if (data?.type === 'checkpoints' && data.project === state?.project?.id && Array.isArray(data.items) && L) { renderCheckpoints(data.items); return; }
	if (data?.type === 'init') { L = data.labels; shell(); if (state) { render(); } return; }
	if (data?.type === 'state') {
		if (data.chat && data.chat.messages === undefined) { data.chat.messages = state?.chat?.messages ?? []; }
		const changedProject = state?.project?.id !== data.project?.id;
		if (changedProject) { stagedFiles = []; drawStagedFiles(); }
		state = data;
		if (L) {
			if (changedProject) {
				const input = document.getElementById('prompt') as HTMLTextAreaElement;
				input.value = data.project?.id ? projectDraft(data.project.id) : '';
				if (input.value) { retainDraft(input.value); }
				autosize();
			}
			render();
		}
	}
});
api.postMessage({ action: 'ready' });
