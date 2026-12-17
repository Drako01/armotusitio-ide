/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Durable state primitives shared by every Harness store (audit P11/P12): process liveness, private storage folders,
 * crash-safe writes and the cross-process file lock. One implementation, so a fix (fsync, Windows delete-pending, reused
 * pids) reaches every caller at once.
 */
import * as crypto from 'node:crypto';
import fs, { type FileHandle } from 'node:fs/promises';
import { isCanonicalDirectory } from './native-path.ts';

/** True while a process with this id exists (EPERM: it exists but belongs to someone else). A pid alone can be reused. */
export function processAlive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** A private folder of the IDE's storage: created with owner-only access, never a link or a junction that leads elsewhere. */
export async function safeStorage(storage: string): Promise<void> {
	await fs.mkdir(storage, { recursive: true, mode: 0o700 });
	const stat = await fs.lstat(storage);
	if (!stat.isDirectory() || stat.isSymbolicLink() || !await isCanonicalDirectory(storage)) {
		throw Error('HARNESS_CHECKPOINT_STORAGE_UNSAFE');
	}
}

const MAX_RECORD_BYTES = 1024 * 1024;
const REPLACE_RETRY_DELAYS = [15, 30, 60, 120, 240];

async function replaceDurableFile(source: string, target: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await fs.rename(source, target);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const delay = REPLACE_RETRY_DELAYS[attempt];
			if (process.platform !== 'win32' || delay === undefined || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) { throw error; }
			await new Promise(resolve => setTimeout(resolve, delay));
		}
	}
}

/**
 * Write a file so a crash leaves either the old or the new content, never a truncated one: the bytes are flushed to disk
 * (fsync) in a sibling temporary file that then replaces the target by rename. `exclusive` creates a new file instead and
 * fails when it exists.
 */
export async function writeFileDurable(file: string, data: string | Uint8Array, options: { exclusive?: boolean; maxBytes?: number; tooLarge?: string } = {}): Promise<void> {
	const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
	if (options.maxBytes !== undefined && size > options.maxBytes) { throw Error(options.tooLarge ?? 'HARNESS_CHECKPOINT_UNSAFE_RECORD'); }
	const target = options.exclusive ? file : file + '.' + crypto.randomUUID() + '.tmp';
	const handle = await fs.open(target, 'wx', 0o600);
	try {
		try { await handle.writeFile(data); await handle.sync(); }
		finally { await handle.close(); }
		if (!options.exclusive) { await replaceDurableFile(target, file); }
	} catch (error) {
		if (!options.exclusive) { await fs.rm(target, { force: true }).catch(() => undefined); }
		throw error;
	}
}

/** `writeFileDurable` for a bounded JSON record. */
export function writeDurable(file: string, value: unknown, exclusive: boolean, maxBytes = MAX_RECORD_BYTES): Promise<void> {
	return writeFileDurable(file, JSON.stringify(value), { exclusive, maxBytes });
}

/** How often an owner refreshes its lock. */
export const HEARTBEAT_MS = 10_000;
/** No heartbeat for this long means the owner is hung or gone, even if its pid is alive (or was reused by an unrelated process). */
export const HEARTBEAT_STALE_MS = 60_000;
const TAKEOVER_STALE_MS = 5_000;
const MAX_ATTEMPTS = 40;

export interface FileLock {
	readonly owner: string;
	/** False once the lock was taken over or removed by someone else (for example after a long suspension). */
	held(): Promise<boolean>;
	/** Removes the lock only while this process still owns it; idempotent. */
	release(): Promise<void>;
}
export interface FileLockOptions {
	now?: () => number;
	isAlive?: (pid: number) => boolean;
	heartbeatMs?: number;
	staleMs?: number;
}
interface LockRecord { owner: string; pid: number }

const readRecord = (file: string): Promise<LockRecord | undefined> => fs.readFile(file, 'utf8').then(text => {
	// The chat lock of earlier builds held `<pid>:<token>`: still honoured, so a window not yet updated keeps its lock.
	const legacy = /^(?<pid>[1-9][0-9]*):(?<token>.+)$/.exec(text)?.groups;
	if (legacy) { return { owner: text, pid: Number(legacy.pid) }; }
	const value = JSON.parse(text) as Partial<LockRecord>;
	return typeof value.owner === 'string' && typeof value.pid === 'number' ? { owner: value.owner, pid: value.pid } : undefined;
}).catch(() => undefined);

/**
 * Take the lock `file` now, or `undefined` when another live, recently seen process holds it.
 *
 * The file is created exclusively and holds a unique owner id. A live owner keeps it fresh with a heartbeat (its modification time),
 * so an operation may last as long as it needs; the lock is abandoned only when its process is gone or its heartbeat stopped (a hung
 * or killed process, a reused pid, an unreadable file such as one from an older format). Taking over is serialized by a short-lived
 * mutex file that re-checks staleness inside it, so a lock created meanwhile is never removed. Release and heartbeat check the owner
 * first, so a process whose lock was taken never removes or refreshes the new owner's lock.
 */
export async function tryFileLock(file: string, options: FileLockOptions = {}): Promise<FileLock | undefined> {
	const now = options.now ?? Date.now, isAlive = options.isAlive ?? processAlive, staleMs = options.staleMs ?? HEARTBEAT_STALE_MS;
	const owner = crypto.randomUUID();
	const create = async (): Promise<boolean> => {
		for (let attempt = 0; ; attempt++) {
			let handle: FileHandle;
			try { handle = await fs.open(file, 'wx', 0o600); }
			catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === 'EEXIST') { return false; }
				// Windows reports an exclusively opened lock that is still being deleted as EPERM. Wait without
				// removing anything or claiming ownership; a persistent permission error must still reach the caller.
				if (process.platform !== 'win32' || code !== 'EPERM' || attempt >= MAX_ATTEMPTS) { throw error; }
				await new Promise(resolve => setTimeout(resolve, 15));
				continue;
			}
			try { await handle.writeFile(JSON.stringify({ owner, pid: process.pid } satisfies LockRecord)); } finally { await handle.close(); }
			return true;
		}
	};
	const isStale = async (): Promise<boolean> => {
		const [record, stat] = await Promise.all([readRecord(file), fs.stat(file).catch(() => undefined)]);
		if (!stat) { return false; }
		const age = now() - stat.mtimeMs;
		// An empty lock is either being written right now (its creator opened it and has not written yet) or was left by a
		// crash between those two steps: only the second is stale, and only once it is no longer fresh. Unreadable content is.
		if (stat.size === 0) { return age > TAKEOVER_STALE_MS; }
		return !record || !isAlive(record.pid) || age > staleMs;
	};
	const takeOver = async (): Promise<boolean> => {
		const mutex = file + '.takeover';
		const held = await fs.open(mutex, 'wx').then(handle => handle.close(), async (error: NodeJS.ErrnoException) => {
			// A takeover that died leaves its mutex behind; one older than any takeover can last is removed.
			if (error.code === 'EEXIST' && Date.now() - ((await fs.stat(mutex).catch(() => undefined))?.mtimeMs ?? Date.now()) > TAKEOVER_STALE_MS) { await fs.rm(mutex, { force: true }); }
			return 'busy' as const;
		});
		if (held === 'busy') { return false; }
		try { if (await isStale()) { await fs.rm(file, { force: true }); } } finally { await fs.rm(mutex, { force: true }); }
		return true;
	};

	for (let attempt = 0; ; attempt++) {
		if (await create()) { break; }
		if (attempt >= MAX_ATTEMPTS || !await isStale()) { return undefined; }
		if (!await takeOver()) { await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 20)); }
	}

	const owned = async (): Promise<boolean> => (await readRecord(file))?.owner === owner;
	let released = false;
	const timer = setInterval(() => { void owned().then(mine => mine ? fs.utimes(file, new Date(now()), new Date(now())) : undefined).catch(() => undefined); }, options.heartbeatMs ?? HEARTBEAT_MS);
	timer.unref();
	return {
		owner,
		held: owned,
		release: async () => {
			if (released) { return; }
			released = true;
			clearInterval(timer);
			if (await owned()) { await fs.rm(file, { force: true }); }
		}
	};
}

const LOCK_WAIT_MS = 5000;

/** Run `work` holding the lock `file`, waiting up to `waitMs` for another owner; waiting longer fails loudly with `HARNESS_CHAT_STATE_BUSY`. */
export async function withFileLock<T>(file: string, work: () => Promise<T>, options: FileLockOptions & { waitMs?: number } = {}): Promise<T> {
	const deadline = Date.now() + (options.waitMs ?? LOCK_WAIT_MS);
	let lock: FileLock | undefined;
	while (!(lock = await tryFileLock(file, options))) {
		if (Date.now() > deadline) { throw Error('HARNESS_CHAT_STATE_BUSY'); }
		await new Promise(resolve => setTimeout(resolve, 15));
	}
	try { return await work(); }
	finally { await lock.release(); }
}
