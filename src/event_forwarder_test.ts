import { assertEquals, assertStringIncludes } from "@std/assert";
import { createEventForwarder, MAX_WAITING_BYTES, RETRY_DELAYS_MS } from "./event_forwarder.ts";
import { verifyWebhookSignature } from "./webhook.ts";

const config = { url: "https://hub.example.com/events/github", secret: "shared" };
const event = { name: "issue_comment", delivery: "d-1", body: '{"action":"created","ก":1}' };

/** A service that gives one answer after another, and what it was sent. */
function service(...answers: (number | Error)[]) {
  const requests: Request[] = [];
  const waits: number[] = [];
  const logs: string[] = [];
  const forwarder = createEventForwarder(config, {
    fetch: (input, init) => {
      requests.push(new Request(input, init));
      const answer = answers[Math.min(requests.length, answers.length) - 1]!;
      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve(new Response(null, { status: answer }));
    },
    wait: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    log: (message) => logs.push(message),
  });
  return { forwarder, requests, waits, logs };
}

/** Let the background work finish. Every wait in these tests is instant. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

Deno.test("an event is forwarded unchanged, signed the way GitHub signs", async () => {
  const { forwarder, requests, waits, logs } = service(200);
  forwarder.forward(event);
  await settle();
  assertEquals(requests.length, 1);
  const request = requests[0]!;
  const body = await request.text();
  assertEquals(request.url, config.url);
  assertEquals(request.method, "POST");
  assertEquals(request.redirect, "manual");
  assertEquals(body, event.body);
  assertEquals(request.headers.get("x-github-event"), "issue_comment");
  assertEquals(request.headers.get("x-github-delivery"), "d-1");
  assertEquals(
    verifyWebhookSignature("shared", body, request.headers.get("x-hub-signature-256")),
    true,
  );
  assertEquals([waits, logs], [[], []]);
});

Deno.test("a deploy of the service is waited out: refused, proxy errors, then taken", async () => {
  const { forwarder, requests, waits, logs } = service(new Error("refused"), 502, 404, 200);
  forwarder.forward(event);
  await settle();
  assertEquals(requests.length, 4);
  assertEquals(waits, [1000, 2000, 4000]);
  assertEquals(logs, []);
});

Deno.test("a service that stays down gets about two minutes, then one line in the log", async () => {
  const { forwarder, requests, waits, logs } = service(503);
  forwarder.forward(event);
  await settle();
  assertEquals(requests.length, RETRY_DELAYS_MS.length + 1);
  assertEquals(waits.reduce((a, b) => a + b), 122_000);
  assertEquals(logs.length, 1);
  assertStringIncludes(logs[0]!, "issue_comment d-1 after 9 tries: HTTP 503");
  assertEquals(logs[0]!.includes("shared"), false);
});

Deno.test("a service that says no isn't asked again", async () => {
  for (const status of [400, 401, 413]) {
    const { forwarder, requests, logs } = service(status);
    forwarder.forward(event);
    await settle();
    assertEquals(requests.length, 1);
    assertStringIncludes(logs[0]!, `after 1 try: HTTP ${status}`);
  }
});

Deno.test("events beyond the memory limit are dropped with a line in the log, and room comes back", async () => {
  const logs: string[] = [];
  let taken = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => release = resolve);
  const forwarder = createEventForwarder(config, {
    fetch: async () => {
      await held;
      taken++;
      return new Response(null, { status: 200 });
    },
    log: (message) => logs.push(message),
  });
  const large = { ...event, body: "x".repeat(MAX_WAITING_BYTES - 10) };
  forwarder.forward(large);
  forwarder.forward(event);
  assertStringIncludes(logs[0]!, "too many events are waiting");
  release();
  await settle();
  forwarder.forward(event);
  await settle();
  assertEquals(taken, 2);
  assertEquals(logs.length, 1);
});
