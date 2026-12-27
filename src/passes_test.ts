import { assertEquals, assertRejects } from "@std/assert";
import { createClawJwt, verifyClawJwt } from "./jwt.ts";
import { createPass, PassError, signHubRequest, verifyHubRequest, verifyPass } from "./passes.ts";

const SECRET = "p".repeat(32);

Deno.test("a pass names one issue and never expires", async () => {
  const pass = await createPass({ repo: "dtinth/claw", issue: 5 }, SECRET);
  const { repo, issue } = await verifyPass(pass, SECRET);
  assertEquals({ repo, issue }, { repo: "dtinth/claw", issue: 5 });
  const payload = JSON.parse(atob(pass.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  assertEquals("exp" in payload, false);
});

Deno.test("another secret cancels every pass", async () => {
  const pass = await createPass({ repo: "dtinth/claw", issue: 5 }, SECRET);
  await assertRejects(() => verifyPass(pass, "q".repeat(32)), PassError);
  await assertRejects(() => verifyPass("nonsense", SECRET), PassError);
});

Deno.test("a pass isn't a grant and a grant isn't a pass, even with one secret for both", async () => {
  const pass = await createPass({ repo: "dtinth/claw", issue: 5 }, SECRET);
  await assertRejects(() => verifyClawJwt(pass, SECRET));
  const grant = await createClawJwt(
    { repo: "dtinth/claw", permissions: { issues: "write" }, ttlSeconds: 60 },
    SECRET,
  );
  await assertRejects(() => verifyPass(grant, SECRET), PassError);
});

Deno.test("a pass needs a real repository and issue", async () => {
  await assertRejects(() => createPass({ repo: "claw", issue: 5 }, SECRET), PassError);
  for (const issue of [0, -1, 1.5, NaN]) {
    await assertRejects(() => createPass({ repo: "dtinth/claw", issue }, SECRET), PassError);
  }
});

Deno.test("a signature counts for one body at one address", () => {
  const signature = signHubRequest("shared", "/api/passes", "{}");
  assertEquals(verifyHubRequest("shared", "/api/passes", "{}", signature), true);
  assertEquals(verifyHubRequest("shared", "/api/passes/comments", "{}", signature), false);
  assertEquals(verifyHubRequest("shared", "/api/passes", "{ }", signature), false);
  assertEquals(verifyHubRequest("other", "/api/passes", "{}", signature), false);
  assertEquals(verifyHubRequest("shared", "/api/passes", "{}", undefined), false);
});
