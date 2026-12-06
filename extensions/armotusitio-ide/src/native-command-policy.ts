/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Agent command policy (block A). Layers, strongest first; a lower layer never widens an upper one:
 * 1. the IDE floor (immovable), 2. the project's own Harness when it runs commands itself, 3. ecosystem presets, 4. user extras.
 * Pure: no I/O, so the same decision is made in the extension and in the tool server process.
 */
import type { Subproject } from './native-ecosystems.ts';
import { commandName, dependencyDecision, EXTERNAL_CLIS, inlineCode, READ_ONLY_TOOLS, suggestRule, type PermissionSet } from './native-permissions.ts';
import { secretPath } from './native-git-tools.ts';

/** Machine-readable denial returned to the agent as `POLICY_DENIED: <category>`. */
export type PolicyDenial = 'shell-operator' | 'inline-code' | 'git-mutation' | 'publish' | 'network' | 'destructive' | 'privilege' | 'global-config' | 'dependency-change' | 'external-cli' | 'script-file' | 'credential-access' | 'unusual-form' | 'not-allowed' | 'path-outside-project' | 'cwd-outside-project' | 'invalid' | 'needs-approval';
/** `needs-approval` is a permission `ask`: still `allowed: false`, so a consumer that only reads `allowed` treats it as denied. */
export type PolicyDecision = { allowed: true; executable: string; cwd: string; delegate: boolean }
	| { allowed: false; reason: Exclude<PolicyDenial, 'needs-approval'> }
	| { allowed: false; reason: 'needs-approval'; rule: string; executable: string; cwd: string; delegate: boolean };
export interface CommandPolicy {
	/** Pure decision for one command; `cwd` is project-relative. */
	decide(command: string, args: readonly string[], cwd: string): PolicyDecision;
	/** Human-readable summary shown next to "Aprobar y ejecutar" ("puede ejecutar: go build/test/vet, ..."). */
	describe(): string[];
}
/** Serializable input of a policy, written for the tool server process. */
export interface CommandPolicyConfig {
	subprojects: Subproject[];
	/** The project's Harness runs each command through its `ide-run` protocol command (capability `command-runner`). */
	delegate: boolean;
	/** `atsHarness.agentCommands.allow`: extra executables (optionally `executable subcommand`), always inside the floor. */
	extras: string[];
	/** Declarative allow/ask/deny rules and preset; they decide only inside the floor. Without it `dependency-change` stays denied. */
	permissions?: PermissionSet;
}

const OPERATOR = /^(&&|\|\||\||;|>|>>|<|&)$|`|\$\(/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'cmd', 'powershell', 'pwsh', 'wsl', 'busybox', 'env', 'xargs', 'nohup', 'start', 'call']);
const NETWORK = new Set(['curl', 'wget', 'ssh', 'scp', 'sftp', 'ftp', 'nc', 'ncat', 'netcat', 'telnet', 'rsync', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'certutil', 'bitsadmin']);
const DESTRUCTIVE = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item', 'format', 'shred', 'mkfs', 'dd', 'diskpart', 'takeown', 'icacls', 'chmod', 'chown']);
const PRIVILEGE = new Set(['sudo', 'su', 'doas', 'runas', 'gsudo']);
const PUBLISH_TOOLS = new Set(['twine']);
/**
 * Calls that log in or print credentials, tokens or secrets: never approvable, because the output would reach the model and
 * its logs. Each entry matches when its words appear in this order among the arguments (flags in between do not hide it).
 */
const CREDENTIAL_COMMANDS: Record<string, readonly string[][]> = {
	gh: [['auth'], ['secret'], ['ssh-key'], ['gpg-key'], ['extension'], ['alias'], ['config', 'set']],
	aws: [['configure'], ['ecr', 'get-login-password'], ['ecr-public', 'get-login-password'], ['sts', 'get-session-token'], ['sts', 'assume-role'], ['sts', 'assume-role-with-saml'],
	['sts', 'assume-role-with-web-identity'], ['sts', 'get-federation-token'], ['sso', 'get-role-credentials'], ['secretsmanager', 'get-secret-value'],
	['secretsmanager', 'batch-get-secret-value'], ['codeartifact', 'get-authorization-token'], ['eks', 'get-token'], ['rds', 'generate-db-auth-token'], ['iam', 'create-access-key'],
	['ssm', '--with-decryption']],
	az: [['account', 'get-access-token'], ['keyvault', 'secret', 'show'], ['keyvault', 'secret', 'download'], ['acr', 'login'], ['ad', 'sp', 'credential']],
	gcloud: [['auth'], ['secrets', 'versions', 'access'], ['config', 'set'], ['config', 'unset']],
	kubectl: [['config', 'view', '--raw'], ['config', 'set'], ['config', 'set-credentials'], ['config', 'set-context'], ['config', 'set-cluster'], ['config', 'use-context'],
	['config', 'unset'], ['config', 'delete-context'], ['config', 'delete-cluster'], ['config', 'delete-user'], ['config', 'rename-context']],
	helm: [['registry', 'login'], ['registry', 'logout']]
};
/** Read-only GitHub queries an agent needs to follow CI and reviews; they run without a question. `--web` opens a browser, so it asks. */
const GH_READ: Record<string, readonly string[]> = {
	pr: ['view', 'list', 'status', 'diff', 'checks'], issue: ['view', 'list', 'status'], run: ['view', 'list'], workflow: ['view', 'list'],
	repo: ['view'], release: ['view', 'list'], label: ['list'], search: ['issues', 'prs', 'repos', 'commits', 'code'],
	// "Am I signed in?" prints the account and scopes, never the token (`--show-token` / `-t` are refused below).
	auth: ['status']
};
const ghReadOnly = (name: string, args: readonly string[]): boolean =>
	name === 'gh' && !!GH_READ[args[0]]?.includes(args[1]) && !args.some(arg => arg === '--web' || arg === '-w' || arg === '-t' || arg.startsWith('--show-token'));

/** `words` appear in `args` in this order (case-insensitive); flags and values between them do not matter. */
function inOrder(args: readonly string[], words: readonly string[]): boolean {
	let next = 0;
	for (const arg of args) {
		if (next < words.length && arg.toLowerCase() === words[next]) { next++; }
	}
	return next === words.length;
}

/** Floor verdict for an external CLI: credentials never, read-only gh always, anything else is the user's call. */
function externalCli(name: string, args: readonly string[]): PolicyDenial | undefined {
	// Read-only gh queries first: `gh auth status` is the one auth subcommand that never prints a credential.
	if (ghReadOnly(name, args)) { return undefined; }
	// Every CLI's own login/logout/auth subcommands (`vercel login`, `heroku auth:token`, `docker logout`, `terraform login`).
	if (/^(login|logout|auth)(:|$)/i.test(args[0] ?? '') || CREDENTIAL_COMMANDS[name]?.some(words => inOrder(args, words))) { return 'credential-access'; }
	return 'external-cli';
}
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'grep', 'describe', 'shortlog', 'cat-file', 'merge-base', 'name-rev', 'ls-tree',
	'rev-list', 'for-each-ref', 'show-ref', 'check-ignore', 'count-objects', 'whatchanged', 'range-diff', 'version']);
/** `git branch` / `git tag` flags that only list; any other flag (delete, move, force, upstream) is a change. */
const GIT_LIST_FLAGS = new Set(['-a', '-r', '-v', '-vv', '-l', '-n', '--all', '--remotes', '--verbose', '--list', '--show-current', '--no-color', '--merged', '--no-merged', '--contains', '--no-contains', '--points-at']);
/** Configuration keys whose value may carry a credential (`remote.origin.url` with a token, `http.extraheader`). */
const GIT_SECRET_KEY = /url|token|password|secret|credential|extraheader|auth|key/i;

/** Read-only forms of git subcommands that can also change state: listing branches, tags, remotes, stashes, worktrees, one config key. */
function gitReadForm(sub: string, rest: readonly string[]): boolean {
	const words = rest.filter(arg => !arg.startsWith('-'));
	const listing = (): boolean => rest.every(arg => !arg.startsWith('-') || GIT_LIST_FLAGS.has(arg) || /^--(?:sort|format|color)=/.test(arg)) &&
		(!words.length || rest.some(arg => ['-l', '--list', '--merged', '--no-merged', '--contains', '--no-contains', '--points-at'].includes(arg)));
	switch (sub) {
		case 'branch': case 'tag': return listing();
		case 'remote': return !rest.length || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose'));
		case 'stash': return rest[0] === 'list' || rest[0] === 'show';
		case 'worktree': return rest[0] === 'list';
		case 'reflog': return !rest.length || rest[0] === 'show' || rest[0].startsWith('-');
		case 'config': return words.length === 1 && !GIT_SECRET_KEY.test(words[0]) && rest.every(arg => !arg.startsWith('-') || ['--get', '--get-all', '--local', '--show-origin'].includes(arg));
		default: return false;
	}
}

/** Tools of `READ_ONLY_TOOLS` whose flag takes the next word as its value, so that word is not judged as a path. */
const VALUED_FLAGS: Record<string, readonly string[]> = {
	grep: ['-A', '-B', '-C', '-m', '-e', '-f', '--max-count', '--include', '--exclude', '--exclude-dir'],
	rg: ['-A', '-B', '-C', '-m', '-e', '-f', '-g', '--glob', '-t', '--type', '-T', '--type-not', '--max-count', '-M', '--max-columns', '-j', '--threads', '--sort'],
	head: ['-n', '-c'], tail: ['-n', '-c'], cut: ['-d', '-f', '-c', '-b'], du: ['-d', '--max-depth'], sort: ['-k', '-t'], tree: ['-L', '-I', '-P'], diff: ['-U'], stat: ['-c', '--format'], ls: ['-I', '--ignore', '-w']
};
/** Flags that make a read tool write a file, run a command or change the system. */
const READER_WRITES: Record<string, readonly string[]> = { find: ['-delete', '-fprint', '-fprint0', '-fprintf', '-fls'], sort: ['-o', '--output'], tree: ['-o'], date: ['-s', '--set'] };
const FIND_EXEC = ['-exec', '-execdir', '-ok', '-okdir'];
/** Read tools that never open the paths they are given. */
const NO_PATHS = new Set(['echo', 'pwd', 'which', 'date', 'basename', 'dirname', 'true']);

/**
 * The floor for a path a command reads: inside the project and never a credential file. The same rule as the agent's Read,
 * Grep and Glob tools (`secretPath`), so the terminal is not a way around them.
 */
export function readPathDenial(raw: string): Extract<PolicyDenial, 'path-outside-project' | 'credential-access'> | undefined {
	const normalized = raw.replace(/\\/g, '/');
	if (normalized === '/dev/null') { return undefined; }
	if (/^(?:[a-zA-Z]:|\/)/.test(normalized) || normalized.split('/').includes('..')) { return 'path-outside-project'; }
	return secretPath(normalized.replace(/^(?:\.\/)+/, '')) ? 'credential-access' : undefined;
}

/** Floor verdict for a read tool (`cat`, `grep`, `find`, `rg`...): no command execution, no written output, and only project paths. */
function readerDenial(name: string, args: readonly string[]): PolicyDenial | undefined {
	if (name === 'find' && args.some(arg => FIND_EXEC.includes(arg))) { return 'shell-operator'; }
	if (READER_WRITES[name] && hasFlag(args, ...READER_WRITES[name])) { return 'destructive'; }
	if (NO_PATHS.has(name)) { return undefined; }
	const valued = VALUED_FLAGS[name] ?? [];
	const positional: string[] = [];
	let expression = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === '--') { positional.push(...args.slice(index + 1)); break; }
		// `find` paths come before its expression; the expression's values (`-name "*.ts"`) are not paths.
		if (arg.startsWith('-')) { expression ||= name === 'find'; if (valued.includes(arg)) { index++; } continue; }
		if (!expression) { positional.push(arg); }
	}
	if (name === 'uniq' && positional.length > 1) { return 'destructive'; }
	// grep and rg take the pattern first unless it was given with -e / -f.
	const paths = (name === 'grep' || name === 'rg') && !hasFlag(args, '-e', '--regexp', '-f', '--file') ? positional.slice(1) : positional;
	for (const candidate of paths) {
		const denied = readPathDenial(candidate);
		if (denied) { return denied; }
	}
	return undefined;
}

/** Runtimes that run a program file; the user approves each file (or remembers it), as for `bash script.sh`. */
const SCRIPT_RUNTIMES = new Set(['node', 'python', 'python3', 'py', 'ruby', 'php']);
/** The program file a runtime would run, or `undefined` for a test runner, a module (`python -m`) or a dependency tool (`php vendor/bin/phpunit`). */
function programFile(name: string, args: readonly string[]): string | undefined {
	if (!SCRIPT_RUNTIMES.has(name) || (name === 'node' && hasFlag(args, '--test', '--run'))) { return undefined; }
	const index = args.findIndex(arg => !arg.startsWith('-'));
	if (index < 0 || args.slice(0, index).includes('-m')) { return undefined; }
	return name === 'php' && args[index].replace(/\\/g, '/').startsWith('vendor/bin/') ? undefined : args[index];
}

/** Inline code that does what the floor never allows is refused before the user is asked: the card is for ordinary snippets. */
const INLINE_HAZARDS: ReadonlyArray<[RegExp, PolicyDenial]> = [
	[/\b(?:sudo|doas|runas|gsudo)\b/i, 'privilege'],
	[/\.ssh\b|\.aws\b|\.gnupg\b|\.kube\b|id_rsa|id_ed25519|\.npmrc|\.netrc|\.git-credentials|\bcredentials\b|(?:^|[\s'"\/\\])\.env\b/i, 'credential-access'],
	[/\b(?:rm|rmdir|remove-item|shred|mkfs|format-volume|diskpart|rmtree|rmsync|unlink|unlinksync)\b/i, 'destructive'],
	[/\b(?:curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|ssh|scp)\b|\bhttps?:\/\//i, 'network'],
	[/\b(?:publish|twine)\b|\bgit\s+push\b|\bnpm\s+login\b/i, 'publish'],
	// A background process outlives the IDE's control, like `run_in_background` outside the job tools.
	[/&\s*$|&\s*;|\b(?:nohup|setsid|disown|start-process)\b|\bstart\s+\/b\b/i, 'shell-operator']
];
const inlineHazard = (code: string): PolicyDenial | undefined => INLINE_HAZARDS.find(([pattern]) => pattern.test(code))?.[1];
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
/** Exact information probes help distinguish an unavailable runtime from a failed project command. */
const INFO_TOOLS = new Set(['node', 'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx', 'go', 'gofmt', 'cargo', 'rustc', 'dotnet',
	'python', 'python3', 'py', 'pip', 'pip3', 'pipx', 'uv', 'poetry', 'conda', 'mvn', 'mvnw', 'gradle', 'gradlew', 'composer', 'php', 'gem', 'bundle', 'ruby',
	'tsc', 'eslint', 'vitest', 'jest', 'prettier', 'pytest', 'mypy', 'ruff', 'git', 'rg', 'gh', 'aws', 'az', 'gcloud', 'docker', 'kubectl', 'terraform']);
const INFO_FLAGS = new Set(['--version', '-v', '-V', '--help', '-h']);
const AGENT_TOOLS = new Set(['claude', 'codex']);
const informationProbe = (name: string, args: readonly string[]): boolean => args.length === 1 &&
	(AGENT_TOOLS.has(name) ? args[0] === '--version' : INFO_TOOLS.has(name) && INFO_FLAGS.has(args[0]));

const base = commandName;
const hasFlag = (args: readonly string[], ...flags: string[]): boolean => args.some(arg => flags.includes(arg) || flags.some(flag => flag.startsWith('--') && arg.startsWith(flag + '=')));

/** Flags a package manager may take before its subcommand; `folder` flags take a project-relative folder, checked like `cwd`. */
const LEADING_FLAGS: Record<string, { bare: readonly string[]; valued: readonly string[]; folder: readonly string[] }> = {
	pnpm: { bare: ['-r', '--recursive', '-w', '--workspace-root', '--silent', '-s'], valued: ['--filter', '-F', '--reporter'], folder: ['--dir', '-C'] },
	npm: { bare: ['--workspaces', '--silent', '-s'], valued: ['-w', '--workspace'], folder: ['--prefix'] },
	yarn: { bare: ['--silent', '-s'], valued: [], folder: ['--cwd'] }
};

/**
 * Splits the safe leading flags of a package manager invocation from the rest. `folder` is the last folder flag, so a
 * caller can judge the command in that subproject; `undefined` when any leading flag is not in `LEADING_FLAGS`.
 */
function leadingFlags(name: string, args: readonly string[]): { rest: string[]; folder?: string; outside?: true } | undefined {
	const known = LEADING_FLAGS[name];
	if (!known) { return undefined; }
	let index = 0, folder: string | undefined;
	while (index < args.length && args[index].startsWith('-')) {
		const [flag, inline] = args[index].includes('=') ? [args[index].slice(0, args[index].indexOf('=')), args[index].slice(args[index].indexOf('=') + 1)] : [args[index], undefined];
		if (known.bare.includes(flag) && inline === undefined) { index++; continue; }
		if (!known.valued.includes(flag) && !known.folder.includes(flag)) { return undefined; }
		const value = inline ?? args[index + 1];
		if (!value || /[\u0000-\u001f]/.test(value) || (inline === undefined && value.startsWith('-'))) { return undefined; }
		if (known.folder.includes(flag)) {
			folder = validCwd(value);
			// Pointing a package manager at another folder must follow the same rule as `cwd`: never outside the project.
			if (!folder) { return { rest: [], outside: true }; }
		}
		index += inline === undefined ? 2 : 1;
	}
	return { rest: args.slice(index), folder };
}

/** What the agent should do instead, per denial; sent with every `POLICY_DENIED` so a refusal is never a dead end. */
const DENIAL_HINTS: Record<Exclude<PolicyDenial, 'needs-approval'>, string> = {
	'shell-operator': 'Run one command per call, without a shell or shell operators; split it into separate `run` calls.',
	'inline-code': 'Inline code needs the user\'s approval each time and must not delete, reach the network, publish or read credentials; write longer code to a project file and run that file.',
	'git-mutation': 'Change git state only with the structured tools: git_fetch, git_branch_create, git_commit, git_push, git_pr_upsert.',
	'publish': 'Publishing, releases and deployments are the user\'s action: report what is ready instead.',
	'network': 'Raw network tools are not available; use curl or wget (they ask the user) or report what you need.',
	'destructive': 'Delete or move project files with delete_path and move_path.',
	'privilege': 'Never elevate privileges; report what needs administrator rights.',
	'global-config': 'Change only project-local configuration, or report the global change for the user to make.',
	'dependency-change': 'Installing or changing dependencies needs the user\'s approval; if it was refused, report the missing dependency.',
	'external-cli': 'External CLIs need the user\'s approval for each call; if it was refused, report what you needed.',
	'script-file': 'Running a project script needs approval from the user or a rule naming that script; if it was refused, report what the script would do.',
	'credential-access': 'Logins and credential output are never available: ask the user to authenticate in their own terminal (for example `aws sso login`, `gh auth login`) and then run the original command.',
	'unusual-form': 'Use the `cwd` parameter (for example cwd "apps/web") and a plain subcommand instead of leading flags; the user may still approve this exact form.',
	'not-allowed': 'This executable is not available to agents here; use a project script or another available tool.',
	'path-outside-project': 'Read only inside the project, with project-relative paths; ask the user for anything outside it.',
	'cwd-outside-project': 'Use a project-relative folder inside the project as `cwd`.',
	'invalid': 'Pass the executable by its bare name and each argument as a separate item.'
};

/** The `POLICY_DENIED` answer for a refusal, with the action that is still available. */
export function denialText(reason: Exclude<PolicyDenial, 'needs-approval'>): string {
	return 'POLICY_DENIED: ' + reason + '\nNext: ' + DENIAL_HINTS[reason];
}

/** Floor results that are about safety, not shape: an unusual form may never hide one of them. */
const SECURITY_DENIALS: ReadonlySet<PolicyDenial> = new Set(['shell-operator', 'inline-code', 'privilege', 'destructive', 'publish', 'network',
	'credential-access', 'global-config', 'git-mutation', 'external-cli', 'script-file', 'dependency-change']);

/**
 * Verdict for a launcher or package manager written with flags the IDE cannot parse. An unknown flag may take a value, so
 * the nested executable cannot be located: every positional argument is judged as one, and any safety denial wins.
 */
function unusualForm(args: readonly string[], depth: number): PolicyDenial {
	for (let index = 0; index < args.length; index++) {
		if (args[index].startsWith('-')) { continue; }
		const nested = floor(args[index], args.slice(index + 1), depth + 1);
		if (nested && SECURITY_DENIALS.has(nested)) { return nested; }
	}
	return 'unusual-form';
}

/** PowerShell switches that only set up the host; `-ExecutionPolicy` takes the value that follows it. */
const POWERSHELL_SETUP = new Set(['-noprofile', '-noninteractive', '-nologo']);
const POWERSHELL_POLICIES = new Set(['bypass', 'remotesigned']);

/** A project-relative script path with the expected extension: no drive, root, `..`, home or option look-alike. */
const scriptPath = (value: string | undefined, extension: RegExp): boolean => !!value && extension.test(value) && !value.startsWith('-') &&
	!/^([a-zA-Z]:|[\\/]|~)/.test(value) && !value.replace(/\\/g, '/').split('/').includes('..');

/**
 * Whether a shell call only runs one script file of the project: `powershell|pwsh [-NoProfile] [-NonInteractive] [-NoLogo]
 * [-ExecutionPolicy Bypass|RemoteSigned] -File <script>.ps1 [args]` or `bash|sh <script>.sh [args]`. Inline code (`-Command`,
 * `-EncodedCommand`, `-c`), interactive shells and scripts outside the project stay shell operators. The user still approves
 * each script (or writes a rule naming it), so this opens a reviewed path, not a shell.
 */
function projectScript(name: string, args: readonly string[]): boolean {
	if (name === 'bash' || name === 'sh') { return scriptPath(args[0], /\.sh$/i); }
	if (name !== 'powershell' && name !== 'pwsh') { return false; }
	let index = 0;
	while (index < args.length) {
		const flag = args[index].toLowerCase();
		if (POWERSHELL_SETUP.has(flag)) { index++; continue; }
		if (flag === '-executionpolicy' && POWERSHELL_POLICIES.has(args[index + 1]?.toLowerCase() ?? '')) { index += 2; continue; }
		break;
	}
	return args[index]?.toLowerCase() === '-file' && scriptPath(args[index + 1], /\.ps1$/i);
}

/** The immovable floor: what no project, preset or user setting can allow. */
function floor(command: string, args: readonly string[], depth = 0): PolicyDenial | undefined {
	const name = base(command);
	const sub = args[0]?.toLowerCase();
	if (depth > 8 || !command || command.includes('\0') || args.some(arg => arg.includes('\0')) || args.length > 64) { return 'invalid'; }
	// Inline code is judged before the shell check: `powershell -Command` and `bash -c` carry code, not a script file.
	const code = inlineCode(command, args);
	if (code !== undefined) { return inlineHazard(code) ?? 'inline-code'; }
	if (OPERATOR.test(command) || args.some(arg => OPERATOR.test(arg))) { return 'shell-operator'; }
	if (SHELLS.has(name)) { return projectScript(name, args) ? 'script-file' : 'shell-operator'; }
	if (PRIVILEGE.has(name)) { return 'privilege'; }
	// Only by bare name: a path could point at any binary, and the approval card must show the CLI the user knows.
	// `docker compose` on the project's own services is local development, not a call to an external service.
	if (EXTERNAL_CLIS.has(name) && !(name === 'docker' && localCompose(args))) {
		if (/[\\/]/.test(command)) { return 'invalid'; }
		return informationProbe(name, args) ? undefined : externalCli(name, args);
	}
	if (NETWORK.has(name)) { return 'network'; }
	if (DESTRUCTIVE.has(name)) { return 'destructive'; }
	if (PUBLISH_TOOLS.has(name)) { return 'publish'; }
	// ripgrep can launch preprocessors and hostname helpers: navigation must not become command execution.
	if (name === 'rg' && hasFlag(args, '--pre', '--hostname-bin')) { return 'inline-code'; }
	const normalized = command.replace(/\\/g, '/');
	if (/[\\/]/.test(command) && !['./mvnw', './gradlew', 'vendor/bin/phpunit', 'vendor/bin/phpstan', 'vendor/bin/pest'].includes(normalized)) { return 'invalid'; }
	if (informationProbe(name, args)) { return undefined; }
	// Provider diagnostics must never become a nested agent, login or configuration invocation.
	if (AGENT_TOOLS.has(name)) { return 'not-allowed'; }
	if (name === 'rg' || READ_ONLY_TOOLS.has(name)) { return readerDenial(name, args); }
	// `node build.mjs` runs whatever that file says: the user approves the file, like `bash script.sh`.
	const program = programFile(name, args);
	if (program !== undefined) { return readPathDenial(program) ?? 'script-file'; }
	// Inspect the executable behind launchers before dependency approval can let the outer command through.
	if ([...PACKAGE_MANAGERS, 'uv', 'poetry', 'bundle'].includes(name) && sub?.startsWith('-') &&
		!(args.length === 1 && ['--version', '-v', '--help', '-h'].includes(sub))) {
		if (hasFlag(args, '-g', '--global', '--location=global')) { return 'global-config'; }
		// Workspace selectors (`--filter`, `--dir apps/x`) are judged on the subcommand behind them; any other leading flag
		// is an unusual form the user (or the project's Harness) decides.
		const leading = leadingFlags(name, args);
		if (leading?.outside) { return 'cwd-outside-project'; }
		return leading ? floor(command, leading.rest, depth + 1) : unusualForm(args, depth);
	}
	const launcher = ['npx', 'pnpx', 'bunx'].includes(name);
	const wrapper = (PACKAGE_MANAGERS.has(name) && ['exec', 'dlx', 'x'].includes(sub ?? '')) ||
		(['uv', 'poetry'].includes(name) && sub === 'run') || (name === 'bundle' && sub === 'exec');
	if (launcher || wrapper) {
		const nested = args.slice(launcher ? 0 : 1);
		while (launcher && ['-y', '--yes', '--no-install', '--'].includes(nested[0])) { nested.shift(); }
		if (!nested[0] || nested[0].startsWith('-')) { return unusualForm(nested, depth); }
		const denied = floor(nested[0], nested.slice(1), depth + 1);
		// An external CLI behind a launcher would be approved under the launcher's name: call it directly instead.
		if (denied) { return denied === 'external-cli' ? 'not-allowed' : denied; }
	}

	if (name === 'git') {
		// `git --no-pager log` is `git log` without a pager.
		if (sub === '--no-pager') { return floor(command, args.slice(1), depth + 1); }
		if (sub === 'config' && hasFlag(args, '--global', '--system')) { return 'global-config'; }
		if (!sub || !(GIT_READ.has(sub) || gitReadForm(sub, args.slice(1))) || hasFlag(args, '--output', '-o', '--open-files-in-pager', '--paginate', '-P') || args.some(arg => arg.startsWith('-O'))) { return 'git-mutation'; }
	}
	if (PACKAGE_MANAGERS.has(name)) {
		if (['publish', 'login', 'adduser', 'logout', 'token', 'owner', 'dist-tag', 'deprecate', 'unpublish'].includes(sub ?? '')) { return 'publish'; }
		if (sub === 'config' && ['set', 'delete', 'edit'].includes(args[1] ?? '')) { return 'global-config'; }
		if (hasFlag(args, '-g', '--global', '--location=global')) { return 'global-config'; }
		if (['add', 'remove', 'rm', 'uninstall', 'un', 'upgrade', 'update', 'up', 'link', 'unlink'].includes(sub ?? '')) { return 'dependency-change'; }
		if ((sub === 'install' || sub === 'i') && (args.slice(1).some(arg => !arg.startsWith('-')) || (name !== 'npm' && !hasFlag(args, '--frozen-lockfile', '--immutable')))) { return 'dependency-change'; }
		if (name === 'npm' && (sub === 'install' || sub === 'i')) { return 'dependency-change'; }
	}
	if (name === 'npx' || name === 'pnpx' || name === 'bunx') {
		if (hasFlag(args, '-y', '--yes', '-p', '--package')) { return 'dependency-change'; }
		// Without a terminal npx assumes --yes: an unknown name is downloaded from the registry and run. Only the project's own tools, or an explicit --no-install, are exempt.
		const tool = args.find(arg => !arg.startsWith('-'));
		if (name === 'npx' && !hasFlag(args, '--no-install', '--no') && !(tool && LOCAL_NPX_TOOLS.has(tool))) { return 'dependency-change'; }
	}
	if (name === 'go') {
		if (sub === 'env' && hasFlag(args, '-w', '-u')) { return 'global-config'; }
		if (sub === 'get' || sub === 'install') { return 'dependency-change'; }
	}
	if (name === 'cargo' && ['publish', 'login', 'owner', 'yank'].includes(sub ?? '')) { return 'publish'; }
	if (name === 'cargo' && ['install', 'add', 'remove', 'update'].includes(sub ?? '')) { return 'dependency-change'; }
	if (['pip', 'pip3', 'pipx', 'uv', 'poetry', 'conda'].includes(name) && ['install', 'uninstall', 'add', 'remove', 'publish', 'upload', 'config'].includes(sub ?? '') && !(name === 'uv' && sub === 'sync')) { return sub === 'publish' || sub === 'upload' ? 'publish' : 'dependency-change'; }
	if (['python', 'python3', 'py'].includes(name) && sub === '-m' && ['pip', 'twine', 'ensurepip', 'http.server', 'venv'].includes(args[1] ?? '')) { return args[1] === 'twine' ? 'publish' : 'dependency-change'; }
	if (name === 'dotnet' && (sub === 'nuget' || (sub === 'tool' && args[1] === 'install') || sub === 'add' || sub === 'remove')) { return sub === 'nuget' ? 'publish' : 'dependency-change'; }
	if (['mvn', 'gradle', './mvnw', './gradlew', 'mvnw', 'gradlew'].includes(name) && args.some(arg => ['deploy', 'publish', 'release:perform'].includes(arg) || arg.startsWith('publish'))) { return 'publish'; }
	if (name === 'composer' && (['require', 'remove', 'update', 'global', 'config'].includes(sub ?? '') || (sub === 'install' && !hasFlag(args, '--no-scripts')))) { return 'dependency-change'; }
	if (['gem', 'bundle'].includes(name) && ['install', 'add', 'update', 'push', 'config'].includes(sub ?? '')) { return sub === 'push' ? 'publish' : 'dependency-change'; }
	return undefined;
}

/** `docker compose` subcommands that manage the project's own services; paths stay inside the project. */
const COMPOSE_LOCAL = new Set(['up', 'down', 'ps', 'logs', 'build', 'pull', 'start', 'stop', 'restart', 'config', 'ls', 'images', 'top', 'version']);
function localCompose(args: readonly string[]): boolean {
	return args[0] === 'compose' && args.slice(1).some(arg => COMPOSE_LOCAL.has(arg)) && args.every(arg => !/^(?:[a-zA-Z]:|[\\/])|(?:^|[\\/=])\.\.(?:[\\/]|$)/.test(arg));
}

/**
 * Development tools allowed in any project, whatever its ecosystem: executable to allowed first argument, or true for any.
 * `adb` excludes push and pull (they reach files outside the project); inline code and installs are judged by the floor first.
 */
const LOCAL_DEV_TOOLS: Record<string, true | readonly string[]> = {
	make: true, emulator: true,
	adb: ['devices', 'install', 'install-multiple', 'uninstall', 'shell', 'logcat', 'reverse', 'forward', 'start-server', 'kill-server', 'wait-for-device', 'get-state', 'emu', 'version'],
	flutter: ['pub', 'test', 'analyze', 'build', 'run', 'doctor', 'devices', 'emulators', 'format', 'clean', 'gen-l10n', 'create', 'drive', 'install', 'precache'],
	dart: ['pub', 'test', 'analyze', 'format', 'run', 'fix', 'compile', 'doc'],
	deno: ['run', 'test', 'task', 'fmt', 'lint', 'check', 'compile', 'bench', 'cache', 'info', 'doc', 'install'],
	bun: ['run', 'test', 'install', 'build', 'x', 'pm'],
	docker: ['compose']
};
/** Tools of `LOCAL_DEV_TOOLS` that talk to a device, an emulator, a container engine or a package registry. */
const NETWORKED_DEV_TOOLS = new Set(['adb', 'emulator', 'flutter', 'dart', 'deno', 'bun', 'docker']);

/** Tools the Node preset already allows by name; `npx` may start them without asking. */
const LOCAL_NPX_TOOLS = new Set(['tsc', 'eslint', 'vitest', 'jest', 'prettier']);

/** Commands each ecosystem may run: executable \u2192 allowed first argument (`*` any), or true for any arguments. */
function presets(project: Subproject): Record<string, true | readonly string[]> {
	switch (project.ecosystem) {
		case 'go': return { go: ['build', 'test', 'vet', 'list', 'mod', 'fmt', 'version', 'env', 'generate', 'run', 'tool'], gofmt: true };
		case 'node': {
			const manager = project.packageManager ?? 'npm';
			const scripts = project.scripts ?? [];
			return { [manager]: ['run', 'test', 'exec', 'ci', 'install', 'ls', 'list', 'why', ...scripts], npx: true, node: true, tsc: true, eslint: true, vitest: true, jest: true, prettier: true };
		}
		case 'python': return { python: true, python3: true, py: true, pytest: true, mypy: true, ruff: true, uv: ['run', 'sync'], poetry: ['run'] };
		case 'rust': return { cargo: ['build', 'test', 'check', 'clippy', 'fmt', 'fetch', 'tree', 'metadata', 'bench', 'doc'] };
		case 'dotnet': return { dotnet: ['build', 'test', 'restore', 'format', 'list'] };
		case 'java': return { mvn: true, gradle: true, './mvnw': true, './gradlew': true, 'mvnw': true, 'gradlew': true };
		case 'php': return { composer: ['install', 'validate', 'dump-autoload', 'show'], 'vendor/bin/phpunit': true, 'vendor/bin/phpstan': true, 'vendor/bin/pest': true, php: true };
		case 'ruby': return { bundle: ['exec'], rspec: true, rake: true, ruby: true };
	}
}

/** Project-relative, without `..`, inside the project: the agent never picks a folder outside it. */
function validCwd(cwd: string): string | undefined {
	const normalized = (cwd || '.').replace(/\\/g, '/').replace(/\/+$/, '') || '.';
	if (/^([a-zA-Z]:|\/|~)/.test(normalized) || normalized.split('/').includes('..') || normalized.includes('\0')) { return undefined; }
	return normalized.replace(/^\.\//, '') || '.';
}

const inside = (cwd: string, folder: string): boolean => folder === '.' || cwd === folder || cwd.startsWith(folder + '/');

/** The permission layer's verdict for one run request (`allow` when no permissions are configured and the floor did not object). */
function permit(permissions: PermissionSet | undefined, command: string, args: readonly string[], cwd: string, approvable: boolean): 'allow' | 'ask' | 'deny' {
	if (!permissions) { return 'allow'; }
	const verdict = permissions.decide({ kind: 'run', command, args: [...args], cwd });
	// A package install or an external CLI is `ask` by default; only an explicit rule overrides the preset's answer for it.
	if (approvable && verdict.source === 'preset') { return dependencyDecision(permissions.preset); }
	// A blanket rule (`run:*`, `run:a*`) must not pre-approve cloud or HTTP calls: only a rule naming this CLI does.
	const name = base(command);
	const namesThisCli = verdict.rule === 'run:' + name || !!verdict.rule?.startsWith('run:' + name + ' ');
	if (approvable && verdict.decision === 'allow' && EXTERNAL_CLIS.has(name) && !namesThisCli) { return 'ask'; }
	return verdict.decision;
}

/** Floor categories that become a question to the user (instead of a denial) when the run can ask. */
const APPROVABLE: ReadonlySet<PolicyDenial> = new Set(['dependency-change', 'external-cli', 'script-file', 'unusual-form']);
/** Floor categories whose purpose is reaching the network: installs, external CLIs and transfers. */
const NETWORK_DENIALS: ReadonlySet<PolicyDenial> = new Set(['network', 'dependency-change', 'external-cli']);
/** A command that, once allowed or approved, needs the network to do its job (`npm install`, `gh pr view`); containment keeps its disk limits. */
export function needsNetwork(command: string, args: readonly string[]): boolean {
	// `gh` only exists to talk to GitHub, even for the read-only commands the floor allows.
	if (commandName(command) === 'gh' || NETWORKED_DEV_TOOLS.has(commandName(command))) { return true; }
	const verdict = floor(command, args);
	return !!verdict && NETWORK_DENIALS.has(verdict);
}

/** Whether the project's Harness, the ecosystem presets or the user extras let this command through (after the floor). */
function allowlisted(config: CommandPolicyConfig, extras: string[][], command: string, args: readonly string[], folder: string): Extract<PolicyDecision, { allowed: true }> | { allowed: false; reason: 'not-allowed' } {
	const name = /[\\/]/.test(command) ? command.replace(/\\/g, '/') : base(command);
	// The project's Harness applies its own, possibly stricter, policy after the floor.
	if (config.delegate) { return { allowed: true, executable: command, cwd: folder, delegate: true }; }
	if (name === 'git' || name === 'rg' || READ_ONLY_TOOLS.has(name) || informationProbe(name, args) || ghReadOnly(name, args)) { return { allowed: true, executable: command, cwd: folder, delegate: false }; }
	// `pnpm --dir apps/web lint` is judged as `lint` in `apps/web`, the same as `cwd: "apps/web"` would be.
	const leading = args[0]?.startsWith('-') ? leadingFlags(name, args) : undefined;
	const sub = (leading?.rest ?? args)[0];
	const target = leading?.folder ? (folder === '.' ? leading.folder : folder + '/' + leading.folder) : folder;
	const presetAllows = config.subprojects.some(project => {
		if (!inside(target, project.path)) { return false; }
		const allowed = presets(project)[name];
		return allowed === true || (!!allowed && !!sub && allowed.includes(sub));
	});
	const local = LOCAL_DEV_TOOLS[name];
	// A make target that ships something still asks, like any other publish.
	const shipping = name === 'make' && args.some(arg => /^(?:deploy|publish|release)/i.test(arg));
	const localAllows = (local === true || (!!local && !!sub && local.includes(sub))) && (name !== 'docker' || localCompose(args)) && !shipping;
	const extraAllows = extras.some(([executable, subcommand]) => base(executable) === name && (!subcommand || subcommand === sub));
	return presetAllows || localAllows || extraAllows ? { allowed: true, executable: command, cwd: folder, delegate: false } : { allowed: false, reason: 'not-allowed' };
}

export function createCommandPolicy(config: CommandPolicyConfig): CommandPolicy {
	const extras = config.extras.map(entry => entry.trim().split(/\s+/)).filter(parts => parts[0]);
	return {
		decide(command, args, cwd) {
			const folder = validCwd(cwd);
			if (!folder) { return { allowed: false, reason: 'cwd-outside-project' }; }
			const floorVerdict = floor(command, args) as Exclude<PolicyDenial, 'needs-approval'> | undefined;
			// With a project Harness that runs commands itself, how a command is written is that Harness' decision, not the IDE's.
			const denied = floorVerdict === 'unusual-form' && config.delegate ? undefined : floorVerdict;
			// Inline code is asked every time with the whole code on the card: no rule or preset allows it in advance.
			if (denied === 'inline-code' && config.permissions && config.permissions.preset !== 'readonly' && inlineCode(command, args) !== undefined &&
				config.permissions.decide({ kind: 'run', command, args: [...args], cwd: folder }).decision !== 'deny') {
				return { allowed: false, reason: 'needs-approval', rule: '', executable: command, cwd: folder, delegate: config.delegate };
			}
			const approvable = !!denied && APPROVABLE.has(denied) && !!config.permissions;
			if (denied && !approvable) { return { allowed: false, reason: denied }; }
			const permitted = permit(config.permissions, command, args, folder, approvable);
			if (permitted === 'deny') { return { allowed: false, reason: approvable ? denied! : 'not-allowed' }; }
			// Dependency changes and external CLIs are never in the ecosystem lists: the permission layer alone decides (ask unless an explicit user rule allows it).
			let decision = approvable ? { allowed: true as const, executable: command, cwd: folder, delegate: config.delegate } : allowlisted(config, extras, command, args, folder);
			if (!decision.allowed && config.permissions && config.permissions.preset !== 'readonly') {
				// A missing ecosystem entry is a request for consent, not a permanent denial.
				// Explicit deny/invalid files and the command floor have already returned above.
				const verdict = config.permissions.decide({ kind: 'run', command, args: [...args], cwd: folder });
				decision = { allowed: true, executable: command, cwd: folder, delegate: config.delegate };
				if (!(verdict.decision === 'allow' && verdict.source === 'user')) {
					return { allowed: false, reason: 'needs-approval', rule: suggestRule({ kind: 'run', command, args: [...args], cwd: folder }), executable: command, cwd: folder, delegate: config.delegate };
				}
			}
			if (!decision.allowed || permitted === 'allow') { return decision; }
			return { allowed: false, reason: 'needs-approval', rule: suggestRule({ kind: 'run', command, args: [...args], cwd: folder }), executable: decision.executable, cwd: decision.cwd, delegate: decision.delegate };
		},
		describe() {
			if (config.delegate) { return ['El Harness del proyecto decide qu\u00e9 comandos se ejecutan, dentro del piso del IDE.']; }
			const lines = config.subprojects.map(project => project.path + ' (' + project.ecosystem + '): ' + Object.entries(presets(project)).map(([executable, allowed]) => allowed === true ? executable : executable + ' ' + allowed.slice(0, 6).join('/')).join(', '));
			return ['git, rg y lectores de shell (ls, cat, head, tail, grep, find, wc...) de solo lectura, dentro del proyecto y sin archivos de credenciales', 'gh de solo lectura (pr/issue/run view, list, checks); otros CLI externos (gh, aws, az, gcloud, docker, kubectl, terraform, curl...) piden permiso', ...lines, ...(extras.length ? ['Extras: ' + extras.map(parts => parts.join(' ')).join(', ')] : [])];
		}
	};
}
