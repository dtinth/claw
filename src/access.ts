/**
 * The list of everything that gives long-lived access: the grants that agents hold, and the passes
 * that let the hub comment on one issue as the bot. It is a SQLite file, so that each of them can be
 * seen and cancelled on its own. A grant or a pass that isn't in the list opens nothing.
 *
 * - **A grant** is a claw JWT (`jwt.ts`), because the CLI reads the repository and the expiry out of
 *   it. The list has its id. Both have to be right: the signature, and the entry in the list.
 * - **A pass** is a random value without an expiry. The list has its SHA-256.
 *
 * So a copy of the file opens nothing. The log beside them holds no secret and no comment text.
 *
 * If the file can't be used, grants and passes are refused with an {@link AccessListError}, and the
 * rest of claw goes on working. Nothing falls back to a list that would be gone after a restart.
 */
import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { parseRepo } from "./github/repo.ts";
import {
  type ClawGrant,
  ClawJwtError,
  createClawJwt,
  type CreateClawJwtParams,
  verifyClawJwt,
} from "./jwt.ts";
import { formatPermissions } from "./permissions.ts";

/**
 * Grants made before claw kept a list. They go on working, and join the list when they are first
 * used. This can go once those that are still in use have joined, from the middle of January 2027:
 * the ones that agents asked for lasted 14 days.
 */
const LISTED_SINCE = new Date("2027-01-01T00:00:00Z");

const MINUTE_MS = 60_000;
/** How long the list still shows a grant that has ended. */
const KEEP_ENDED_MS = 30 * 24 * 60 * MINUTE_MS;
const MAX_LOG_ROWS = 10_000;
const LOG_ROWS_SHOWN = 20;

/** The file can't be read or written, so nobody can tell what is still allowed. */
export class AccessListError extends Error {
  override name = "AccessListError";
}

/** A pass can't be made, or isn't in the list. */
export class PassError extends Error {
  override name = "PassError";
}

/** The owner cancelled comments on this issue, so there are no new passes for it. */
export class PassBlockedError extends PassError {
  override name = "PassBlockedError";
}

/** The one place that a pass allows comments on. */
export interface PassPlace {
  /** `owner/repo`. */
  repo: string;
  /** Issue or pull request number. */
  issue: number;
}

export type AccessEvent =
  | "approved" // the owner made a grant
  | "joined" // a grant from before the list was used for the first time
  | "token" // a GitHub token was made for a grant, or `error` says why not
  | "pass" // the hub got a pass
  | "comment" // a comment went out with a pass, or `error` says why not
  | "cancelled"
  | "allowed"; // passes for this issue can be made again

export interface LogEntry {
  at: Date;
  event: AccessEvent;
  permissions: string | null;
  url: string | null;
  error: string | null;
}

export interface ListedGrant {
  id: string;
  repo: string;
  permissions: string;
  label: string;
  madeAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  /** When a GitHub token was last made for it. */
  tokenAt: Date | null;
  /** When the last GitHub token that the agent got itself stops working. claw can't take it back. */
  tokenUntil: Date | null;
  cancelledAt: Date | null;
  log: LogEntry[];
}

/** All passes for one issue, which are seen and cancelled as one. */
export interface ListedPlace extends PassPlace {
  madeAt: Date;
  usedAt: Date | null;
  cancelledAt: Date | null;
  log: LogEntry[];
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS grants (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    permissions TEXT NOT NULL,
    label TEXT NOT NULL,
    made_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    token_at INTEGER,
    token_until INTEGER,
    cancelled_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS passes (
    hash TEXT PRIMARY KEY,
    repo TEXT NOT NULL COLLATE NOCASE,
    issue INTEGER NOT NULL,
    made_at INTEGER NOT NULL,
    used_at INTEGER,
    cancelled_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    event TEXT NOT NULL,
    grant_id TEXT,
    repo TEXT NOT NULL COLLATE NOCASE,
    issue INTEGER,
    permissions TEXT,
    url TEXT,
    error TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS log_by_grant ON log (grant_id, id);
  CREATE INDEX IF NOT EXISTS log_by_place ON log (repo, issue, id);
`;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const date = (value: unknown) => typeof value === "number" ? new Date(value) : null;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

type LogDetails = Partial<Pick<LogEntry, "permissions" | "url" | "error">>;

export class AccessList {
  readonly #db: DatabaseSync | null = null;
  readonly #jwtSecret: string;
  readonly #now: () => number;
  /** Why the list can't be used, for the dashboard. */
  readonly problem: string | null = null;

  /** `open` returns the database, or throws the reason why there is none. */
  constructor(options: { open: () => DatabaseSync; jwtSecret: string; now?: () => number }) {
    this.#jwtSecret = options.jwtSecret;
    this.#now = options.now ?? Date.now;
    try {
      const db = options.open();
      db.exec("PRAGMA busy_timeout = 5000"); // two copies of claw overlap during a deploy
      db.exec(SCHEMA);
      // This also shows whether the file can be written.
      db.prepare("DELETE FROM grants WHERE expires_at < ?").run(this.#now() - KEEP_ENDED_MS);
      this.#db = db;
    } catch (error) {
      this.problem = message(error);
    }
  }

  // --- grants ---------------------------------------------------------------

  /** Makes a grant and puts it in the list. */
  async makeGrant(params: CreateClawJwtParams): Promise<{ jwt: string; grant: ClawGrant }> {
    const jwt = await createClawJwt(params, this.#jwtSecret);
    const grant = await verifyClawJwt(jwt, this.#jwtSecret);
    this.#addGrant(grant, "approved");
    return { jwt, grant };
  }

  /**
   * Checks what an agent sent.
   *
   * @throws {ClawJwtError} if it isn't a grant, has expired or was cancelled.
   */
  async checkGrant(jwt: string): Promise<ClawGrant> {
    const grant = await verifyClawJwt(jwt, this.#jwtSecret);
    const find = () =>
      this.#get("SELECT used_at, cancelled_at FROM grants WHERE id = ?", grant.jti);
    let row = find();
    if (!row && grant.issuedAt < LISTED_SINCE) {
      this.#addGrant(grant, "joined");
      row = find();
    }
    if (!row) throw new ClawJwtError("this grant isn't in claw's list, so ask for a new one");
    if (row.cancelled_at !== null) throw new ClawJwtError("this grant was cancelled");
    if (this.#isStale(row.used_at)) {
      this.#note(() =>
        this.#run("UPDATE grants SET used_at = ? WHERE id = ?", this.#now(), grant.jti)
      );
    }
    return grant;
  }

  /** Cancels a grant from the next request on. False if there is none to cancel. */
  cancelGrant(id: string): boolean {
    const row = this.#get(
      "UPDATE grants SET cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL RETURNING repo",
      this.#now(),
      id,
    );
    if (row) this.#log("cancelled", { grantId: id, repo: String(row.repo) });
    return row !== undefined;
  }

  /**
   * Notes that GitHub gave a token for this grant. `handedOutUntil` is its expiry if the agent got
   * the token itself, and it isn't one that stays inside claw.
   */
  tokenMade(grant: ClawGrant, handedOutUntil?: string): void {
    const until = handedOutUntil ? Date.parse(handedOutUntil) : NaN;
    this.#note(() =>
      this.#run(
        "UPDATE grants SET token_at = ?, token_until = coalesce(?, token_until) WHERE id = ?",
        this.#now(),
        Number.isNaN(until) ? null : until,
        grant.jti,
      )
    );
    this.#logToken(grant, {});
  }

  tokenRefused(grant: ClawGrant, error: unknown): void {
    this.#logToken(grant, { error: message(error) });
  }

  #logToken(grant: ClawGrant, details: LogDetails): void {
    const permissions = formatPermissions(grant.permissions);
    this.#log("token", { grantId: grant.jti, repo: grant.repo }, { permissions, ...details });
  }

  #addGrant(grant: ClawGrant, event: "approved" | "joined"): void {
    const { jti, repo, label, issuedAt, expiresAt } = grant;
    const permissions = formatPermissions(grant.permissions);
    this.#run(
      `INSERT INTO grants (id, repo, permissions, label, made_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      ...[jti, repo, permissions, label, issuedAt.getTime(), expiresAt.getTime()],
    );
    this.#log(event, { grantId: jti, repo }, { permissions });
  }

  // --- passes ---------------------------------------------------------------

  /**
   * Makes a pass. An issue can have several, since the hub asks for another one when it has lost
   * its own.
   *
   * @throws {PassError} for the same reasons as {@link checkPlace}.
   */
  makePass({ repo, issue }: PassPlace): string {
    this.checkPlace({ repo, issue });
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const pass = "clawpass_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    this.#run(
      "INSERT INTO passes (hash, repo, issue, made_at) VALUES (?, ?, ?, ?)",
      ...[sha256(pass), repo, issue, this.#now()],
    );
    this.#log("pass", { repo, issue });
    return pass;
  }

  /**
   * Checks that a pass can be made for this issue.
   *
   * @throws {PassBlockedError} if the owner cancelled the passes for it.
   * @throws {PassError} if it isn't an issue.
   */
  checkPlace({ repo, issue }: PassPlace): void {
    try {
      parseRepo(repo);
    } catch (error) {
      throw new PassError(message(error));
    }
    if (!Number.isSafeInteger(issue) || issue <= 0) {
      throw new PassError("issue must be a positive integer");
    }
    const blocked = this.#get(
      "SELECT 1 FROM passes WHERE repo = ? AND issue = ? AND cancelled_at IS NOT NULL",
      repo,
      issue,
    );
    if (blocked) {
      throw new PassBlockedError(
        `comments on ${repo}#${issue} were cancelled on claw's dashboard, and can be allowed there`,
      );
    }
  }

  /** @throws {PassError} if the pass isn't in the list, or was cancelled. */
  checkPass(pass: string): PassPlace {
    const hash = sha256(pass);
    const row = this.#get("SELECT * FROM passes WHERE hash = ? AND cancelled_at IS NULL", hash);
    if (!row) throw new PassError("the pass isn't valid, or was cancelled");
    if (this.#isStale(row.used_at)) {
      this.#note(() =>
        this.#run("UPDATE passes SET used_at = ? WHERE hash = ?", this.#now(), hash)
      );
    }
    return { repo: String(row.repo), issue: Number(row.issue) };
  }

  /** Cancels every pass for an issue, and blocks new ones. False if there is none to cancel. */
  cancelPasses({ repo, issue }: PassPlace): boolean {
    const row = this.#get(
      `UPDATE passes SET cancelled_at = ?
       WHERE repo = ? AND issue = ? AND cancelled_at IS NULL RETURNING repo`,
      ...[this.#now(), repo, issue],
    );
    if (row) this.#log("cancelled", { repo: String(row.repo), issue });
    return row !== undefined;
  }

  /** Lets the hub get a pass for this issue again. The cancelled ones stay cancelled. */
  allowPasses({ repo, issue }: PassPlace): boolean {
    const row = this.#get(
      `DELETE FROM passes
       WHERE repo = ? AND issue = ? AND cancelled_at IS NOT NULL RETURNING repo`,
      repo,
      issue,
    );
    if (row) this.#log("allowed", { repo: String(row.repo), issue });
    return row !== undefined;
  }

  commentPosted(place: PassPlace, url: string): void {
    this.#log("comment", place, { url });
  }

  commentRefused(place: PassPlace, error: unknown): void {
    this.#log("comment", place, { error: message(error) });
  }

  // --- for the dashboard ----------------------------------------------------

  /** Every grant and every issue with passes, the last used first. */
  read(): { grants: ListedGrant[]; places: ListedPlace[] } {
    const log = (where: string, ...values: SQLInputValue[]): LogEntry[] =>
      this.#all(
        `SELECT * FROM log WHERE ${where} ORDER BY id DESC LIMIT ${LOG_ROWS_SHOWN}`,
        ...values,
      )
        .map((row) => ({
          at: new Date(Number(row.at)),
          event: row.event as AccessEvent,
          permissions: row.permissions as string | null,
          url: row.url as string | null,
          error: row.error as string | null,
        }));
    const grants = this.#all("SELECT * FROM grants ORDER BY coalesce(used_at, made_at) DESC")
      .map((row): ListedGrant => ({
        id: String(row.id),
        repo: String(row.repo),
        permissions: String(row.permissions),
        label: String(row.label),
        madeAt: new Date(Number(row.made_at)),
        expiresAt: new Date(Number(row.expires_at)),
        usedAt: date(row.used_at),
        tokenAt: date(row.token_at),
        tokenUntil: date(row.token_until),
        cancelledAt: date(row.cancelled_at),
        log: log("grant_id = ?", String(row.id)),
      }));
    const places = this.#all(
      `SELECT repo, issue, max(made_at) AS made_at, max(used_at) AS used_at,
         max(cancelled_at) AS cancelled_at
       FROM passes GROUP BY repo, issue ORDER BY coalesce(max(used_at), max(made_at)) DESC`,
    ).map((row): ListedPlace => ({
      repo: String(row.repo),
      issue: Number(row.issue),
      madeAt: new Date(Number(row.made_at)),
      usedAt: date(row.used_at),
      cancelledAt: date(row.cancelled_at),
      log: log("repo = ? AND issue = ?", String(row.repo), Number(row.issue)),
    }));
    return { grants, places };
  }

  // --- the file -------------------------------------------------------------

  #log(
    event: AccessEvent,
    { grantId = null, repo, issue = null }: {
      grantId?: string | null;
      repo: string;
      issue?: number | null;
    },
    { permissions = null, url = null, error = null }: LogDetails = {},
  ): void {
    this.#note(() => {
      this.#run(
        `INSERT INTO log (at, event, grant_id, repo, issue, permissions, url, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ...[
          this.#now(),
          event,
          grantId,
          repo,
          issue,
          permissions,
          url,
          error?.slice(0, 300) ?? null,
        ],
      );
      this.#run(`DELETE FROM log WHERE id <= (SELECT max(id) FROM log) - ${MAX_LOG_ROWS}`);
    });
  }

  /** For what is only good to know. A full disk shouldn't stop an agent that is allowed to work. */
  #note(write: () => void): void {
    try {
      write();
    } catch (error) {
      console.error(`claw: couldn't write to the list: ${message(error)}`);
    }
  }

  /** The last use is right to the minute, which saves a write for most requests. */
  #isStale(usedAt: unknown): boolean {
    return typeof usedAt !== "number" || this.#now() - usedAt >= MINUTE_MS;
  }

  #use<T>(action: (db: DatabaseSync) => T): T {
    if (!this.#db) throw new AccessListError(`claw can't use its list of grants: ${this.problem}`);
    try {
      return action(this.#db);
    } catch (error) {
      throw new AccessListError(`claw can't use its list of grants: ${message(error)}`);
    }
  }
  #run(sql: string, ...values: SQLInputValue[]): void {
    this.#use((db) => db.prepare(sql).run(...values));
  }
  #get(sql: string, ...values: SQLInputValue[]): Record<string, unknown> | undefined {
    return this.#use((db) => db.prepare(sql).all(...values)[0]);
  }
  #all(sql: string, ...values: SQLInputValue[]): Record<string, unknown>[] {
    return this.#use((db) => db.prepare(sql).all(...values));
  }
}

/** Opens the list that is in `dir`. */
export function openAccessList(options: { dir: string; jwtSecret: string }): AccessList {
  const { dir, jwtSecret } = options;
  return new AccessList({
    jwtSecret,
    open: () => {
      Deno.mkdirSync(dir, { recursive: true });
      if (isLostOnDeploy(dir)) {
        throw new Error(
          `${dir} isn't a volume, so the next deploy would lose the list. Mount a volume there.`,
        );
      }
      return new DatabaseSync(`${dir}/claw.db`);
    },
  });
}

/** In a container, only a volume outlives a deploy. A volume is another device than the root. */
export function isLostOnDeploy(
  dir: string,
  stat: (path: string) => { dev: number } = Deno.statSync,
): boolean {
  try {
    stat("/.dockerenv");
  } catch {
    return false;
  }
  return stat(dir).dev === stat("/").dev;
}
