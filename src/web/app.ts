/**
 * claw's HTTP surface, built on Hono. All that it keeps is the list of grants and
 * passes (`access.ts`).
 *
 * Two audiences:
 *  - **You, via the browser** — an encrypted (JWE) session cookie holds the
 *    GitHub user token (GitHub App user-to-server OAuth, PKCE). Mint claw JWTs;
 *    open prefilled comment-draft links and post them as yourself.
 *  - **Coding agents, via the API** — bearer claw JWT. Exchange it for a
 *    repo-scoped installation token; poll relayed comments.
 *
 * All dependencies are injected so the whole app is testable with
 * `app.request()` and fakes.
 */
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Config } from "../config.ts";
import { decodeSession, encodeSession, type Session } from "../session.ts";
import { GitHubApiError, type GitHubClient } from "../github/client.ts";
import { formatRepo, parseRepo, RepoParseError } from "../github/repo.ts";
import type { CommentQuery, GristClient } from "../grist/client.ts";
import { issuePage, parseQuickReplies, renderCommentsHtml } from "./comment_feed.ts";
import {
  ACTIVITY_AUTHOR,
  ACTIVITY_FETCH_LIMIT,
  ACTIVITY_MAX_ITEMS,
  groupLatestActivity,
  renderActivityHtml,
  sidebarHtml,
} from "./sidebar.ts";
import { InvalidFilenameError, type UploadService } from "../storage/upload.ts";
import type { EventForwarder } from "../event_forwarder.ts";
import { parseUsageReport, renderUsageHtml, usageSectionHtml } from "./usage.ts";
import { parseIssueCommentEvent, verifyWebhookSignature } from "../webhook.ts";
import { type ClawGrant, ClawJwtError, type CreateClawJwtParams } from "../jwt.ts";
import type { AccessList } from "../access.ts";
import { createGrantRequestStore, GrantRequestError } from "../grant_requests.ts";
import { type DraftInput, type DraftTarget, parseDraftParams } from "../draft.ts";
import {
  formatPermissions,
  isEmptyPermissions,
  parsePermissions,
  PERMISSION_CATALOG,
  type Permissions,
} from "../permissions.ts";
import { codeChallenge, generateCodeVerifier } from "../pkce.ts";
import { escapeHtml, jsonForScript, layout } from "./html.ts";
import { createGitHubProxy, type GitHubProxyDeps } from "../github/proxy.ts";
import { accessPageRoutes, accessProblem } from "./access_page.ts";
import { commentPassRoutes } from "./comment_passes.ts";

const SESSION_COOKIE = "claw_session";
const STATE_COOKIE = "claw_oauth_state";
const VERIFIER_COOKIE = "claw_oauth_verifier";
const SESSION_TTL_SECONDS = 3 * 24 * 60 * 60; // 3 days — you re-authenticate after.

/** Dependencies for the app. */
export interface AppDeps {
  config: Config;
  github: GitHubClient;
  /** The list of grants and passes. */
  access: AccessList;
  /** Optional Grist client enabling the webhook relay and comment polling. */
  grist?: GristClient;
  /** Optional upload service enabling `/api/upload`. */
  uploads?: UploadService;
  /** Optional forwarder that hands every GitHub event on to another service. */
  forwarder?: EventForwarder;
  /** Overrides for the GitHub proxy's upstreams (tests point these at a fake). */
  githubProxy?: Pick<
    GitHubProxyDeps,
    "fetch" | "apiBaseUrl" | "uploadsBaseUrl" | "gitBaseUrl" | "log" | "now"
  >;
}

type Variables = { session: Session };

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createApp(deps: AppDeps) {
  const { config, github, access, grist, uploads, forwarder } = deps;
  // The sidebar's own data is loaded async by its script, so this is just a
  // static skeleton — safe to build once and hand to every session-gated
  // layout() call, never to a logged-out one.
  const sidebarForSession = grist ? usageSectionHtml() + sidebarHtml() : undefined;
  const secure = config.baseUrl.startsWith("https://");
  const redirectUri = `${config.baseUrl}/auth/callback`;
  const grantRequests = createGrantRequestStore();

  const app = new Hono<{ Variables: Variables }>();

  // Safety net: log any uncaught handler error to stderr and return a plain
  // 500 (never 502/504, which Cloudflare masks with its own page).
  app.onError((err, c) => {
    console.error(`claw: unhandled error on ${c.req.method} ${new URL(c.req.url).pathname}`, err);
    return c.json({ error: "internal server error" }, 500);
  });

  // --- helpers ------------------------------------------------------------

  async function currentSession(c: Context<{ Variables: Variables }>) {
    const cookie = getCookie(c, SESSION_COOKIE);
    if (!cookie) return null;
    const session = await decodeSession(cookie, config.jwtSecret);
    if (!session || session.login !== config.allowedLogin) return null;
    return session;
  }

  // Guard for browser routes: resolve the session once, redirect to login if
  // absent, and expose it to handlers via c.get("session").
  const requireSession = async (
    c: Context<{ Variables: Variables }>,
    next: () => Promise<void>,
  ) => {
    const session = await currentSession(c);
    if (!session) return c.redirect("/auth/login");
    c.set("session", session);
    await next();
  };
  app.use("/mint", requireSession);
  app.use("/jwt", requireSession);
  app.use("/api/grant-requests/lookup/:code", requireSession);
  app.use("/api/grant-requests/lookup/:code/approve", requireSession);
  app.use("/draft", requireSession);
  app.use("/:owner/:repo/issues/:number", requireSession);
  app.use("/:owner/:repo/pull/:number", requireSession);

  async function setSessionCookie(c: Context<{ Variables: Variables }>, session: Session) {
    const cookie = await encodeSession(session, config.jwtSecret, SESSION_TTL_SECONDS);
    setCookie(c, SESSION_COOKIE, cookie, {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    });
  }

  // Refresh the GitHub user token if it is about to expire and we hold a
  // refresh token (GitHub App user tokens expire ~8h; OAuth App tokens usually
  // don't, in which case this is a no-op). Re-issues the session cookie.
  async function refreshIfNeeded(
    c: Context<{ Variables: Variables }>,
    session: Session,
  ): Promise<Session> {
    if (!session.refreshToken || !session.accessTokenExpiresAt) return session;
    const expiresMs = Date.parse(session.accessTokenExpiresAt);
    if (Number.isNaN(expiresMs) || expiresMs - Date.now() > 60_000) return session;
    try {
      const refreshed = await github.refreshUserToken(session.refreshToken);
      const next: Session = {
        login: session.login,
        accessToken: refreshed.accessToken,
        createdAt: session.createdAt,
      };
      if (refreshed.refreshToken) next.refreshToken = refreshed.refreshToken;
      if (refreshed.expiresInSeconds !== undefined) {
        next.accessTokenExpiresAt = new Date(Date.now() + refreshed.expiresInSeconds * 1000)
          .toISOString();
      }
      await setSessionCookie(c, next);
      return next;
    } catch (error) {
      console.error("claw: token refresh failed", error);
      return session; // fall through; a GitHub 401 will then prompt re-login
    }
  }

  /** The grant behind an agent's request, or the answer that refuses it. */
  async function grantOf(c: Context): Promise<ClawGrant | Response> {
    const jwt = bearer(c.req.header("authorization"));
    if (!jwt) return c.json({ error: "missing bearer token" }, 401);
    try {
      return await access.checkGrant(jwt);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`claw: refused a grant: ${message}`);
      // A 401 tells the agent to give up. With a 500 it tries again.
      return c.json({ error: message }, error instanceof ClawJwtError ? 401 : 500);
    }
  }

  /** Gets a GitHub token for a grant, and notes that in the list. */
  async function mintToken(grant: ClawGrant, handedOut: boolean) {
    try {
      const token = await github.mintRepoToken(grant.repo, grant.permissions);
      access.tokenMade(grant, handedOut ? token.expiresAt : undefined);
      return token;
    } catch (error) {
      access.tokenRefused(grant, error);
      throw error;
    }
  }

  // --- health -------------------------------------------------------------

  app.get("/healthz", (c) => c.text("ok"));

  // --- home / dashboard ---------------------------------------------------

  app.get("/", async (c) => {
    const session = await currentSession(c);
    if (!session) {
      return c.html(layout(
        "claw",
        `<p class="muted">Fine-grained GitHub access for your coding agents.</p>
         <p><a href="/auth/login"><button>Log in with GitHub</button></a></p>`,
      ));
    }
    return c.html(
      layout(
        "claw — dashboard",
        dashboard(session, accessProblem(access)),
        sidebarForSession,
      ),
    );
  });

  // --- the list of grants and passes --------------------------------------

  app.route(
    "/",
    accessPageRoutes({
      access,
      baseUrl: config.baseUrl,
      requireSession,
      sidebar: sidebarForSession,
    }),
  );

  // --- mint a claw JWT: its own page, so the home page stays minimal ------
  // (mobile: the sidebar is the point of the home page, so the main content
  // above it should be as short as possible.)

  app.get("/mint", (c) => {
    return c.html(
      layout(
        "claw — mint a JWT",
        mintPage(config.allowedLogin, config.baseUrl),
        sidebarForSession,
      ),
    );
  });

  // --- browser: dashboard's "recent bot activity" sidebar, loaded via JS --

  app.use("/api/sidebar-activity", requireSession);
  app.get("/api/sidebar-activity", async (c) => {
    if (!grist) return c.text("comment relay is not configured", 503);
    const rows = await grist.listActivity({
      authors: [ACTIVITY_AUTHOR, config.allowedLogin],
      limit: ACTIVITY_FETCH_LIMIT,
    });
    const items = groupLatestActivity(rows, {
      botAuthor: ACTIVITY_AUTHOR,
      humanAuthor: config.allowedLogin,
      maxItems: ACTIVITY_MAX_ITEMS,
    });
    return c.html(renderActivityHtml(items, new Date()));
  });

  // --- browser: sidebar's Claude usage meter, loaded via JS ---------------

  app.use("/api/sidebar-usage", requireSession);
  app.get("/api/sidebar-usage", async (c) => {
    if (!grist) return c.text("comment relay is not configured", 503);
    const usage = await grist.getUsage();
    return c.html(renderUsageHtml(usage, new Date()));
  });

  // --- agent API: claw usage-report submits a Claude usage snapshot -------

  app.post("/api/usage-report", async (c) => {
    const grant = await grantOf(c);
    if (grant instanceof Response) return grant;
    if (!grist) return c.json({ error: "comment relay is not configured" }, 503);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const parsed = parseUsageReport(body);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);

    try {
      await grist.upsertUsage({ ...parsed.value, updated: Math.floor(Date.now() / 1000) });
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // --- auth ---------------------------------------------------------------

  app.get("/auth/login", async (c) => {
    const state = randomToken();
    const verifier = generateCodeVerifier();
    const challenge = await codeChallenge(verifier);
    const cookieOpts = { httpOnly: true, secure, sameSite: "Lax", path: "/", maxAge: 600 } as const;
    setCookie(c, STATE_COOKIE, state, cookieOpts);
    setCookie(c, VERIFIER_COOKIE, verifier, cookieOpts);
    return c.redirect(
      github.buildAuthorizeUrl({
        state,
        redirectUri,
        codeChallenge: challenge,
        scopes: config.oauthScopes,
      }),
    );
  });

  app.get("/auth/callback", async (c) => {
    const url = new URL(c.req.url);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const expectedState = getCookie(c, STATE_COOKIE);
    const verifier = getCookie(c, VERIFIER_COOKIE);
    deleteCookie(c, STATE_COOKIE, { path: "/" });
    deleteCookie(c, VERIFIER_COOKIE, { path: "/" });

    if (!code || !state || !expectedState || state !== expectedState || !verifier) {
      return c.html(
        layout(
          "claw — login failed",
          errorBlock("Invalid or expired login attempt. Please try again."),
        ),
        400,
      );
    }

    let user: { login: string };
    let token;
    try {
      token = await github.exchangeCode({ code, redirectUri, codeVerifier: verifier });
      user = await github.getAuthenticatedUser(token.accessToken);
    } catch (error) {
      console.error("claw: OAuth callback failed", error);
      return c.html(
        layout(
          "claw — login failed",
          errorBlock(error instanceof Error ? error.message : String(error)),
        ),
        // Not 502/504 — Cloudflare would replace the body with its own page.
        200,
      );
    }

    if (user.login !== config.allowedLogin) {
      return c.html(
        layout(
          "claw — access denied",
          errorBlock(
            `Only @${config.allowedLogin} may use this instance (you are @${user.login}).`,
          ),
        ),
        403,
      );
    }

    const session: Session = {
      login: user.login,
      accessToken: token.accessToken,
      createdAt: new Date().toISOString(),
    };
    if (token.refreshToken) session.refreshToken = token.refreshToken;
    if (token.expiresInSeconds !== undefined) {
      session.accessTokenExpiresAt = new Date(Date.now() + token.expiresInSeconds * 1000)
        .toISOString();
    }

    await setSessionCookie(c, session);
    return c.redirect("/");
  });

  app.post("/auth/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.redirect("/");
  });

  // --- mint a claw JWT (browser, session-authenticated) -------------------

  app.post("/jwt", async (c) => {
    const form = await c.req.parseBody();
    const repo = String(form.repo ?? "").trim();
    const amount = Number(form.lifetime_amount ?? "0");
    const unit = String(form.lifetime_unit ?? "days");
    const label = String(form.label ?? "").trim();

    const rawPerms: Record<string, string> = {};
    for (const name of Object.keys(PERMISSION_CATALOG)) {
      const value = form[`perm_${name}`];
      if (typeof value === "string") rawPerms[name] = value;
    }

    try {
      // createClawJwt is the authoritative gate for repo and lifetime; here we
      // only decode the form shape (unit → seconds) and give a friendlier
      // message for the empty-permissions case.
      const permissions = parsePermissions(rawPerms);
      if (isEmptyPermissions(permissions)) {
        throw new Error(
          "select at least one permission (otherwise the token would have full app access)",
        );
      }
      const unitSeconds = unit === "minutes" ? 60 : unit === "hours" ? 3600 : 86400;
      const ttlSeconds = Math.round(amount * unitSeconds);
      const params: CreateClawJwtParams = { repo, permissions, ttlSeconds };
      if (label) params.label = label;
      const { jwt } = await access.makeGrant(params);
      return c.html(
        layout(
          "claw — token minted",
          mintedTokenPage(jwt, repo, permissions, ttlSeconds, config.baseUrl),
          sidebarForSession,
        ),
      );
    } catch (error) {
      return c.html(
        layout(
          "claw — mint failed",
          errorBlock(error instanceof Error ? error.message : String(error)) + backLink("/mint"),
          sidebarForSession,
        ),
        400,
      );
    }
  });

  // --- agent self-service: claw request-grant / claw await-grant ----------
  //
  // PKCE-shaped: `secret` is handed back once, straight to the agent that
  // asked for it, and is the only thing /poll accepts — it's what claims the
  // grant. `code` is short and meant to be read by a human and posted
  // publicly (e.g. in a GitHub comment); it only looks up which pending
  // request to show on /mint, and can't claim anything on its own.

  const GRANT_REQUEST_TTL_SECONDS = 14 * 24 * 60 * 60;

  app.post("/api/grant-requests", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const b = body as Record<string, unknown>;
    const repo = typeof b.repo === "string" ? b.repo : "";
    const reason = typeof b.reason === "string" && b.reason.trim() ? b.reason.trim() : undefined;
    try {
      const result = grantRequests.create(repo, reason);
      return c.json(result);
    } catch (error) {
      const message = error instanceof GrantRequestError
        ? error.message
        : error instanceof Error
        ? error.message
        : String(error);
      return c.json({ error: message }, 400);
    }
  });

  app.get("/api/grant-requests/poll", (c) => {
    const secret = bearer(c.req.header("authorization"));
    if (!secret) return c.json({ error: "missing bearer token" }, 401);
    const result = grantRequests.poll(secret);
    if (result.status === "not_found") {
      return c.json({ error: "no such grant request (expired, unknown, or already claimed)" }, 404);
    }
    if (result.status === "pending") return c.json({ status: "pending" });
    return c.json({
      status: "approved",
      token: result.grant.token,
      expiresAt: result.grant.expiresAt,
    });
  });

  app.get("/api/grant-requests/lookup/:code", (c) => {
    const code = c.req.param("code").toUpperCase();
    return c.html(grantRequestLookupHtml(code, grantRequests.lookupByCode(code)));
  });

  app.post("/api/grant-requests/lookup/:code/approve", async (c) => {
    const code = c.req.param("code").toUpperCase();
    const summary = grantRequests.lookupByCode(code);
    if (!summary) {
      return c.html(
        errorBlock("No such pending grant request (expired, or already approved)."),
        404,
      );
    }
    let made;
    try {
      made = await access.makeGrant({
        repo: summary.repo,
        permissions: CODING_AGENT_PRESET_PERMISSIONS,
        ttlSeconds: GRANT_REQUEST_TTL_SECONDS,
        ...(summary.reason ? { label: summary.reason } : {}),
      });
    } catch (error) {
      return c.html(errorBlock(error instanceof Error ? error.message : String(error)), 500);
    }
    const { jwt: token, grant } = made;
    grantRequests.approve(code, { token, expiresAt: grant.expiresAt.toISOString() });
    return c.html(grantRequestApprovedHtml(summary.repo));
  });

  // --- agent API: exchange claw JWT for an installation token -------------

  app.post("/api/token", async (c) => {
    const grant = await grantOf(c);
    if (grant instanceof Response) return grant;
    try {
      const token = await mintToken(grant, true);
      // Audit log, by jti, which is also the grant's id in the list.
      console.log(formatExchangeLog(grant, token.expiresAt));
      return c.json({
        token: token.token,
        expires_at: token.expiresAt,
        repository: token.repository,
        permissions: token.permissions,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`claw token-exchange rejected: ${message}`);
      // 500 not 502: Cloudflare masks origin 502/504 with its own error page.
      return c.json({ error: message }, 500);
    }
  });

  // --- GitHub proxy: gh and git through claw, authenticated by a claw JWT --
  //
  // Posing as a GitHub Enterprise Server (REST under /api/v3, GraphQL at
  // /api/graphql, git smart HTTP at /:owner/:repo.git/...), so `gh` and `git`
  // can be pointed at claw's host — see github/proxy.ts. None of these paths
  // collide with the dashboard's own routes.

  const githubProxy = createGitHubProxy({
    verifyGrant: (jwt) => access.checkGrant(jwt),
    mintToken: (grant) => mintToken(grant, false),
    publicBaseUrl: config.baseUrl,
    ...deps.githubProxy,
  });
  const restPath = (c: Context, prefix: string) => {
    const path = new URL(c.req.url).pathname.slice(prefix.length);
    return path === "" ? "/" : path;
  };

  app.all("/api/v3", (c) => githubProxy.handle(c.req.raw, "rest", "/"));
  app.all("/api/v3/*", (c) => githubProxy.handle(c.req.raw, "rest", restPath(c, "/api/v3")));
  app.post("/api/graphql", (c) => githubProxy.handle(c.req.raw, "graphql", "/graphql"));
  app.all(
    "/api/uploads/*",
    (c) => githubProxy.handle(c.req.raw, "uploads", restPath(c, "/api/uploads")),
  );
  const gitHandler = (c: Context) =>
    githubProxy.handle(c.req.raw, "git", new URL(c.req.url).pathname);
  app.get("/:owner/:repo/info/refs", gitHandler);
  app.post("/:owner/:repo/git-upload-pack", gitHandler);
  app.post("/:owner/:repo/git-receive-pack", gitHandler);

  // --- incoming GitHub webhook: relay comments into Grist -----------------

  app.post("/webhook", async (c) => {
    if (!config.webhookSecret || (!grist && !forwarder)) {
      return c.json({ error: "webhook relay is not configured" }, 503);
    }
    const raw = await c.req.text();
    if (
      !verifyWebhookSignature(
        config.webhookSecret,
        raw,
        c.req.header("x-hub-signature-256") ?? null,
      )
    ) {
      return c.json({ error: "invalid signature" }, 401);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const eventName = c.req.header("x-github-event") ?? "";
    // Before Grist, so that a problem there doesn't hold the event back.
    forwarder?.forward({
      name: eventName,
      delivery: c.req.header("x-github-delivery") ?? "",
      body: raw,
    });
    const record = grist ? parseIssueCommentEvent(eventName, payload) : null;
    if (!grist || !record) return c.body(null, 204); // not a comment we relay

    try {
      await grist.upsertComment(record);
    } catch (error) {
      console.warn(
        `claw webhook upsert failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return c.json({ error: "failed to store comment" }, 500);
    }
    return c.json({ ok: true, comment_id: record.Comment_ID }, 202);
  });

  // --- the hub's API: comment as the bot on one issue, see comment_passes.ts

  app.route("/", commentPassRoutes({ config, github, access }));

  // --- agent API: poll relayed comments for the JWT's repo ----------------

  app.get("/api/comments", async (c) => {
    const grant = await grantOf(c);
    if (grant instanceof Response) return grant;
    if (!grist) return c.json({ error: "comment relay is not configured" }, 503);

    // Repo is fixed to the JWT's scope; issue and authors are optional filters.
    const query: CommentQuery = { repo: grant.repo };
    const issueParam = c.req.query("issue");
    if (issueParam) {
      const n = Number(issueParam);
      if (!Number.isInteger(n) || n <= 0) {
        return c.json({ error: "issue must be a positive integer" }, 400);
      }
      query.issue = n;
    }
    const authorsParam = c.req.query("authors");
    if (authorsParam) {
      const authors = authorsParam.split(",").map((a) => a.trim()).filter(Boolean);
      if (authors.length > 0) query.authors = authors;
    }

    try {
      return c.json({ comments: await grist.queryComments(query) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // --- agent API: upload a file to public, IPFS-addressed storage ---------

  app.post("/api/upload", async (c) => {
    const grant = await grantOf(c);
    if (grant instanceof Response) return grant;
    if (!uploads) return c.json({ error: "upload storage is not configured" }, 503);

    const form = await c.req.parseBody();
    const file = form.file;
    if (!(file instanceof File)) {
      return c.json({ error: 'multipart field "file" is required' }, 400);
    }

    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const result = await uploads.upload(data, file.name);
      return c.json({ url: result.url, cid: result.cid });
    } catch (error) {
      if (error instanceof InvalidFilenameError) {
        return c.json({ error: error.message }, 400);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // --- browser: live Grist-backed comment feed for one issue/PR ----------
  //
  // Same path shape as GitHub's own issue/PR URLs (so a real GitHub link can
  // be reused by just swapping the hostname), and comment anchors match
  // GitHub's `#issuecomment-<id>` scheme too. Grist-only — no GitHub API call.

  async function issueFeedHandler(c: Context<{ Variables: Variables }>) {
    let repo: string;
    try {
      repo = formatRepo(parseRepo(`${c.req.param("owner")}/${c.req.param("repo")}`));
    } catch (error) {
      const message = error instanceof RepoParseError ? error.message : "invalid repository";
      return c.html(
        layout("claw — not found", errorBlock(message) + backLink(), sidebarForSession),
        400,
      );
    }
    const issue = Number(c.req.param("number"));
    if (!Number.isInteger(issue) || issue <= 0) {
      return c.html(
        layout(
          "claw — not found",
          errorBlock("issue/PR number must be a positive integer") + backLink(),
          sidebarForSession,
        ),
        400,
      );
    }
    const partial = c.req.query("partial") !== undefined;
    if (!grist) {
      const message = "comment relay is not configured";
      return partial ? c.text(message, 503) : c.html(
        layout("claw — not configured", errorBlock(message) + backLink(), sidebarForSession),
        503,
      );
    }

    const comments = await grist.queryComments({ repo, issue });
    const commentsHtml = renderCommentsHtml(comments);
    if (partial) return c.html(commentsHtml);
    const latestComment = comments.at(-1);
    const quickReplies = latestComment ? parseQuickReplies(latestComment.body) : [];
    return c.html(
      layout(
        `claw — ${repo}#${issue}`,
        issuePage({
          repo,
          issue,
          commentsHtml,
          ...(latestComment !== undefined ? { latestCommentId: latestComment.commentId } : {}),
          ...(quickReplies.length > 0 ? { quickReplies } : {}),
        }),
        sidebarForSession,
      ),
    );
  }
  app.get("/:owner/:repo/issues/:number", issueFeedHandler);
  app.get("/:owner/:repo/pull/:number", issueFeedHandler);

  // --- browser: prefilled comment draft (stateless, from query params) ----

  app.get("/draft", (c) => {
    const parsed = parseDraftParams(new URL(c.req.url).searchParams);
    if ("error" in parsed) {
      return c.html(
        layout("claw — draft", errorBlock(parsed.error) + backLink(), sidebarForSession),
        400,
      );
    }
    return c.html(layout("claw — new comment", draftFormPage(parsed.value), sidebarForSession));
  });

  app.post("/draft", async (c) => {
    const session = await refreshIfNeeded(c, c.get("session"));
    const form = await c.req.parseBody();
    const parsed = parseDraftParams(formToParams(form));
    if ("error" in parsed) {
      return c.html(
        layout("claw — draft", errorBlock(parsed.error) + backLink(), sidebarForSession),
        400,
      );
    }
    const { repo, target } = parsed.value;
    // Quick-reply links pre-fill a couple of trailing newlines for you to
    // add to (see comment_feed.ts); trim them off if you didn't.
    const body = parsed.value.body.replace(/\s+$/, "");
    if (body === "") {
      return c.html(
        layout(
          "claw — draft",
          errorBlock("comment body must not be empty") + backLink(),
          sidebarForSession,
        ),
        400,
      );
    }

    try {
      let postedUrl: string;
      let postedCommentId: number | undefined;
      if (target.kind === "issue") {
        const posted = await github.postIssueComment(
          session.accessToken,
          repo,
          target.issueNumber,
          body,
        );
        postedUrl = posted.htmlUrl;
        postedCommentId = posted.commentId;
        // Optimistic — the incoming webhook will also upsert this same row
        // shortly. Doing it here too means the comment feed and sidebar
        // don't have to wait on that round-trip. Never fatal to the post
        // itself: the webhook is the fallback if this fails.
        if (grist) {
          try {
            await grist.upsertComment({
              Comment_ID: posted.commentId,
              Repo: repo,
              Issue: target.issueNumber,
              User_ID: posted.userId,
              User_Name: posted.userLogin,
              Body: body,
              Time: Math.floor(Date.parse(posted.createdAt) / 1000),
            });
          } catch (error) {
            console.error(
              `claw: optimistic Grist upsert failed for ${repo}#${target.issueNumber} (webhook will retry)`,
              error,
            );
          }
        }
      } else {
        postedUrl = (await github.postDiscussionComment(
          session.accessToken,
          repo,
          target.discussionNumber,
          body,
          target.replyToId,
        )).url;
      }
      return c.html(
        layout(
          "claw — posted",
          postedPage(postedUrl, repo, target, postedCommentId),
          sidebarForSession,
        ),
      );
    } catch (error) {
      console.error(`claw: failed to post comment to ${repo} (${target.kind})`, error);
      // A GitHub 401 almost always means the user-to-server token has expired
      // (GitHub Apps expire them ~8h by default). Clear the session and prompt
      // a fresh login rather than surfacing a raw error.
      if (error instanceof GitHubApiError && error.status === 401) {
        deleteCookie(c, SESSION_COOKIE, { path: "/" });
        return c.html(
          layout(
            "claw — session expired",
            errorBlock("Your GitHub session has expired. Log in again, then retry the post.") +
              `<p><a href="/auth/login"><button>Log in with GitHub</button></a></p>`,
            // No sidebar here — the session cookie was just cleared, and the
            // sidebar's own fetch is session-gated too, so it would only
            // dump the login page's HTML into the list.
          ),
          // NB: not 502/504 — Cloudflare replaces those bodies with its own page.
          200,
        );
      }
      let message = error instanceof Error ? error.message : String(error);
      // "Resource not accessible by integration" = the GitHub App lacks the
      // permission for this action even though the token is yours.
      if (error instanceof GitHubApiError && error.status === 403) {
        message +=
          ' — the GitHub App is likely missing "Issues: Write" (or "Discussions: Write") permission. ' +
          "Grant it in the app settings, re-authorize the new permission, then log in again.";
      }
      return c.html(
        layout("claw — post failed", errorBlock(message) + backLink(), sidebarForSession),
        200,
      );
    }
  });

  return app;
}

// --- input parsing ---------------------------------------------------------

function formatExchangeLog(grant: ClawGrant, installationExpires: string): string {
  return [
    "claw token-exchange",
    `jti=${grant.jti}`,
    `repo=${grant.repo}`,
    `label=${JSON.stringify(grant.label)}`,
    `permissions=${formatPermissions(grant.permissions)}`,
    `jwt_expires=${grant.expiresAt.toISOString()}`,
    `installation_expires=${installationExpires}`,
    `at=${new Date().toISOString()}`,
  ].join(" ");
}

function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

/** Map a posted draft form back to the query shape parseDraftParams expects. */
function formToParams(form: Record<string, unknown>): URLSearchParams {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const params = new URLSearchParams();
  params.set("repo", str(form.repo));
  params.set("body", str(form.body));
  if (str(form.kind) === "discussion") {
    params.set("discussion", str(form.number));
    if (str(form.replyTo)) params.set("replyTo", str(form.replyTo));
  } else {
    params.set("issue", str(form.number));
  }
  return params;
}

// --- views -----------------------------------------------------------------

function errorBlock(message: string): string {
  return `<div class="card"><strong class="warn">Error:</strong> ${escapeHtml(message)}</div>`;
}

function backLink(href = "/"): string {
  return `<p><a href="${escapeHtml(href)}">← Back</a></p>`;
}

function targetLabel(target: DraftTarget): string {
  return target.kind === "issue"
    ? `issue #${target.issueNumber}`
    : `discussion #${target.discussionNumber}${
      target.replyToId ? ` (reply to ${escapeHtml(target.replyToId)})` : ""
    }`;
}

function permissionSelects(): string {
  return Object.entries(PERMISSION_CATALOG).map(([name, levels]) => {
    const options = ["none", ...levels]
      .map((lvl) => `<option value="${lvl === "none" ? "" : lvl}">${lvl}</option>`)
      .join("");
    return `<label for="perm_${name}">${escapeHtml(name)}</label>
      <select id="perm_${name}" name="perm_${name}">${options}</select>`;
  }).join("\n");
}

/**
 * One-click permission presets for the mint form. Each fills the dropdowns and
 * remains fully editable afterwards. Keys must be names in PERMISSION_CATALOG.
 */
const PERMISSION_PRESETS = [
  {
    id: "readonly",
    label: "Read-only",
    perms: { contents: "read", issues: "read", pull_requests: "read" },
  },
  {
    id: "agent",
    label: "Coding agent",
    perms: {
      contents: "write",
      issues: "write",
      pull_requests: "write",
      workflows: "write",
      checks: "read",
      statuses: "read",
      actions: "write",
    },
  },
  { id: "issues-prs", label: "Issues & PRs", perms: { issues: "write", pull_requests: "write" } },
  { id: "clear", label: "Clear", perms: {} },
] as const;

/** The only preset `claw request-grant` can self-serve — see its route for why. */
const CODING_AGENT_PRESET_PERMISSIONS: Permissions =
  PERMISSION_PRESETS.find((p) => p.id === "agent")!.perms;

function permissionPresetButtons(): string {
  return PERMISSION_PRESETS.map((p) =>
    `<button type="button" class="preset" data-claw-preset="${p.id}">${
      escapeHtml(p.label)
    }</button>`
  ).join("");
}

/** Inline script that applies a preset to the permission selects on click. */
function permissionPresetScript(): string {
  const map = Object.fromEntries(PERMISSION_PRESETS.map((p) => [p.id, p.perms]));
  return `<script>
(function () {
  var presets = ${JSON.stringify(map)};
  document.querySelectorAll("[data-claw-preset]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var preset = presets[btn.getAttribute("data-claw-preset")] || {};
      document.querySelectorAll('select[name^="perm_"]').forEach(function (sel) {
        sel.value = preset[sel.name.slice(5)] || "";
      });
    });
  });
})();
</script>`;
}

/**
 * The approve-a-pending-request code box lives here, not on /mint: this is
 * the page dtinth actually opens from his phone (the sidebar is the point of
 * keeping it minimal), so that's where approving an agent's self-served
 * grant request needs to be reachable.
 */
function grantApproveScript(): string {
  return `<script>
(function () {
  var codeInput = document.getElementById("grant_code");
  var info = document.getElementById("grant-request-info");
  var btn = document.getElementById("grant-approve-btn");
  if (!codeInput || !info || !btn) return;
  var matchedCode = null;

  function reset() {
    info.innerHTML = "";
    btn.disabled = true;
    matchedCode = null;
  }

  btn.addEventListener("click", function () {
    if (!matchedCode) return;
    btn.disabled = true;
    fetch("/api/grant-requests/lookup/" + encodeURIComponent(matchedCode) + "/approve", { method: "POST" })
      .then(function (r) { return r.text().then(function (html) { return { ok: r.ok, html: html }; }); })
      .then(function (result) {
        info.innerHTML = result.html;
        if (!result.ok) btn.disabled = false;
      });
  });

  codeInput.addEventListener("input", function () {
    var code = codeInput.value.trim().toUpperCase();
    codeInput.value = code;
    if (code.length !== 6) { reset(); return; }
    fetch("/api/grant-requests/lookup/" + encodeURIComponent(code))
      .then(function (r) { return r.text(); })
      .then(function (html) {
        info.innerHTML = html;
        var matched = html.indexOf("No matching") === -1;
        matchedCode = matched ? code : null;
        btn.disabled = !matched;
      });
  });
})();
</script>`;
}

function dashboard(session: Session, problem: string): string {
  return `
  <p>Signed in as <strong>@${escapeHtml(session.login)}</strong>.
    <form class="inline" method="post" action="/auth/logout"><button type="submit" class="link-button">Log out</button></form>
  </p>
  ${problem}
  <p><a href="/mint" class="btn-link">Mint a new JWT →</a>
    <a href="/access" class="btn-link">Grants and passes →</a></p>
  <div class="row">
    <input id="grant_code" type="text" maxlength="6" placeholder="6-char code"
      autocomplete="off" style="text-transform:uppercase">
    <button type="button" id="grant-approve-btn" disabled>Approve</button>
  </div>
  <div id="grant-request-info"></div>
  ${grantApproveScript()}`;
}

function mintPage(allowedLogin: string, baseUrl: string): string {
  return `
  <fieldset>
    <legend><strong>Mint an intermediary JWT</strong></legend>
    <form method="post" action="/jwt">
      <label for="repo">Repository (owner/repo)</label>
      <input id="repo" type="text" name="repo" placeholder="${
    escapeHtml(allowedLogin)
  }/some-repo" required>

      <div class="row">
        <div>
          <label for="lifetime_amount">Lifetime</label>
          <input id="lifetime_amount" type="number" name="lifetime_amount" value="30" min="1" step="1" required>
        </div>
        <div>
          <label for="lifetime_unit">Unit</label>
          <select id="lifetime_unit" name="lifetime_unit">
            <option value="minutes">minutes</option>
            <option value="hours">hours</option>
            <option value="days" selected>days</option>
          </select>
        </div>
      </div>

      <label>Permissions</label>
      <p class="muted" style="margin:.2rem 0">Presets fill the dropdowns — tweak after:</p>
      <div class="preset-row">${permissionPresetButtons()}</div>
      <div class="grid">${permissionSelects()}</div>

      <label for="label">Label (optional)</label>
      <input id="label" type="text" name="label" placeholder="which agent is this for?">

      <p><button type="submit">Mint JWT</button></p>
    </form>
  </fieldset>

  <h2>Comment drafts</h2>
  <p class="muted">An agent proposes a comment by handing you a link like
    <code>${escapeHtml(baseUrl)}/draft?repo=owner/repo&amp;issue=42&amp;body=…</code>.
    Open it to review, edit, and post the comment as yourself.</p>
  ${permissionPresetScript()}
  ${backLink("/")}`;
}

function grantRequestLookupHtml(
  code: string,
  summary: { repo: string; reason?: string } | undefined,
): string {
  if (!summary) {
    return `<p class="muted">No matching pending request for <code>${escapeHtml(code)}</code>.</p>`;
  }
  return `<div class="card">
    <p>Pending request from an agent for <code>${
    escapeHtml(summary.repo)
  }</code> — coding-agent access, 14 days.</p>
    ${summary.reason ? `<p class="muted">${escapeHtml(summary.reason)}</p>` : ""}
  </div>`;
}

function grantRequestApprovedHtml(repo: string): string {
  return `<div class="card"><p class="ok"><strong>Approved</strong> for <code>${
    escapeHtml(repo)
  }</code> — the agent will pick it up within a few seconds.</p></div>`;
}

function mintedTokenPage(
  jwt: string,
  repo: string,
  permissions: Permissions,
  ttlSeconds: number,
  baseUrl: string,
): string {
  const perms = formatPermissions(permissions);
  const days = (ttlSeconds / 86400).toFixed(2);
  return `
  <div class="card">
    <p class="ok"><strong>JWT minted</strong> for <code>${escapeHtml(repo)}</code>
      (${escapeHtml(perms)}), valid ~${escapeHtml(days)} days.</p>
    <p>Hand this to your coding agent. It cannot be recovered later, so copy it now. You can cancel it under
      <a href="/access">Grants and passes</a>.</p>
    <div class="copy-row">
      <input id="jwt-value" type="text" readonly value="${escapeHtml(jwt)}"
        onclick="this.select()" onfocus="this.select()">
      <button type="button" id="jwt-copy">Copy</button>
    </div>
  </div>
  <h3>How the agent uses it</h3>
  <pre>curl -s -X POST ${escapeHtml(baseUrl)}/api/token \\
  -H "Authorization: Bearer &lt;the JWT above&gt;"</pre>
  <p>Returns a GitHub installation token scoped to <code>${
    escapeHtml(repo)
  }</code>, valid ~1 hour. Re-request as needed.</p>
  ${backLink("/mint")}
  <script>
(function () {
  var btn = document.getElementById("jwt-copy");
  var input = document.getElementById("jwt-value");
  if (!btn || !input) return;
  btn.addEventListener("click", function () {
    var reset = function () {
      btn.textContent = "Copy";
    };
    navigator.clipboard.writeText(input.value).then(function () {
      btn.textContent = "Copied!";
      setTimeout(reset, 1500);
    }, function () {
      input.select();
      document.execCommand("copy");
      btn.textContent = "Copied!";
      setTimeout(reset, 1500);
    });
  });
})();
  </script>`;
}

/**
 * A stable key per draft target, for the client-side "remember what I was
 * typing" localStorage persistence — same idea as GitHub's own comment-box
 * draft recovery.
 */
function draftStorageKey(repo: string, target: DraftTarget): string {
  const number = target.kind === "issue" ? target.issueNumber : target.discussionNumber;
  const replyTo = target.kind === "discussion" ? target.replyToId ?? "" : "";
  return `claw-draft:${repo}:${target.kind}:${number}:${replyTo}`;
}

function draftFormPage(draft: DraftInput): string {
  const { repo, target, body } = draft;
  const number = target.kind === "issue" ? target.issueNumber : target.discussionNumber;
  const replyTo = target.kind === "discussion" && target.replyToId ? target.replyToId : "";
  const intro = body.trim() !== ""
    ? `<p>Prefilled comment for <strong>${escapeHtml(repo)}</strong> · ${targetLabel(target)}.</p>
       <p class="muted">Edit if you like, then post. This is published under <em>your</em> GitHub identity.</p>`
    : `<p>New comment for <strong>${escapeHtml(repo)}</strong> · ${targetLabel(target)}.</p>
       <p class="muted">This is published under <em>your</em> GitHub identity.</p>`;
  return `
  <div class="card">
    ${intro}
  </div>
  <form method="post" action="/draft">
    <input type="hidden" name="repo" value="${escapeHtml(repo)}">
    <input type="hidden" name="kind" value="${escapeHtml(target.kind)}">
    <input type="hidden" name="number" value="${escapeHtml(String(number))}">
    <input type="hidden" name="replyTo" value="${escapeHtml(replyTo)}">
    <label for="body">Comment</label>
    <textarea id="body" name="body" required>${escapeHtml(body)}</textarea>
    <p><button type="submit" id="submit-btn">Post as me</button> <span class="muted">(or ⌘/Ctrl + Enter)</span></p>
  </form>
  ${backLink()}
  <script>
(function () {
  var key = ${jsonForScript(draftStorageKey(repo, target))};
  var textarea = document.getElementById("body");
  var form = textarea.form;
  var submitBtn = document.getElementById("submit-btn");

  function doSubmit() {
    submitBtn.disabled = true;
    submitBtn.textContent = "Posting…";
    // Submitting via fetch (rather than requestSubmit()/submit()) sidesteps
    // iPadOS Safari treating a programmatic form submission made while Cmd
    // is still down as a Cmd-click and opening a new tab.
    fetch(form.action, { method: "POST", body: new FormData(form) })
      .then(function (res) { return res.text(); })
      .then(function (html) {
        document.open();
        document.write(html);
        document.close();
      })
      .catch(function () {
        submitBtn.disabled = false;
        submitBtn.textContent = "Post as me";
        form.submit();
      });
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    doSubmit();
  });
  textarea.addEventListener("keydown", function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      doSubmit();
    }
  });
  try {
    if (!textarea.value) {
      var saved = localStorage.getItem(key);
      if (saved) textarea.value = saved;
    }
    textarea.addEventListener("input", function () {
      try {
        if (textarea.value) localStorage.setItem(key, textarea.value);
        else localStorage.removeItem(key);
      } catch (e) {}
    });
  } catch (e) {}
})();
  </script>`;
}

function postedPage(
  postedUrl: string,
  repo: string,
  target: DraftTarget,
  commentId?: number,
): string {
  const anchor = commentId !== undefined ? `#issuecomment-${commentId}` : "";
  const viewerLink = target.kind === "issue"
    ? `<p><a class="btn-link" href="/${
      escapeHtml(repo)
    }/issues/${target.issueNumber}${anchor}">View in claw's comment feed →</a></p>`
    : "";
  return `
  <div class="card">
    <p class="ok"><strong>Posted</strong> to ${escapeHtml(repo)} · ${targetLabel(target)}.
      <a href="${escapeHtml(postedUrl)}">View comment on GitHub →</a></p>
    ${viewerLink}
  </div>
  ${backLink()}
  <script>
(function () {
  try { localStorage.removeItem(${jsonForScript(draftStorageKey(repo, target))}); } catch (e) {}
})();
  </script>`;
}
