/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/* Inicio's control center: summary tiles, attention, now and recent, rendered from the shared activity feed. */

const ACTIVE = ['queued', 'running', 'paused'];
/** Finished states that ended well; every other finished state (failed, partial, blocked, cancelled, interrupted) is listed apart. */
const DONE = ['completed', 'unchanged'];
/** Filters appear only when there is enough to filter. */
const FILTER_THRESHOLD = 8;
const RECENT_LIMIT = 20;
/** Icons make states distinguishable without color. */
const ICONS: Record<string, string> = { running: '\u25b6', queued: '•', paused: '\u23f8', completed: '✓', partial: '\u25d1', blocked: '⚠', unchanged: '\u2013', failed: '\u2717', cancelled: '\u2298', interrupted: '⚠' };

function feedUi(ide: HostData) {
	let L: HostData;
	let items: HostData = [];
	let folders: HostData = [];
	const rendered = new Map();

	function el(tag: string, className?: string, text?: string) {
		const node = document.createElement(tag);
		if (className) { node.className = className; }
		if (text !== undefined) { node.textContent = text; }
		return node;
	}
	const format = (template: HostData, ...args: HostData[]) => template.replace(/\{(\d+)\}/g, (_: HostData, index: HostData) => args[Number(index)] ?? '');
	function ago(ms: HostData) {
		const minutes = Math.max(0, Math.round((Date.now() - ms) / 60000));
		return format(L.elapsed, minutes < 1 ? '<1 min' : minutes < 60 ? minutes + ' min' : Math.round(minutes / 60) + ' h');
	}
	/** One line that says what happens and, when needed, what to do; detail stays one click away in the chat. */
	function itemNode(item: HostData) {
		const node = el('li', 'feed-item state-' + item.state + (item.needs ? ' needs' : '') + (item.stale ? ' stale' : ''));
		node.dataset.id = item.id;
		const head = el('div', 'feed-head');
		const status = item.needs ? L.needs[item.needs] : L.states[item.state] || item.state;
		const badge = el('span', 'feed-state', (ICONS[item.state] || '•') + ' ' + status);
		badge.title = L.kinds[item.kind] || '';
		head.append(badge, el('span', 'feed-title', item.title));
		node.append(head);
		const meta = [item.project, item.step ? (L.stages[item.step.label] || format(L.step, String(item.step.index), String(item.step.total))) : '', item.detail || '', item.stale ? L.stale : '', ago(item.updatedAt)].filter(Boolean);
		node.append(el('p', 'feed-meta muted', meta.join(' · ')));
		const actions = el('div', 'feed-actions');
		item.actions.forEach((action: HostData, index: HostData) => {
			const button = el('button', index === 0 && action !== 'open' ? 'primary' : 'secondary', L.actions[action] || action) as HTMLButtonElement;
			button.type = 'button';
			button.addEventListener('click', () => { button.disabled = true; ide.postMessage({ action: 'act', id: item.id, command: action }); });
			actions.append(button);
		});
		node.append(actions);
		return node;
	}
	/** Keyed update: unchanged items keep their node, so focus and scroll survive live updates. */
	function fill(section: HostData, list: HostData, show: HostData) {
		const target = document.querySelector('#' + section + ' .feed-list')!;
		const keys = new Set(list.map((item: HostData) => item.id + JSON.stringify(item)));
		for (const [key, node] of rendered) { if (node.parentElement === target && !keys.has(key)) { node.remove(); rendered.delete(key); } }
		list.forEach((item: HostData, index: HostData) => {
			const key = item.id + JSON.stringify(item);
			const node = rendered.get(key) || itemNode(item);
			rendered.set(key, node);
			if (target.children[index] !== node) { target.insertBefore(node, target.children[index] || null); }
		});
		document.getElementById(section)!.hidden = !show;
	}
	function render() {
		if (!L) { return; }
		const filter = (document.getElementById('feed-filter') as HTMLInputElement);
		const query = filter.value.trim().toLowerCase();
		const attention = items.filter((item: HostData) => item.needs);
		const now = items.filter((item: HostData) => !item.needs && ACTIVE.includes(item.state));
		const finished = items.filter((item: HostData) => !item.needs && !ACTIVE.includes(item.state));
		// What ended well and what did not are separate lists, so a failure is never buried among successes.
		const done = finished.filter((item: HostData) => DONE.includes(item.state));
		const failed = finished.filter((item: HostData) => !DONE.includes(item.state));
		filter.hidden = finished.length <= FILTER_THRESHOLD;
		const matching = (list: HostData) => list.filter((item: HostData) => !query || (item.title + ' ' + item.project).toLowerCase().includes(query)).slice(0, RECENT_LIMIT);
		fill('feed-attention', attention, attention.length > 0);
		fill('feed-now', now, true);
		fill('feed-recent', matching(done), true);
		fill('feed-failed', matching(failed), true);
		// The summary tiles answer "what is going on" at a glance; each one jumps to its section.
		for (const [id, count] of [['stat-now', now.length], ['stat-attention', attention.length], ['stat-recent', done.length], ['stat-failed', failed.length]] as const) { document.getElementById(id)!.textContent = String(count); }
		for (const [section, empty, text] of [['feed-now', !now.length, L.idle], ['feed-recent', !done.length, L.noRecent], ['feed-failed', !failed.length, L.noFailed]] as const) {
			const note = document.querySelector('#' + section + ' .feed-empty') || el('p', 'feed-empty muted', text);
			if (empty) { document.getElementById(section)!.append(note); } else { note.remove(); }
		}
	}
	/** Section titles and the filter come from the host copy. */
	function renderTitles() {
		for (const [id, key] of [['feed-attention-title', 'attention'], ['feed-now-title', 'now'], ['feed-recent-title', 'recent'], ['feed-failed-title', 'failed']]) { document.getElementById(id)!.textContent = L[key]; }
		(document.getElementById('feed-filter') as HTMLInputElement).placeholder = L.filter;
		(document.getElementById('feed-filter') as HTMLInputElement).setAttribute('aria-label', L.filter);
	}
	function renderProjects(projects: HostData) {
		const strip = document.getElementById('project-strip')!;
		strip.textContent = '';
		strip.hidden = !projects.length;
		for (const project of projects) { strip.append(el('span', 'project-chip' + (project.warning ? ' warning' : ''), project.name)); }
	}
	/** Lola's request box: it hands the text to Lola and holds no conversation. The project is asked only when there is a choice. */
	function renderLauncher() {
		const holder = document.getElementById('ask-project')!;
		const current = holder.querySelector('select')?.value;
		holder.textContent = '';
		holder.hidden = folders.length < 2;
		if (folders.length > 1) {
			const select = el('select') as HTMLSelectElement; select.id = 'ask-folder'; select.setAttribute('aria-label', holder.dataset.label ?? '');
			for (const folder of folders) { const option = el('option', undefined, folder.name) as HTMLOptionElement; option.value = folder.id; select.append(option); }
			if (current && folders.some((folder: HostData) => folder.id === current)) { select.value = current; }
			holder.append(select);
		}
		const none = !folders.length;
		for (const control of document.querySelectorAll<HTMLTextAreaElement | HTMLButtonElement>('#ask-text, #ask-send, .suggestion')) { control.disabled = none; }
		document.getElementById('ask-empty')!.hidden = !none;
	}
	function send() {
		const text = document.getElementById('ask-text') as HTMLTextAreaElement;
		const folder = (document.getElementById('ask-folder') as HTMLSelectElement | null)?.value || folders[0]?.id;
		if (!text.value.trim() || !folder) { text.focus(); return; }
		ide.postMessage({ action: 'ask', folder, text: text.value.trim() });
		text.value = '';
		const status = document.getElementById('ask-status')!;
		status.textContent = status.dataset.sent ?? '';
	}
	function wire() {
		document.getElementById('feed-filter')!.addEventListener('input', render);
		document.getElementById('ask')!.addEventListener('submit', event => { event.preventDefault(); send(); });
		const text = document.getElementById('ask-text') as HTMLTextAreaElement;
		text.addEventListener('keydown', (event: KeyboardEvent) => {
			if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
		});
		text.addEventListener('input', () => { document.getElementById('ask-status')!.textContent = ''; });
		// An idea starts the sentence; the user finishes it and decides when to send.
		for (const chip of document.querySelectorAll<HTMLButtonElement>('.suggestion')) {
			chip.addEventListener('click', () => { text.value = chip.dataset.prompt ?? ''; text.focus(); text.setSelectionRange(text.value.length, text.value.length); });
		}
	}
	let wired = false;
	return {
		/** Full page state: labels, folders, projects and the feed. */
		state(state: HostData) {
			L = state.inicio; items = state.activity || []; folders = state.folders || [];
			if (!wired) { wire(); wired = true; }
			renderTitles(); renderLauncher(); render();
			const listed = state.projects || [];
			renderProjects([...listed.map((project: HostData) => ({ name: project.name, warning: !project.providerSupported })), ...(state.nativeProjects || []).filter((project: HostData) => !listed.some((other: HostData) => other.root === project.root)).map((project: HostData) => ({ name: project.name, warning: !!project.error }))]);
		},
		/** Live feed update: only the items. */
		feed(next: HostData) { items = next || []; render(); },
		/** Opens the task composer under "Mas" with an optional prefilled description. */
		compose(text?: string) {
			(document.getElementById('more') as HTMLDetailsElement).open = true;
			(document.getElementById('task-composer') as HTMLDetailsElement).open = true;
			const field = document.getElementById('task-text') as HTMLTextAreaElement;
			if (text !== undefined) { field.value = text; }
			field.scrollIntoView({ block: 'center' }); field.focus();
		},
		openMore() { (document.getElementById('more') as HTMLDetailsElement).open = true; }
	};
}

module.exports = { feedUi };
