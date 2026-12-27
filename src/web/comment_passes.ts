/**
 * The two routes that let the hub post what an agent answered, as the bot. See `../passes.ts` for
 * what a pass is and why there are two secrets.
 *
 *  - `POST /api/passes` makes a pass for one issue, after GitHub says that the token sent along
 *    belongs to the person who owns this claw.
 *  - `POST /api/passes/comments` posts a comment with a pass.
 *
 * Errors: 4xx means that nothing was posted and that trying again won't help. 5xx means that the
 * comment may be there, so the hub asks again with `since`, and claw looks before it posts.
 */
import { Hono } from "hono";
import type { Config } from "../config.ts";
import { GitHubApiError, type GitHubClient } from "../github/client.ts";
import { createPass, PassError, verifyHubRequest, verifyPass } from "../passes.ts";

/** A pass is about comments, so this is all that its token may do. It covers pull requests too. */
const COMMENT_PERMISSIONS = { issues: "write" } as const;
/** GitHub's clock and the hub's may differ a little. */
const CLOCK_SLACK_MS = 60_000;

/** GitHub ends lines its own way and drops spaces at the end. */
const plain = (text: string) => text.replace(/\r\n?/g, "\n").trim();

interface Answer {
  status: 200 | 201 | 400 | 401 | 403 | 422 | 500 | 503;
  body: Record<string, unknown>;
}

const refuse = (status: Answer["status"], error: string): Answer => ({ status, body: { error } });

export function commentPassRoutes(deps: { config: Config; github: GitHubClient }): Hono {
  const { config, github } = deps;
  const app = new Hono();

  /** Reads a request that the hub signed, or says why not. */
  function open(path: string, raw: string, signature: string | undefined) {
    const passes = config.commentPasses;
    if (!passes) return { refusal: refuse(503, "comment passes are not configured") };
    if (!verifyHubRequest(passes.requestSecret, path, raw, signature)) {
      return { refusal: refuse(401, "invalid signature") };
    }
    try {
      const body: unknown = JSON.parse(raw);
      if (body !== null && typeof body === "object") {
        return { passes, body: body as Record<string, unknown> };
      }
    } catch {
      // Reported below.
    }
    return { refusal: refuse(400, "invalid JSON body") };
  }

  /** GitHub's own refusals are final. Anything else may have gone through. */
  function explain(error: unknown): Answer {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PassError) return refuse(401, message);
    if (error instanceof GitHubApiError && error.status >= 400 && error.status < 500) {
      return refuse(422, message);
    }
    console.warn(`claw comment pass: ${message}`);
    return refuse(500, message);
  }

  async function makePass(raw: string, signature?: string, bearer?: string): Promise<Answer> {
    const { refusal, passes, body } = open("/api/passes", raw, signature);
    if (refusal) return refusal;
    const token = bearer?.match(/^Bearer (.+)$/)?.[1];
    if (!token) return refuse(401, "missing bearer token");
    if (typeof body.repo !== "string" || typeof body.issue !== "number") {
      return refuse(400, "repo and issue are required");
    }
    try {
      const { login } = await github.getAuthenticatedUser(token);
      if (login.toLowerCase() !== config.allowedLogin.toLowerCase()) {
        return refuse(403, "only the owner of this claw can make a pass");
      }
      const pass = await createPass({ repo: body.repo, issue: body.issue }, passes.passSecret);
      // A pass for a repository without the app would only fail later, when an agent answers.
      await github.mintRepoToken(body.repo, COMMENT_PERMISSIONS);
      console.log(`claw comment pass: made for ${body.repo}#${body.issue}`);
      return { status: 201, body: { pass } };
    } catch (error) {
      if (error instanceof PassError) return refuse(400, error.message);
      return explain(error);
    }
  }

  async function postComment(raw: string, signature?: string): Promise<Answer> {
    const { refusal, passes, body } = open("/api/passes/comments", raw, signature);
    if (refusal) return refusal;
    const { pass, body: text, since } = body;
    if (typeof pass !== "string" || typeof text !== "string" || text.trim() === "") {
      return refuse(400, "pass and body are required");
    }
    const firstTry = since === undefined ? null : new Date(String(since));
    if (firstTry && Number.isNaN(firstTry.getTime())) {
      return refuse(400, "since must be the time of the first try");
    }
    try {
      const { repo, issue, jti } = await verifyPass(pass, passes.passSecret);
      const { token } = await github.mintRepoToken(repo, COMMENT_PERMISSIONS);
      if (firstTry) {
        const from = new Date(firstTry.getTime() - CLOCK_SLACK_MS);
        const there = (await github.listOwnComments(token, repo, issue, from))
          .find((comment) => plain(comment.body) === plain(text));
        if (there) return { status: 200, body: toBody(there) };
      }
      const comment = await github.postIssueComment(token, repo, issue, text);
      console.log(`claw comment pass: ${jti} posted ${comment.commentId} on ${repo}#${issue}`);
      return { status: 201, body: toBody(comment) };
    } catch (error) {
      return explain(error);
    }
  }

  app.post("/api/passes", async (c) => {
    const { status, body } = await makePass(
      await c.req.text(),
      c.req.header("x-hub-signature-256"),
      c.req.header("authorization"),
    );
    return c.json(body, status);
  });
  app.post("/api/passes/comments", async (c) => {
    const { status, body } = await postComment(
      await c.req.text(),
      c.req.header("x-hub-signature-256"),
    );
    return c.json(body, status);
  });
  return app;
}

function toBody(comment: {
  commentId: number;
  htmlUrl: string;
  userLogin: string;
  createdAt: string;
}): Record<string, unknown> {
  return {
    id: comment.commentId,
    url: comment.htmlUrl,
    author: comment.userLogin,
    created_at: comment.createdAt,
  };
}
