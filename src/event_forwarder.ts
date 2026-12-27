/**
 * Forwarding GitHub's webhook events to one other service, unread and unchanged.
 *
 * A GitHub App sends its events to a single address, and that is claw. A service that wants them
 * too is given here as an address and a secret. claw doesn't need to know what the service is.
 *
 * A forwarded event looks like one from GitHub itself: the same body and `X-GitHub-*` headers, and
 * an `X-Hub-Signature-256` made with the shared secret in place of GitHub's.
 *
 * Forwarding happens in the background, because GitHub waits only 10 seconds for claw's answer. A
 * failed try is repeated for about two minutes, which is long enough for the other service to be
 * deployed. Waiting events live in memory, so claw still stores nothing.
 */
import type { EventForwardConfig } from "./config.ts";
import { signWebhookBody } from "./webhook.ts";

/** One event as GitHub delivered it. */
export interface ForwardedEvent {
  /** `X-GitHub-Event`. */
  name: string;
  /** `X-GitHub-Delivery`, GitHub's own id for the event. */
  delivery: string;
  body: string;
}

export interface EventForwarder {
  /** Take an event and return at once. */
  forward(event: ForwardedEvent): void;
}

export interface EventForwarderDeps {
  fetch?: typeof fetch;
  /** Waits between tries; tests make it instant. */
  wait?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

/** The pauses between tries: 122 seconds in all. */
export const RETRY_DELAYS_MS = [1, 2, 4, 10, 15, 30, 30, 30].map((seconds) => seconds * 1000);
const ATTEMPT_TIMEOUT_MS = 10_000;
/** A service that stays down during a burst of events must not fill claw's memory. */
export const MAX_WAITING_BYTES = 50 * 1024 * 1024;

/**
 * Whether another try could help. 404 is on the list because a reverse proxy answers with it while
 * the service behind it is being replaced. 400, 401 and 413 come from the service itself: it has
 * read the request and doesn't want it.
 */
function isFinal(status: number): boolean {
  return status === 400 || status === 401 || status === 413;
}

export function createEventForwarder(
  config: EventForwardConfig,
  deps: EventForwarderDeps = {},
): EventForwarder {
  const send = deps.fetch ?? fetch;
  const wait = deps.wait ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = deps.log ?? ((message: string) => console.warn(message));
  let waitingBytes = 0;

  /** Try once. Returns why it failed, or null when the event arrived. */
  async function attempt(
    event: ForwardedEvent,
  ): Promise<{ reason: string; final: boolean } | null> {
    try {
      const response = await send(config.url, {
        method: "POST",
        // A redirect would turn the POST into a GET and drop the event without a word.
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "user-agent": "claw",
          "x-github-event": event.name,
          "x-github-delivery": event.delivery,
          "x-hub-signature-256": signWebhookBody(config.secret, event.body),
        },
        body: event.body,
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.ok) return null;
      return { reason: `HTTP ${response.status}`, final: isFinal(response.status) };
    } catch (error) {
      return { reason: error instanceof Error ? error.message : String(error), final: false };
    }
  }

  async function deliver(event: ForwardedEvent): Promise<void> {
    for (let tries = 0;; tries++) {
      const failure = await attempt(event);
      if (!failure) return;
      const delay = RETRY_DELAYS_MS[tries];
      if (failure.final || delay === undefined) {
        log(
          `claw: gave up forwarding ${event.name} ${event.delivery} after ${tries + 1} ` +
            `${tries === 0 ? "try" : "tries"}: ${failure.reason}`,
        );
        return;
      }
      await wait(delay);
    }
  }

  return {
    forward(event) {
      const size = event.body.length;
      if (waitingBytes + size > MAX_WAITING_BYTES) {
        log(`claw: dropped ${event.name} ${event.delivery}, too many events are waiting`);
        return;
      }
      waitingBytes += size;
      deliver(event).finally(() => {
        waitingBytes -= size;
      });
    },
  };
}
