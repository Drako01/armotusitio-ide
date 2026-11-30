/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Cross-process exclusion for operations that rewrite one dependency folder (a repair or an install): two IDE windows or two agents
 * must never delete and reinstall the same `node_modules` at once.
 *
 * One lock file per folder in the OS temp directory; heartbeat, takeover and owner checks are `tryFileLock` (native-durable-fs).
 */
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { tryFileLock, type FileLock, type FileLockOptions } from './native-durable-fs.ts';

export { HEARTBEAT_MS, HEARTBEAT_STALE_MS } from './native-durable-fs.ts';

export type InstallLock = FileLock;
export interface InstallLockOptions extends FileLockOptions {
	directory?: string;
}

/** The lock of `folder`, or `undefined` when another live, recently-seen process holds it. */
export function acquireInstallLock(folder: string, options: InstallLockOptions = {}): Promise<InstallLock | undefined> {
	const key = crypto.createHash('sha256').update(process.platform === 'win32' ? path.resolve(folder).toLowerCase() : path.resolve(folder)).digest('hex').slice(0, 24);
	return tryFileLock(path.join(options.directory ?? os.tmpdir(), 'ats-install-' + key + '.lock'), options);
}
