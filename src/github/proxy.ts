/**
 * The GitHub proxy: lets an agent use `gh` and `git` *through claw* instead of
 * talking to github.com directly, authenticating with its claw JWT.
 *
 * Why: some sandboxes (Claude Code on the web, Claude Duet) run every
 * request to github.com / api.github.com through their own network proxy,
 * which swaps in *its* credentials and filters repositories by host name. A
 * `GH_TOKEN` minted by claw never reaches GitHub there. Pointing `gh` and
 * `git` at claw's own host side-steps that, since the sandbox proxy no longer
 * recognises the traffic as GitHub's.
 *
 * Shape: claw poses as a GitHub Enterprise Server, because that's the one
 * non-github.com host `gh` knows how to talk to:
 *
 *  - REST:     `/api/v3/*`      -> `https://api.github.com/*`
 *  - GraphQL:  `/api/graphql`   -> `https://api.github.com/graphql`
 *  - Uploads:  `/api/uploads/*` -> `https://uploads.github.com/*`
 *  - Git:      `/:owner/:repo(.git)/{info/refs,git-upload-pack,git-receive-pack}`
 *              -> `https://github.com/:owner/:repo.git/...` (smart HTTP)
 *
 * The agent sends its claw JWT (as `Authorization: token …` from gh, or as
 * the HTTP Basic password from git). claw verifies it, swaps it for a
 * repo-scoped installation token (cached until close to expiry, so the agent
 * never sees it and never has to refresh it), and forwards the request.
 *
 * Scoping: the installation token itself is the security boundary — GitHub
 * only lets it act on the one repository, with the granted permissions. On
 * top of that, REST, upload and git paths are checked against the grant's
 * repository before anything is forwarded, so a mistaken
 * `gh api repos/other/repo` fails fast with a clear message instead of
 * quietly reading public data as the bot. GraphQL can't be checked that way
 * (one query can touch any node by id), so it is forwarded as-is and left to
 * the token's own scope.
 */
import { type ClawGrant, ClawJwtError } from "../jwt.ts";
import { formatPermissions } from "../permissions.ts";
import type { InstallationToken } from "./client.ts";

const DEFAULT_API_BASE = "https://api.github.com";
const DEFAULT_UPLOADS_BASE = "https://uploads.github.com";
const DEFAULT_GIT_BASE = "https://github.com";

/** Don't reuse a cached installation token with less than this much life left. */
const TOKEN_FRESHNESS_MARGIN_MS = 5 * 60 * 1000;

/** REST paths outside `/repos/:owner/:repo` that are safe to forward (GET only). */
const ALLOWED_GLOBAL_GET_PATHS = new Set([
  "/",
  "/meta",
  "/rate_limit",
  "/zen",
  "/octocat",
  "/versions",
  "/installation/repositories",
]);

/**
 * Request headers never forwarded upstream: hop-by-hop headers, the agent's
 * own credentials, and whatever the reverse proxies in front of claw added.
 */
const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "authorization",
  "cookie",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "accept-encoding",
  "content-length",
  "forwarded",
  "via",
  "x-real-ip",
  "true-client-ip",
  "cdn-loop",
]);

/**
 * Response headers never passed back. `content-encoding`/`content-length`
 * go because `fetch` has already decoded the body.
 */
const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
  "set-cookie",
  "strict-transport-security",
]);

/** Dependencies for {@link createGitHubProxy}. */
export interface GitHubProxyDeps {
  /** Check a claw JWT. Must throw a ClawJwtError on one that isn't valid (any more). */
  verifyGrant(jwt: string): Promise<ClawGrant>;
  /** Mint an installation token for the grant's repository and permissions. */
  mintToken(grant: ClawGrant): Promise<InstallationToken>;
  /** claw's own public base URL; used to rewrite `Link`/`Location` headers. */
  publicBaseUrl: string;
  /** Injectable fetch for upstream requests (defaults to the global). */
  fetch?: typeof fetch;
  apiBaseUrl?: string;
  uploadsBaseUrl?: string;
  gitBaseUrl?: string;
  /** Clock; used for the token cache. */
  now?: () => Date;
  /** Audit log sink (defaults to console.log). */
  log?: (line: string) => void;
}

/** The kind of upstream a request is bound for. */
export type ProxyTarget = "rest" | "graphql" | "uploads" | "git";

/** claw's GitHub proxy: one handler per {@link ProxyTarget}. */
export interface GitHubProxy {
  /**
   * Proxy one request.
   *
   * @param path for `rest` and `uploads`, the path after `/api/v3` or
   *   `/api/uploads` (always starting with `/`); for `git`, the path after
   *   the host (`/owner/repo.git/info/refs`); ignored for `graphql`.
   */
  handle(request: Request, target: ProxyTarget, path: string): Promise<Response>;
}

/** Pull the agent's credential (its claw JWT) out of an Authorization header. */
export function extractCredential(header: string | null): string | null {
  if (!header) return null;
  const value = header.trim();
  const tokenMatch = /^(?:Bearer|token)\s+(\S+)$/i.exec(value);
  if (tokenMatch) return tokenMatch[1]!;
  const basicMatch = /^Basic\s+(\S+)$/i.exec(value);
  if (basicMatch) {
    let decoded: string;
    try {
      decoded = atob(basicMatch[1]!);
    } catch {
      return null;
    }
    const colon = decoded.indexOf(":");
    // git sends the credential as the password; fall back to the username so
    // `https://<jwt>@host/...` style URLs also work.
    const password = colon === -1 ? "" : decoded.slice(colon + 1);
    const username = colon === -1 ? decoded : decoded.slice(0, colon);
    return password || username || null;
  }
  return null;
}

/** `owner/repo`, lowercased, for case-insensitive comparison. */
function repoKey(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

/**
 * Parse a git smart-HTTP path into its repository and the git endpoint.
 * Returns null for anything that isn't one of the three smart-HTTP endpoints.
 */
export function parseGitPath(
  path: string,
): { owner: string; repo: string; endpoint: string } | null {
  const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/
    .exec(path);
  if (!match) return null;
  return { owner: match[1]!, repo: match[2]!, endpoint: match[3]! };
}

export function createGitHubProxy(deps: GitHubProxyDeps): GitHubProxy {
  const fetchFn = deps.fetch ?? fetch;
  const apiBase = (deps.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/$/, "");
  const uploadsBase = (deps.uploadsBaseUrl ?? DEFAULT_UPLOADS_BASE).replace(/\/$/, "");
  const gitBase = (deps.gitBaseUrl ?? DEFAULT_GIT_BASE).replace(/\/$/, "");
  const publicBase = deps.publicBaseUrl.replace(/\/$/, "");
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(line));

  // Installation tokens, by grant jti. Bounded by the number of live grants.
  const tokenCache = new Map<string, InstallationToken>();
  // Repository ids, so `/repositories/:id/...` (which GitHub's own pagination
  // `Link` headers use) can be checked against the grant.
  const repoIdCache = new Map<string, number>();

  function isFresh(token: InstallationToken): boolean {
    const expires = Date.parse(token.expiresAt);
    return !Number.isNaN(expires) && expires - now().getTime() > TOKEN_FRESHNESS_MARGIN_MS;
  }

  async function tokenFor(grant: ClawGrant): Promise<string> {
    const cached = tokenCache.get(grant.jti);
    if (cached && isFresh(cached)) return cached.token;
    for (const [jti, entry] of tokenCache) {
      if (!isFresh(entry)) tokenCache.delete(jti);
    }
    const minted = await deps.mintToken(grant);
    tokenCache.set(grant.jti, minted);
    log(
      [
        "claw proxy token-exchange",
        `jti=${grant.jti}`,
        `repo=${grant.repo}`,
        `label=${JSON.stringify(grant.label)}`,
        `permissions=${formatPermissions(grant.permissions)}`,
        `jwt_expires=${grant.expiresAt.toISOString()}`,
        `installation_expires=${minted.expiresAt}`,
        `at=${now().toISOString()}`,
      ].join(" "),
    );
    return minted.token;
  }

  async function repoIdFor(grant: ClawGrant, token: string): Promise<number | null> {
    const key = grant.repo.toLowerCase();
    const cached = repoIdCache.get(key);
    if (cached !== undefined) return cached;
    const response = await fetchFn(`${apiBase}/repos/${grant.repo}`, {
      headers: {
        "Authorization": `token ${token}`,
        "Accept": "application/vnd.github+json",
        "User-Agent": "claw",
      },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const data = await response.json() as { id?: unknown };
    if (typeof data.id !== "number") return null;
    repoIdCache.set(key, data.id);
    return data.id;
  }

  /** Why a REST/uploads path is refused for this grant, or null if it's allowed. */
  async function refuseRestPath(
    method: string,
    path: string,
    grant: ClawGrant,
    token: string,
  ): Promise<string | null> {
    const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(path);
    if (repoMatch) {
      return repoKey(repoMatch[1]!, repoMatch[2]!) === grant.repo.toLowerCase()
        ? null
        : `this grant is for ${grant.repo}, not ${repoMatch[1]}/${repoMatch[2]}`;
    }
    const idMatch = /^\/repositories\/(\d+)(?:\/|$)/.exec(path);
    if (idMatch) {
      const id = await repoIdFor(grant, token);
      return id !== null && String(id) === idMatch[1]
        ? null
        : `this grant is for ${grant.repo}, not repository id ${idMatch[1]}`;
    }
    if ((method === "GET" || method === "HEAD") && ALLOWED_GLOBAL_GET_PATHS.has(path)) {
      return null;
    }
    return `${method} ${path} is outside the grant for ${grant.repo} ` +
      `(the proxy only forwards /repos/${grant.repo}/...)`;
  }

  function forwardHeaders(request: Request, authorization: string): Headers {
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      const lower = name.toLowerCase();
      if (DROPPED_REQUEST_HEADERS.has(lower)) continue;
      if (lower.startsWith("x-forwarded-") || lower.startsWith("cf-")) continue;
      headers.set(name, value);
    }
    headers.set("Authorization", authorization);
    return headers;
  }

  /** Point GitHub's own URLs in a header back at the proxy. */
  function rewriteUrls(value: string): string {
    return value
      .replaceAll(`${apiBase}/`, `${publicBase}/api/v3/`)
      .replaceAll(`${uploadsBase}/`, `${publicBase}/api/uploads/`);
  }

  async function forward(
    request: Request,
    upstreamUrl: string,
    authorization: string,
    options: { stream: boolean; rewrite: boolean },
  ): Promise<Response> {
    const method = request.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers: forwardHeaders(request, authorization),
      redirect: "manual",
    };
    if (hasBody) {
      if (options.stream && request.body) {
        init.body = request.body;
        init.duplex = "half";
      } else {
        // REST and uploads want a Content-Length, so buffer (bodies are small,
        // or — for release assets — have to be sent whole anyway).
        init.body = await request.arrayBuffer();
      }
    }

    const upstream = await fetchFn(upstreamUrl, init);

    const headers = new Headers();
    for (const [name, value] of upstream.headers) {
      const lower = name.toLowerCase();
      if (DROPPED_RESPONSE_HEADERS.has(lower)) continue;
      headers.append(
        name,
        options.rewrite && (lower === "link" || lower === "location") ? rewriteUrls(value) : value,
      );
    }

    let body: BodyInit | null = upstream.body;
    const contentType = upstream.headers.get("content-type") ?? "";
    if (options.rewrite && upstream.body && contentType.includes("json")) {
      // A release's `upload_url` points at uploads.github.com; gh follows it
      // as-is, so it has to come back pointing at the proxy (GHES-style).
      const text = await upstream.text();
      body = text.includes(`${uploadsBase}/`)
        ? text.replaceAll(`${uploadsBase}/`, `${publicBase}/api/uploads/`)
        : text;
    }
    return new Response(method === "HEAD" ? null : body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  function jsonError(status: number, message: string): Response {
    return Response.json({ message: `claw: ${message}` }, { status });
  }

  function gitError(status: number, message: string): Response {
    const headers = new Headers({ "content-type": "text/plain; charset=utf-8" });
    if (status === 401) headers.set("WWW-Authenticate", 'Basic realm="claw"');
    return new Response(`claw: ${message}\n`, { status, headers });
  }

  return {
    async handle(request, target, path) {
      const isGit = target === "git";
      const fail = isGit ? gitError : jsonError;
      const method = request.method.toUpperCase();

      const jwt = extractCredential(request.headers.get("authorization"));
      if (!jwt) {
        return fail(401, "missing credentials — send your claw JWT (see `claw exec`)");
      }
      let grant: ClawGrant;
      try {
        grant = await deps.verifyGrant(jwt);
      } catch (error) {
        const status = error instanceof ClawJwtError ? 401 : 500;
        return fail(status, error instanceof Error ? error.message : String(error));
      }

      let token: string;
      try {
        token = await tokenFor(grant);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`claw proxy token-exchange failed: jti=${grant.jti} ${message}`);
        // 500 not 502: Cloudflare masks origin 502/504 with its own error page.
        return fail(500, message);
      }

      let upstreamUrl: string;
      let authorization: string;
      const search = new URL(request.url).search;

      if (isGit) {
        const parsed = parseGitPath(path);
        if (!parsed) return fail(404, "not a git smart-HTTP endpoint");
        if (repoKey(parsed.owner, parsed.repo) !== grant.repo.toLowerCase()) {
          return fail(403, `this grant is for ${grant.repo}, not ${parsed.owner}/${parsed.repo}`);
        }
        upstreamUrl = `${gitBase}/${parsed.owner}/${parsed.repo}.git/${parsed.endpoint}${search}`;
        authorization = `Basic ${btoa(`x-access-token:${token}`)}`;
      } else {
        authorization = `token ${token}`;
        if (target === "graphql") {
          upstreamUrl = `${apiBase}/graphql`;
        } else {
          const refusal = await refuseRestPath(method, path, grant, token);
          if (refusal) return fail(403, refusal);
          const base = target === "uploads" ? uploadsBase : apiBase;
          upstreamUrl = `${base}${path === "/" ? "" : path}${search}`;
        }
      }

      const response = await forward(request, upstreamUrl, authorization, {
        stream: isGit,
        rewrite: !isGit,
      });

      // Audit log: anything that may write (GraphQL included, since mutations
      // ride on POST too). Fetches (git-upload-pack) are reads, so skipped.
      const mayWrite = method !== "GET" && method !== "HEAD" &&
        !path.endsWith("/git-upload-pack");
      if (mayWrite) {
        log(
          `claw proxy ${method} ${target} ${path} -> ${response.status} ` +
            `jti=${grant.jti} repo=${grant.repo} at=${now().toISOString()}`,
        );
      }
      return response;
    },
  };
}
