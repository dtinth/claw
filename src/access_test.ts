import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  AccessList,
  AccessListError,
  isLostOnDeploy,
  openAccessList,
  PassBlockedError,
  PassError,
} from "./access.ts";
import { ClawJwtError, createClawJwt } from "./jwt.ts";

const SECRET = "jwt-secret";
const DAY = 86_400_000;
const PARAMS = {
  repo: "dtinth/claw",
  permissions: { contents: "write" },
  ttlSeconds: 14 * 86_400,
  label: "fix the layout",
} as const;
const PLACE = { repo: "dtinth/claw", issue: 5 };

/** A list whose clock starts at the real time, because the expiry of a JWT goes by that. */
function world() {
  const db = new DatabaseSync(":memory:");
  let clock = Date.now();
  const open = () => new AccessList({ open: () => db, jwtSecret: SECRET, now: () => clock });
  return { db, open, access: open(), advance: (ms: number) => clock += ms, now: () => clock };
}

Deno.test("a grant from the list works until it is cancelled, and the others go on", async () => {
  const { access } = world();
  const { jwt, grant } = await access.makeGrant(PARAMS);
  const other = await access.makeGrant({ ...PARAMS, repo: "dtinth/hub" });
  assertEquals(await access.checkGrant(jwt), grant);
  assertEquals(access.cancelGrant(grant.jti), true);
  await assertRejects(() => access.checkGrant(jwt), ClawJwtError, "cancelled");
  assertEquals((await access.checkGrant(other.jwt)).repo, "dtinth/hub");
  assertEquals(access.cancelGrant(grant.jti), false);
});

Deno.test("a signature isn't enough: the grant has to be in the list", async () => {
  const { access } = world();
  const unlisted = await createClawJwt({
    ...PARAMS,
    now: new Date("2027-01-01T00:00:00Z"),
    ttlSeconds: 100 * 365 * 86_400,
  }, SECRET);
  await assertRejects(() => access.checkGrant(unlisted), ClawJwtError, "isn't in claw's list");
  assertEquals(access.read().grants, []);
});

Deno.test("a grant from before 2027 joins the list when it is used, and can then be cancelled", async () => {
  const { access } = world();
  const old = await createClawJwt({
    ...PARAMS,
    now: new Date("2026-12-31T23:59:59Z"),
    ttlSeconds: 100 * 365 * 86_400,
  }, SECRET);
  assertEquals((await access.checkGrant(old)).repo, "dtinth/claw");
  await access.checkGrant(old);
  const [listed, ...rest] = access.read().grants;
  assertEquals(rest, []);
  assertEquals(listed!.log.map(({ event }) => event), ["joined"]);
  access.cancelGrant(listed!.id);
  await assertRejects(() => access.checkGrant(old), ClawJwtError, "cancelled");
});

Deno.test("the list says when a grant was last used, and when it last made a GitHub token", async () => {
  const { access, advance, now } = world();
  const { jwt, grant } = await access.makeGrant(PARAMS);
  const read = () => access.read().grants[0]!;
  assertEquals([read().usedAt, read().tokenAt, read().tokenUntil], [null, null, null]);

  advance(60_000);
  await access.checkGrant(jwt);
  access.tokenMade(grant);
  const first = new Date(now());
  assertEquals([read().usedAt, read().tokenAt, read().tokenUntil], [first, first, null]);

  advance(60_000);
  await access.checkGrant(jwt);
  access.tokenMade(grant, "2027-02-01T00:00:00Z");
  access.tokenMade(grant); // one that stays in claw doesn't hide the one that went out
  assertEquals([read().usedAt, read().tokenUntil], [
    new Date(now()),
    new Date("2027-02-01T00:00:00Z"),
  ]);

  access.tokenRefused(grant, new Error("not installed"));
  assertEquals(read().log.map(({ event, error }) => [event, error]), [
    ["token", "not installed"],
    ["token", null],
    ["token", null],
    ["token", null],
    ["approved", null],
  ]);
  assertEquals(read().log[0]!.permissions, "contents:write");
});

Deno.test("a pass is good for one issue, and Cancel holds for every pass of that issue", () => {
  const { access } = world();
  const passes = [access.makePass(PLACE), access.makePass(PLACE)];
  const other = access.makePass({ ...PLACE, issue: 6 });
  assertEquals(passes.map((pass) => access.checkPass(pass)), [PLACE, PLACE]);
  assertEquals(access.read().places.length, 2);

  // GitHub's names don't care about case, so Cancel doesn't either.
  assertEquals(access.cancelPasses({ repo: "DTinth/Claw", issue: 5 }), true);
  for (const pass of passes) assertThrows(() => access.checkPass(pass), PassError);
  assertThrows(() => access.makePass(PLACE), PassBlockedError);
  assertEquals(access.checkPass(other).issue, 6);

  assertEquals(access.allowPasses(PLACE), true);
  assertThrows(() => access.checkPass(passes[0]!), PassError);
  assertEquals(access.checkPass(access.makePass(PLACE)), PLACE);
});

Deno.test("a pass needs a real repository and issue", () => {
  const { access } = world();
  assertThrows(() => access.makePass({ repo: "claw", issue: 5 }), PassError);
  for (const issue of [0, -1, 1.5, NaN]) {
    assertThrows(() => access.makePass({ ...PLACE, issue }), PassError);
  }
});

Deno.test("the file holds nothing that opens anything", async () => {
  const { access, db } = world();
  const { jwt } = await access.makeGrant(PARAMS);
  const pass = access.makePass(PLACE);
  await access.checkGrant(jwt);
  access.checkPass(pass);
  const tables = ["grants", "passes", "log"].map((name) =>
    db.prepare(`SELECT * FROM ${name}`).all()
  );
  const file = JSON.stringify(tables);
  for (const secret of [pass, pass.slice("clawpass_".length), ...jwt.split(".").slice(1), SECRET]) {
    assertEquals(file.includes(secret), false);
  }
});

Deno.test("the list outlives a restart, and lets go of a grant a month after its end", async () => {
  const { access, open, advance } = world();
  const { jwt, grant } = await access.makeGrant(PARAMS);
  access.cancelGrant(grant.jti);
  advance(43 * DAY);
  await assertRejects(() => open().checkGrant(jwt), ClawJwtError, "cancelled");
  advance(2 * DAY);
  assertEquals(open().read().grants, []);
});

Deno.test("the log keeps the newest 10,000 rows", () => {
  const { access, db } = world();
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10500)
    INSERT INTO log (at, event, repo, issue) SELECT i, 'comment', 'a/b', 1 FROM n`);
  access.commentPosted(PLACE, "https://github.com/dtinth/claw/issues/5#issuecomment-1");
  assertEquals(db.prepare("SELECT count(*) AS n, min(id) AS first FROM log").get(), {
    __proto__: null,
    n: 10_000,
    first: 502,
  } as unknown as Record<string, number>);
});

Deno.test("a full disk doesn't stop a grant that is in the list", async () => {
  const { access, db } = world();
  const { jwt, grant } = await access.makeGrant(PARAMS);
  const pass = access.makePass(PLACE);
  db.exec("PRAGMA query_only = 1");
  const original = console.error;
  const errors: unknown[] = [];
  console.error = (line: unknown) => errors.push(line);
  try {
    assertEquals(await access.checkGrant(jwt), grant);
    access.tokenMade(grant);
    assertEquals(access.checkPass(pass), PLACE);
  } finally {
    console.error = original;
  }
  assertEquals(errors.length, 4);
  // But what has to be written isn't lost without a word.
  await assertRejects(() => access.makeGrant(PARAMS), AccessListError);
  assertThrows(() => access.cancelGrant(grant.jti), AccessListError);
});

Deno.test("without its file, claw refuses everything and says why", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { jwt } = await openAccessList({ dir: `${dir}/new`, jwtSecret: SECRET }).makeGrant(
      PARAMS,
    );
    const reopened = openAccessList({ dir: `${dir}/new`, jwtSecret: SECRET });
    assertEquals([reopened.problem, reopened.read().grants.length], [null, 1]);

    await Deno.writeTextFile(
      `${dir}/new/claw.db`,
      "this is not a database, whatever its name says",
    );
    const broken = openAccessList({ dir: `${dir}/new`, jwtSecret: SECRET });
    assertStringIncludes(broken.problem ?? "", "not a database");
    await assertRejects(() => broken.checkGrant(jwt), AccessListError);
    await assertRejects(() => broken.makeGrant(PARAMS), AccessListError);
    assertThrows(() => broken.checkPass("clawpass_x"), AccessListError);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("in a container, the list has to be on a volume", () => {
  const stat = (devices: Record<string, number>) => (path: string) => {
    const dev = devices[path];
    if (dev === undefined) throw new Deno.errors.NotFound(path);
    return { dev };
  };
  assertEquals(isLostOnDeploy("/data", stat({ "/.dockerenv": 1, "/": 1, "/data": 1 })), true);
  assertEquals(isLostOnDeploy("/data", stat({ "/.dockerenv": 1, "/": 1, "/data": 2 })), false);
  assertEquals(isLostOnDeploy("data", stat({ "/": 1, data: 1 })), false);
});
