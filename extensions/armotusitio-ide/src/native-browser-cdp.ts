/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The agent's browser over the Chrome DevTools Protocol: the installed Edge or Chrome, started on Lola's own profile in the
 * IDE's storage, never the user's personal one. It keeps the sign-ins the user made there, so Lola can work on those sites
 * again. Visible, so the user watches what the agent does. No dependency: Node's WebSocket and fetch speak the protocol.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { BrowserBackend, BrowserPage } from './native-browser-tools.ts';

const START_TIMEOUT_MS = 20000;
const COMMAND_TIMEOUT_MS = 15000;
const LOAD_TIMEOUT_MS = 15000;
/** How long after a click or Enter a navigation may take to start. */
const NAVIGATION_START_MS = 1500;

/** Installed Chromium browsers, Edge first (always present on Windows). */
export function browserCandidates(platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
	if (platform === 'win32') {
		const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter((value): value is string => !!value);
		return [
			...roots.map(root => path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
			...roots.map(root => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
		];
	}
	if (platform === 'darwin') {
		return ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'];
	}
	return ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
}

/** Arguments of a separate, clean browser instance. */
export function browserArguments(profile: string): string[] {
	return [
		'--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-sync',
		'--disable-extensions', '--disable-background-networking', '--password-store=basic', '--window-size=1280,900', 'about:blank'
	];
}

type Listener = (params: Record<string, unknown>) => void;

/** One DevTools connection: numbered commands and their answers, plus events. */
class Cdp {
	private next = 0;
	private readonly pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
	private readonly listeners = new Map<string, Set<Listener>>();
	closed = false;
	private readonly socket: WebSocket;
	private constructor(socket: WebSocket) {
		this.socket = socket;
		socket.addEventListener('message', event => {
			let message: { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } };
			try { message = JSON.parse(String(event.data)); } catch { return; }
			if (message.id !== undefined) {
				const entry = this.pending.get(message.id);
				if (!entry) { return; }
				this.pending.delete(message.id); clearTimeout(entry.timer);
				if (message.error) { entry.reject(Error('HARNESS_BROWSER_PROTOCOL: ' + String(message.error.message ?? '').slice(0, 200))); } else { entry.resolve(message.result ?? {}); }
				return;
			}
			if (message.method) { for (const listener of this.listeners.get(message.method) ?? []) { listener(message.params ?? {}); } }
		});
		socket.addEventListener('close', () => {
			this.closed = true;
			for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(Error('HARNESS_BROWSER_CLOSED')); }
			this.pending.clear();
		});
	}
	static connect(url: string): Promise<Cdp> {
		return new Promise((resolve, reject) => {
			const socket = new WebSocket(url);
			socket.addEventListener('open', () => resolve(new Cdp(socket)), { once: true });
			socket.addEventListener('error', () => reject(Error('HARNESS_BROWSER_UNAVAILABLE')), { once: true });
		});
	}
	send(method: string, params: Record<string, unknown> = {}, timeoutMs = COMMAND_TIMEOUT_MS): Promise<Record<string, unknown>> {
		if (this.closed) { return Promise.reject(Error('HARNESS_BROWSER_CLOSED')); }
		const id = ++this.next;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => { this.pending.delete(id); reject(Error('HARNESS_BROWSER_TIMEOUT')); }, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.socket.send(JSON.stringify({ id, method, params }));
		});
	}
	/** True on the next `event`; false after `timeoutMs` without it (a page that never finishes loading is still usable). */
	waitFor(event: string, timeoutMs: number): Promise<boolean> {
		return new Promise(resolve => {
			const listeners = this.listeners.get(event) ?? new Set<Listener>();
			this.listeners.set(event, listeners);
			const done = (seen: boolean): void => { clearTimeout(timer); listeners.delete(listener); resolve(seen); };
			const listener: Listener = () => done(true);
			const timer = setTimeout(() => done(false), timeoutMs);
			timer.unref?.();
			listeners.add(listener);
		});
	}
	close(): void { this.closed = true; try { this.socket.close(); } catch { /* Already closed. */ } }
}

/** Numbers the visible interactive elements (data-ats-ref) and returns the page as text. */
const READ_SCRIPT = `(() => {
	const visible = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
	document.querySelectorAll('[data-ats-ref]').forEach(e => e.removeAttribute('data-ats-ref'));
	const nodes = [...document.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[contenteditable=""],[contenteditable=true]')].filter(visible).slice(0, 150);
	const elements = nodes.map((e, i) => {
		e.setAttribute('data-ats-ref', String(i));
		const label = (e.getAttribute('aria-label') || e.innerText || (e.type === 'password' ? '' : e.value) || e.placeholder || e.title || e.name || e.getAttribute('href') || '').replace(/\\s+/g, ' ').trim();
		return { ref: i, tag: e.tagName.toLowerCase() + (e.type ? ':' + e.type : ''), label };
	});
	return { url: location.href, title: document.title, text: document.body ? document.body.innerText.slice(0, 20000) : '', elements };
})()`;
const element = (ref: number, body: string): string => `(() => { const e = document.querySelector('[data-ats-ref="${ref}"]'); if (!e) { return null; } ${body} })()`;

/** A running agent browser: its process, its profile and the DevTools connection to its page. */
export class CdpBrowser implements BrowserBackend {
	private readonly child: ChildProcess;
	private readonly profile: string;
	private readonly page: Cdp;
	/** Only a throwaway profile is deleted on close; Lola's own profile keeps its sign-ins. */
	private readonly throwaway: boolean;
	private constructor(child: ChildProcess, profile: string, page: Cdp, throwaway: boolean) { this.child = child; this.profile = profile; this.page = page; this.throwaway = throwaway; }

	get alive(): boolean { return !this.page.closed && this.child.exitCode === null; }

	/**
	 * Starts the first installed browser on Lola's own profile under `storage`, kept between runs so the sites the user signed
	 * in to there stay signed in (never the user's personal browser profile). When that profile is busy (another IDE window
	 * has it open), a throwaway profile is used for this run. Fails with `HARNESS_BROWSER_UNAVAILABLE`.
	 */
	static async start(storage: string, candidates = browserCandidates()): Promise<CdpBrowser> {
		let executable: string | undefined;
		for (const candidate of candidates) { if (await fs.access(candidate).then(() => true, () => false)) { executable = candidate; break; } }
		if (!executable) { throw Error('HARNESS_BROWSER_UNAVAILABLE'); }
		const kept = path.join(storage, 'agent-browser', 'profile');
		try { return await CdpBrowser.launch(executable, kept, false); }
		catch { return CdpBrowser.launch(executable, path.join(storage, 'agent-browser', Date.now() + '-' + randomBytes(4).toString('hex')), true); }
	}

	private static async launch(executable: string, profile: string, throwaway: boolean): Promise<CdpBrowser> {
		await fs.mkdir(profile, { recursive: true, mode: 0o700 });
		// A port file left by an earlier run would point at a browser that is gone.
		await fs.rm(path.join(profile, 'DevToolsActivePort'), { force: true });
		const child = spawn(executable, browserArguments(profile), { stdio: 'ignore', windowsHide: true });
		child.on('error', () => undefined);
		try {
			// The browser writes the port it chose; nothing else listens on a guessed one.
			const started = Date.now();
			let port: number | undefined;
			while (Date.now() - started < START_TIMEOUT_MS && child.exitCode === null) {
				const content = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
				const value = Number(content.split('\n', 1)[0]);
				if (Number.isSafeInteger(value) && value > 0) { port = value; break; }
				await new Promise(resolve => setTimeout(resolve, 100));
			}
			if (!port) { throw Error('HARNESS_BROWSER_UNAVAILABLE'); }
			const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
			const target = targets.find(item => item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string');
			if (!target?.webSocketDebuggerUrl?.startsWith('ws://127.0.0.1:' + port + '/')) { throw Error('HARNESS_BROWSER_UNAVAILABLE'); }
			const page = await Cdp.connect(target.webSocketDebuggerUrl);
			await page.send('Page.enable');
			return new CdpBrowser(child, profile, page, throwaway);
		} catch (error) {
			child.kill();
			if (throwaway) { await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined); }
			throw error;
		}
	}

	private async evaluate<T>(expression: string): Promise<T> {
		const result = await this.page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
		if (result.exceptionDetails) { throw Error('HARNESS_BROWSER_SCRIPT'); }
		return (result.result as { value?: T } | undefined)?.value as T;
	}

	/** Runs an action; a navigation it starts (a link, a form) finishes loading before the agent reads the page. */
	private async settle(action: () => Promise<void>): Promise<void> {
		const started = this.page.waitFor('Page.frameStartedLoading', NAVIGATION_START_MS);
		const loaded = this.page.waitFor('Page.loadEventFired', LOAD_TIMEOUT_MS);
		await action();
		if (await started) { await loaded; }
	}

	async open(url: string): Promise<void> {
		const loaded = this.page.waitFor('Page.loadEventFired', LOAD_TIMEOUT_MS);
		await this.page.send('Page.navigate', { url });
		await loaded;
	}

	read(): Promise<BrowserPage> { return this.evaluate<BrowserPage>(READ_SCRIPT); }

	async click(ref: number): Promise<void> {
		const point = await this.evaluate<{ x: number; y: number } | null>(element(ref, `e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`));
		if (!point) { throw Error('HARNESS_BROWSER_ELEMENT_GONE'); }
		await this.settle(async () => {
			await this.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
			await this.page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
			await this.page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
		});
	}

	async type(ref: number, text: string, submit: boolean): Promise<void> {
		// Password fields are refused: the agent's browser never handles credentials.
		const kind = await this.evaluate<string | null>(element(ref, `if (e.type === 'password') { return 'password'; } e.focus(); if ('value' in e) { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); } else { document.execCommand('selectAll'); } return 'ok';`));
		if (kind === null) { throw Error('HARNESS_BROWSER_ELEMENT_GONE'); }
		if (kind === 'password') { throw Error('HARNESS_BROWSER_PASSWORD_FIELD'); }
		if (text) { await this.page.send('Input.insertText', { text }); }
		if (!submit) { return; }
		const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
		await this.settle(async () => {
			// A field of a form submits it as Enter would (its submit handlers and validation run); any other field gets the key.
			if (await this.evaluate<boolean | null>(element(ref, 'if (!e.form) { return false; } e.form.requestSubmit(); return true;'))) { return; }
			await this.page.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', unmodifiedText: '\r', ...key });
			await this.page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
		});
	}

	async screenshot(): Promise<Buffer> {
		const result = await this.page.send('Page.captureScreenshot', { format: 'png' });
		if (typeof result.data !== 'string') { throw Error('HARNESS_BROWSER_PROTOCOL'); }
		return Buffer.from(result.data, 'base64');
	}

	currentUrl(): Promise<string> { return this.evaluate<string>('location.href'); }

	async close(): Promise<void> {
		this.page.close();
		if (this.child.exitCode === null) {
			const exited = new Promise(resolve => this.child.once('exit', resolve));
			this.child.kill();
			await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]);
		}
		if (this.throwaway) { await fs.rm(this.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined); }
	}
}

/** One agent browser per window, started on first use and replaced when the user closed it. */
export class AgentBrowsers {
	private current?: CdpBrowser;
	private starting?: Promise<CdpBrowser>;
	/** storage is read when the first browser starts: the IDE's storage folder for this extension. */
	private readonly storage: () => string;
	private readonly candidates?: () => string[];
	constructor(storage: () => string, candidates?: () => string[]) { this.storage = storage; this.candidates = candidates; }
	running(): boolean { return !!this.current?.alive; }
	async backend(): Promise<CdpBrowser> {
		if (this.current?.alive) { return this.current; }
		if (this.current) { await this.current.close(); this.current = undefined; }
		this.starting ??= CdpBrowser.start(this.storage(), this.candidates?.()).finally(() => { this.starting = undefined; });
		this.current = await this.starting;
		return this.current;
	}
	async dispose(): Promise<void> { const current = this.current; this.current = undefined; await current?.close(); }
}
