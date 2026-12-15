import { assertEquals, assertThrows } from "@std/assert";
import {
  ENV_CREDENTIAL_HELPER,
  proxyExecEnv,
  proxyHost,
  ProxyModeError,
  resolveProxyMode,
} from "./proxy_mode.ts";

Deno.test("resolveProxyMode: off by default", () => {
  assertEquals(resolveProxyMode({}).enabled, false);
});

Deno.test("resolveProxyMode: on inside Claude Code on the web", () => {
  assertEquals(resolveProxyMode({ CLAUDE_CODE_REMOTE: "true" }).enabled, true);
});

Deno.test("resolveProxyMode: CLAW_PROXY wins either way", () => {
  assertEquals(resolveProxyMode({ CLAW_PROXY: "1" }).enabled, true);
  assertEquals(resolveProxyMode({ CLAW_PROXY: "on" }).enabled, true);
  assertEquals(resolveProxyMode({ CLAW_PROXY: "0", CLAUDE_CODE_REMOTE: "true" }).enabled, false);
  assertEquals(
    resolveProxyMode({ CLAW_PROXY: "false", CLAUDE_CODE_REMOTE: "true" }).enabled,
    false,
  );
});

Deno.test("proxyHost: the host of an https server at the root", () => {
  assertEquals(proxyHost("https://claw.example.com"), "claw.example.com");
  assertEquals(proxyHost("https://claw.example.com/"), "claw.example.com");
  assertEquals(proxyHost("https://claw.example.com:8443"), "claw.example.com:8443");
});

Deno.test("proxyHost: refuses http and a server under a path (gh can't use either)", () => {
  assertThrows(() => proxyHost("http://localhost:8000"), ProxyModeError, "https");
  assertThrows(() => proxyHost("https://example.com/claw"), ProxyModeError, "root");
  assertThrows(() => proxyHost("not a url"), ProxyModeError);
});

Deno.test("proxyExecEnv: points gh at the proxy as an Enterprise host, with the JWT", () => {
  const env = proxyExecEnv({
    baseUrl: "https://claw.example.com",
    repo: "dtinth/claw",
    jwt: "the.jwt",
    env: {},
  });
  assertEquals(env.GH_HOST, "claw.example.com");
  assertEquals(env.GH_ENTERPRISE_TOKEN, "the.jwt");
  assertEquals(env.GH_REPO, "claw.example.com/dtinth/claw");
  assertEquals(env.CLAW_REPO, "dtinth/claw");
});

Deno.test("proxyExecEnv: rewrites the repo's github.com remotes and resets the proxy's credential helpers", () => {
  const env = proxyExecEnv({
    baseUrl: "https://claw.example.com",
    repo: "dtinth/claw",
    jwt: "the.jwt",
    env: {},
  });
  const count = Number(env.GIT_CONFIG_COUNT);
  const pairs = Array.from(
    { length: count },
    (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]],
  );
  assertEquals(pairs, [
    [
      "url.https://claw.example.com/dtinth/claw.git.insteadOf",
      "https://github.com/dtinth/claw.git",
    ],
    ["url.https://claw.example.com/dtinth/claw.git.insteadOf", "https://github.com/dtinth/claw"],
    ["url.https://claw.example.com/dtinth/claw.git.insteadOf", "git@github.com:dtinth/claw.git"],
    ["url.https://claw.example.com/dtinth/claw.git.insteadOf", "git@github.com:dtinth/claw"],
    ["credential.https://claw.example.com.helper", ""],
    ["credential.https://claw.example.com.helper", ENV_CREDENTIAL_HELPER],
  ]);
});

Deno.test("proxyExecEnv: appends after git config the environment already passes", () => {
  const env = proxyExecEnv({
    baseUrl: "https://claw.example.com",
    repo: "dtinth/claw",
    jwt: "the.jwt",
    env: { GIT_CONFIG_COUNT: "3" },
  });
  assertEquals(env.GIT_CONFIG_COUNT, "9");
  assertEquals(env.GIT_CONFIG_KEY_0, undefined);
  assertEquals(env.GIT_CONFIG_KEY_3, "url.https://claw.example.com/dtinth/claw.git.insteadOf");
  assertEquals(env.GIT_CONFIG_KEY_8, "credential.https://claw.example.com.helper");
});

Deno.test("ENV_CREDENTIAL_HELPER answers git's `get` with the JWT, and nothing else", async () => {
  const run = async (action: string) => {
    const { stdout } = await new Deno.Command("sh", {
      args: ["-c", `${ENV_CREDENTIAL_HELPER.slice(1)} "$@"`, "sh", action],
      env: { GH_ENTERPRISE_TOKEN: "the.jwt" },
      stdout: "piped",
    }).output();
    return new TextDecoder().decode(stdout);
  };
  assertEquals(await run("get"), "username=x-claw-grant\npassword=the.jwt\n");
  assertEquals(await run("store"), "");
  assertEquals(await run("erase"), "");
});
