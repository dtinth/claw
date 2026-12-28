/**
 * The page with every grant and pass, where the owner cancels them. The home page only links to it,
 * to stay short on a phone. See `../access.ts` for the list itself.
 */
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type {
  AccessEvent,
  AccessList,
  ListedGrant,
  ListedPlace,
  LogEntry,
  PassPlace,
} from "../access.ts";
import { escapeHtml, layout } from "./html.ts";

/**
 * Takes a form only from claw's own pages. The session cookie is `SameSite=Lax`, but that still
 * lets in every site under the same domain.
 */
function onlyFromHere(baseUrl: string): MiddlewareHandler {
  const { origin } = new URL(baseUrl);
  return async (c, next) => {
    if (c.req.method !== "GET" && c.req.header("origin") !== origin) {
      return c.text("This form has to be sent from claw's own page.", 403);
    }
    await next();
  };
}

export function accessPageRoutes(deps: {
  access: AccessList;
  baseUrl: string;
  requireSession: MiddlewareHandler;
  sidebar?: string | undefined;
}): Hono {
  const { access, baseUrl, requireSession, sidebar } = deps;
  const app = new Hono();
  for (const path of ["/access", "/access/*"]) {
    app.use(path, requireSession);
    app.use(path, onlyFromHere(baseUrl));
  }

  app.get("/access", (c) => {
    const body = access.problem === null ? accessPage(access, new Date()) : accessProblem(access);
    return c.html(layout("claw — grants and passes", body, sidebar));
  });

  const back = (c: Context) => c.redirect("/access", 303);

  app.post("/access/grants/:id/cancel", (c) => {
    access.cancelGrant(c.req.param("id"));
    return back(c);
  });
  app.post("/access/passes/cancel", async (c) => {
    access.cancelPasses(await placeFrom(c));
    return back(c);
  });
  app.post("/access/passes/allow", async (c) => {
    access.allowPasses(await placeFrom(c));
    return back(c);
  });
  return app;
}

async function placeFrom(c: Context): Promise<PassPlace> {
  const { repo, issue } = await c.req.parseBody();
  return { repo: String(repo), issue: Number(issue) };
}

/** Shown on the home page too. Empty when all is well. */
export function accessProblem(access: AccessList): string {
  if (access.problem === null) return "";
  return `<div class="card"><p><strong class="warn">Agents can't use GitHub through claw right now.</strong>
    claw refuses every grant and pass while it can't keep the list of them.</p>
    <p>${escapeHtml(access.problem)}</p></div>`;
}

function accessPage(access: AccessList, now: Date): string {
  const { grants, places } = access.read();
  const isActive = (grant: ListedGrant) => grant.cancelledAt === null && grant.expiresAt > now;
  const active = grants.filter(isActive);
  const ended = grants.filter((grant) => !isActive(grant));
  return `
  <p><a href="/">← Back</a></p>
  <h2>Grants</h2>
  <p class="muted">Each one lets an agent work on a repository as the bot.
    Those from before 2027 appear here once they're used.</p>
  ${active.map((grant) => grantCard(grant, now)).join("") || `<p>No grants.</p>`}
  <h2>Passes</h2>
  <p class="muted">Each one lets the hub comment on an issue as the bot. They don't expire.</p>
  ${places.map(placeCard).join("") || `<p>No passes.</p>`}
  ${
    ended.length === 0 ? "" : `<details class="ended">
    <summary>Ended grants (${ended.length})</summary>
    ${ended.map((grant) => grantCard(grant, now)).join("")}
  </details>`
  }
  ${CONFIRM_SCRIPT}`;
}

function grantCard(grant: ListedGrant, now: Date): string {
  const { id, repo, label, cancelledAt, expiresAt, tokenUntil } = grant;
  const ended = cancelledAt !== null || expiresAt <= now;
  const facts: [string, string][] = [
    ["Last used", when(grant.usedAt)],
    ["Last GitHub token", when(grant.tokenAt)],
    ["Made", when(grant.madeAt)],
    cancelledAt ? ["Cancelled", when(cancelledAt)] : [ended ? "Ended" : "Ends", when(expiresAt)],
  ];
  const held = tokenUntil !== null && tokenUntil > now;
  const note = !held
    ? ""
    : ended
    ? `<p class="warn">The agent still has a GitHub token. It stops working ${
      when(tokenUntil)
    }.</p>`
    : `<p class="muted">The agent also has a GitHub token, which ends ${
      when(tokenUntil)
    } even if you cancel.</p>`;
  return card({
    title: `<a href="https://github.com/${escapeHtml(repo)}">${escapeHtml(repo)}</a>`,
    button: ended ? "" : button({
      action: `/access/grants/${encodeURIComponent(id)}/cancel`,
      text: "Cancel",
      confirm: `Cancel this grant for ${repo}? The agent has to ask for a new one.`,
    }),
    body: `${label ? `<p>${escapeHtml(label)}</p>` : ""}${factList(facts)}${note}`,
    log: grant.log,
    logIntro: `<p class="muted">Allows ${escapeHtml(grant.permissions)}</p>`,
  });
}

function placeCard(place: ListedPlace): string {
  const { repo, issue, cancelledAt } = place;
  const name = `${repo}#${issue}`;
  const facts: [string, string][] = [
    ["Last used", when(place.usedAt)],
    cancelledAt ? ["Cancelled", when(cancelledAt)] : ["Made", when(place.madeAt)],
  ];
  return card({
    title: `<a href="/${escapeHtml(repo)}/issues/${issue}">${escapeHtml(name)}</a>`,
    button: button({
      action: `/access/passes/${cancelledAt ? "allow" : "cancel"}`,
      fields: { repo, issue: String(issue) },
      text: cancelledAt ? "Allow again" : "Cancel",
      confirm: cancelledAt ? "" : `Cancel comments on ${name}? The hub can't post there any more.`,
    }),
    body: factList(facts) +
      (cancelledAt ? `<p class="warn">The hub can't comment here until you allow it.</p>` : ""),
    log: place.log,
  });
}

function card(parts: {
  title: string;
  button: string;
  body: string;
  log: LogEntry[];
  logIntro?: string;
}): string {
  return `<section class="card access-card">
    <div class="access-head"><strong>${parts.title}</strong>${parts.button}</div>
    ${parts.body}
    <details><summary>Log</summary>${parts.logIntro ?? ""}
      <ul class="access-log">${parts.log.map(logLine).join("")}</ul>
    </details>
  </section>`;
}

function button(form: {
  action: string;
  text: string;
  confirm: string;
  fields?: Record<string, string>;
}): string {
  const fields = Object.entries(form.fields ?? {})
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`);
  return `<form method="post" action="${escapeHtml(form.action)}" data-confirm="${
    escapeHtml(form.confirm)
  }">${fields.join("")}<button type="submit">${form.text}</button></form>`;
}

const factList = (facts: [string, string][]) =>
  `<dl class="facts">${
    facts.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join("")
  }</dl>`;

/** The browser turns this into "5 minutes ago" or "in 12 days", and keeps it right. */
function when(date: Date | null): string {
  if (date === null) return "not yet";
  const iso = date.toISOString();
  return `<relative-time datetime="${iso}">${
    iso.slice(0, 16).replace("T", " ")
  } UTC</relative-time>`;
}

const EVENTS: Record<AccessEvent, string> = {
  approved: "You approved this grant",
  joined: "This older grant joined the list",
  token: "Made a GitHub token",
  pass: "The hub got a pass",
  comment: "Posted a comment",
  cancelled: "You cancelled it",
  allowed: "You allowed it again",
};

function logLine({ at, event, url, error }: LogEntry): string {
  const text = error !== null
    ? `<span class="warn">${event === "token" ? "GitHub token failed" : "Comment failed"}:</span> ${
      escapeHtml(error)
    }`
    : url !== null
    ? `<a href="${escapeHtml(url)}">${EVENTS[event]}</a>`
    : EVENTS[event];
  return `<li>${text} <span class="muted">${when(at)}</span></li>`;
}

const CONFIRM_SCRIPT = `<script>
document.addEventListener("submit", function (e) {
  var question = e.target.getAttribute("data-confirm");
  if (question && !confirm(question)) e.preventDefault();
});
</script>`;
