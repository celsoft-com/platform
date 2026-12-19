import type { RateLimiter } from "./guard.js";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

const MAILED_NAME = 40;

// A name someone chose, as mail shows it: one line, short enough that it cannot carry a message of
// its own.
export function mailed(name: string): string {
  const line = name.replace(/[\p{C}\s]+/gu, " ").trim();
  return line.length > MAILED_NAME ? `${line.slice(0, MAILED_NAME - 1).trimEnd()}…` : line;
}

export interface EmailBindings {
  EMAIL_MODE?: "send" | "capture";
  // In capture mode, where captured messages go instead of the logs: tests read them here.
  EMAIL_OUTBOX?: EmailMessage[];
  EMAIL_FROM?: string;
  // The instance's Mailer, which sends from the address the instance chose for this Worker.
  EMAIL?: { send(message: EmailMessage): Promise<void> };
  // A Resend key of the Worker's own, from an instance older than the Mailer.
  EMAIL_API_KEY?: string;
  // In capture mode, the addresses that are really emailed anyway: exact, or `*@domain`.
  EMAIL_SEND_TO?: string;
  DEPLOY_TARGET?: string;
}

// A deployed app's logs are read by more people than its mail, so they never hold a message's links.
export const deployed = (env: { DEPLOY_TARGET?: string }) => env.DEPLOY_TARGET === "production" || env.DEPLOY_TARGET === "preview";

function allowed(to: string, list: string | undefined): boolean {
  const address = to.trim().toLowerCase();
  return (list ?? "").split(",").some((entry) => entry !== "" && (entry === address || (entry.startsWith("*@") && address.endsWith(entry.slice(1)))));
}

export interface Email {
  send(message: EmailMessage): Promise<void>;
}

// What a module needs to compose and send its own notices: the Email port, the app's origin and
// name for links and subjects, and waitUntil, so a notice goes after the answer and a slow or
// failing email never fails the change that sent it.
export interface Mail {
  email: Email;
  origin: string;
  appName: string;
  waitUntil(promise: Promise<unknown>): void;
  // Limits how much one person sends, by a key naming them and what they send.
  limiter?: RateLimiter | undefined;
}

// Mail to one address is limited, whatever sends it, so no one can flood an inbox through the app;
// a message over the limit is dropped and logged.
export function cappedEmail(email: Email, limiter: RateLimiter | undefined): Email {
  if (!limiter) return email;
  return {
    async send(message) {
      if ((await limiter.limit({ key: `mail to ${message.to.trim().toLowerCase()}` })).success) return email.send(message);
      console.warn(`email to ${message.to} dropped: that address was sent too many this minute; subject ${JSON.stringify(message.subject)}`);
    },
  };
}

// Previews capture instead of sending, so a copy of prod data never emails real users; captured
// messages land in the Worker's logs, whole only in dev. Only the addresses a project lists for
// previews get mail.
export function createEmail(env: EmailBindings, fetcher: typeof fetch = fetch): Email {
  return {
    async send(message) {
      if (!env.EMAIL_MODE) throw new Error("this app has no email; add `email` to platform.jsonc");
      if (env.EMAIL_MODE === "capture" && !((env.EMAIL || env.EMAIL_API_KEY) && allowed(message.to, env.EMAIL_SEND_TO))) {
        if (env.EMAIL_OUTBOX) env.EMAIL_OUTBOX.push(message);
        else console.log(`[email captured] to=${message.to} subject=${JSON.stringify(message.subject)}${deployed(env) ? "" : `\n${message.text}`}`);
        return;
      }
      if (env.EMAIL) return env.EMAIL.send({ to: message.to, subject: message.subject, text: message.text, ...(message.html === undefined ? {} : { html: message.html }) });
      const response = await fetcher("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${env.EMAIL_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ from: env.EMAIL_FROM, ...message }),
      });
      if (!response.ok) throw new Error(`sending email failed: ${response.status} ${await response.text()}`);
    },
  };
}
