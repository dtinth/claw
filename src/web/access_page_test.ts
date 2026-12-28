import { assertEquals, assertStringIncludes } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { AccessList } from "../access.ts";
import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import { encodeSession } from "../session.ts";
import { createApp } from "./app.ts";

const BASE_URL = "https://claw.example.com";
const config = {
  jwtSecret: "jwt-secret",
  baseUrl: BASE_URL,
  allowedLogin: "dtinth",
} as Config;
const PARAMS = {
  repo: "dtinth/claw",
  permissions: { contents: "write" },
  ttlSeconds: 3600,
  label: "fix <the> layout",
} as const;
const PLACE = { repo: "dtinth/claw", issue: 5 };

async function world(options: { open?: () => DatabaseSync } = {}) {
  const access = new AccessList({
    jwtSecret: config.jwtSecret,
    open: options.open ?? (() => new DatabaseSync(":memory:")),
  });
  const upstream: string[] = [];
  const github = {
    mintRepoToken: (repo: string, permissions: Record<string, string>) => {
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      return Promise.resolve({ token: "ghs_bot", expiresAt, repository: repo, permissions });
    },
  } as unknown as GitHubClient;
  const app = createApp({
    config,
    github,
    access,
    githubProxy: {
      log: () => {},
      fetch: ((url: string) => {
        upstream.push(url);
        return Promise.resolve(Response.json({}));
      }) as typeof fetch,
    },
  });
  const session = { login: "dtinth", accessToken: "gho_mine", createdAt: "" };
  const cookie = `claw_session=${await encodeSession(session, config.jwtSecret, 3600)}`;

  const get = async (path: string, headers: Record<string, string> = { cookie }) => {
    const response = await app.request(path, { headers });
    return { status: response.status, html: await response.text() };
  };
  const press = async (
    path: string,
    form: Record<string, string> = {},
    headers: Record<string, string> = { cookie, origin: BASE_URL },
  ) => {
    const body = new URLSearchParams(form);
    const response = await app.request(path, { method: "POST", headers, body });
    return [response.status, response.headers.get("location")];
  };
  const asAgent = async (path: string, jwt: string, method = "GET") =>
    (await app.request(path, { method, headers: { authorization: `Bearer ${jwt}` } })).status;
  return { access, app, asAgent, cookie, get, press, upstream };
}

Deno.test("only the owner sees the list, and only the owner cancels", async () => {
  const { access, get, press } = await world();
  const { jwt, grant } = await access.makeGrant(PARAMS);
  access.makePass(PLACE);
  const stranger = await encodeSession(
    { login: "stranger", accessToken: "x", createdAt: "" },
    config.jwtSecret,
    3600,
  );
  for (const cookie of ["", `claw_session=${stranger}`]) {
    assertEquals((await get("/access", { cookie })).status, 302);
    for (const path of [`grants/${grant.jti}/cancel`, "passes/cancel", "passes/allow"]) {
      const form = { repo: PLACE.repo, issue: "5" };
      const headers = { cookie, origin: BASE_URL };
      assertEquals(await press(`/access/${path}`, form, headers), [302, "/auth/login"]);
    }
  }
  assertEquals((await get("/access", { authorization: `Bearer ${jwt}` })).status, 302);
  const { grants, places } = access.read();
  assertEquals([grants[0]!.cancelledAt, places[0]!.cancelledAt], [null, null]);
});

Deno.test("another site can't cancel in the owner's name, not even one on the same domain", async () => {
  const { access, cookie, press } = await world();
  const { grant } = await access.makeGrant(PARAMS);
  const elsewhere = ["https://evil.example", "https://hub.example.com", "null", undefined];
  for (const origin of elsewhere) {
    const headers = { cookie, ...(origin ? { origin } : {}) };
    assertEquals((await press(`/access/grants/${grant.jti}/cancel`, {}, headers))[0], 403);
  }
  assertEquals(access.read().grants[0]!.cancelledAt, null);
});

Deno.test("Cancel stops the agent at its next request, on every way in", async () => {
  const { access, asAgent, get, press, upstream } = await world();
  const { jwt, grant } = await access.makeGrant(PARAMS);
  const ways: [string, string?][] = [
    ["/api/token", "POST"],
    ["/api/v3/repos/dtinth/claw"], // the proxy, which now has a GitHub token of its own
    ["/dtinth/claw.git/info/refs"],
  ];
  for (const [path, method] of ways) assertEquals(await asAgent(path, jwt, method), 200);
  assertEquals(upstream.length, 2);
  assertStringIncludes((await get("/access")).html, "even if you cancel");

  assertEquals(await press(`/access/grants/${grant.jti}/cancel`), [303, "/access"]);
  const others: [string, string?][] = [
    ["/api/comments"],
    ["/api/upload", "POST"],
    ["/api/usage-report", "POST"],
    ["/api/graphql", "POST"],
  ];
  for (const [path, method] of [...ways, ...others]) {
    assertEquals(await asAgent(path, jwt, method), 401, path);
  }
  assertEquals(upstream.length, 2);
  const { html } = await get("/access");
  assertStringIncludes(html, "Ended grants (1)");
  assertStringIncludes(html, "The agent still has a GitHub token");
});

Deno.test("the page shows what each one is for, with the agent's words as text", async () => {
  const { access, get } = await world();
  await access.makeGrant(PARAMS);
  const { html } = await get("/access");
  assertStringIncludes(html, "fix &lt;the&gt; layout");
  assertStringIncludes(html, "contents:write");
  assertStringIncludes(html, "<dt>Last GitHub token</dt><dd>not yet</dd>");
  assertEquals(html.includes("GitHub token, which ends"), false);
  assertStringIncludes((await get("/")).html, 'href="/access"');
});

Deno.test("the passes of an issue are cancelled, and allowed again", async () => {
  const { access, get, press } = await world();
  access.makePass(PLACE);
  const form = { repo: PLACE.repo, issue: "5" };
  assertEquals(await press("/access/passes/cancel", form), [303, "/access"]);
  assertStringIncludes((await get("/access")).html, "Allow again");
  assertEquals(access.read().places[0]!.cancelledAt !== null, true);
  assertEquals(await press("/access/passes/allow", form), [303, "/access"]);
  assertEquals(access.read().places, []);
});

Deno.test("a grant that is made or approved on the dashboard is in the list", async () => {
  const { access, app, cookie, press } = await world();
  const form = {
    repo: "dtinth/hub",
    lifetime_amount: "2",
    lifetime_unit: "days",
    perm_issues: "write",
  };
  assertEquals((await press("/jwt", form))[0], 200);
  const asked = await app.request("/api/grant-requests", {
    method: "POST",
    body: JSON.stringify({ repo: "dtinth/claw", reason: "fix it" }),
  });
  const { code } = await asked.json();
  await app.request(`/api/grant-requests/lookup/${code}/approve`, {
    method: "POST",
    headers: { cookie },
  });
  const grants = access.read().grants.map(({ repo, label }) => `${repo} ${label}`.trim());
  assertEquals(grants.sort(), ["dtinth/claw fix it", "dtinth/hub"]);
});

Deno.test("while the list can't be used, the dashboard opens and says why, and agents try again", async () => {
  const good = await world();
  const { jwt } = await good.access.makeGrant(PARAMS);
  const { app, asAgent, cookie, get } = await world({
    open: () => {
      throw new Error("/data isn't a volume");
    },
  });
  for (const path of ["/", "/access"]) {
    const { status, html } = await get(path);
    assertEquals(status, 200);
    assertStringIncludes(html, "/data isn&#39;t a volume");
  }
  assertEquals(await asAgent("/api/token", jwt, "POST"), 500);
  assertEquals(await asAgent("/api/v3/repos/dtinth/claw", jwt), 500);

  const asked = await app.request("/api/grant-requests", {
    method: "POST",
    body: JSON.stringify({ repo: "dtinth/claw" }),
  });
  const { code } = await asked.json();
  const approve = await app.request(`/api/grant-requests/lookup/${code}/approve`, {
    method: "POST",
    headers: { cookie },
  });
  assertEquals(approve.status, 500);
});
