/**
 * Comment passes: a pass lets its holder comment on one issue or pull request as the bot, and
 * nothing else. It has no expiry, so an agent that answers through the hub isn't cut off when its
 * grant ends.
 *
 * claw stores nothing about a pass. It is a JWT signed with a secret of its own, so it can never
 * stand in for a grant, and changing that secret cancels every pass while the grants go on working.
 *
 * A pass alone opens nothing: each request that uses one is also signed with the secret that claw
 * shares with the hub. So a copy of the hub's database can't post, and neither can that secret.
 */
import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { parseRepo } from "./github/repo.ts";

const ISSUER = "claw-pass";
const ALG = "HS256";

/** The one place that a pass lets its holder comment on. */
export interface CommentPass {
  /** `owner/repo`. */
  repo: string;
  /** Issue or pull request number. */
  issue: number;
  /** The pass's id, for the log. */
  jti: string;
}

/** Thrown when a pass can't be made, or isn't one of ours. */
export class PassError extends Error {
  override name = "PassError";
}

const key = (secret: string) => new TextEncoder().encode(secret);

function isIssueNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export async function createPass(
  params: { repo: string; issue: number },
  secret: string,
): Promise<string> {
  try {
    parseRepo(params.repo);
  } catch (error) {
    throw new PassError(error instanceof Error ? error.message : String(error));
  }
  if (!isIssueNumber(params.issue)) throw new PassError("issue must be a positive integer");
  return await new SignJWT({ issue: params.issue })
    .setProtectedHeader({ alg: ALG, typ: "JWT" })
    .setIssuer(ISSUER)
    .setSubject(params.repo)
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .sign(key(secret));
}

export async function verifyPass(pass: string, secret: string): Promise<CommentPass> {
  let payload;
  try {
    ({ payload } = await jwtVerify(pass, key(secret), { issuer: ISSUER, algorithms: [ALG] }));
  } catch {
    throw new PassError("the pass isn't valid, or was cancelled");
  }
  const { sub, jti, issue } = payload;
  if (!sub || !jti || !isIssueNumber(issue)) throw new PassError("the pass is malformed");
  return { repo: sub, issue, jti };
}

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
