import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { ClawJwtError } from "../jwt.ts";
import type { ClawGrant } from "../jwt.ts";
import type { Permissions } from "../permissions.ts";
import { createGitHubProxy, extractCredential, parseGitPath } from "./proxy.ts";
import type { GitHubProxyDeps, ProxyTarget } from "./proxy.ts";

const GRANT: ClawGrant = {
  repo: "dtinth/claw",
  permissions: { contents: "write", pull_requests: "write" },
  label: "agent",
  jti: "jti-1",
  issuedAt: new Date("2026-12-15T00:00:00Z"),
  expiresAt: new Date("2026-12-29T00:00:00Z"),
};

interface Upstream {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function setup(
  respond: (req: Upstream) => Response = () => Response.json({ ok: true }),
  overrides: Partial<GitHubProxyDeps> = {},
) {
  const upstream: Upstream[] = [];
  const mints: { repo: string; permissions: Permissions }[] = [];
  const logs: string[] = [];
  let clock = new Date("2026-12-15T10:00:00Z");
  const proxy = createGitHubProxy({
    verifyGrant: (jwt) =>
      jwt === "good.jwt"
        ? Promise.resolve(GRANT)
        : Promise.reject(new ClawJwtError("invalid token: signature mismatch")),
    mintRepoToken: (repo, permissions) => {
      mints.push({ repo, permissions });
      return Promise.resolve({
        token: `ghs_minted_${mints.length}`,
        expiresAt: new Date(clock.getTime() + 60 * 60 * 1000).toISOString(),
        repository: repo,
        permissions,
      });
    },
    publicBaseUrl: "https://claw.example.com",
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const body = init?.body;
      let text = "";
      if (body instanceof ReadableStream) text = await new Response(body).text();
      else if (body instanceof ArrayBuffer) text = new TextDecoder().decode(body);
      else if (typeof body === "string") text = body;
      const req = {
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: text,
      };
      upstream.push(req);
      return respond(req);
    }) as typeof fetch,
    now: () => clock,
    log: (line) => logs.push(line),
    ...overrides,
  });
  return {
    proxy,
    upstream,
    mints,
    logs,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
  };
}

function request(
  path: string,
  init: RequestInit & { auth?: string | null } = {},
): Request {
  const headers = new Headers(init.headers);
  if (init.auth !== null) headers.set("authorization", init.auth ?? "token good.jwt");
  return new Request(`https://claw.example.com${path}`, { ...init, headers });
}

function handle(
  proxy: ReturnType<typeof setup>["proxy"],
  req: Request,
  target: ProxyTarget,
  path: string,
) {
  return proxy.handle(req, target, path);
}

// --- credentials ----------------------------------------------------------

Deno.test("extractCredential: reads gh's `token` scheme and Bearer", () => {
  assertEquals(extractCredential("token abc.def"), "abc.def");
  assertEquals(extractCredential("Bearer abc.def"), "abc.def");
});

Deno.test("extractCredential: reads git's Basic password, falling back to the username", () => {
  assertEquals(extractCredential(`Basic ${btoa("x-claw-grant:abc.def")}`), "abc.def");
  assertEquals(extractCredential(`Basic ${btoa("abc.def:")}`), "abc.def");
  assertEquals(extractCredential(`Basic ${btoa("abc.def")}`), "abc.def");
});

Deno.test("extractCredential: null for a missing or unparseable header", () => {
  assertEquals(extractCredential(null), null);
  assertEquals(extractCredential("Digest whatever"), null);
  assertEquals(extractCredential("Basic !!!not-base64"), null);
});

Deno.test("parseGitPath: the three smart-HTTP endpoints, with or without .git", () => {
  assertEquals(parseGitPath("/dtinth/claw.git/info/refs"), {
    owner: "dtinth",
    repo: "claw",
    endpoint: "info/refs",
  });
  assertEquals(parseGitPath("/dtinth/claw/git-upload-pack")?.endpoint, "git-upload-pack");
  assertEquals(parseGitPath("/dtinth/claw.git/git-receive-pack")?.endpoint, "git-receive-pack");
  assertEquals(parseGitPath("/dtinth/claw.git/HEAD"), null);
  assertEquals(parseGitPath("/dtinth/claw/issues/1"), null);
});

// --- auth -------------------------------------------------------------------

Deno.test("proxy: 401 without credentials, and nothing is minted", async () => {
  const { proxy, mints, upstream } = setup();
  const res = await handle(
    proxy,
    request("/api/v3/repos/dtinth/claw", { auth: null }),
    "rest",
    "/repos/dtinth/claw",
  );
  assertEquals(res.status, 401);
  assertEquals(mints.length, 0);
  assertEquals(upstream.length, 0);
});

Deno.test("proxy: 401 for an invalid JWT, with the reason", async () => {
  const { proxy, mints } = setup();
  const res = await handle(
    proxy,
    request("/api/v3/repos/dtinth/claw", { auth: "token bad.jwt" }),
    "rest",
    "/repos/dtinth/claw",
  );
  assertEquals(res.status, 401);
  assertStringIncludes((await res.json()).message, "signature mismatch");
  assertEquals(mints.length, 0);
});

Deno.test("proxy: git gets a Basic challenge on 401, so it asks its credential helper", async () => {
  const { proxy } = setup();
  const res = await handle(
    proxy,
    request("/dtinth/claw.git/info/refs?service=git-upload-pack", { auth: null }),
    "git",
    "/dtinth/claw.git/info/refs",
  );
  assertEquals(res.status, 401);
  assertEquals(res.headers.get("www-authenticate"), 'Basic realm="claw"');
});

Deno.test("proxy: a mint failure is a 500 (not 502, which Cloudflare masks)", async () => {
  const { proxy } = setup(undefined, {
    mintRepoToken: () => Promise.reject(new Error("app is not installed on dtinth/claw")),
  });
  const res = await handle(
    proxy,
    request("/api/v3/repos/dtinth/claw"),
    "rest",
    "/repos/dtinth/claw",
  );
  assertEquals(res.status, 500);
  assertStringIncludes((await res.json()).message, "not installed");
});

// --- REST -------------------------------------------------------------------

Deno.test("proxy: REST is forwarded to api.github.com with the installation token, not the JWT", async () => {
  const { proxy, upstream, mints } = setup(() =>
    Response.json({ full_name: "dtinth/claw" }, { headers: { "x-ratelimit-remaining": "4999" } })
  );
  const res = await handle(
    proxy,
    request("/api/v3/repos/dtinth/claw/pulls?state=open", {
      headers: {
        "accept": "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "cookie": "claw_session=secret",
        "x-forwarded-for": "1.2.3.4",
        "cf-connecting-ip": "1.2.3.4",
      },
    }),
    "rest",
    "/repos/dtinth/claw/pulls",
  );
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { full_name: "dtinth/claw" });
  assertEquals(res.headers.get("x-ratelimit-remaining"), "4999");
  assertEquals(mints, [{ repo: "dtinth/claw", permissions: GRANT.permissions }]);
  assertEquals(upstream[0]!.url, "https://api.github.com/repos/dtinth/claw/pulls?state=open");
  assertEquals(upstream[0]!.headers.get("authorization"), "token ghs_minted_1");
  assertEquals(upstream[0]!.headers.get("accept"), "application/vnd.github+json");
  assertEquals(upstream[0]!.headers.get("x-github-api-version"), "2022-11-28");
  assertEquals(upstream[0]!.headers.get("cookie"), null);
  assertEquals(upstream[0]!.headers.get("x-forwarded-for"), null);
  assertEquals(upstream[0]!.headers.get("cf-connecting-ip"), null);
});

Deno.test("proxy: REST bodies are forwarded, and writes are audit-logged", async () => {
  const { proxy, upstream, logs } = setup(() => Response.json({ id: 1 }, { status: 201 }));
  const res = await handle(
    proxy,
    request("/api/v3/repos/dtinth/claw/issues/5/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "hello" }),
    }),
    "rest",
    "/repos/dtinth/claw/issues/5/comments",
  );
  assertEquals(res.status, 201);
  assertEquals(upstream[0]!.method, "POST");
  assertEquals(upstream[0]!.body, JSON.stringify({ body: "hello" }));
  assertEquals(upstream[0]!.headers.get("content-type"), "application/json");
  assertMatch(
    logs.at(-1)!,
    /claw proxy POST rest \/repos\/dtinth\/claw\/issues\/5\/comments -> 201 jti=jti-1/,
  );
});

Deno.test("proxy: the repo check is case-insensitive", async () => {
  const { proxy, upstream } = setup();
  const res = await handle(
    proxy,
    request("/api/v3/repos/DTinth/Claw"),
    "rest",
    "/repos/DTinth/Claw",
  );
  assertEquals(res.status, 200);
  assertEquals(upstream.length, 1);
});

Deno.test("proxy: REST outside the grant's repo is refused before anything is forwarded", async () => {
  const { proxy, upstream } = setup();
  for (
    const path of [
      "/repos/dtinth/other",
      "/repos/dtinth/claw-other/pulls",
      "/user/repos",
      "/orgs/x",
    ]
  ) {
    const res = await handle(proxy, request(`/api/v3${path}`), "rest", path);
    assertEquals(res.status, 403, path);
    assertStringIncludes((await res.json()).message, "dtinth/claw");
  }
  assertEquals(upstream.length, 0);
});

Deno.test("proxy: an encoded slash can't smuggle another repo past the check", async () => {
  const { proxy, upstream } = setup();
  const path = "/repos/dtinth/claw%2F..%2F..%2Fdtinth%2Fother";
  const res = await handle(proxy, request(`/api/v3${path}`), "rest", path);
  assertEquals(res.status, 403);
  assertEquals(upstream.length, 0);
});

Deno.test("proxy: a few harmless global GETs are allowed; writes to them are not", async () => {
  const { proxy } = setup();
  for (const path of ["/", "/meta", "/rate_limit", "/installation/repositories"]) {
    const res = await handle(proxy, request(`/api/v3${path}`), "rest", path);
    assertEquals(res.status, 200, path);
  }
  const res = await handle(proxy, request("/api/v3/meta", { method: "POST" }), "rest", "/meta");
  assertEquals(res.status, 403);
});

Deno.test("proxy: /repositories/:id paths are allowed for the grant's own repo id only", async () => {
  const { proxy, upstream } = setup((req) =>
    req.url.endsWith("/repos/dtinth/claw") ? Response.json({ id: 42 }) : Response.json([])
  );
  const ok = await handle(
    proxy,
    request("/api/v3/repositories/42/issues?page=2"),
    "rest",
    "/repositories/42/issues",
  );
  assertEquals(ok.status, 200);
  assertEquals(upstream.at(-1)!.url, "https://api.github.com/repositories/42/issues?page=2");

  const other = await handle(proxy, request("/api/v3/repositories/7"), "rest", "/repositories/7");
  assertEquals(other.status, 403);
  // The id is looked up once and cached.
  assertEquals(upstream.filter((u) => u.url.endsWith("/repos/dtinth/claw")).length, 1);
});

Deno.test("proxy: Link and Location headers point back at the proxy", async () => {
  const { proxy } = setup(() =>
    new Response("[]", {
      headers: {
        "content-type": "application/json",
        "link": '<https://api.github.com/repositories/42/issues?page=2>; rel="next"',
        "location": "https://api.github.com/repos/dtinth/claw",
      },
    })
  );
  const res = await handle(
    proxy,
    request("/api/v3/repos/dtinth/claw/issues"),
    "rest",
    "/repos/dtinth/claw/issues",
  );
  assertEquals(
    res.headers.get("link"),
    '<https://claw.example.com/api/v3/repositories/42/issues?page=2>; rel="next"',
  );
  assertEquals(res.headers.get("location"), "https://claw.example.com/api/v3/repos/dtinth/claw");
});

Deno.test("proxy: redirects are passed through, not followed", async () => {
  const { proxy, upstream } = setup(() =>
    new Response(null, {
      status: 302,
      headers: { location: "https://codeload.github.com/dtinth/claw/legacy.tar.gz/main" },
    })
  );
  const res = await handle(
    proxy,
    request("/api/v3/repos/dtinth/claw/tarball/main"),
    "rest",
    "/repos/dtinth/claw/tarball/main",
  );
  assertEquals(res.status, 302);
  assertEquals(
    res.headers.get("location"),
    "https://codeload.github.com/dtinth/claw/legacy.tar.gz/main",
  );
  assertEquals(upstream.length, 1);
});

Deno.test("proxy: a release's upload_url comes back pointing at the proxy", async () => {
  const { proxy } = setup(() =>
    Response.json({
      upload_url: "https://uploads.github.com/repos/dtinth/claw/releases/1/assets{?name,label}",
    })
  );
  const res = await handle(
    proxy,
    request("/api/v3/repos/dtinth/claw/releases/1"),
    "rest",
    "/repos/dtinth/claw/releases/1",
  );
  assertEquals(
    (await res.json()).upload_url,
    "https://claw.example.com/api/uploads/repos/dtinth/claw/releases/1/assets{?name,label}",
  );
});

Deno.test("proxy: uploads go to uploads.github.com, checked against the grant", async () => {
  const { proxy, upstream } = setup(() => Response.json({ id: 9 }, { status: 201 }));
  const path = "/repos/dtinth/claw/releases/1/assets";
  const res = await handle(
    proxy,
    request(`/api/uploads${path}?name=a.zip`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: "zipbytes",
    }),
    "uploads",
    path,
  );
  assertEquals(res.status, 201);
  assertEquals(upstream[0]!.url, `https://uploads.github.com${path}?name=a.zip`);
  assertEquals(upstream[0]!.body, "zipbytes");

  const other = await handle(
    proxy,
    request("/api/uploads/repos/dtinth/other/releases/1/assets", { method: "POST", body: "x" }),
    "uploads",
    "/repos/dtinth/other/releases/1/assets",
  );
  assertEquals(other.status, 403);
});

// --- token cache ------------------------------------------------------------

Deno.test("proxy: the installation token is cached per grant until close to expiry", async () => {
  const { proxy, mints, upstream, advance } = setup();
  const call = () =>
    handle(proxy, request("/api/v3/repos/dtinth/claw"), "rest", "/repos/dtinth/claw");
  await call();
  await call();
  assertEquals(mints.length, 1);
  advance(50 * 60 * 1000); // 10 minutes left: still fresh
  await call();
  assertEquals(mints.length, 1);
  advance(6 * 60 * 1000); // 4 minutes left: re-mint
  await call();
  assertEquals(mints.length, 2);
  assertEquals(upstream.at(-1)!.headers.get("authorization"), "token ghs_minted_2");
});

// --- GraphQL ----------------------------------------------------------------

Deno.test("proxy: GraphQL is forwarded as-is to api.github.com/graphql", async () => {
  const { proxy, upstream, logs } = setup(() =>
    Response.json({ data: { viewer: { login: "x" } } })
  );
  const query = JSON.stringify({ query: "{ viewer { login } }" });
  const res = await handle(
    proxy,
    request("/api/graphql", {
      method: "POST",
      body: query,
      headers: { "content-type": "application/json" },
    }),
    "graphql",
    "/graphql",
  );
  assertEquals(res.status, 200);
  assertEquals(upstream[0]!.url, "https://api.github.com/graphql");
  assertEquals(upstream[0]!.body, query);
  assertEquals(upstream[0]!.headers.get("authorization"), "token ghs_minted_1");
  assertMatch(logs.at(-1)!, /POST graphql \/graphql -> 200/);
});

// --- git --------------------------------------------------------------------

Deno.test("proxy: git smart HTTP goes to github.com with the token as Basic auth", async () => {
  const { proxy, upstream } = setup(() =>
    new Response("001e# service=git-upload-pack\n", {
      headers: { "content-type": "application/x-git-upload-pack-advertisement" },
    })
  );
  const res = await handle(
    proxy,
    request("/dtinth/claw/info/refs?service=git-upload-pack", {
      auth: `Basic ${btoa("x-claw-grant:good.jwt")}`,
      headers: { "git-protocol": "version=2" },
    }),
    "git",
    "/dtinth/claw/info/refs",
  );
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-type"), "application/x-git-upload-pack-advertisement");
  assertEquals(
    upstream[0]!.url,
    "https://github.com/dtinth/claw.git/info/refs?service=git-upload-pack",
  );
  assertEquals(
    upstream[0]!.headers.get("authorization"),
    `Basic ${btoa("x-access-token:ghs_minted_1")}`,
  );
  assertEquals(upstream[0]!.headers.get("git-protocol"), "version=2");
});

Deno.test("proxy: git pushes stream their body through and are audit-logged", async () => {
  const { proxy, upstream, logs } = setup(() => new Response("ok"));
  const res = await handle(
    proxy,
    request("/dtinth/claw.git/git-receive-pack", {
      method: "POST",
      auth: `Basic ${btoa("x:good.jwt")}`,
      headers: { "content-type": "application/x-git-receive-pack-request" },
      body: "PACKDATA",
    }),
    "git",
    "/dtinth/claw.git/git-receive-pack",
  );
  assertEquals(res.status, 200);
  assertEquals(upstream[0]!.method, "POST");
  assertEquals(upstream[0]!.body, "PACKDATA");
  assertMatch(logs.at(-1)!, /POST git \/dtinth\/claw\.git\/git-receive-pack -> 200/);
});

Deno.test("proxy: git fetches (upload-pack) are not audit-logged", async () => {
  const { proxy, logs } = setup(() => new Response("ok"));
  await handle(
    proxy,
    request("/dtinth/claw.git/git-upload-pack", { method: "POST", body: "want" }),
    "git",
    "/dtinth/claw.git/git-upload-pack",
  );
  assertEquals(logs.filter((l) => l.includes("upload-pack")), []);
});

Deno.test("proxy: git for another repo is refused", async () => {
  const { proxy, upstream } = setup();
  const res = await handle(
    proxy,
    request("/dtinth/other.git/info/refs?service=git-receive-pack"),
    "git",
    "/dtinth/other.git/info/refs",
  );
  assertEquals(res.status, 403);
  assertStringIncludes(await res.text(), "this grant is for dtinth/claw");
  assertEquals(upstream.length, 0);
});
