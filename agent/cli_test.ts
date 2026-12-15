import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { readCache, writeCache } from "./cache.ts";
import { resolveUploadFilename, runCli } from "./cli.ts";
import type { Runtime } from "./cli.ts";

interface CommandCall {
  cmd: string;
  args: string[];
}

interface FakeRuntimeOptions {
  env?: Record<string, string | undefined>;
  now?: Date;
  fetchHandler?: () => Response;
  /** Keyed by `"cmd arg1 arg2"`; defaults to a non-zero exit for unlisted commands. */
  commandOutputs?: Record<string, { code: number; stdout?: string; stderr?: string }>;
  spawnCode?: number;
  stdin?: string;
}

function makeFakeRuntime(opts: FakeRuntimeOptions = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const commandCalls: CommandCall[] = [];
  const spawnCalls: { cmd: string; args: string[]; env: Record<string, string> }[] = [];
  const fetchCalls: string[] = [];

  const rt: Runtime = {
    env: opts.env ?? {},
    now: () => opts.now ?? new Date("2026-07-21T00:00:00Z"),
    fetch: ((input: string | URL | Request): Promise<Response> => {
      fetchCalls.push(typeof input === "string" ? input : input.toString());
      const handler = opts.fetchHandler ??
        (() => {
          throw new Error("unexpected fetch call");
        });
      return Promise.resolve(handler());
      // deno-lint-ignore no-explicit-any
    }) as any,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    runCommand: (cmd, args) => {
      commandCalls.push({ cmd, args });
      const key = [cmd, ...args].join(" ");
      const result = opts.commandOutputs?.[key];
      return Promise.resolve(
        result
          ? { code: result.code, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
          : { code: 1, stdout: "", stderr: `no fake output configured for: ${key}` },
      );
    },
    spawnInteractive: (cmd, args, env) => {
      spawnCalls.push({ cmd, args, env });
      return Promise.resolve({ code: opts.spawnCode ?? 0 });
    },
    readLine: () => Promise.resolve(opts.stdin ?? ""),
    sleep: () => Promise.resolve(),
  };

  return { rt, stdout, stderr, commandCalls, spawnCalls, fetchCalls };
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
}

function base64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fakeClawJwt(payload: Record<string, unknown>): string {
  const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64Url(JSON.stringify(payload));
  return `${header}.${body}.not-a-real-signature`;
}

// --- claw grant --------------------------------------------------------

Deno.test("grant: saves a grant taken as a positional argument", async () => {
  const configDir = await Deno.makeTempDir();
  const token = fakeClawJwt({
    sub: "dtinth/claw",
    perms: { contents: "write" },
    exp: 1_800_000_000,
  });
  const { rt, stdout } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_CONFIG_DIR: configDir },
  });

  const code = await runCli(["grant", token], rt);

  assertEquals(code, 0);
  const saved = JSON.parse(await Deno.readTextFile(`${configDir}/grants.json`));
  assertEquals(saved, { "dtinth/claw": token });
  const output = stdout.join("");
  assertStringIncludes(output, "added the grant for dtinth/claw");
  assertStringIncludes(output, "contents:write");
});

Deno.test("grant: reads the token from stdin when no argument is given", async () => {
  const configDir = await Deno.makeTempDir();
  const token = fakeClawJwt({ sub: "dtinth/claw" });
  const { rt } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_CONFIG_DIR: configDir },
    stdin: `${token}\n`,
  });

  const code = await runCli(["grant"], rt);

  assertEquals(code, 0);
  const saved = JSON.parse(await Deno.readTextFile(`${configDir}/grants.json`));
  assertEquals(saved, { "dtinth/claw": token });
});

Deno.test("grant: reports 'updated' when a grant already exists for that repo", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "old.token" }),
  );
  const token = fakeClawJwt({ sub: "dtinth/claw" });
  const { rt, stdout } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_CONFIG_DIR: configDir },
  });

  const code = await runCli(["grant", token], rt);

  assertEquals(code, 0);
  assertStringIncludes(stdout.join(""), "updated the grant for dtinth/claw");
});

Deno.test("grant: clears any cached token for the repo (a new grant invalidates it)", async () => {
  const configDir = await Deno.makeTempDir();
  const cacheDir = await Deno.makeTempDir();
  await writeCache(cacheDir, "dtinth/claw", {
    token: "ghs_stale",
    expiresAt: "2099-01-01T00:00:00Z", // still "fresh" by expiry alone
  });
  const token = fakeClawJwt({ sub: "dtinth/claw" });
  const { rt } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_CONFIG_DIR: configDir, CLAW_CACHE_DIR: cacheDir },
  });

  const code = await runCli(["grant", token], rt);

  assertEquals(code, 0);
  assertEquals(await readCache(cacheDir, "dtinth/claw"), null);
});

Deno.test("grant: fails cleanly on a malformed token", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["grant", "not-a-jwt"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "JWT");
});

Deno.test("grant: fails cleanly when neither an argument nor stdin has a token", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" }, stdin: "" });
  const code = await runCli(["grant"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "no token given");
});

// --- claw set server ---------------------------------------------------

Deno.test("set server: saves a normalized URL to the config file", async () => {
  const configDir = await Deno.makeTempDir();
  const { rt, stdout } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_CONFIG_DIR: configDir },
  });

  const code = await runCli(["set", "server", "https://claw.example.com/"], rt);

  assertEquals(code, 0);
  assertStringIncludes(stdout.join(""), "https://claw.example.com");
  const saved = JSON.parse(await Deno.readTextFile(`${configDir}/config.json`));
  assertEquals(saved.baseUrl, "https://claw.example.com");
});

Deno.test("set server: prints the currently configured URL when called with none", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/config.json`,
    JSON.stringify({ baseUrl: "https://claw.example.com" }),
  );
  const { rt, stdout } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_CONFIG_DIR: configDir },
  });

  const code = await runCli(["set", "server"], rt);

  assertEquals(code, 0);
  assertEquals(stdout, ["https://claw.example.com\n"]);
});

Deno.test("set server: fails cleanly when nothing is configured and none is given", async () => {
  const configDir = await Deno.makeTempDir();
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_CONFIG_DIR: configDir },
  });
  const code = await runCli(["set", "server"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "usage");
});

Deno.test("set server: rejects an invalid URL", async () => {
  const configDir = await Deno.makeTempDir();
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_CONFIG_DIR: configDir },
  });
  const code = await runCli(["set", "server", "not a url"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "not a valid URL");
});

// --- claw token ------------------------------------------------------------

Deno.test("token: falls back to the config file when CLAW_BASE_URL is unset", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );
  await Deno.writeTextFile(
    `${configDir}/config.json`,
    JSON.stringify({ baseUrl: "https://from-config.example.com" }),
  );
  const { rt, stdout, fetchCalls } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    fetchHandler: () =>
      jsonResponse({
        token: "ghs_fromconfig",
        expires_at: "2026-07-21T01:00:00Z",
        repository: "dtinth/claw",
        permissions: {},
      }),
  });

  const code = await runCli(["token"], rt);

  assertEquals(code, 0);
  assertEquals(stdout, ["ghs_fromconfig\n"]);
  assertStringIncludes(fetchCalls[0]!, "https://from-config.example.com");
});

Deno.test("token: CLAW_BASE_URL overrides the config file", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );
  await Deno.writeTextFile(
    `${configDir}/config.json`,
    JSON.stringify({ baseUrl: "https://from-config.example.com" }),
  );
  const { rt, fetchCalls } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://from-env.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    fetchHandler: () =>
      jsonResponse({
        token: "ghs_fromenv",
        expires_at: "2026-07-21T01:00:00Z",
        repository: "dtinth/claw",
        permissions: {},
      }),
  });

  const code = await runCli(["token"], rt);

  assertEquals(code, 0);
  assertStringIncludes(fetchCalls[0]!, "https://from-env.example.com");
});

Deno.test("token: prints the minted token for the resolved repo", async () => {
  const { rt, stdout } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
    },
    fetchHandler: () =>
      jsonResponse({
        token: "ghs_minted",
        expires_at: "2026-07-21T01:00:00Z",
        repository: "dtinth/claw",
        permissions: {},
      }),
    commandOutputs: {},
  });
  // Seed the grants file the loadGrants() call inside cli.ts will read.
  const configDir = await Deno.makeTempDir();
  rt.env.CLAW_CONFIG_DIR = configDir;
  rt.env.CLAW_CACHE_DIR = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );

  const code = await runCli(["token"], rt);

  assertEquals(code, 0);
  assertEquals(stdout, ["ghs_minted\n"]);
});

Deno.test("token: fails cleanly when CLAW_BASE_URL is not set", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_REPO: "dtinth/claw" },
  });
  const code = await runCli(["token"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "CLAW_BASE_URL");
});

Deno.test("token: fails cleanly when no repo can be resolved", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_BASE_URL: "https://claw.example.com" },
    commandOutputs: { "git remote get-url origin": { code: 1 } },
  });
  const code = await runCli(["token"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "repository");
});

Deno.test("token: --repo overrides CLAW_REPO", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/other": "the.jwt" }),
  );
  const { rt, stdout } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    fetchHandler: () =>
      jsonResponse({
        token: "ghs_other",
        expires_at: "2026-07-21T01:00:00Z",
        repository: "dtinth/other",
        permissions: {},
      }),
  });
  const code = await runCli(["token", "--repo", "dtinth/other"], rt);
  assertEquals(code, 0);
  assertEquals(stdout, ["ghs_other\n"]);
});

// --- claw exec ---------------------------------------------------------

Deno.test("exec: spawns the command with GH_TOKEN and CLAW_REPO set", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );
  const { rt, spawnCalls } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    fetchHandler: () =>
      jsonResponse({
        token: "ghs_execd",
        expires_at: "2026-07-21T01:00:00Z",
        repository: "dtinth/claw",
        permissions: {},
      }),
    spawnCode: 0,
  });

  const code = await runCli(["exec", "--", "git", "push"], rt);

  assertEquals(code, 0);
  assertEquals(spawnCalls.length, 1);
  assertEquals(spawnCalls[0]!.cmd, "git");
  assertEquals(spawnCalls[0]!.args, ["push"]);
  assertEquals(spawnCalls[0]!.env.GH_TOKEN, "ghs_execd");
  assertEquals(spawnCalls[0]!.env.CLAW_REPO, "dtinth/claw");
});

Deno.test("exec: propagates the child's exit code", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );
  const { rt } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    fetchHandler: () =>
      jsonResponse({
        token: "ghs_x",
        expires_at: "2026-07-21T01:00:00Z",
        repository: "dtinth/claw",
        permissions: {},
      }),
    spawnCode: 17,
  });
  const code = await runCli(["exec", "--", "false"], rt);
  assertEquals(code, 17);
});

Deno.test("exec: a --repo belonging to the wrapped command (after --) is left alone, not eaten by exec's own --repo (regression)", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );
  const { rt, spawnCalls } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    fetchHandler: () =>
      jsonResponse({
        token: "ghs_execd",
        expires_at: "2026-07-21T01:00:00Z",
        repository: "dtinth/claw",
        permissions: {},
      }),
    spawnCode: 0,
  });

  // exec's own --repo (dtinth/claw, picks the token) comes before --; gh's
  // own --repo (a different repo it's asking about) comes after -- and must
  // survive into the child command untouched.
  const code = await runCli(
    ["exec", "--repo", "dtinth/claw", "--", "gh", "pr", "list", "--repo", "dtinth/other"],
    rt,
  );

  assertEquals(code, 0);
  assertEquals(spawnCalls[0]!.cmd, "gh");
  assertEquals(spawnCalls[0]!.args, ["pr", "list", "--repo", "dtinth/other"]);
  assertEquals(spawnCalls[0]!.env.CLAW_REPO, "dtinth/claw");
});

Deno.test("exec: requires a -- separator", async () => {
  const { rt, stderr, spawnCalls } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["exec", "git", "push"], rt);
  assertEquals(code, 1);
  assertEquals(spawnCalls.length, 0);
  assertStringIncludes(stderr.join(""), "usage");
});

// --- claw monitor (removed) ------------------------------------------------

Deno.test("monitor: removed, points at read/long-poll instead", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["monitor", "24"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "claw read");
  assertStringIncludes(stderr.join(""), "claw long-poll");
});

// --- claw read ---------------------------------------------------------------
//
// Only the fast-fail validation paths and the one-shot fetch are covered
// here; filterComments's own boundary behavior is read_test.ts's job.

Deno.test("read: requires an issue number", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["read"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "usage");
});

Deno.test("read: rejects a non-numeric issue", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["read", "not-a-number"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "usage");
});

Deno.test("read: fails cleanly when no claw server is configured", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_REPO: "dtinth/claw" },
  });
  const code = await runCli(["read", "24"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "CLAW_BASE_URL");
});

Deno.test("read: fails cleanly when no repo can be resolved", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_BASE_URL: "https://claw.example.com" },
    commandOutputs: { "git remote get-url origin": { code: 1 } },
  });
  const code = await runCli(["read", "24"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "repository");
});

Deno.test("read: fails cleanly when there is no grant for the repo", async () => {
  const configDir = await Deno.makeTempDir();
  // grants.json deliberately has no entry for dtinth/claw.
  await Deno.writeTextFile(`${configDir}/grants.json`, JSON.stringify({}));
  const { rt, stderr } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
  });
  const code = await runCli(["read", "24"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "no grant for dtinth/claw");
});

Deno.test("read: rejects a non-positive --after", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["read", "24", "--after", "0"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "--after");
});

Deno.test("read: prints each matching comment as one JSON line, then exits", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );
  const comment = {
    commentId: 5,
    repo: "dtinth/claw",
    issue: 24,
    author: "dtinth",
    authorId: 1,
    body: "hi",
    url: "https://github.com/dtinth/claw/issues/24#issuecomment-5",
  };
  const { rt, stdout } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    fetchHandler: () => jsonResponse({ comments: [comment] }),
  });
  const code = await runCli(["read", "24", "--after", "1"], rt);
  assertEquals(code, 0);
  assertEquals(stdout, [JSON.stringify(comment) + "\n"]);
});

// --- claw long-poll ------------------------------------------------------
//
// Only the fast-fail validation paths are covered here (the CLI dispatch
// layer's job); the actual poll loop is read_test.ts's job, exercised
// directly against runLongPoll with a bounded shouldStop.

Deno.test("long-poll: requires an issue number", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["long-poll"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "usage");
});

Deno.test("long-poll: rejects a non-numeric issue", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["long-poll", "not-a-number"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "usage");
});

Deno.test("long-poll: fails cleanly when no claw server is configured", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_REPO: "dtinth/claw" },
  });
  const code = await runCli(["long-poll", "24"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "CLAW_BASE_URL");
});

Deno.test("long-poll: fails cleanly when no repo can be resolved", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_BASE_URL: "https://claw.example.com" },
    commandOutputs: { "git remote get-url origin": { code: 1 } },
  });
  const code = await runCli(["long-poll", "24"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "repository");
});

Deno.test("long-poll: fails cleanly when there is no grant for the repo", async () => {
  const configDir = await Deno.makeTempDir();
  // grants.json deliberately has no entry for dtinth/claw.
  await Deno.writeTextFile(`${configDir}/grants.json`, JSON.stringify({}));
  const { rt, stderr } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
  });
  const code = await runCli(["long-poll", "24"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "no grant for dtinth/claw");
});

Deno.test("long-poll: rejects a non-positive --interval", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["long-poll", "24", "--interval", "0"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "--interval");
});

Deno.test("long-poll: rejects a non-positive --after", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["long-poll", "24", "--after", "-1"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "--after");
});

Deno.test("long-poll: rejects a non-positive --timeout", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["long-poll", "24", "--timeout", "0"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "--timeout");
});

Deno.test("long-poll: on a match, brackets the comment(s) with a restart reminder and the exact next command", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );
  const comment = {
    commentId: 5,
    repo: "dtinth/claw",
    issue: 24,
    author: "dtinth",
    authorId: 1,
    body: "hi",
    url: "https://github.com/dtinth/claw/issues/24#issuecomment-5",
  };
  const { rt, stdout } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    fetchHandler: () => jsonResponse({ comments: [comment] }),
  });
  const code = await runCli(["long-poll", "24", "--authors", "dtinth", "--after", "1"], rt);
  assertEquals(code, 0);
  assertEquals(stdout, [
    ">>> NEW COMMENTS. Before you act on them, start long-poll again in the background. " +
    "The command is at the end.\n",
    JSON.stringify(comment) + "\n",
    ">>> Start this now, in the background, before anything else: " +
    "claw long-poll 24 --authors dtinth --after 5\n",
  ]);
});

// --- claw usage-report -------------------------------------------------------
//
// Only the fast-fail validation paths are covered here, same reasoning as
// monitor: the actual loop is usage_loop_test.ts's job, exercised directly
// against runUsageReportLoop with a bounded shouldStop.

Deno.test("usage-report: rejects a non-positive --interval", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["usage-report", "--interval", "0"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "--interval");
});

Deno.test("usage-report: rejects an unknown flag", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["usage-report", "--bogus"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "usage");
});

Deno.test("usage-report: fails cleanly when no claw server is configured", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["usage-report"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "CLAW_BASE_URL");
});

Deno.test("usage-report: fails cleanly when HOME is unset and there's no CLAUDE_CREDENTIALS_PATH override", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: { CLAW_BASE_URL: "https://claw.example.com" },
  });
  const code = await runCli(["usage-report"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "HOME");
});

// --- claw request-grant / claw await-grant ----------------------------------

Deno.test("request-grant: rejects a missing repo argument", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["request-grant"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "usage");
});

Deno.test("request-grant: fails cleanly when no claw server is configured", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["request-grant", "dtinth/claw"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "CLAW_BASE_URL");
});

Deno.test("request-grant: on success, prints the code (marked safe to post) and the exact await-grant command with the secret", async () => {
  const { rt, stdout } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_BASE_URL: "https://claw.example.com" },
    fetchHandler: () =>
      jsonResponse({ secret: "the-secret-value", code: "AB3K9Z", expiresInSeconds: 900 }),
  });

  const code = await runCli(["request-grant", "dtinth/claw"], rt);

  assertEquals(code, 0);
  const output = stdout.join("");
  assertStringIncludes(output, "dtinth/claw");
  assertStringIncludes(output, "safe to post publicly: AB3K9Z");
  assertStringIncludes(
    output,
    ">>> Then, before anything else, start this in the background: claw await-grant the-secret-value\n",
  );
});

Deno.test("request-grant: forwards --reason to the request", async () => {
  let sentBody: unknown;
  const { rt } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_BASE_URL: "https://claw.example.com" },
  });
  rt.fetch = ((_input: string, init?: RequestInit) => {
    sentBody = JSON.parse(init!.body as string);
    return Promise.resolve(jsonResponse({ secret: "s", code: "AB3K9Z", expiresInSeconds: 900 }));
    // deno-lint-ignore no-explicit-any
  }) as any;

  const code = await runCli(["request-grant", "dtinth/claw", "--reason", "fixing a bug"], rt);

  assertEquals(code, 0);
  assertEquals(sentBody, { repo: "dtinth/claw", reason: "fixing a bug" });
});

Deno.test("request-grant: surfaces a server-side rejection (e.g. malformed repo) cleanly", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_BASE_URL: "https://claw.example.com" },
    fetchHandler: () =>
      new Response(JSON.stringify({ error: "not a valid repo" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
  });

  const code = await runCli(["request-grant", "not-a-repo"], rt);

  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "not a valid repo");
});

Deno.test("await-grant: rejects a missing secret argument", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["await-grant"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "usage");
});

Deno.test("await-grant: rejects a non-positive --timeout", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["await-grant", "the-secret", "--timeout", "0"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "--timeout");
});

Deno.test("await-grant: fails cleanly when no claw server is configured", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["await-grant", "the-secret"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "CLAW_BASE_URL");
});

Deno.test("await-grant: once approved, decodes and saves the grant exactly like `claw grant` would", async () => {
  const configDir = await Deno.makeTempDir();
  const token = fakeClawJwt({ sub: "dtinth/claw", perms: { contents: "write" } });
  const { rt, stdout } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_CONFIG_DIR: configDir,
    },
    fetchHandler: () =>
      jsonResponse({ status: "approved", token, expiresAt: "2026-08-15T00:00:00Z" }),
  });

  const code = await runCli(["await-grant", "the-secret"], rt);

  assertEquals(code, 0);
  const saved = JSON.parse(await Deno.readTextFile(`${configDir}/grants.json`));
  assertEquals(saved, { "dtinth/claw": token });
  assertStringIncludes(stdout.join(""), "added the grant for dtinth/claw");
});

// Note: `await-grant`'s --timeout *behavior* (actually timing out, printing
// the next-command line) is NOT exercised here — makeFakeRuntime's `now()` is
// a fixed Date and `sleep()` is a no-op, so a deadline computed from `now()`
// would never be reached and the loop would spin forever. That timing
// behavior is covered instead by await_grant_test.ts's `runAwaitGrant` tests,
// which use an explicit fake clock that actually advances (see
// read.ts/cli.ts's same long-poll --timeout test, which hit the same trap).

// --- resolveUploadFilename ---------------------------------------------------

Deno.test("resolveUploadFilename: --filename wins outright", () => {
  const name = resolveUploadFilename(
    { filename: "renamed.png", keepFilename: true },
    "/tmp/original.jpg",
  );
  assertEquals(name, "renamed.png");
});

Deno.test("resolveUploadFilename: --keep-filename uses the local basename", () => {
  const name = resolveUploadFilename({ keepFilename: true }, "/tmp/original.jpg");
  assertEquals(name, "original.jpg");
});

Deno.test("resolveUploadFilename: defaults to image.ext for an image extension", () => {
  assertEquals(resolveUploadFilename({}, "/tmp/screenshot.png"), "image.png");
  assertEquals(resolveUploadFilename({}, "/tmp/photo.JPEG"), "image.JPEG");
});

Deno.test("resolveUploadFilename: defaults to file.ext for a non-image extension", () => {
  assertEquals(resolveUploadFilename({}, "/tmp/notes.txt"), "file.txt");
  assertEquals(resolveUploadFilename({}, "/tmp/build.log"), "file.log");
});

Deno.test("resolveUploadFilename: defaults to plain file when the path has no extension", () => {
  assertEquals(resolveUploadFilename({}, "/tmp/noext"), "file");
});

// --- claw upload -----------------------------------------------------------
//
// Only the CLI dispatch layer is covered here (arg parsing, filename
// resolution, wiring); the HTTP request shape is upload_client_test.ts's job.

Deno.test("upload: requires a path", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["upload"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "usage");
});

Deno.test("upload: rejects --keep-filename combined with --filename", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["upload", "x.png", "--keep-filename", "--filename", "y.png"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "mutually exclusive");
});

Deno.test("upload: fails cleanly when the local file does not exist", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: { HOME: "/home/dtinth" } });
  const code = await runCli(["upload", "/no/such/file.png"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "no such file");
});

Deno.test("upload: fails cleanly when no claw server is configured", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/x.png`;
  await Deno.writeTextFile(path, "pixels");
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_REPO: "dtinth/claw" },
  });
  const code = await runCli(["upload", path], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "CLAW_BASE_URL");
});

Deno.test("upload: fails cleanly when no repo can be resolved", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/x.png`;
  await Deno.writeTextFile(path, "pixels");
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth", CLAW_BASE_URL: "https://claw.example.com" },
    commandOutputs: { "git remote get-url origin": { code: 1 } },
  });
  const code = await runCli(["upload", path], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "repository");
});

Deno.test("upload: fails cleanly when there is no grant for the repo", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/x.png`;
  await Deno.writeTextFile(path, "pixels");
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${configDir}/grants.json`, JSON.stringify({}));
  const { rt, stderr } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
  });
  const code = await runCli(["upload", path], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "no grant for dtinth/claw");
});

async function seedUploadGrant(rt: Runtime) {
  const configDir = await Deno.makeTempDir();
  rt.env.CLAW_CONFIG_DIR = configDir;
  rt.env.CLAW_CACHE_DIR = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );
}

Deno.test("upload: prints the returned URL on success", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/screenshot.png`;
  await Deno.writeTextFile(path, "pixels");
  const { rt, stdout } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
    },
    fetchHandler: () =>
      jsonResponse({ url: "https://im.example.com/ipfs/bafy/deadbeef.png", cid: "bafy" }),
  });
  await seedUploadGrant(rt);

  const code = await runCli(["upload", path], rt);

  assertEquals(code, 0);
  assertEquals(stdout, ["https://im.example.com/ipfs/bafy/deadbeef.png\n"]);
});

Deno.test("upload: reports the server error and exits 1 on failure", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/screenshot.png`;
  await Deno.writeTextFile(path, "pixels");
  const { rt, stderr } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_REPO: "dtinth/claw",
    },
    fetchHandler: () =>
      new Response(JSON.stringify({ error: "upload storage is not configured" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
  });
  await seedUploadGrant(rt);

  const code = await runCli(["upload", path], rt);

  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "upload storage is not configured");
});

// --- claw setup ----------------------------------------------------------

Deno.test("setup: clears then installs the gh credential helper for github.com", async () => {
  const { rt, commandCalls, stdout } = makeFakeRuntime({
    env: { HOME: "/home/dtinth" },
    commandOutputs: {
      "git config --global --replace-all credential.https://github.com.helper ": { code: 0 },
      "git config --global --add credential.https://github.com.helper !gh auth git-credential": {
        code: 0,
      },
    },
  });
  const code = await runCli(["setup"], rt);
  assertEquals(code, 0);
  assertEquals(commandCalls[0], {
    cmd: "git",
    args: [
      "config",
      "--global",
      "--replace-all",
      "credential.https://github.com.helper",
      "",
    ],
  });
  assertEquals(commandCalls[1], {
    cmd: "git",
    args: [
      "config",
      "--global",
      "--add",
      "credential.https://github.com.helper",
      "!gh auth git-credential",
    ],
  });
  assertStringIncludes(stdout.join(""), "gh auth git-credential");
});

Deno.test("setup: fails if the git config call fails", async () => {
  const { rt } = makeFakeRuntime({
    env: { HOME: "/home/dtinth" },
    commandOutputs: {
      "git config --global --replace-all credential.https://github.com.helper ": { code: 1 },
    },
  });
  const code = await runCli(["setup"], rt);
  assertEquals(code, 1);
});

Deno.test("setup --local: installs a repo-local helper that shells out to `claw token`", async () => {
  const { rt, commandCalls, stdout } = makeFakeRuntime({
    env: { HOME: "/home/dtinth" },
    commandOutputs: {
      "git config --local --replace-all credential.https://github.com.helper ": { code: 0 },
      'git config --local --add credential.https://github.com.helper !f() { echo username=x-access-token; echo "password=$(claw token --repo owner/repo)"; }; f':
        { code: 0 },
    },
  });
  const code = await runCli(["setup", "--local", "--repo", "owner/repo"], rt);
  assertEquals(code, 0);
  assertEquals(commandCalls[0], {
    cmd: "git",
    args: ["config", "--local", "--replace-all", "credential.https://github.com.helper", ""],
  });
  assertEquals(commandCalls[1], {
    cmd: "git",
    args: [
      "config",
      "--local",
      "--add",
      "credential.https://github.com.helper",
      '!f() { echo username=x-access-token; echo "password=$(claw token --repo owner/repo)"; }; f',
    ],
  });
  assertStringIncludes(stdout.join(""), "claw token --repo owner/repo");
});

Deno.test("setup --local: resolves the repo from the git origin remote when --repo is omitted", async () => {
  const { rt, commandCalls } = makeFakeRuntime({
    env: { HOME: "/home/dtinth" },
    commandOutputs: {
      "git remote get-url origin": { code: 0, stdout: "git@github.com:owner/repo.git\n" },
      "git config --local --replace-all credential.https://github.com.helper ": { code: 0 },
      'git config --local --add credential.https://github.com.helper !f() { echo username=x-access-token; echo "password=$(claw token --repo owner/repo)"; }; f':
        { code: 0 },
    },
  });
  const code = await runCli(["setup", "--local"], rt);
  assertEquals(code, 0);
  assertEquals(commandCalls.at(-1), {
    cmd: "git",
    args: [
      "config",
      "--local",
      "--add",
      "credential.https://github.com.helper",
      '!f() { echo username=x-access-token; echo "password=$(claw token --repo owner/repo)"; }; f',
    ],
  });
});

Deno.test("setup --local: fails if the repo can't be resolved", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: { HOME: "/home/dtinth" },
    commandOutputs: {
      "git remote get-url origin": { code: 1 },
    },
  });
  const code = await runCli(["setup", "--local"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "could not determine the repository");
});

Deno.test("setup --local: fails if the git config call fails", async () => {
  const { rt } = makeFakeRuntime({
    env: { HOME: "/home/dtinth" },
    commandOutputs: {
      "git config --local --replace-all credential.https://github.com.helper ": { code: 1 },
    },
  });
  const code = await runCli(["setup", "--local", "--repo", "owner/repo"], rt);
  assertEquals(code, 1);
});

// --- claw doctor -----------------------------------------------------------

Deno.test("doctor: reports ok when everything is configured", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${configDir}/grants.json`, JSON.stringify({ "dtinth/claw": "jwt" }));
  const { rt, stdout } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    commandOutputs: {
      "git config --global --get-all credential.https://github.com.helper": {
        code: 0,
        stdout: "!gh auth git-credential\n",
      },
      "gh --version": { code: 0, stdout: "gh version 2.96.0\n" },
    },
  });
  const code = await runCli(["doctor"], rt);
  assertEquals(code, 0);
  const output = stdout.join("");
  assertMatch(output, /grants file: 1 repo/);
  assertMatch(output, /gh auth git-credential/);
});

Deno.test("doctor: fails when the credential helper is missing", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${configDir}/grants.json`, JSON.stringify({ "dtinth/claw": "jwt" }));
  const { rt } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    commandOutputs: {
      "git config --global --get-all credential.https://github.com.helper": { code: 1 },
      "gh --version": { code: 0, stdout: "gh version 2.96.0\n" },
    },
  });
  const code = await runCli(["doctor"], rt);
  assertEquals(code, 1);
});

Deno.test("doctor: accepts gh's own absolute-path credential helper (regression: mise-installed gh false alarm)", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${configDir}/grants.json`, JSON.stringify({ "dtinth/claw": "jwt" }));
  const { rt, stdout } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    commandOutputs: {
      "git config --global --get-all credential.https://github.com.helper": {
        code: 0,
        stdout: "!/home/dtinth/.local/share/mise/installs/gh/2.96.0/bin/gh auth git-credential\n",
      },
      "gh --version": { code: 0, stdout: "gh version 2.96.0\n" },
    },
  });
  const code = await runCli(["doctor"], rt);
  assertEquals(code, 0);
  assertMatch(stdout.join(""), /ok\s+git credential helper \(global\)/);
});

Deno.test("doctor: accepts a repo-local `claw token`-based credential helper", async () => {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${configDir}/grants.json`, JSON.stringify({ "dtinth/claw": "jwt" }));
  const { rt, stdout } = makeFakeRuntime({
    env: {
      HOME: "/home/dtinth",
      CLAW_BASE_URL: "https://claw.example.com",
      CLAW_CONFIG_DIR: configDir,
      CLAW_CACHE_DIR: await Deno.makeTempDir(),
    },
    commandOutputs: {
      "git config --global --get-all credential.https://github.com.helper": { code: 1 },
      "git config --local --get-all credential.https://github.com.helper": {
        code: 0,
        stdout:
          '!f() { echo username=x-access-token; echo "password=$(claw token --repo owner/repo)"; }; f\n',
      },
      "gh --version": { code: 0, stdout: "gh version 2.96.0\n" },
    },
  });
  const code = await runCli(["doctor"], rt);
  assertEquals(code, 0);
  assertMatch(stdout.join(""), /ok\s+git credential helper \(local\)/);
});

// --- help / unknown --------------------------------------------------------

Deno.test("no command prints help and exits 0", async () => {
  const { rt, stdout } = makeFakeRuntime({ env: {} });
  const code = await runCli([], rt);
  assertEquals(code, 0);
  assertStringIncludes(stdout.join(""), "claw");
});

Deno.test("unknown command exits 1 with help text", async () => {
  const { rt, stderr } = makeFakeRuntime({ env: {} });
  const code = await runCli(["frobnicate"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "frobnicate");
});

// --- proxy mode -----------------------------------------------------------

async function proxyModeEnv(extra: Record<string, string> = {}) {
  const configDir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${configDir}/grants.json`,
    JSON.stringify({ "dtinth/claw": "the.jwt" }),
  );
  return {
    HOME: "/home/dtinth",
    CLAW_BASE_URL: "https://claw.example.com",
    CLAW_CONFIG_DIR: configDir,
    CLAW_CACHE_DIR: await Deno.makeTempDir(),
    CLAUDE_CODE_REMOTE: "true",
    ...extra,
  };
}

Deno.test("exec (proxy mode): points gh and git at the claw server, mints nothing", async () => {
  const { rt, spawnCalls, fetchCalls } = makeFakeRuntime({
    env: await proxyModeEnv({ CLAW_REPO: "dtinth/claw" }),
  });
  const code = await runCli(["exec", "--", "gh", "pr", "view"], rt);
  assertEquals(code, 0);
  assertEquals(fetchCalls, []);
  const env = spawnCalls[0]!.env;
  assertEquals(env.GH_HOST, "claw.example.com");
  assertEquals(env.GH_ENTERPRISE_TOKEN, "the.jwt");
  assertEquals(env.GH_REPO, "claw.example.com/dtinth/claw");
  assertEquals(env.GH_TOKEN, undefined);
  assertEquals(env.GIT_CONFIG_KEY_0, "url.https://claw.example.com/dtinth/claw.git.insteadOf");
});

Deno.test("exec (proxy mode): CLAW_PROXY=0 falls back to minting a GH_TOKEN", async () => {
  const { rt, spawnCalls } = makeFakeRuntime({
    env: await proxyModeEnv({ CLAW_REPO: "dtinth/claw", CLAW_PROXY: "0" }),
    fetchHandler: () =>
      jsonResponse({
        token: "ghs_execd",
        expires_at: "2026-07-21T01:00:00Z",
        repository: "dtinth/claw",
        permissions: {},
      }),
  });
  await runCli(["exec", "--", "git", "push"], rt);
  assertEquals(spawnCalls[0]!.env.GH_TOKEN, "ghs_execd");
  assertEquals(spawnCalls[0]!.env.GH_HOST, undefined);
});

Deno.test("exec (proxy mode): the repo resolves from an origin remote on the claw host", async () => {
  const { rt, spawnCalls } = makeFakeRuntime({
    env: await proxyModeEnv(),
    commandOutputs: {
      "git remote get-url origin": {
        code: 0,
        stdout: "https://claw.example.com/dtinth/claw.git\n",
      },
    },
  });
  const code = await runCli(["exec", "--", "git", "push"], rt);
  assertEquals(code, 0);
  assertEquals(spawnCalls[0]!.env.CLAW_REPO, "dtinth/claw");
});

Deno.test("token (proxy mode): prints the grant JWT, which is what the proxy takes", async () => {
  const { rt, stdout, fetchCalls } = makeFakeRuntime({
    env: await proxyModeEnv({ CLAW_REPO: "dtinth/claw" }),
  });
  const code = await runCli(["token"], rt);
  assertEquals(code, 0);
  assertEquals(stdout.join(""), "the.jwt\n");
  assertEquals(fetchCalls, []);
});

Deno.test("setup (proxy mode): nothing to do globally, touches no git config", async () => {
  const { rt, commandCalls, stdout } = makeFakeRuntime({ env: await proxyModeEnv() });
  const code = await runCli(["setup"], rt);
  assertEquals(code, 0);
  assertEquals(commandCalls, []);
  assertStringIncludes(stdout.join(""), "claw setup --local");
});

Deno.test("setup --local (proxy mode): rewrites this repo's remotes and installs the proxy's helper", async () => {
  const helper =
    '!f() { test "$1" = get || return 0; echo username=x-claw-grant; echo "password=$(claw token --repo dtinth/claw)"; }; f';
  const key = "url.https://claw.example.com/dtinth/claw.git.insteadOf";
  const credKey = "credential.https://claw.example.com.helper";
  const calls = [
    `git config --local --replace-all ${key} https://github.com/dtinth/claw.git`,
    `git config --local --add ${key} https://github.com/dtinth/claw`,
    `git config --local --add ${key} git@github.com:dtinth/claw.git`,
    `git config --local --add ${key} git@github.com:dtinth/claw`,
    `git config --local --replace-all ${credKey} `,
    `git config --local --add ${credKey} ${helper}`,
  ];
  const { rt, commandCalls } = makeFakeRuntime({
    env: await proxyModeEnv(),
    commandOutputs: Object.fromEntries(calls.map((c) => [c, { code: 0 }])),
  });
  const code = await runCli(["setup", "--local", "--repo", "dtinth/claw"], rt);
  assertEquals(code, 0);
  assertEquals(commandCalls.map((c) => [c.cmd, ...c.args].join(" ")), calls);
});

Deno.test("setup --local (proxy mode): stops at the first failing git config call", async () => {
  const { rt, commandCalls, stderr } = makeFakeRuntime({ env: await proxyModeEnv() });
  const code = await runCli(["setup", "--local", "--repo", "dtinth/claw"], rt);
  assertEquals(code, 1);
  assertEquals(commandCalls.length, 1);
  assertStringIncludes(stderr.join(""), "git config");
});

Deno.test("setup --local (proxy mode): refuses an http server, which gh can't use", async () => {
  const { rt, stderr } = makeFakeRuntime({
    env: await proxyModeEnv({ CLAW_BASE_URL: "http://localhost:8000" }),
  });
  const code = await runCli(["setup", "--local", "--repo", "dtinth/claw"], rt);
  assertEquals(code, 1);
  assertStringIncludes(stderr.join(""), "https");
});

Deno.test("doctor (proxy mode): reports the mode and checks git is new enough, not the github.com helper", async () => {
  const { rt, stdout, commandCalls } = makeFakeRuntime({
    env: await proxyModeEnv(),
    commandOutputs: {
      "git --version": { code: 0, stdout: "git version 2.43.0\n" },
      "gh --version": { code: 0, stdout: "gh version 2.89.0\n" },
    },
  });
  const code = await runCli(["doctor"], rt);
  assertEquals(code, 0);
  const output = stdout.join("");
  assertMatch(output, /mode: proxy/);
  assertMatch(output, /proxy host: claw\.example\.com/);
  assertEquals(
    commandCalls.some((c) => c.args.includes("credential.https://github.com.helper")),
    false,
  );
});

Deno.test("doctor (proxy mode): fails on a git too old for GIT_CONFIG_COUNT", async () => {
  const { rt, stdout } = makeFakeRuntime({
    env: await proxyModeEnv(),
    commandOutputs: {
      "git --version": { code: 0, stdout: "git version 2.30.2\n" },
      "gh --version": { code: 0, stdout: "gh version 2.89.0\n" },
    },
  });
  const code = await runCli(["doctor"], rt);
  assertEquals(code, 1);
  assertMatch(stdout.join(""), /too old for proxy mode/);
});
