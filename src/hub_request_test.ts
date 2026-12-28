import { assertEquals } from "@std/assert";
import { signHubRequest, verifyHubRequest } from "./hub_request.ts";

Deno.test("a signature counts for one body at one address", () => {
  const signature = signHubRequest("shared", "/api/passes", "{}");
  assertEquals(verifyHubRequest("shared", "/api/passes", "{}", signature), true);
  assertEquals(verifyHubRequest("shared", "/api/passes/comments", "{}", signature), false);
  assertEquals(verifyHubRequest("shared", "/api/passes", "{ }", signature), false);
  assertEquals(verifyHubRequest("other", "/api/passes", "{}", signature), false);
  assertEquals(verifyHubRequest("shared", "/api/passes", "{}", undefined), false);
});
