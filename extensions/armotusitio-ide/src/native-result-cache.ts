/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Verification result cache (block I): a gate is reused only when its exact inputs repeat. The key covers the whole
 * tracked tree plus uncommitted content, so any change invalidates it. Values hold status and duration, never output.
 * Every entry is sealed with an HMAC over its key and value (audit R1), keyed by a secret from the IDE's secret storage:
 * whoever can write the cache folder or the Redis database still cannot mark a gate as passed.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { gitOutput } from './native-git.ts';
import { captureWorkingTree } from './native-run-diff.ts';
import { detectRedis, redisCommand, type RedisEndpoint } from './native-redis.ts';

/** A gate result valid for the exact inputs digested into its key. */
export interface CachedResult { status: 'passed' | 'failed'; durationMs: number; at: string }
export interface ResultCache {
	get(key: string): Promise<CachedResult | undefined>;
	set(key: string, value: CachedResult, ttlSeconds: number): Promise<void>;
	readonly backend: 'disk' | 'redis';
	/** "Cache: Redis 127.0.0.1:16379" or "Cache: disco", for the status bar tooltip. */
	describe(): string;
}

export const CACHE_TTL_SECONDS = 7 * 24 * 3600;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** Digest of every tracked blob and every uncommitted file: conservative, any change invalidates. */
export async function treeDigest(root: string): Promise<string | undefined> {
	const tracked = await gitOutput(root, ['ls-files', '-s']).catch(() => undefined);
	if (!tracked) { return undefined; }
	const tree = await captureWorkingTree(root);
	return sha(tracked.toString('utf8') + '\n' + [...tree.entries].sort(([left], [right]) => left.localeCompare(right)).map(([file, hash]) => file + ':' + hash).join('\n'));
}

export function cacheKey(input: { command: string; args: readonly string[]; cwd: string; tree: string; toolchain?: string; env?: Record<string, string | undefined> }): string {
	return sha(JSON.stringify([input.command, input.args, input.cwd, input.tree, input.toolchain ?? '', Object.entries(input.env ?? {}).sort()]));
}

const valid = (value: unknown): value is CachedResult => !!value && typeof value === 'object' && ['passed', 'failed'].includes((value as CachedResult).status) &&
	Number.isFinite((value as CachedResult).durationMs) && typeof (value as CachedResult).at === 'string';

/** Minimum length of the signing secret, in bytes. */
export const CACHE_SECRET_BYTES = 32;
/** Where the IDE keeps the signing secret (`SecretStorage`). */
export const CACHE_SECRET_STORAGE_KEY = 'atsHarness.resultCache.signingKey';

/** Seals entries to their key: a copied or edited entry, or one written without the secret, never verifies. */
class EntrySeal {
	private readonly secret: Buffer;
	constructor(secret: Buffer) {
		if (secret.length < CACHE_SECRET_BYTES) { throw Error('HARNESS_CACHE_SECRET_INVALID'); }
		this.secret = secret;
	}
	private mac(key: string, value: CachedResult): Buffer {
		return createHmac('sha256', this.secret).update(JSON.stringify(['ats-result-cache-v1', key, value.status, value.durationMs, value.at])).digest();
	}
	seal(key: string, value: CachedResult): string {
		return JSON.stringify({ value: { status: value.status, durationMs: value.durationMs, at: value.at }, mac: this.mac(key, value).toString('base64') });
	}
	/** The value when its seal verifies for this key; anything else is a miss. */
	open(key: string, raw: string): CachedResult | undefined {
		try {
			const entry = JSON.parse(raw) as { value?: unknown; mac?: unknown };
			if (!valid(entry.value) || typeof entry.mac !== 'string') { return undefined; }
			const expected = this.mac(key, entry.value);
			const actual = Buffer.from(entry.mac, 'base64');
			return actual.length === expected.length && timingSafeEqual(actual, expected) ? entry.value : undefined;
		} catch { return undefined; }
	}
}

class DiskCache implements ResultCache {
	readonly backend = 'disk' as const;
	private readonly directory: string;
	private readonly seal: EntrySeal;
	constructor(directory: string, seal: EntrySeal) { this.directory = directory; this.seal = seal; }
	describe(): string { return 'disco'; }
	async get(key: string): Promise<CachedResult | undefined> {
		const raw = await fs.readFile(path.join(this.directory, key + '.json'), 'utf8').catch(() => undefined);
		if (!raw) { return undefined; }
		try {
			const entry = JSON.parse(raw) as { sealed?: unknown; expires?: unknown };
			return typeof entry.expires === 'number' && entry.expires > Date.now() && typeof entry.sealed === 'string' ? this.seal.open(key, entry.sealed) : undefined;
		} catch { return undefined; }
	}
	async set(key: string, value: CachedResult, ttlSeconds: number): Promise<void> {
		await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(this.directory, key + '.json'), JSON.stringify({ sealed: this.seal.seal(key, value), expires: Date.now() + ttlSeconds * 1000 }), { mode: 0o600 });
	}
}

/** Only `ats:<project>:gate:<key>` keys, always with a TTL; never FLUSH, KEYS or SCAN on other keys. */
class RedisCache implements ResultCache {
	readonly backend = 'redis' as const;
	private readonly endpoint: RedisEndpoint;
	private readonly prefix: string;
	private readonly fallback: ResultCache;
	private readonly seal: EntrySeal;
	constructor(endpoint: RedisEndpoint, prefix: string, fallback: ResultCache, seal: EntrySeal) { this.endpoint = endpoint; this.prefix = prefix; this.fallback = fallback; this.seal = seal; }
	describe(): string { return 'Redis ' + this.endpoint.host + ':' + this.endpoint.port; }
	async get(key: string): Promise<CachedResult | undefined> {
		// Redis is disposable: if it stops answering, the disk cache answers without error.
		const raw = await redisCommand(this.endpoint, ['GET', this.prefix + key]).catch(() => undefined);
		if (raw === undefined) { return this.fallback.get(key); }
		return raw ? this.seal.open(key, raw) : undefined;
	}
	async set(key: string, value: CachedResult, ttlSeconds: number): Promise<void> {
		const stored = await redisCommand(this.endpoint, ['SET', this.prefix + key, this.seal.seal(key, value), 'EX', String(ttlSeconds)]).then(() => true, () => false);
		if (!stored) { await this.fallback.set(key, value, ttlSeconds); }
	}
}

/** `secret`: at least `CACHE_SECRET_BYTES` random bytes from the IDE's secret storage; the same secret reads earlier entries. */
export async function createResultCache(options: { directory: string; projectRoot: string; secret: Buffer; setting?: string; environment?: string; candidates?: readonly string[] }): Promise<ResultCache> {
	const seal = new EntrySeal(options.secret);
	const disk = new DiskCache(options.directory, seal);
	const endpoint = await detectRedis({ setting: options.setting, environment: options.environment, candidates: options.candidates });
	return endpoint ? new RedisCache(endpoint, 'ats:' + sha(options.projectRoot).slice(0, 16) + ':gate:', disk, seal) : disk;
}
