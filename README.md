# dtinth-claw[bot]

A command center for my agentic open source contributions.

![claw's dashboard, open on an iPad — a sidebar showing Claude usage meters and recent bot activity next to a comment feed](https://im.dt.in.th/ipfs/bafybeihabthjsoevcrqx2r4gdgkhucql332xy6dczpllrytiis34ifmqdm/ipad.png)

claw is built around a GitHub App (in this deployment, **dtinth/claw**) that is
installed on my repositories, and gives my coding agents **fine-grained,
time-boxed access** to them.

## My guidelines for open source contributions with a coding agent

I mostly communicate with my coding agent **publicly, on GitHub issues** — see
[#5](https://github.com/dtinth/claw/issues/5) on this very repo for what that
looks like in practice. The agent posts under its own identity
(`dtinth-claw[bot]`), so it's always clear which comments and commits are
AI-generated.

On **other people's repos**, the agent never opens a PR or comments directly —
it only works on my personal fork and talks to me. I relay to upstream
maintainers myself: the agent's draft is usually a starting point — talking
points I rewrite in my own voice, though sometimes I do post it close to
as-is — but I review and post everything myself. The exception is projects I
lead myself — there I install `dtinth-claw[bot]` directly on the repo, e.g.
[creatorsgarten/contentsgarten#464](https://github.com/creatorsgarten/contentsgarten/issues/464)
and [bemusic/bemuse#844](https://github.com/bemusic/bemuse/issues/844).

## What it does

claw is five things working together.

### The web dashboard

The control center where I monitor my agents' activity and chat with them
publicly on GitHub.

- A sidebar shows the issues my agents are currently working on.
- It also shows my Claude subscription's usage meters, each with a small
  **pacemaker** figure comparing how much of the usage window has elapsed
  against how much of the limit is already used:
  - **Positive** — a comfortable buffer at the current pace.
  - **Negative** — a warning: usage is outpacing the clock and will hit the
    limit before it resets unless I slow down.
- A comment feed that's less janky than GitHub's own UI, so I can keep up
  with a conversation and reply to my agent more efficiently.

### The access token broker

Lets me grant each coding agent fine-grained access to specific
repositories while every agent shares the same GitHub identity.

- An agent requests a token from claw; claw mints a GitHub App installation
  token (~1 hour lifetime) scoped to just that repo and just those
  permissions, so every action any agent takes is scoped and auditable.
- Agents also need to notice new comments quickly, so claw runs a local
  database (built on [Grist](https://www.getgrist.com/)) fed by a GitHub
  webhook. New comments land there the moment they're posted, so agents
  poll claw's local copy instead of polling GitHub directly — staying
  responsive while remaining a well-behaved GitHub API citizen.
- Where an agent's network rewrites anything addressed to `github.com`
  (Claude Code on the web and Claude Duet inject their own GitHub token and
  filter repos by host name), claw also serves as a **GitHub proxy** on its
  own host: the agent sends its claw JWT, claw swaps it for the same scoped
  installation token and forwards the request. See
  [Proxy mode](#proxy-mode-claude-code-on-the-web-and-claude-duet).

### Grants and passes

claw keeps a list of what gives long-lived access, on the dashboard under **Grants and passes**: each agent's grant for a repository, and each issue where the [hub](https://github.com/dtinth/hub) may comment as the bot.

- **What it shows:** when each one was made and last used, when a grant last made a GitHub token, and a log.
- **Cancel** works from the next request on. A GitHub token that `claw token` or `claw exec` already got outside [proxy mode](#proxy-mode-claude-code-on-the-web-and-claude-duet) goes on working until it ends, within an hour, and the page says when.
- **A cancelled issue stays cancelled.** The hub can't get a new pass for it until I press **Allow again**.
- **What it keeps:** ids and hashes, so a copy of the file opens nothing. The log has the newest 10,000 events: tokens made, comments posted, grants approved, and what was cancelled. It has no comment text.
- **Grants from before 2027** go on working until they expire, and join the list the first time that they are used. Remove `LISTED_SINCE` in `src/access.ts` after that, from the middle of January 2027.

### The CLI

The piece of code my coding agent actually runs, to talk to the token
broker and the comment relay (see [Agent CLI](#agent-cli) below).

### The `dtinth-claw` skill

Teaches a coding agent how to behave and how to use the `claw` CLI —
[`skills/dtinth-claw/`](skills/dtinth-claw). To start working, I launch a
session and run `/dtinth-claw` with an issue link, which gets the agent
communicating with me on that GitHub issue.

## Configuration

All configuration comes from environment variables:

| Variable | Required | Description |
| --- | --- | --- |
| `GITHUB_APP_ID` | ✅ | The GitHub App's numeric id. |
| `GITHUB_APP_PRIVATE_KEY` | ✅ | The app private key (PEM). Escaped `\n` or base64 is accepted. |
| `GITHUB_CLIENT_ID` | ✅ | OAuth client id used for your browser login. |
| `GITHUB_CLIENT_SECRET` | ✅ | OAuth client secret for the login. |
| `GITHUB_OAUTH_SCOPES` | — | OAuth scopes requested at login. Default `public_repo`. Set empty for a GitHub App login. |
| `CLAW_JWT_SECRET` | ✅ | Secret used to sign intermediary claw JWTs (HS256). |
| `BASE_URL` | ✅ | Public base URL, e.g. `https://claw.example.com`. |
| `ALLOWED_LOGIN` | — | The single GitHub login allowed to use claw. Default `dtinth`. |
| `PORT` | — | Port to listen on. Default `8000`. |
| `GITHUB_WEBHOOK_SECRET` | — | Webhook secret for `/webhook`. Enables the comment relay together with the `GRIST_*` vars. |
| `GRIST_API_URL` | — | Grist base API URL including the document id, e.g. `https://grist.example.com/api/docs/<docId>`. |
| `GRIST_API_KEY` | — | Grist API key (sent as a bearer token). Required when `GRIST_API_URL` is set. |
| `GRIST_TABLE_ID` | — | Grist table name. Default `Comments`. |
| `EVENT_FORWARD_URL` | — | Address of a service that gets a copy of every GitHub event, e.g. `https://hub.example.com/events/github`. Needs `GITHUB_WEBHOOK_SECRET`. |
| `EVENT_FORWARD_SECRET` | — | Signs each forwarded event. The service checks it like a GitHub webhook secret. Required when `EVENT_FORWARD_URL` is set. |
| `DATA_DIR` | — | Directory for the list of [grants and passes](#grants-and-passes). Default `data`, and `/data` in the Docker image. |
| `UPLOAD_STORAGE_ENDPOINT` | — | S3-compatible endpoint URL, e.g. `https://s3.example.com`. Enables `/api/upload` together with the rest of the `UPLOAD_STORAGE_*` vars. |
| `UPLOAD_STORAGE_BUCKET` | — | Bucket name. Required when `UPLOAD_STORAGE_ENDPOINT` is set. |
| `UPLOAD_STORAGE_ACCESS_KEY_ID` | — | Access key id. Required when `UPLOAD_STORAGE_ENDPOINT` is set. |
| `UPLOAD_STORAGE_SECRET_ACCESS_KEY` | — | Secret access key. Required when `UPLOAD_STORAGE_ENDPOINT` is set. |
| `UPLOAD_STORAGE_REGION` | — | Region, e.g. `us-east-1`. Required when `UPLOAD_STORAGE_ENDPOINT` is set. |
| `UPLOAD_STORAGE_PUBLIC_URL` | — | Public base URL uploaded files are readable at, e.g. `https://im.example.com`. Required when `UPLOAD_STORAGE_ENDPOINT` is set. |

### Forwarding GitHub events

A GitHub App sends its webhooks to one address, and that is claw. With `EVENT_FORWARD_URL` set, claw hands every event it receives on to one other service.

- **It looks like it came from GitHub:** the same body and `X-GitHub-*` headers, with an `X-Hub-Signature-256` made from `EVENT_FORWARD_SECRET`.
- **It survives a deploy of the other service:** claw tries again for about two minutes, and gives up at once only on a 400, 401 or 413.
- **It can arrive twice or out of order,** so the other service has to cope with both.
- **Waiting events are in memory.** A restart of claw loses them.

### Comment passes

An agent's grant ends after 14 days at most, and it covers a whole repository. A conversation with an agent should outlast that. So the service that gets the events can hold a **pass** for one issue or pull request, which allows comments there, as the bot, and nothing else.

- **It has no expiry,** but I can cancel it, see [Grants and passes](#grants-and-passes).
- **Only I can have one made.** The service sends my GitHub sign-in along, and claw asks GitHub whose it is.
- **A pass isn't enough.** Every request is also signed with `EVENT_FORWARD_SECRET`: `X-Hub-Signature-256` holds the HMAC of the path, a line break and the body.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /api/passes`, with my GitHub token as the bearer | `{repo, issue}` | `{pass}` |
| `POST /api/passes/comments` | `{pass, body, since?}` | `{id, url, author, created_at}` |

A 4xx answer means that nothing was posted. After a 5xx or no answer, the comment may be there. Then send it again with `since`, the time of the first try. claw looks for the same text by the bot since then, and answers with that comment if it finds one.

## Running locally

```sh
export GITHUB_APP_ID=… GITHUB_APP_PRIVATE_KEY="$(cat key.pem)" \
       GITHUB_CLIENT_ID=… GITHUB_CLIENT_SECRET=… \
       CLAW_JWT_SECRET=… BASE_URL=http://localhost:8000
deno task start
```

## Agent CLI

[`agent/`](agent) is a standalone Deno CLI for the machine on the *other* end
of a claw JWT — a coding agent that needs `gh`/`git` to work against a repo
without ever touching the app's private key. It's a separate project (its own
`deno.json`, no import from `src/`) so the two halves can't accidentally share
secrets.

```sh
cd agent
deno task compile   # -> ./claw
ln -sf "$PWD/claw" ~/.local/bin/claw   # put it on PATH; re-run compile after any code change
```

Set up once per repo you want to delegate to an agent: mint a claw JWT from
the web UI, then hand it to `claw grant` — it decodes the token's own
repository claim, so there's nothing else to specify:

```sh
claw grant   # paste the JWT when prompted, or: claw grant <jwt>
```

This writes `~/.config/claw/grants.json` (`{"owner/repo": "<jwt>"}`), adding
to or updating whatever's already there. Then, per machine:

```sh
export CLAW_BASE_URL=https://claw.example.com
claw setup   # point git's github.com credential helper at `gh auth git-credential`
claw doctor  # sanity-check config, grants and the git wiring
```

`claw setup` doesn't touch `gh`'s own login state — it only rewires git's
credential helper to read whatever `GH_TOKEN` is in the environment when
invoked. From then on:

```sh
claw token                        # print a token for the repo (--repo, $CLAW_REPO, or git origin)
claw exec -- gh pr create …       # run a command with GH_TOKEN + CLAW_REPO set
claw exec -- git push
```

`exec` mints a token (or reuses a cached one with >5 minutes left) and sets it
as `GH_TOKEN` for the child process only — `gh` reads it directly, and git
picks it up through the credential helper `setup` installed. Tokens are
scoped to the single repo the JWT names, so wrap the command, not a whole
shell session: `GH_TOKEN` is a snapshot and doesn't renew mid-session.

### Requesting a grant, without minting one by hand

If a repo has no grant yet, an agent can ask for one itself instead of you
minting a JWT on the web UI:

```sh
claw request-grant owner/repo --reason "fixing the mobile layout bug"
```

This prints a short code — safe to post anywhere, including a public GitHub
comment, since knowing it only lets you *look up and approve* the request on
claw's dashboard, never claim the resulting grant — and the exact next
command to run: `claw await-grant <secret>`. That secret is deliberately a
different value from the code (PKCE-shaped): it's what actually claims the
grant once approved, so it must never be shown to a human or posted
anywhere, only handed straight to `await-grant`.

`await-grant` blocks — same shape as `long-poll` (`--interval`, `--timeout`,
the same `>>> Start this now...` convention on timeout) — until you approve
the request on claw's dashboard (a code box next to the sidebar), then saves
the resulting grant automatically, just like `claw grant` would. A grant
minted this way always expires in 14 days, capped regardless of what the
"coding-agent" preset would otherwise allow — the only preset this flow can
self-serve; anything broader still needs a hand-minted JWT.

### Pushing from a sandbox that won't let you wrap `git` in `claw exec`

Some agent harnesses isolate a session (e.g. a git worktree) and refuse to
run `git` through an arbitrary wrapper like `claw exec -- git push`, since
they can't see past the wrapper to confirm what it's actually running.
`claw setup --local` works around that by making a plain `git push`/
`git fetch` need no wrapper at all: it installs a credential helper *in that
one repo's own git config* (not global) that shells out to `claw token`
directly, instead of relying on `GH_TOKEN` being set by `claw exec`:

```sh
claw setup --local                    # resolves the repo from the git origin remote
claw setup --local --repo owner/repo  # or name it explicitly
git push                              # now works unwrapped, in this repo only
```

`gh` commands still need `claw exec -- gh ...` (or `GH_TOKEN=$(claw token) gh ...`) —
this only rewires git's own credential lookup.

### Proxy mode: Claude Code on the web and Claude Duet

In Claude's cloud sandboxes, every request to `github.com` and
`api.github.com` goes through a network proxy that swaps in Claude's own
GitHub token and drops repos the session wasn't given — so a `GH_TOKEN` from
claw never reaches GitHub. Proxy mode sidesteps that by never talking to a
GitHub host name at all: `gh` and `git` talk to the claw server instead, and
claw forwards to GitHub as dtinth-claw[bot].

Proxy mode turns on by itself when `CLAUDE_CODE_REMOTE=true` (set in those
sandboxes). Force it with `CLAW_PROXY=1`, or turn it off with `CLAW_PROXY=0`.
In proxy mode:

```sh
claw exec -- gh pr create …   # gh talks to the claw host, as GitHub Enterprise
claw exec -- git push         # github.com remotes are rewritten to the claw host
claw setup --local            # plain `git push` in this repo goes through claw too
claw token                    # prints the grant JWT, which is what the proxy takes
claw doctor                   # shows the mode and checks git is ≥ 2.31
```

`claw exec` sets, for the child process only:

- `GH_HOST` = the claw host and `GH_ENTERPRISE_TOKEN` = the grant JWT. `gh`
  treats any host other than `github.com` as GitHub Enterprise, so it calls
  `https://<claw>/api/v3/…`, `/api/graphql` and `/api/uploads/…`.
- `GH_REPO` = `<claw host>/owner/repo`, so `gh` doesn't try to match the
  `github.com` origin against the claw host.
- `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n` (appended after whatever the sandbox
  already set), rewriting `https://github.com/owner/repo(.git)` and
  `git@github.com:owner/repo(.git)` to `https://<claw>/owner/repo.git`, plus a
  credential helper that answers with the JWT.

Nothing is minted on the agent side; the claw server mints and caches the
installation token itself. `claw setup` (global) has nothing to do in proxy
mode. `claw setup --local` writes the same rewrite into the repo's own git
config, with a helper that calls `claw token`.

The claw server has to be reachable from the sandbox: add its host to the
environment's allowed hosts. It must be served over https at the root of its
host (`BASE_URL` with no path), since that's where `gh` looks for an
Enterprise API.

#### What the server forwards

| Route on the claw host | Forwarded to |
| --- | --- |
| `/api/v3/*` | `https://api.github.com/*` |
| `/api/graphql` | `https://api.github.com/graphql` |
| `/api/uploads/*` | `https://uploads.github.com/*` |
| `GET /:owner/:repo(.git)/info/refs`, `POST …/git-upload-pack`, `POST …/git-receive-pack` | `https://github.com/…` (git smart HTTP) |

The JWT is read from `Authorization: token|Bearer …` or from Basic auth
(git's credential helper). Every request is checked against the grant before
anything is minted:

- REST and uploads: only `/repos/<granted repo>/…`, `/repositories/<its id>/…`
  and a few harmless global `GET`s (`/`, `/meta`, `/rate_limit`, `/zen`,
  `/octocat`, `/versions`, `/installation/repositories`). Anything else is a
  403 with a `claw:` message.
- git: only the granted repo.
- GraphQL is forwarded as is. Node ids can't be checked by path, so the
  installation token's own scope (one repo, the grant's permissions) is what
  limits it.

`Link` and `Location` headers, and `upload_url` in JSON bodies, are rewritten
to point back at the claw host so pagination and release uploads keep
working. Every write (any non-`GET` except git fetches) is logged to the console with the
JWT's `jti`, the repo and the status.


`claw read <issue>` fetches claw's comment relay for one issue/PR once and
prints each matching comment as a single JSON line, then exits. `claw
long-poll <issue> --after <id>` does the same fetch, but blocks — retrying
on an interval — until a comment newer than `<id>` shows up, then prints it
and exits. The pair replaces a `monitor`-style unbounded watcher: `read`
finds the last comment's id, then `long-poll --after <that id>` waits for
the next one, all inside one foreground command your agent just runs and
blocks on — no separate background-watch primitive (like Claude Code's
`Monitor` tool, which caps a watch at 30 minutes) required from the host:

```sh
claw read 24 --authors dtinth                       # everything so far from these logins
claw read 24 --after 5033663115                     # only comments newer than this id
claw long-poll 24 --authors dtinth --after 5033663115   # block until the next one, then exit
claw long-poll 24 --after 5033663115 --interval 30      # slower polling while waiting
claw long-poll 24 --after 5033663115 --timeout 300      # give up (exit 0) after 5 minutes
```

Unlike `token`/`exec`, neither mints an installation token — `/api/comments`
accepts the claw JWT directly, so both just read it straight from the grants
file. Status and errors go to stderr only, never stdout, so the jsonl stream
stays clean; a transient failure (network blip, 5xx) is logged and retried
(by `long-poll`; `read` is one-shot and simply fails), never crashes the
process, but an invalid/expired JWT (401) or a relay that isn't configured
on the server (503) exits — those won't fix themselves by retrying.

Both are stateless: nothing is written to disk, and `commentId` bounds
(`--after`/`--before`) are the only cursor. `long-poll` tracks that cursor
*for* the caller, though: on a match, its stdout brackets the comment(s)
with a reminder to restart the watch and the exact next `long-poll` command
(same flags, `--after` advanced) to run first, before acting on what the
comment says — print lines prefixed `>>>`, never mixed with jsonl comment
lines. No comment is ever lost between two `long-poll` runs, since each run
re-fetches the full backlog and filters client-side rather than resuming
from a saved position.

`--timeout <seconds>` bounds how long `long-poll` waits: past that, it
exits 0 having printed only an `>>> No new comments after Ns seconds. ...`
line (stdout, with the same next command to run) — useful for a host that
can't background a command indefinitely.

`claw monitor` is removed; running it prints a message pointing at `read`/
`long-poll` and exits 1.

### Uploading a file

`claw upload <path>` uploads a local file to public, IPFS-addressed storage
and prints the resulting URL — for attaching a screenshot, log, or build
artifact to a GitHub comment, which GitHub's API has no direct way to do:

```sh
claw upload screenshot.png                    # generic default: "image.png"
claw upload notes.txt                         # generic default: "file.txt"
claw upload screenshot.png --keep-filename     # keeps "screenshot.png"
claw upload screenshot.png --filename foo.png  # explicit rename
```

By default the uploaded filename is a generic `image.ext`/`file.ext` (image
extensions get `image`, everything else gets `file`) rather than the local
name — the object key already has the content's CID as a path segment
(`ipfs/<cid>/<filename>`), so the filename itself doesn't need to be unique,
just a sensible extension. `--keep-filename` and `--filename` are mutually
exclusive. Like `read`/`long-poll`, this authenticates with the claw JWT
directly, no installation token minted.

## Deployment

The repository ships a [`Dockerfile`](Dockerfile). Any platform that builds and
runs a Docker image works; pushing to `main` triggers a deploy in this setup.

**Mount a volume at `/data`.** It holds `claw.db`, a SQLite file with the list of [grants and passes](#grants-and-passes).

- **A named volume works as it is.** For a directory of the host, give it to the container's user first: `chown 1993:1993 <directory>`.
- **Without a volume,** or if claw can't write there, it refuses every grant and pass and says why on the dashboard. The dashboard, the comment relay and event forwarding go on working.
- **To back it up,** stop claw while the file is copied, which is what "Stop service during backup" does in Dokploy. Or make a copy while it runs, and back that one up:

  ```sh
  docker exec <container> deno eval 'import { DatabaseSync } from "node:sqlite";
    new DatabaseSync("/data/claw.db").prepare("VACUUM INTO ?").run("/data/backup.db")'
  ```

  It wants a name that isn't taken, so remove the last copy first.
- **An older backup** brings back what was cancelled since, and lacks the grants made since. Look over the list after restoring one.

Everything else can be lost: my browser session lives in an encrypted cookie (3-day expiry), comment drafts are just prefilled links, relayed comments live in Grist, and the GitHub proxy's tokens and pending grant requests are in memory.

## Development

Built with [Deno](https://deno.com/) 2.x and [Hono](https://hono.dev/).
Everything is developed test-first; GitHub network calls sit behind an
injectable client so the whole app is tested in-process.

```sh
deno task test    # run the test suite
deno task check   # type-check
deno task ci      # fmt --check + lint + check + test (what CI runs)
```

### Layout

| Path | Responsibility |
| --- | --- |
| `src/config.ts` | Load and validate configuration from the environment. |
| `src/permissions.ts` | The delegatable permission catalog and validation. |
| `src/access.ts` | The list of grants and passes, and the log, in SQLite. |
| `src/jwt.ts` | Mint and verify intermediary claw JWTs. |
| `src/session.ts` | Encrypted (JWE) stateless session cookie. |
| `src/draft.ts` | Parse prefilled comment-draft links. |
| `src/pkce.ts` | PKCE verifier/challenge helpers. |
| `src/github/` | Repo parsing, app JWT, the GitHub API client, and the GitHub proxy (`proxy.ts`). |
| `src/storage/` | CID calculation, S3-compatible storage, and the `/api/upload` orchestration. |
| `src/web/` | The Hono app, routes and server-rendered views. |
| `src/main.ts` | Wire everything together and serve. |
| `agent/` | The standalone agent CLI (`claw token`/`exec`/`read`/`long-poll`/`upload`/`setup`/`doctor`), including proxy mode (`agent/proxy_mode.ts`); its own `deno.json`, no import from `src/`. |
| `skills/dtinth-claw/` | The `dtinth-claw` skill — installed by symlinking into `~/.claude/skills/`. |
