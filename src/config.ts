/**
 * Loading and validating claw's configuration from environment variables.
 *
 * All secrets are supplied by the deployment platform as env vars. Loading
 * aggregates every problem into a single {@link ConfigError} so a
 * misconfiguration surfaces all at once at start-up rather than one at a time.
 */

/** claw's validated runtime configuration. */
export interface Config {
  /** The GitHub App's numeric id (`GITHUB_APP_ID`). */
  appId: string;
  /** The GitHub App's private key in PEM form. */
  privateKeyPem: string;
  /** The GitHub App's OAuth client id (`GITHUB_CLIENT_ID`). */
  clientId: string;
  /** The GitHub App's OAuth client secret (`GITHUB_CLIENT_SECRET`). */
  clientSecret: string;
  /**
   * OAuth scopes requested at login (`GITHUB_OAUTH_SCOPES`), space-separated.
   * Defaults to `public_repo` so an OAuth App login can comment on any public
   * repo. Ignored by GitHub App logins (they derive access from permissions);
   * set to empty to omit the scope entirely.
   */
  oauthScopes: string;
  /** Secret used to sign intermediary claw JWTs (`CLAW_JWT_SECRET`). */
  jwtSecret: string;
  /** Public base URL, without trailing slash (`BASE_URL`). */
  baseUrl: string;
  /** The single GitHub login permitted to use claw (`ALLOWED_LOGIN`). */
  allowedLogin: string;
  /** TCP port to listen on (`PORT`). */
  port: number;
  /** Optional GitHub webhook secret (`GITHUB_WEBHOOK_SECRET`) for /webhook. */
  webhookSecret: string | undefined;
  /** Optional Grist connection for comment relay; undefined disables it. */
  grist: GristConfig | undefined;
  /** Optional storage connection for `/api/upload`; undefined disables it. */
  uploadStorage: UploadStorageConfig | undefined;
  /** Optional service that gets a copy of every GitHub event; undefined disables it. */
  eventForward: EventForwardConfig | undefined;
  /** Optional comment passes for that same service, see `passes.ts`; undefined disables them. */
  commentPasses: CommentPassConfig | undefined;
}

/** Secrets behind the comment passes, see `passes.ts`. */
export interface CommentPassConfig {
  /** Signs the passes (`PASS_SECRET`). Changing it cancels every pass. */
  passSecret: string;
  /** Signs the requests that use them. It is `EVENT_FORWARD_SECRET`, which both sides have. */
  requestSecret: string;
}

/** Where to forward GitHub events, see `event_forwarder.ts`. */
export interface EventForwardConfig {
  /** Full address (`EVENT_FORWARD_URL`), e.g. `https://hub.example.com/events/github`. */
  url: string;
  /** Shared secret that signs each forwarded event (`EVENT_FORWARD_SECRET`). */
  secret: string;
}

/** Grist connection details for the comment-relay feature. */
export interface GristConfig {
  /** Base API URL including the document id (`GRIST_API_URL`). */
  apiUrl: string;
  /** Grist API key, sent as a bearer token (`GRIST_API_KEY`). */
  apiKey: string;
  /** Table name (`GRIST_TABLE_ID`), defaults to `Comments`. */
  table: string;
  /** Usage-tracking table name (`GRIST_USAGE_TABLE_ID`), defaults to `Usage`. */
  usageTable: string;
}

/** S3-compatible storage connection details for the file-upload feature. */
export interface UploadStorageConfig {
  /** Full endpoint URL (`UPLOAD_STORAGE_ENDPOINT`), e.g. `https://s3.example.com`. */
  endpoint: string;
  /** Bucket name (`UPLOAD_STORAGE_BUCKET`). */
  bucket: string;
  /** Access key id (`UPLOAD_STORAGE_ACCESS_KEY_ID`). */
  accessKeyId: string;
  /** Secret access key (`UPLOAD_STORAGE_SECRET_ACCESS_KEY`). */
  secretAccessKey: string;
  /** Region (`UPLOAD_STORAGE_REGION`). */
  region: string;
  /** Public base URL uploaded files are readable at (`UPLOAD_STORAGE_PUBLIC_URL`), no trailing slash. */
  publicUrl: string;
}

/** Thrown when configuration is missing or malformed. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Environment shape: a map of variable names to optional string values. */
export type Env = Record<string, string | undefined>;

/**
 * Normalize a private key supplied via an environment variable. Env vars can't
 * hold real newlines conveniently, so keys are commonly stored either with
 * escaped `\n` sequences or base64-encoded. This restores a usable PEM.
 */
export function normalizePrivateKey(raw: string): string {
  const value = raw.trim();
  if (value.includes("BEGIN")) {
    // A PEM pasted directly, possibly with escaped newlines.
    return value.replace(/\\n/g, "\n");
  }
  // Assume base64-encoded PEM.
  try {
    return atob(value);
  } catch {
    throw new ConfigError("GITHUB_APP_PRIVATE_KEY is neither a PEM nor valid base64");
  }
}

function required(env: Env, name: string, problems: string[]): string {
  const value = env[name]?.trim();
  if (!value) {
    problems.push(`${name} is required`);
    return "";
  }
  return value;
}

/**
 * Load configuration from an environment map (defaults to `Deno.env.toObject()`
 * at the call site).
 *
 * @throws {ConfigError} listing every missing or invalid variable.
 */
export function loadConfig(env: Env): Config {
  const problems: string[] = [];

  const appId = required(env, "GITHUB_APP_ID", problems);
  const rawKey = required(env, "GITHUB_APP_PRIVATE_KEY", problems);
  const clientId = required(env, "GITHUB_CLIENT_ID", problems);
  const clientSecret = required(env, "GITHUB_CLIENT_SECRET", problems);
  const jwtSecret = required(env, "CLAW_JWT_SECRET", problems);
  const rawBaseUrl = required(env, "BASE_URL", problems);
  // Unset → default public_repo; set (even to "") → used verbatim.
  const oauthScopes = env.GITHUB_OAUTH_SCOPES === undefined
    ? "public_repo"
    : env.GITHUB_OAUTH_SCOPES.trim();

  let privateKeyPem = "";
  if (rawKey) {
    try {
      privateKeyPem = normalizePrivateKey(rawKey);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }

  let baseUrl = "";
  if (rawBaseUrl) {
    try {
      baseUrl = new URL(rawBaseUrl).toString().replace(/\/$/, "");
    } catch {
      problems.push(`BASE_URL must be a valid URL (got "${rawBaseUrl}")`);
    }
  }

  let port = 8000;
  const rawPort = env.PORT?.trim();
  if (rawPort) {
    const parsed = Number(rawPort);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
      problems.push(`PORT must be an integer between 1 and 65535 (got "${rawPort}")`);
    } else {
      port = parsed;
    }
  }

  const allowedLogin = env.ALLOWED_LOGIN?.trim() || "dtinth";
  const webhookSecret = env.GITHUB_WEBHOOK_SECRET?.trim() || undefined;

  // Grist is optional; if GRIST_API_URL is set, the rest of the group is required.
  let grist: GristConfig | undefined;
  const rawGristUrl = env.GRIST_API_URL?.trim();
  if (rawGristUrl) {
    let apiUrl = "";
    try {
      apiUrl = new URL(rawGristUrl).toString().replace(/\/$/, "");
    } catch {
      problems.push(`GRIST_API_URL must be a valid URL (got "${rawGristUrl}")`);
    }
    const apiKey = env.GRIST_API_KEY?.trim();
    if (!apiKey) problems.push("GRIST_API_KEY is required when GRIST_API_URL is set");
    const table = env.GRIST_TABLE_ID?.trim() || "Comments";
    const usageTable = env.GRIST_USAGE_TABLE_ID?.trim() || "Usage";
    if (apiUrl && apiKey) grist = { apiUrl, apiKey, table, usageTable };
  }

  // Upload storage is optional; if UPLOAD_STORAGE_ENDPOINT is set, the rest of the group is required.
  let uploadStorage: UploadStorageConfig | undefined;
  const rawEndpoint = env.UPLOAD_STORAGE_ENDPOINT?.trim();
  if (rawEndpoint) {
    let endpoint = "";
    try {
      endpoint = new URL(rawEndpoint).toString().replace(/\/$/, "");
    } catch {
      problems.push(`UPLOAD_STORAGE_ENDPOINT must be a valid URL (got "${rawEndpoint}")`);
    }
    const bucket = env.UPLOAD_STORAGE_BUCKET?.trim();
    if (!bucket) {
      problems.push("UPLOAD_STORAGE_BUCKET is required when UPLOAD_STORAGE_ENDPOINT is set");
    }
    const accessKeyId = env.UPLOAD_STORAGE_ACCESS_KEY_ID?.trim();
    if (!accessKeyId) {
      problems.push("UPLOAD_STORAGE_ACCESS_KEY_ID is required when UPLOAD_STORAGE_ENDPOINT is set");
    }
    const secretAccessKey = env.UPLOAD_STORAGE_SECRET_ACCESS_KEY?.trim();
    if (!secretAccessKey) {
      problems.push(
        "UPLOAD_STORAGE_SECRET_ACCESS_KEY is required when UPLOAD_STORAGE_ENDPOINT is set",
      );
    }
    const region = env.UPLOAD_STORAGE_REGION?.trim();
    if (!region) {
      problems.push("UPLOAD_STORAGE_REGION is required when UPLOAD_STORAGE_ENDPOINT is set");
    }
    const rawPublicUrl = env.UPLOAD_STORAGE_PUBLIC_URL?.trim();
    let publicUrl = "";
    if (!rawPublicUrl) {
      problems.push("UPLOAD_STORAGE_PUBLIC_URL is required when UPLOAD_STORAGE_ENDPOINT is set");
    } else {
      try {
        publicUrl = new URL(rawPublicUrl).toString().replace(/\/$/, "");
      } catch {
        problems.push(`UPLOAD_STORAGE_PUBLIC_URL must be a valid URL (got "${rawPublicUrl}")`);
      }
    }
    if (endpoint && bucket && accessKeyId && secretAccessKey && region && publicUrl) {
      uploadStorage = { endpoint, bucket, accessKeyId, secretAccessKey, region, publicUrl };
    }
  }

  // Event forwarding is optional; its address and secret come together.
  let eventForward: EventForwardConfig | undefined;
  const rawForwardUrl = env.EVENT_FORWARD_URL?.trim();
  const forwardSecret = env.EVENT_FORWARD_SECRET?.trim();
  if (rawForwardUrl || forwardSecret) {
    let url = "";
    if (!rawForwardUrl) {
      problems.push("EVENT_FORWARD_URL is required when EVENT_FORWARD_SECRET is set");
    } else {
      try {
        url = new URL(rawForwardUrl).toString();
      } catch {
        problems.push(`EVENT_FORWARD_URL must be a valid URL (got "${rawForwardUrl}")`);
      }
    }
    if (!forwardSecret) {
      problems.push("EVENT_FORWARD_SECRET is required when EVENT_FORWARD_URL is set");
    }
    if (!webhookSecret) {
      problems.push("GITHUB_WEBHOOK_SECRET is required when EVENT_FORWARD_URL is set");
    }
    if (url && forwardSecret) eventForward = { url, secret: forwardSecret };
  }

  // Passes are optional, and only the service that gets the events can use them.
  let commentPasses: CommentPassConfig | undefined;
  const passSecret = env.PASS_SECRET?.trim();
  if (passSecret) {
    if (passSecret.length < 32) {
      problems.push("PASS_SECRET needs at least 32 characters (try: openssl rand -hex 32)");
    }
    if (passSecret === jwtSecret || passSecret === forwardSecret) {
      problems.push("PASS_SECRET must differ from the other secrets");
    }
    if (!forwardSecret) problems.push("EVENT_FORWARD_SECRET is required when PASS_SECRET is set");
    else commentPasses = { passSecret, requestSecret: forwardSecret };
  }

  if (problems.length > 0) {
    throw new ConfigError(`invalid configuration:\n- ${problems.join("\n- ")}`);
  }

  return {
    appId,
    privateKeyPem,
    clientId,
    clientSecret,
    oauthScopes,
    jwtSecret,
    baseUrl,
    allowedLogin,
    port,
    webhookSecret,
    grist,
    uploadStorage,
    eventForward,
    commentPasses,
  };
}
