// Every app's email goes through the instance. An app's Worker holds no Resend key: it has a Service
// Binding to the instance's Mailer, whose props the instance set when it deployed the Worker, so the
// app cannot choose the address it sends from, or, in a preview, whom it emails.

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

export const listed = (to: string, list: string[]) => {
  const address = to.trim().toLowerCase();
  return list.some((entry) => entry !== "" && (entry === address || (entry.startsWith("*@") && address.endsWith(entry.slice(1)))));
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
