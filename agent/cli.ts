/**
 * Command dispatch. Every external effect — the clock, network, subprocess
 * spawning, stdio — goes through {@link Runtime} so the whole CLI is testable
 * without touching the real filesystem's git config or spawning real
 * processes. Filesystem reads/writes (grants, cache, the local file `upload`
 * sends) are the exception: they go through the real Deno fs directly,
 * exercised in tests via temp dirs.
 */
import { runAwaitGrant } from "./await_grant.ts";
import { clearCache } from "./cache.ts";
import { defaultClaudeCredentialsPath } from "./claude_credentials.ts";
import { createCommentsClient } from "./comments_client.ts";
import { loadConfigOrEmpty, setBaseUrl } from "./config_store.ts";
import { createGrantRequestClient } from "./grant_request_client.ts";
import { findGrant, loadGrants, upsertGrant } from "./grants.ts";
import { decodeClawJwtPayload } from "./jwt_decode.ts";
import { basename, readLocalFile } from "./local_file.ts";
import {
  filterComments,
  formatLongPollCommand,
  type LongPollCommandArgs,
  runLongPoll,
} from "./read.ts";
import { type Paths, resolvePaths } from "./paths.ts";
import {
  clawTokenProxyHelper,
  credentialHelperKey,
  githubRemoteUrls,
  insteadOfKey,
  proxyExecEnv,
  proxyHost,
  resolveProxyMode,
} from "./proxy_mode.ts";
import { resolveRepo } from "./resolve_repo.ts";
import { getToken } from "./token.ts";
import { createUploadClient } from "./upload_client.ts";
import { runUsageReportLoop } from "./usage_loop.ts";

const READ_USAGE =
  "usage: claw read <issue> [--repo owner/repo] [--authors a,b] [--after id] [--before id]";
const LONG_POLL_USAGE =
  "usage: claw long-poll <issue> [--repo owner/repo] [--authors a,b] [--after id] [--before id] [--interval 10] [--timeout seconds]";
const UPLOAD_USAGE =
  "usage: claw upload <path> [--repo owner/repo] [--keep-filename | --filename name]";
const USAGE_REPORT_USAGE = "usage: claw usage-report [--interval 60]";
const REQUEST_GRANT_USAGE = 'usage: claw request-grant <owner/repo> [--reason "..."]';
const AWAIT_GRANT_USAGE = "usage: claw await-grant <secret> [--interval 10] [--timeout seconds]";

const HELP_TEXT = `claw — mint repo-scoped GitHub tokens from a claw JWT

Usage:
  claw grant [<jwt>]                    Save a claw JWT (paste it, or pipe it via stdin)
  claw set server <url>                 Save the claw server URL (or print it, with no <url>)
  claw token [--repo owner/repo]        Print a token for the repo (mint or reuse the cache;
                                         in proxy mode, the grant JWT the proxy takes)
  claw exec [--repo owner/repo] -- CMD  Run CMD with GH_TOKEN and CLAW_REPO set (in proxy mode,
                                         with gh and git pointed at the claw server instead)
  claw read <issue> [--repo owner/repo] [--authors a,b] [--after id] [--before id]
                                         Print currently-relayed comments once, one JSON per line
  claw long-poll <issue> [--repo owner/repo] [--authors a,b] [--after id] [--interval 10] [--timeout secs]
                                         Block until a comment after --after arrives, then print and exit
                                         (with --timeout, gives up and exits 0 after that many seconds)
  claw upload <path> [--repo owner/repo] [--keep-filename | --filename name]
                                         Upload a file, print its public URL
  claw usage-report [--interval 60]     Poll Claude Code's usage and report it to claw
  claw request-grant <owner/repo> [--reason "..."]
                                         Ask for a grant on a repo with none yet; prints a code
  claw await-grant <secret> [--interval 10] [--timeout secs]
                                         Block until that request is approved, then save the grant
  claw setup [--local [--repo owner/repo]]
                                         Point git's github.com credential helper at gh.
                                         With --local, install a repo-local helper that calls
                                         \`claw token\` directly instead (no \`claw exec\` needed —
                                         useful when a harness refuses to run git through it)
  claw doctor                           Check config, grants, and git wiring

Repo resolution: --repo, then $CLAW_REPO, then the git origin remote.
Server resolution: $CLAW_BASE_URL, then the config file (\`claw set server <url>\`).

Proxy mode (gh and git go through the claw server, authenticated by the grant JWT):
  on inside Claude Code on the web / Claude Duet (CLAUDE_CODE_REMOTE=true), where the
  sandbox takes over github.com; force it with CLAW_PROXY=1 or CLAW_PROXY=0.

Config:
  CLAW_CONFIG_DIR          grants.json/config.json directory (default: \${XDG_CONFIG_HOME:-~/.config}/claw)
  CLAW_CACHE_DIR           token cache directory (default: \${XDG_CACHE_HOME:-~/.cache}/claw)
  CLAUDE_CREDENTIALS_PATH  Claude Code's credentials file, for \`usage-report\` (default: ~/.claude/.credentials.json)

Grants file ($CLAW_CONFIG_DIR/grants.json): {"owner/repo": "<claw JWT>"}
`;

const GITHUB_HELPER_KEY = "credential.https://github.com.helper";
const GH_HELPER_VALUE = "!gh auth git-credential";

function clawTokenHelperValue(repo: string): string {
  return `!f() { echo username=x-access-token; echo "password=$(claw token --repo ${repo})"; }; f`;
}

/** Matches `!gh auth git-credential`, and also `gh auth setup-git`'s own absolute-path form. */
function isGhCredentialHelper(value: string): boolean {
  const match = value.match(/^!(\S+) auth git-credential$/);
  if (!match) return false;
  const bin = match[1]!;
  return bin === "gh" || bin.endsWith("/gh");
}

function isClawTokenHelper(value: string): boolean {
  return value.includes("claw token");
}

/** Everything external the CLI touches, injectable for tests. */
export interface Runtime {
  env: Record<string, string | undefined>;
  now: () => Date;
  fetch: typeof fetch;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Run a command and capture its output (used for git/gh introspection). */
  runCommand: (
    cmd: string,
    args: string[],
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  /** Spawn a command with inherited stdio (used for `claw exec`'s child). */
  spawnInteractive: (
    cmd: string,
    args: string[],
    envOverrides: Record<string, string>,
  ) => Promise<{ code: number }>;
  /** Read a single line from stdin (used by `claw grant` when no token is given as an arg). */
  readLine: () => Promise<string>;
  /** Delay for the given milliseconds (used by `claw long-poll`'s poll loop). */
  sleep: (ms: number) => Promise<void>;
}

async function getGitRemoteUrl(rt: Runtime): Promise<string | null> {
  const result = await rt.runCommand("git", ["remote", "get-url", "origin"]);
  if (result.code !== 0) return null;
  return result.stdout.trim() || null;
}

/**
 * Only extracts `--repo` before a `--` separator — everything after it
 * (e.g. `exec`'s wrapped command) is passed through untouched, even if it
 * has its own unrelated `--repo` flag (regression: `claw exec --repo A --
 * gh pr list --repo B` used to silently strip gh's own `--repo B`).
 */
function extractRepoFlag(args: string[]): { repo?: string; rest: string[] } {
  const rest: string[] = [];
  let repo: string | undefined;
  const sepIndex = args.indexOf("--");
  const scanEnd = sepIndex === -1 ? args.length : sepIndex;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (i >= scanEnd) {
      rest.push(arg);
    } else if (arg === "--repo") {
      repo = args[++i];
    } else if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    } else {
      rest.push(arg);
    }
  }
  return repo !== undefined ? { repo, rest } : { rest };
}

function configPath(paths: Paths): string {
  return `${paths.configDir}/config.json`;
}

/** `$CLAW_BASE_URL`, falling back to whatever `claw set server` saved. */
async function resolveBaseUrlValue(rt: Runtime, paths: Paths): Promise<string | undefined> {
  const fromEnv = rt.env.CLAW_BASE_URL?.trim();
  if (fromEnv) return fromEnv;
  const config = await loadConfigOrEmpty(configPath(paths));
  return config.baseUrl;
}

/** The claw server's host, whose GitHub proxy also serves `https://<host>/owner/repo` remotes. */
function serverHosts(baseUrl: string): string[] {
  try {
    return [new URL(baseUrl).host];
  } catch {
    return [];
  }
}

interface Context {
  paths: Paths;
  grants: Record<string, string>;
  repo: string;
  baseUrl: string;
}

async function resolveContext(repoFlag: string | undefined, rt: Runtime): Promise<Context> {
  const paths = resolvePaths(rt.env);
  const baseUrl = await resolveBaseUrlValue(rt, paths);
  if (!baseUrl) {
    throw new Error(
      "no claw server configured — export CLAW_BASE_URL, or run `claw set server <url>`",
    );
  }
  const repo = await resolveRepo({
    ...(repoFlag !== undefined ? { explicit: repoFlag } : {}),
    env: rt.env,
    getGitRemoteUrl: () => getGitRemoteUrl(rt),
    remoteHosts: serverHosts(baseUrl),
  });
  const grants = await loadGrants(`${paths.configDir}/grants.json`);
  return { paths, grants, repo, baseUrl };
}

function formatPermissions(permissions: Record<string, string>): string {
  const entries = Object.entries(permissions).map(([name, level]) => `${name}:${level}`);
  return entries.length > 0 ? entries.join(", ") : "(none)";
}

async function cmdGrant(args: string[], rt: Runtime): Promise<number> {
  let token = args[0]?.trim();
  if (!token) {
    rt.stderr("Paste the claw JWT (from the claw web UI), then press Enter:\n");
    token = (await rt.readLine()).trim();
  }
  if (!token) {
    rt.stderr("claw: no token given — pass it as an argument or pipe it via stdin\n");
    return 1;
  }

  const decoded = decodeClawJwtPayload(token);
  const paths = resolvePaths(rt.env);
  const path = `${paths.configDir}/grants.json`;
  const { replaced } = await upsertGrant(path, decoded.repo, token);
  // A still-unexpired cached token would otherwise keep being served under
  // the old grant for up to an hour after this one replaces it.
  await clearCache(paths.cacheDir, decoded.repo);

  const expiryText = decoded.expiresAt ? decoded.expiresAt.toISOString() : "unknown";
  rt.stdout(
    `claw: ${replaced ? "updated" : "added"} the grant for ${decoded.repo}\n` +
      `  permissions: ${formatPermissions(decoded.permissions)}\n` +
      `  expires:     ${expiryText}\n` +
      (decoded.label ? `  label:       ${decoded.label}\n` : "") +
      `  saved to:    ${path}\n`,
  );
  return 0;
}

async function cmdSet(args: string[], rt: Runtime): Promise<number> {
  const [key, ...rest] = args;
  if (key !== "server") {
    rt.stderr("usage: claw set server <url>\n");
    return 1;
  }
  const paths = resolvePaths(rt.env);
  const path = configPath(paths);
  const raw = rest[0]?.trim();

  if (!raw) {
    const current = await loadConfigOrEmpty(path);
    if (current.baseUrl) {
      rt.stdout(current.baseUrl + "\n");
      return 0;
    }
    rt.stderr("claw: no server configured yet — usage: claw set server <url>\n");
    return 1;
  }

  let normalized: string;
  try {
    normalized = new URL(raw).toString().replace(/\/$/, "");
  } catch {
    rt.stderr(`claw: "${raw}" is not a valid URL\n`);
    return 1;
  }

  await setBaseUrl(path, normalized);
  rt.stdout(`claw: server set to ${normalized}\n  saved to: ${path}\n`);
  return 0;
}

interface ReadLikeArgs {
  issue?: number;
  repo?: string;
  authors?: string[];
  after?: number;
  before?: number;
  intervalSeconds?: number;
  timeoutSeconds?: number;
  error?: string;
}

/** Shared by `read` and `long-poll` — `isLongPoll` gates `--interval`/`--timeout`, meaningless for `read`, which never waits. */
function parseReadLikeArgs(args: string[], usage: string, isLongPoll: boolean): ReadLikeArgs {
  let repo: string | undefined;
  let authors: string[] | undefined;
  let after: number | undefined;
  let before: number | undefined;
  let intervalSeconds: number | undefined;
  let timeoutSeconds: number | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--repo") {
      repo = args[++i];
    } else if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    } else if (arg === "--authors") {
      authors = (args[++i] ?? "").split(",").map((a) => a.trim()).filter(Boolean);
    } else if (arg.startsWith("--authors=")) {
      authors = arg.slice("--authors=".length).split(",").map((a) => a.trim()).filter(Boolean);
    } else if (arg === "--after") {
      after = Number(args[++i]);
    } else if (arg.startsWith("--after=")) {
      after = Number(arg.slice("--after=".length));
    } else if (arg === "--before") {
      before = Number(args[++i]);
    } else if (arg.startsWith("--before=")) {
      before = Number(arg.slice("--before=".length));
    } else if (isLongPoll && arg === "--interval") {
      intervalSeconds = Number(args[++i]);
    } else if (isLongPoll && arg.startsWith("--interval=")) {
      intervalSeconds = Number(arg.slice("--interval=".length));
    } else if (isLongPoll && arg === "--timeout") {
      timeoutSeconds = Number(args[++i]);
    } else if (isLongPoll && arg.startsWith("--timeout=")) {
      timeoutSeconds = Number(arg.slice("--timeout=".length));
    } else {
      positional.push(arg);
    }
  }

  const issueRaw = positional[0];
  const issue = issueRaw !== undefined ? Number(issueRaw) : NaN;
  if (issueRaw === undefined || !Number.isInteger(issue) || issue <= 0) {
    return { error: usage };
  }
  if (after !== undefined && (!Number.isInteger(after) || after <= 0)) {
    return { error: "claw: --after must be a positive comment id" };
  }
  if (before !== undefined && (!Number.isInteger(before) || before <= 0)) {
    return { error: "claw: --before must be a positive comment id" };
  }
  if (
    intervalSeconds !== undefined && (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0)
  ) {
    return { error: `claw: --interval must be a positive number of seconds` };
  }
  if (
    timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)
  ) {
    return { error: `claw: --timeout must be a positive number of seconds` };
  }

  return {
    issue,
    ...(repo !== undefined ? { repo } : {}),
    ...(authors !== undefined ? { authors } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
  };
}

async function cmdRead(args: string[], rt: Runtime): Promise<number> {
  const parsed = parseReadLikeArgs(args, READ_USAGE, false);
  if (parsed.error || parsed.issue === undefined) {
    rt.stderr((parsed.error ?? READ_USAGE) + "\n");
    return 1;
  }

  const context = await resolveContext(parsed.repo, rt);
  const jwt = findGrant(context.grants, context.repo);
  const client = createCommentsClient({ baseUrl: context.baseUrl, fetch: rt.fetch });

  try {
    const comments = await client.fetchComments({
      jwt,
      issue: parsed.issue,
      ...(parsed.authors ? { authors: parsed.authors } : {}),
    });
    const matched = filterComments(comments, {
      ...(parsed.after !== undefined ? { after: parsed.after } : {}),
      ...(parsed.before !== undefined ? { before: parsed.before } : {}),
    });
    for (const comment of matched) {
      rt.stdout(JSON.stringify(comment) + "\n");
    }
    return 0;
  } catch (error) {
    rt.stderr(`claw read: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function cmdLongPoll(args: string[], rt: Runtime): Promise<number> {
  const parsed = parseReadLikeArgs(args, LONG_POLL_USAGE, true);
  if (parsed.error || parsed.issue === undefined) {
    rt.stderr((parsed.error ?? LONG_POLL_USAGE) + "\n");
    return 1;
  }

  const context = await resolveContext(parsed.repo, rt);
  const jwt = findGrant(context.grants, context.repo);
  const intervalMs = (parsed.intervalSeconds ?? 10) * 1000;

  try {
    const comments = await runLongPoll({
      baseUrl: context.baseUrl,
      jwt,
      issue: parsed.issue,
      ...(parsed.authors ? { authors: parsed.authors } : {}),
      ...(parsed.after !== undefined ? { after: parsed.after } : {}),
      ...(parsed.before !== undefined ? { before: parsed.before } : {}),
      ...(parsed.timeoutSeconds !== undefined ? { timeoutMs: parsed.timeoutSeconds * 1000 } : {}),
      intervalMs,
      fetch: rt.fetch,
      stderr: rt.stderr,
      sleep: rt.sleep,
      now: () => rt.now().getTime(),
    });

    const commandArgs: LongPollCommandArgs = {
      issue: parsed.issue,
      ...(parsed.repo !== undefined ? { repo: parsed.repo } : {}),
      ...(parsed.authors !== undefined ? { authors: parsed.authors } : {}),
      ...(parsed.before !== undefined ? { before: parsed.before } : {}),
      ...(parsed.intervalSeconds !== undefined ? { intervalSeconds: parsed.intervalSeconds } : {}),
      ...(parsed.timeoutSeconds !== undefined ? { timeoutSeconds: parsed.timeoutSeconds } : {}),
    };

    if (comments.length > 0) {
      const lastId = comments.reduce((max, c) => Math.max(max, c.commentId), 0);
      rt.stdout(
        ">>> NEW COMMENTS. Before you act on them, start long-poll again in the background. " +
          "The command is at the end.\n",
      );
      for (const comment of comments) {
        rt.stdout(JSON.stringify(comment) + "\n");
      }
      rt.stdout(
        `>>> Start this now, in the background, before anything else: ${
          formatLongPollCommand(commandArgs, lastId)
        }\n`,
      );
    } else if (parsed.timeoutSeconds !== undefined) {
      // parsed.after is the only sensible "next --after" here: nothing new arrived, so
      // the caller should keep waiting from exactly where this run started.
      const command = formatLongPollCommand(commandArgs, parsed.after ?? 0);
      rt.stdout(
        `>>> No new comments after ${parsed.timeoutSeconds} seconds. ` +
          `Start this now, in the background: ${command}\n`,
      );
    }
    return 0;
  } catch {
    return 1;
  }
}

/** `claw monitor` is removed — long-poll's one foreground call replaces the Monitor-tool wrapper it needed. */
function cmdMonitor(rt: Runtime): number {
  rt.stderr(
    "claw monitor: removed. Use `claw read <issue>` to fetch once (note the last commentId), " +
      "then `claw long-poll <issue> --after <id>` to block until the next comment and exit.\n",
  );
  return 1;
}

interface UsageReportArgs {
  intervalSeconds?: number;
  error?: string;
}

function parseUsageReportArgs(args: string[]): UsageReportArgs {
  let intervalSeconds: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--interval") {
      intervalSeconds = Number(args[++i]);
    } else if (arg.startsWith("--interval=")) {
      intervalSeconds = Number(arg.slice("--interval=".length));
    } else {
      return { error: USAGE_REPORT_USAGE };
    }
  }
  if (
    intervalSeconds !== undefined && (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0)
  ) {
    return { error: "claw: --interval must be a positive number of seconds" };
  }
  return intervalSeconds !== undefined ? { intervalSeconds } : {};
}

async function cmdUsageReport(args: string[], rt: Runtime): Promise<number> {
  const parsed = parseUsageReportArgs(args);
  if (parsed.error) {
    rt.stderr(parsed.error + "\n");
    return 1;
  }
  const intervalMs = (parsed.intervalSeconds ?? 60) * 1000;

  const paths = resolvePaths(rt.env);
  const baseUrl = await resolveBaseUrlValue(rt, paths);
  if (!baseUrl) {
    rt.stderr(
      "claw: no claw server configured — export CLAW_BASE_URL, or run `claw set server <url>`\n",
    );
    return 1;
  }
  const home = rt.env.HOME;
  if (!home && !rt.env.CLAUDE_CREDENTIALS_PATH) {
    rt.stderr(
      "claw: HOME is not set — cannot locate ~/.claude/.credentials.json (or set CLAUDE_CREDENTIALS_PATH)\n",
    );
    return 1;
  }
  const credentialsPath = rt.env.CLAUDE_CREDENTIALS_PATH?.trim() ||
    defaultClaudeCredentialsPath(home!);

  rt.stderr(
    `claw usage-report: polling every ${intervalMs / 1000}s (Ctrl-C to stop)...\n`,
  );

  await runUsageReportLoop({
    intervalMs,
    configDir: paths.configDir,
    credentialsPath,
    baseUrl,
    fetch: rt.fetch,
    stderr: rt.stderr,
    sleep: rt.sleep,
  });
  return 0;
}

interface RequestGrantArgs {
  repo?: string;
  reason?: string;
  error?: string;
}

function parseRequestGrantArgs(args: string[]): RequestGrantArgs {
  let reason: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--reason") {
      reason = args[++i];
    } else if (arg.startsWith("--reason=")) {
      reason = arg.slice("--reason=".length);
    } else {
      positional.push(arg);
    }
  }
  const repo = positional[0];
  if (!repo) return { error: REQUEST_GRANT_USAGE };
  return { repo, ...(reason !== undefined && reason.trim() ? { reason: reason.trim() } : {}) };
}

/**
 * `claw request-grant`/`claw await-grant` self-serve a grant for a repo with
 * none yet — see `src/grant_requests.ts` for the PKCE-shaped split: this
 * command prints a short `code` meant to be posted publicly (e.g. in a
 * GitHub comment) and a `secret` that must never be shown or posted, only
 * handed straight to `claw await-grant` as its next command.
 */
async function cmdRequestGrant(args: string[], rt: Runtime): Promise<number> {
  const parsed = parseRequestGrantArgs(args);
  if (parsed.error || !parsed.repo) {
    rt.stderr((parsed.error ?? REQUEST_GRANT_USAGE) + "\n");
    return 1;
  }
  const paths = resolvePaths(rt.env);
  const baseUrl = await resolveBaseUrlValue(rt, paths);
  if (!baseUrl) {
    rt.stderr(
      "claw: no claw server configured — export CLAW_BASE_URL, or run `claw set server <url>`\n",
    );
    return 1;
  }

  const client = createGrantRequestClient({ baseUrl, fetch: rt.fetch });
  try {
    const result = await client.create(parsed.repo, parsed.reason);
    rt.stdout(
      `claw request-grant: requested coding-agent access to ${parsed.repo} ` +
        `(code expires in ${result.expiresInSeconds}s)\n`,
    );
    rt.stdout(
      `>>> Tell the human this code now — it is safe to post publicly: ${result.code}\n`,
    );
    rt.stdout(
      `>>> Then, before anything else, start this in the background: claw await-grant ${result.secret}\n`,
    );
    return 0;
  } catch (error) {
    rt.stderr(`claw request-grant: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

interface AwaitGrantArgs {
  secret?: string;
  intervalSeconds?: number;
  timeoutSeconds?: number;
  error?: string;
}

function parseAwaitGrantArgs(args: string[]): AwaitGrantArgs {
  let intervalSeconds: number | undefined;
  let timeoutSeconds: number | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--interval") {
      intervalSeconds = Number(args[++i]);
    } else if (arg.startsWith("--interval=")) {
      intervalSeconds = Number(arg.slice("--interval=".length));
    } else if (arg === "--timeout") {
      timeoutSeconds = Number(args[++i]);
    } else if (arg.startsWith("--timeout=")) {
      timeoutSeconds = Number(arg.slice("--timeout=".length));
    } else {
      positional.push(arg);
    }
  }
  const secret = positional[0];
  if (!secret) return { error: AWAIT_GRANT_USAGE };
  if (
    intervalSeconds !== undefined && (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0)
  ) {
    return { error: "claw: --interval must be a positive number of seconds" };
  }
  if (timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)) {
    return { error: "claw: --timeout must be a positive number of seconds" };
  }
  return {
    secret,
    ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
  };
}

function formatAwaitGrantCommand(
  secret: string,
  args: Pick<AwaitGrantArgs, "intervalSeconds" | "timeoutSeconds">,
): string {
  const parts = ["claw", "await-grant", secret];
  if (args.intervalSeconds !== undefined) parts.push("--interval", String(args.intervalSeconds));
  if (args.timeoutSeconds !== undefined) parts.push("--timeout", String(args.timeoutSeconds));
  return parts.join(" ");
}

async function cmdAwaitGrant(args: string[], rt: Runtime): Promise<number> {
  const parsed = parseAwaitGrantArgs(args);
  if (parsed.error || !parsed.secret) {
    rt.stderr((parsed.error ?? AWAIT_GRANT_USAGE) + "\n");
    return 1;
  }
  const paths = resolvePaths(rt.env);
  const baseUrl = await resolveBaseUrlValue(rt, paths);
  if (!baseUrl) {
    rt.stderr(
      "claw: no claw server configured — export CLAW_BASE_URL, or run `claw set server <url>`\n",
    );
    return 1;
  }
  const intervalMs = (parsed.intervalSeconds ?? 10) * 1000;

  try {
    const result = await runAwaitGrant({
      baseUrl,
      secret: parsed.secret,
      intervalMs,
      ...(parsed.timeoutSeconds !== undefined ? { timeoutMs: parsed.timeoutSeconds * 1000 } : {}),
      fetch: rt.fetch,
      stderr: rt.stderr,
      sleep: rt.sleep,
      now: () => rt.now().getTime(),
    });

    if (result.status === "timed_out") {
      const command = formatAwaitGrantCommand(parsed.secret, parsed);
      rt.stdout(
        `>>> Not approved after ${parsed.timeoutSeconds} seconds. ` +
          `Start this now, in the background: ${command}\n`,
      );
      return 0;
    }

    const decoded = decodeClawJwtPayload(result.token);
    const path = `${paths.configDir}/grants.json`;
    const { replaced } = await upsertGrant(path, decoded.repo, result.token);
    await clearCache(paths.cacheDir, decoded.repo);
    rt.stdout(
      `claw: ${replaced ? "updated" : "added"} the grant for ${decoded.repo}\n` +
        `  permissions: ${formatPermissions(decoded.permissions)}\n` +
        `  expires:     ${result.expiresAt}\n` +
        `  saved to:    ${path}\n`,
    );
    return 0;
  } catch {
    return 1;
  }
}

interface UploadArgs {
  path?: string;
  repo?: string;
  keepFilename?: boolean;
  filename?: string;
  error?: string;
}

function parseUploadArgs(args: string[]): UploadArgs {
  let repo: string | undefined;
  let keepFilename = false;
  let filename: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--repo") {
      repo = args[++i];
    } else if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    } else if (arg === "--keep-filename") {
      keepFilename = true;
    } else if (arg === "--filename") {
      filename = args[++i];
    } else if (arg.startsWith("--filename=")) {
      filename = arg.slice("--filename=".length);
    } else {
      positional.push(arg);
    }
  }

  const path = positional[0];
  if (!path) return { error: UPLOAD_USAGE };
  if (keepFilename && filename !== undefined) {
    return { error: "claw: --keep-filename and --filename are mutually exclusive" };
  }

  return {
    path,
    ...(repo !== undefined ? { repo } : {}),
    ...(keepFilename ? { keepFilename } : {}),
    ...(filename !== undefined ? { filename } : {}),
  };
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
  ".tiff",
  ".avif",
]);

/**
 * The filename to upload as: `--filename` wins outright, `--keep-filename`
 * uses the local basename, and by default a generic `file.ext`/`image.ext` is
 * used — the object key already has the content's CID as a path segment
 * (`ipfs/<cid>/<filename>`), so the filename itself doesn't need to be
 * unique; it only needs a sensible extension for the browser/gateway to
 * render it correctly.
 */
export function resolveUploadFilename(
  args: Pick<UploadArgs, "filename" | "keepFilename">,
  path: string,
): string {
  if (args.filename) return args.filename;
  const base = basename(path);
  if (args.keepFilename) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot === -1 ? "" : base.slice(dot);
  const stem = IMAGE_EXTENSIONS.has(ext.toLowerCase()) ? "image" : "file";
  return `${stem}${ext}`;
}

async function cmdUpload(args: string[], rt: Runtime): Promise<number> {
  const parsed = parseUploadArgs(args);
  if (parsed.error || !parsed.path) {
    rt.stderr((parsed.error ?? UPLOAD_USAGE) + "\n");
    return 1;
  }

  let data: Uint8Array;
  try {
    data = await readLocalFile(parsed.path);
  } catch (error) {
    rt.stderr(`claw: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  const context = await resolveContext(parsed.repo, rt);
  const jwt = findGrant(context.grants, context.repo);
  const filename = resolveUploadFilename(parsed, parsed.path);
  const client = createUploadClient({ baseUrl: context.baseUrl, fetch: rt.fetch });

  try {
    const result = await client.upload({ jwt, data, filename });
    rt.stdout(result.url + "\n");
    return 0;
  } catch (error) {
    rt.stderr(`claw: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function cmdToken(args: string[], rt: Runtime): Promise<number> {
  const { repo: repoFlag } = extractRepoFlag(args);
  const context = await resolveContext(repoFlag, rt);
  if (resolveProxyMode(rt.env).enabled) {
    // The proxy authenticates with the grant itself and mints on its side.
    rt.stdout(findGrant(context.grants, context.repo) + "\n");
    return 0;
  }
  const { token } = await getToken({
    repo: context.repo,
    grants: context.grants,
    cacheDir: context.paths.cacheDir,
    baseUrl: context.baseUrl,
    fetch: rt.fetch,
    now: rt.now(),
  });
  rt.stdout(token + "\n");
  return 0;
}

async function cmdExec(args: string[], rt: Runtime): Promise<number> {
  const { repo: repoFlag, rest } = extractRepoFlag(args);
  const sepIndex = rest.indexOf("--");
  if (sepIndex === -1 || sepIndex === rest.length - 1) {
    rt.stderr("usage: claw exec [--repo owner/repo] -- <command> [args...]\n");
    return 1;
  }
  const command = rest.slice(sepIndex + 1);
  const context = await resolveContext(repoFlag, rt);
  const [bin, ...binArgs] = command;
  if (resolveProxyMode(rt.env).enabled) {
    const env = proxyExecEnv({
      baseUrl: context.baseUrl,
      repo: context.repo,
      jwt: findGrant(context.grants, context.repo),
      env: rt.env,
    });
    const result = await rt.spawnInteractive(bin!, binArgs, env);
    return result.code;
  }
  const { token } = await getToken({
    repo: context.repo,
    grants: context.grants,
    cacheDir: context.paths.cacheDir,
    baseUrl: context.baseUrl,
    fetch: rt.fetch,
    now: rt.now(),
  });
  const result = await rt.spawnInteractive(bin!, binArgs, {
    GH_TOKEN: token,
    CLAW_REPO: context.repo,
  });
  return result.code;
}

async function cmdSetup(args: string[], rt: Runtime): Promise<number> {
  const { repo: repoFlag, rest } = extractRepoFlag(args);
  const local = rest.includes("--local");

  if (resolveProxyMode(rt.env).enabled) {
    return await setupProxy(local, repoFlag, rt);
  }

  if (local) {
    const repo = await resolveRepo({
      ...(repoFlag !== undefined ? { explicit: repoFlag } : {}),
      env: rt.env,
      getGitRemoteUrl: () => getGitRemoteUrl(rt),
    });
    const value = clawTokenHelperValue(repo);
    // Clear first: --add alone would pile up a duplicate entry on every re-run.
    const clear = await rt.runCommand("git", [
      "config",
      "--local",
      "--replace-all",
      GITHUB_HELPER_KEY,
      "",
    ]);
    if (clear.code !== 0) {
      rt.stderr(`claw: failed to reset the existing git credential helper: ${clear.stderr}\n`);
      return clear.code;
    }
    const add = await rt.runCommand("git", [
      "config",
      "--local",
      "--add",
      GITHUB_HELPER_KEY,
      value,
    ]);
    if (add.code !== 0) {
      rt.stderr(`claw: failed to install the local git credential helper: ${add.stderr}\n`);
      return add.code;
    }
    rt.stdout(
      `claw: this repo's github.com credential helper now runs \`claw token --repo ${repo}\`\n` +
        "directly — plain `git push`/`git fetch` work here without `claw exec`.\n",
    );
    return 0;
  }

  // Clear first: --add alone would pile up a duplicate entry on every re-run.
  const clear = await rt.runCommand("git", [
    "config",
    "--global",
    "--replace-all",
    GITHUB_HELPER_KEY,
    "",
  ]);
  if (clear.code !== 0) {
    rt.stderr(`claw: failed to reset the existing git credential helper: ${clear.stderr}\n`);
    return clear.code;
  }
  const add = await rt.runCommand("git", [
    "config",
    "--global",
    "--add",
    GITHUB_HELPER_KEY,
    GH_HELPER_VALUE,
  ]);
  if (add.code !== 0) {
    rt.stderr(`claw: failed to install the gh git credential helper: ${add.stderr}\n`);
    return add.code;
  }
  rt.stdout(
    `claw: git's github.com credential helper is now \`${GH_HELPER_VALUE}\`, which reads\n` +
      "GH_TOKEN — run git through `claw exec -- git ...` so it's set.\n",
  );
  return 0;
}

/** Run `git config` calls in order, stopping at (and reporting) the first failure. */
async function gitConfigAll(rt: Runtime, calls: string[][]): Promise<number> {
  for (const args of calls) {
    const result = await rt.runCommand("git", ["config", ...args]);
    if (result.code !== 0) {
      rt.stderr(`claw: \`git config ${args.join(" ")}\` failed: ${result.stderr}\n`);
      return result.code;
    }
  }
  return 0;
}

/**
 * `claw setup` in proxy mode. Globally there is nothing to wire: `claw exec`
 * hands git its config through the environment. With `--local`, this repo's
 * github.com remote is rewritten to the proxy and the proxy's credential
 * helper asks `claw token` for the grant, so plain `git push` works here.
 */
async function setupProxy(local: boolean, repoFlag: string | undefined, rt: Runtime) {
  if (!local) {
    rt.stdout(
      "claw: proxy mode — nothing to set up globally. `claw exec -- git ...` and\n" +
        "`claw exec -- gh ...` point git and gh at the claw server for that one command.\n" +
        "For plain `git push` in one repo, run `claw setup --local` there.\n",
    );
    return 0;
  }
  const paths = resolvePaths(rt.env);
  const baseUrl = await resolveBaseUrlValue(rt, paths);
  if (!baseUrl) {
    throw new Error(
      "no claw server configured — export CLAW_BASE_URL, or run `claw set server <url>`",
    );
  }
  const host = proxyHost(baseUrl);
  const repo = await resolveRepo({
    ...(repoFlag !== undefined ? { explicit: repoFlag } : {}),
    env: rt.env,
    getGitRemoteUrl: () => getGitRemoteUrl(rt),
    remoteHosts: [host],
  });
  const [firstUrl, ...otherUrls] = githubRemoteUrls(repo);
  // --replace-all first, so re-running doesn't pile up duplicates.
  const code = await gitConfigAll(rt, [
    ["--local", "--replace-all", insteadOfKey(host, repo), firstUrl!],
    ...otherUrls.map((url) => ["--local", "--add", insteadOfKey(host, repo), url]),
    ["--local", "--replace-all", credentialHelperKey(host), ""],
    ["--local", "--add", credentialHelperKey(host), clawTokenProxyHelper(repo)],
  ]);
  if (code !== 0) return code;
  rt.stdout(
    `claw: proxy mode — this repo's github.com/${repo} remotes now go through ${host},\n` +
      `and git asks \`claw token --repo ${repo}\` for the grant. Plain \`git push\`/\`git fetch\`\n` +
      "work here without `claw exec`; gh still needs `claw exec -- gh ...`.\n",
  );
  return 0;
}

async function cmdDoctor(_args: string[], rt: Runtime): Promise<number> {
  let ok = true;
  const lines: string[] = [];

  let paths: Paths | undefined;
  try {
    paths = resolvePaths(rt.env);
    lines.push(`ok    config dir: ${paths.configDir}`);
    lines.push(`ok    cache dir:  ${paths.cacheDir}`);
  } catch (error) {
    ok = false;
    lines.push(`FAIL  paths: ${error instanceof Error ? error.message : String(error)}`);
  }

  const baseUrl = paths ? await resolveBaseUrlValue(rt, paths) : undefined;
  if (baseUrl) {
    lines.push(`ok    server: ${baseUrl}`);
  } else {
    ok = false;
    lines.push(
      "FAIL  no claw server configured — export CLAW_BASE_URL or run `claw set server <url>`",
    );
  }

  if (paths) {
    try {
      const grants = await loadGrants(`${paths.configDir}/grants.json`);
      lines.push(`ok    grants file: ${Object.keys(grants).length} repo(s) configured`);
    } catch (error) {
      ok = false;
      lines.push(`FAIL  grants: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const proxyMode = resolveProxyMode(rt.env);
  if (proxyMode.enabled) {
    lines.push(`ok    mode: proxy — gh and git go through the claw server (${proxyMode.reason})`);
    if (baseUrl) {
      try {
        lines.push(`ok    proxy host: ${proxyHost(baseUrl)}`);
      } catch (error) {
        ok = false;
        lines.push(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // `claw exec` passes git its config via GIT_CONFIG_COUNT, new in git 2.31.
    const git = await rt.runCommand("git", ["--version"]);
    const version = /(\d+)\.(\d+)/.exec(git.stdout);
    if (git.code !== 0 || !version) {
      ok = false;
      lines.push("FAIL  git not found on PATH");
    } else if (Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 31)) {
      ok = false;
      lines.push(`FAIL  ${git.stdout.trim()} is too old for proxy mode (needs git 2.31+)`);
    } else {
      lines.push(`ok    ${git.stdout.trim()}`);
    }
  } else {
    lines.push(`ok    mode: token — gh and git talk to github.com with GH_TOKEN`);
    const globalHelper = await rt.runCommand("git", [
      "config",
      "--global",
      "--get-all",
      GITHUB_HELPER_KEY,
    ]);
    const localHelper = await rt.runCommand("git", [
      "config",
      "--local",
      "--get-all",
      GITHUB_HELPER_KEY,
    ]);
    const helperEntries = [
      ...localHelper.stdout.split("\n").map((v) => v.trim()).filter(Boolean).map((value) => (
        { scope: "local" as const, value }
      )),
      ...globalHelper.stdout.split("\n").map((v) => v.trim()).filter(Boolean).map((value) => (
        { scope: "global" as const, value }
      )),
    ];
    const matched = helperEntries.find(
      (e) => isGhCredentialHelper(e.value) || isClawTokenHelper(e.value),
    );
    if (matched) {
      lines.push(`ok    git credential helper (${matched.scope}): ${matched.value}`);
    } else if (helperEntries.length > 0) {
      ok = false;
      lines.push(
        `FAIL  git credential helper is ${
          JSON.stringify(helperEntries.map((e) => e.value))
        }, expected a gh or \`claw token\`-based helper — run \`claw setup\` (or \`claw setup --local\`)`,
      );
    } else {
      ok = false;
      lines.push(
        "FAIL  git credential helper not configured — run `claw setup` " +
          "(or `claw setup --local` in a worktree-isolated session)",
      );
    }
  }

  const gh = await rt.runCommand("gh", ["--version"]);
  if (gh.code === 0) {
    lines.push("ok    gh is on PATH");
  } else {
    ok = false;
    lines.push("FAIL  gh not found on PATH");
  }

  rt.stdout(lines.join("\n") + "\n");
  return ok ? 0 : 1;
}

/** Parse argv and run the matching command, returning the process exit code. */
export async function runCli(argv: string[], rt: Runtime): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "grant":
        return await cmdGrant(rest, rt);
      case "set":
        return await cmdSet(rest, rt);
      case "read":
        return await cmdRead(rest, rt);
      case "long-poll":
        return await cmdLongPoll(rest, rt);
      case "monitor":
        return cmdMonitor(rt);
      case "upload":
        return await cmdUpload(rest, rt);
      case "usage-report":
        return await cmdUsageReport(rest, rt);
      case "request-grant":
        return await cmdRequestGrant(rest, rt);
      case "await-grant":
        return await cmdAwaitGrant(rest, rt);
      case "token":
        return await cmdToken(rest, rt);
      case "exec":
        return await cmdExec(rest, rt);
      case "setup":
        return await cmdSetup(rest, rt);
      case "doctor":
        return await cmdDoctor(rest, rt);
      case undefined:
      case "help":
      case "--help":
      case "-h":
        rt.stdout(HELP_TEXT);
        return 0;
      default:
        rt.stderr(`claw: unknown command "${command}"\n\n${HELP_TEXT}`);
        return 1;
    }
  } catch (error) {
    rt.stderr(`claw: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
