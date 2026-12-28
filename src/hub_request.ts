/**
 * How claw knows that a request comes from the hub: it is signed with `EVENT_FORWARD_SECRET`, which
 * both sides have. A pass alone opens nothing, so a copy of the hub's database can't post comments.
 */
import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signs a request from the hub. The path is part of what is signed, so a signed GitHub event, which
 * uses the same secret, can't be replayed here, nor one request as another.
 */
export function signHubRequest(secret: string, path: string, body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(`${path}\n${body}`).digest("hex");
}

export function verifyHubRequest(
  secret: string,
  path: string,
  body: string,
  header: string | undefined,
): boolean {
  const received = Buffer.from(header ?? "");
  const expected = Buffer.from(signHubRequest(secret, path, body));
  return received.length === expected.length && timingSafeEqual(received, expected);
}
