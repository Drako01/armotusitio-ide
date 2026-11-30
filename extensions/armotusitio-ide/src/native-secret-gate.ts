/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Development secrets reach a command only when the IDE itself would run that command now (audit P04): the policy allows it,
 * or the user approved exactly that command on a card moments ago. The run's channel token alone is not enough, because any
 * code running as the same user can read the run configuration until the operating system sandbox (P01) isolates it.
 */

/** How long a user's approval of one command lets that same command receive its secrets. */
export const APPROVED_COMMAND_TTL_MS = 60_000;

/** Commands the user approved on a card in this run, by exact command, arguments and folder, for a short time. */
export class ApprovedCommands {
	private readonly entries = new Map<string, number>();
	private readonly ttlMs: number;
	private readonly now: () => number;

	constructor(ttlMs = APPROVED_COMMAND_TTL_MS, now: () => number = Date.now) {
		this.ttlMs = ttlMs;
		this.now = now;
	}

	record(command: string, args: readonly string[], cwd: string): void {
		this.entries.set(keyOf(command, args, cwd), this.now() + this.ttlMs);
	}

	/** True while an approval of exactly this command is fresh; an expired one is forgotten. */
	has(command: string, args: readonly string[], cwd: string): boolean {
		const key = keyOf(command, args, cwd);
		const until = this.entries.get(key);
		if (until === undefined) { return false; }
		if (until < this.now()) { this.entries.delete(key); return false; }
		return true;
	}
}

function keyOf(command: string, args: readonly string[], cwd: string): string {
	return JSON.stringify([command, [...args], cwd || '.']);
}
