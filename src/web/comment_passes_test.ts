import { assertEquals, assertStringIncludes } from "@std/assert";
import type { Config } from "../config.ts";
import { GitHubApiError, type GitHubClient, type OwnComment } from "../github/client.ts";
import { createPass, signHubRequest } from "../passes.ts";
import { signWebhookBody } from "../webhook.ts";
import { commentPassRoutes } from "./comment_passes.ts";

const PASS_SECRET = "p".repeat(32);
const REQUEST_SECRET = "shared";
const config = {
  allowedLogin: "dtinth",
  commentPasses: { passSecret: PASS_SECRET, requestSecret: REQUEST_SECRET },
} as Config;

const AT = "2026-12-27T10:00:00Z";

/** A GitHub with one issue that the bot can comment on. */
function world(options: { login?: string; fail?: Error; config?: Config } = {}) {
  const comments: OwnComment[] = [];
  const minted: unknown[] = [];
  const listed: Date[] = [];
  const github = {
    getAuthenticatedUser: () => Promise.resolve({ login: options.login ?? "dtinth", id: 1 }),
    mintRepoToken: (repo: string, permissions: Record<string, string>) => {
      minted.push([repo, permissions]);
      if (repo !== "dtinth/claw") {
        return Promise.reject(new GitHubApiError(404, `no installation for ${repo}`));
      }
      return Promise.resolve({ token: "ghs_bot", expiresAt: AT, repository: repo, permissions });
    },
    listOwnComments: (_token: string, _repo: string, _issue: number, since: Date) => {
      listed.push(since);
      return Promise.resolve(comments);
    },
    postIssueComment: (_token: string, repo: string, issue: number, body: string) => {
      if (options.fail) return Promise.reject(options.fail);
      const commentId = 100 + comments.length;
      const comment = {
        commentId,
        htmlUrl: `https://github.com/${repo}/issues/${issue}#issuecomment-${commentId}`,
        userLogin: "dtinth-claw[bot]",
        createdAt: AT,
        body,
      };
      comments.push(comment);
      return Promise.resolve({ ...comment, userId: 2 });
    },
  } as unknown as GitHubClient;
  const app = commentPassRoutes({ config: options.config ?? config, github });

  async function send(path: string, body: unknown, headers: Record<string, string> = {}) {
    const raw = JSON.stringify(body);
    const response = await app.request(path, {
      method: "POST",
      body: raw,
      headers: { "x-hub-signature-256": signHubRequest(REQUEST_SECRET, path, raw), ...headers },
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  const makePass = (repo = "dtinth/claw") =>
    send("/api/passes", { repo, issue: 5 }, { authorization: "Bearer gho_mine" });
  const comment = (body: Record<string, unknown>, headers = {}) =>
    send("/api/passes/comments", body, headers);
  return { comments, minted, listed, send, makePass, comment };
}

Deno.test("the owner gets a pass, and it comments on its own issue as the bot", async () => {
  const { makePass, comment, comments, minted } = world();
  const made = await makePass();
  assertEquals(made.status, 201);
  const answer = await comment({ pass: made.body.pass, body: "Done.", repo: "dtinth/other" });
  assertEquals(answer, {
    status: 201,
    body: {
      id: 100,
      url: "https://github.com/dtinth/claw/issues/5#issuecomment-100",
      author: "dtinth-claw[bot]",
      created_at: AT,
    },
  });
  assertEquals(comments.map(({ body }) => body), ["Done."]);
  assertEquals(minted, [
    ["dtinth/claw", { issues: "write" }],
    ["dtinth/claw", { issues: "write" }],
  ]);
});

Deno.test("nobody else gets a pass", async () => {
  assertEquals((await world({ login: "stranger" }).makePass()).status, 403);
  const { send } = world();
  assertEquals((await send("/api/passes", { repo: "dtinth/claw", issue: 5 })).status, 401);
});

Deno.test("a repository without the app is refused when the pass is made", async () => {
  const { status, body } = await world().makePass("dtinth/other");
  assertEquals(status, 422);
  assertStringIncludes(String(body.error), "no installation");
});

Deno.test("a pass without the shared secret posts nothing, and the secret without a pass neither", async () => {
  const { comment, comments } = world();
  const pass = await createPass({ repo: "dtinth/claw", issue: 5 }, PASS_SECRET);
  const body = { pass, body: "x" };
  // Signed the way that events are, so a captured event can't become a comment.
  const asEvent = signWebhookBody(REQUEST_SECRET, JSON.stringify(body));
  assertEquals((await comment(body, { "x-hub-signature-256": asEvent })).status, 401);
  assertEquals((await comment(body, { "x-hub-signature-256": "" })).status, 401);
  const forged = await createPass({ repo: "dtinth/claw", issue: 5 }, "q".repeat(32));
  assertEquals((await comment({ pass: forged, body: "x" })).status, 401);
  assertEquals((await comment({ body: "x" })).status, 400);
  assertEquals((await comment({ pass, body: "  " })).status, 400);
  assertEquals((await comment({ pass, body: "x", since: "yesterday" })).status, 400);
  assertEquals(comments, []);
});

Deno.test("a second try finds the comment of the first one", async () => {
  const { comment, comments, listed } = world();
  const pass = await createPass({ repo: "dtinth/claw", issue: 5 }, PASS_SECRET);
  await comment({ pass, body: "One\nTwo" });
  comments[0]!.body = "One\r\nTwo\r\n";
  const again = await comment({ pass, body: "One\nTwo", since: AT });
  assertEquals([again.status, again.body.id], [200, 100]);
  assertEquals(listed, [new Date("2026-12-27T09:59:00Z")]);
  const other = await comment({ pass, body: "Three", since: AT });
  assertEquals([other.status, other.body.id], [201, 101]);
  assertEquals(comments.length, 2);
});

Deno.test("a refusal is final, and anything unclear is a 500", async () => {
  const pass = await createPass({ repo: "dtinth/claw", issue: 5 }, PASS_SECRET);
  const statusFor = async (fail: Error) =>
    (await world({ fail }).comment({ pass, body: "x" })).status;
  assertEquals(await statusFor(new GitHubApiError(403, "locked")), 422);
  assertEquals(await statusFor(new GitHubApiError(502, "bad gateway")), 500);
  assertEquals(await statusFor(new TypeError("connection reset")), 500);
});

Deno.test("without PASS_SECRET there are no passes", async () => {
  const { makePass } = world({ config: { ...config, commentPasses: undefined } });
  assertEquals((await makePass()).status, 503);
});
