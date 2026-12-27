// Every app's email goes through the instance. An app's Worker holds no Resend key: it has a Service
// Binding to the instance's Mailer, whose props the instance set when it deployed the Worker, so the
// app cannot choose the address it sends from, or, in a preview, whom it emails.

// The first framework that sends through the Mailer instead of with a key of the app's own.
export const MAILER_FRAMEWORK = "0.66.0";

export const oldFramework = (version: string) =>
  `This app sends email, and @celsoft/platform ${version} sends it with a Resend key of the app's own, which it does not have, and which this instance no longer gives, since any app could send with one as another. Take @celsoft/platform ${MAILER_FRAMEWORK} or later in the app's repo (\`npm install @celsoft/platform@^${MAILER_FRAMEWORK}\`), commit the lockfile, and deploy again. Nothing was deployed: a version already live goes on as it was.`;

// What an app's page says while its Worker still sends with a key of its own, which is no failure.
export const stillKeyed = (source: { upstream?: { owner: string; name: string } | undefined; available?: { ref: string } | undefined }) => {
  const { upstream, available } = source;
  const how = !upstream
    ? `To move it, take that version in its repo (\`npm install @celsoft/platform@^${MAILER_FRAMEWORK}\`), commit the lockfile, and push.`
    : `It comes with ${available ? `an update of its Source: ${available.ref} from ${upstream.owner}/${upstream.name} is waiting` : `its Source's updates from ${upstream.owner}/${upstream.name}, and none is waiting now`}.`;
  return `This app still sends email with a Resend key of its own, and goes on doing so. Its first deploy with @celsoft/platform ${MAILER_FRAMEWORK} or later sends through the instance instead and deletes the key. ${how}`;
};

// Whether one version comes before another, a prerelease before its release.
export function precedes(version: string, than: string): boolean {
  const parts = (v: string) => v.split("-")[0]!.split(".").map(Number);
  const [a, b] = [parts(version), parts(than)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return version.includes("-") && !than.includes("-");
}

export interface MailerProps {
  // The whole from-address, such as `blog <noreply@pages.acme.dev>`.
  from: string;
  // A preview emails only these addresses (exact, or `*@domain`); prod emails anyone.
  sendTo?: string[];
}

export interface RelayedMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

// One plain address: what else a `to` may hold, such as a second one or `Name <address>`, could end like a listed one.
const PLAIN = /^[^\s@,;:<>"()]+@[^\s@,;:<>"()]+$/;

export const listed = (to: string, list: string[]) => {
  const address = to.toLowerCase();
  return PLAIN.test(address) && list.some((entry) => entry !== "" && (entry === address || (entry.startsWith("*@") && address.endsWith(entry.slice(1)))));
};

// Only the message's own fields reach Resend: a `from`, `reply_to` or `headers` the app adds is dropped.
export async function relay(key: string | undefined, props: MailerProps | undefined, message: RelayedMessage, fetcher: typeof fetch = fetch): Promise<void> {
  if (!props?.from) throw new Error("this Worker's email binding names no sender; deploy the app again from its instance");
  if (!key) throw new Error("the instance has no Resend key; the super admin adds one in Settings, Email");
  const { to, subject, text, html } = message ?? ({} as RelayedMessage);
  if (typeof to !== "string" || typeof subject !== "string" || typeof text !== "string" || (html !== undefined && typeof html !== "string")) throw new Error("an email needs `to`, `subject` and `text` as strings, and `html` only as a string");
  if (props.sendTo && !listed(to, props.sendTo)) throw new Error(`a preview emails only ${props.sendTo.join(", ")}, so not ${to}`);
  const response = await fetcher("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": "celsoft-platform-instance" },
    body: JSON.stringify({ from: props.from, to, subject, text, ...(html === undefined ? {} : { html }) }),
  });
  if (!response.ok) throw new Error(`sending email failed: ${response.status} ${await response.text()}`);
}
