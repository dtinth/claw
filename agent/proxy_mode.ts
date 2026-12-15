/**
 * Proxy mode: run `gh` and `git` through the claw server's GitHub proxy
 * instead of talking to github.com with a minted `GH_TOKEN`.
 *
 * Needed where the sandbox owns github.com: Claude Code on the web and
 * Claude Duet route every github.com / api.github.com request through their
 * own network proxy, which replaces the credentials and filters repos by
 * host name, so a claw token never reaches GitHub. Pointing `gh` (as a
 * GitHub Enterprise host) and `git` (via `insteadOf`) at claw's own host
 * avoids that. The credential the proxy takes is the claw JWT itself — the
 * server swaps it for an installation token, so nothing here mints one.
 */

/** Whether proxy mode is on, and why (for `claw doctor`). */
export interface ProxyMode {
  enabled: boolean;
  reason: string;
}

const TRUTHY = new Set(["1", "true", "on", "yes"]);
const FALSY = new Set(["0", "false", "off", "no"]);

/**
 * `$CLAW_PROXY` (1/true/on or 0/false/off) wins; otherwise proxy mode is on
 * inside Claude Code on the web (`CLAUDE_CODE_REMOTE=true`, which Claude
 * Duet's sessions also set) and off everywhere else.
 */
export function resolveProxyMode(env: Record<string, string | undefined>): ProxyMode {
  const explicit = env.CLAW_PROXY?.trim().toLowerCase();
  if (explicit && TRUTHY.has(explicit)) return { enabled: true, reason: "CLAW_PROXY is set" };
  if (explicit && FALSY.has(explicit)) return { enabled: false, reason: "CLAW_PROXY is off" };
  if (env.CLAUDE_CODE_REMOTE?.trim().toLowerCase() === "true") {
    return { enabled: true, reason: "running in Claude Code on the web (CLAUDE_CODE_REMOTE)" };
  }
  return { enabled: false, reason: "default" };
}

/** Thrown when the server URL can't host the proxy. */
export class ProxyModeError extends Error {
  override name = "ProxyModeError";
}

/**
 * The proxy's host (what `gh` takes as `GH_HOST`) for a claw base URL. `gh`
 * talks to an Enterprise host at `https://<host>/api/v3`, so the server has
 * to sit at the root of its host, over https.
 */
export function proxyHost(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ProxyModeError(`"${baseUrl}" is not a valid claw server URL`);
  }
  if (url.protocol !== "https:") {
    throw new ProxyModeError(`proxy mode needs an https claw server (got ${baseUrl})`);
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new ProxyModeError(
      `proxy mode needs the claw server at the root of its host (got ${baseUrl})`,
    );
  }
  return url.host;
}

/** The git remote URLs for `repo` that get rewritten to the proxy. */
export function githubRemoteUrls(repo: string): string[] {
  return [
    `https://github.com/${repo}.git`,
    `https://github.com/${repo}`,
    `git@github.com:${repo}.git`,
    `git@github.com:${repo}`,
  ];
}

/** `url.<proxy>/<repo>.git.insteadOf` — the key git's URL rewriting reads. */
export function insteadOfKey(host: string, repo: string): string {
  return `url.https://${host}/${repo}.git.insteadOf`;
}

/** `credential.https://<proxy>.helper` — the proxy's own credential helper. */
export function credentialHelperKey(host: string): string {
  return `credential.https://${host}.helper`;
}

/**
 * A credential helper that answers git with the claw JWT in
 * `$GH_ENTERPRISE_TOKEN` (which `claw exec` sets for the child process).
 */
export const ENV_CREDENTIAL_HELPER =
  '!f() { test "$1" = get || return 0; echo username=x-claw-grant; echo "password=$GH_ENTERPRISE_TOKEN"; }; f';

/** A credential helper that asks `claw token` (the JWT, in proxy mode) for the repo. */
export function clawTokenProxyHelper(repo: string): string {
  return `!f() { test "$1" = get || return 0; echo username=x-claw-grant; echo "password=$(claw token --repo ${repo})"; }; f`;
}

/**
 * Environment for a `claw exec` child in proxy mode:
 *
 *  - `gh`: `GH_HOST` + `GH_ENTERPRISE_TOKEN` (gh reads that one, not
 *    `GH_TOKEN`, for a non-github.com host) and `GH_REPO`, since the git
 *    remotes still say github.com.
 *  - `git`: config passed through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/
 *    `GIT_CONFIG_VALUE_n` (git 2.31+), appended after whatever the
 *    environment already passes that way, so nothing on disk changes:
 *    `insteadOf` rules send this repo's github.com remotes to the proxy, and
 *    the proxy host's credential helper list is reset to one that answers
 *    with the JWT.
 */
export function proxyExecEnv(params: {
  baseUrl: string;
  repo: string;
  jwt: string;
  env: Record<string, string | undefined>;
}): Record<string, string> {
  const host = proxyHost(params.baseUrl);
  const entries: [string, string][] = [
    ...githubRemoteUrls(params.repo).map((url): [string, string] => [
      insteadOfKey(host, params.repo),
      url,
    ]),
    // An empty value resets the helper list, so no other helper (e.g. a
    // sandbox's own) answers for the proxy host first.
    [credentialHelperKey(host), ""],
    [credentialHelperKey(host), ENV_CREDENTIAL_HELPER],
  ];

  const existing = Number.parseInt(params.env.GIT_CONFIG_COUNT ?? "0", 10);
  const start = Number.isFinite(existing) && existing > 0 ? existing : 0;
  const result: Record<string, string> = {
    GH_HOST: host,
    GH_ENTERPRISE_TOKEN: params.jwt,
    GH_REPO: `${host}/${params.repo}`,
    CLAW_REPO: params.repo,
    GIT_CONFIG_COUNT: String(start + entries.length),
  };
  entries.forEach(([key, value], i) => {
    result[`GIT_CONFIG_KEY_${start + i}`] = key;
    result[`GIT_CONFIG_VALUE_${start + i}`] = value;
  });
  return result;
}
