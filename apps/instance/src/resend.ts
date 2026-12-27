// The Resend calls deploying an app makes: a sending domain, and a key that can only send from it,
// kept as the app Worker's secret.

import { SetupError } from "./cloudflare.ts";

export interface MailRecord {
  record: string;
  name: string;
  type: string;
  value: string;
  priority?: number;
}

export interface MailDomain {
  id: string;
  name: string;
  status: string;
  records?: MailRecord[];
}

// Resend's plan holds no more sending domains.
export class DomainLimit extends SetupError {}

export class ResendFailure extends SetupError {
  constructor(
    what: string,
    readonly status: number,
    said: string,
  ) {
    super(`Resend refused to ${what} (${status}${said ? `: ${said}` : ""}).`);
  }
}

// Resend takes a few calls a second, which going through every app at once passes.
const BUSY_TRIES = 4;

export class Resend {
  constructor(
    private readonly key: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async call<T>(what: string, method: string, path: string, body?: unknown): Promise<T> {
    const fetcher = this.fetcher;
    const ask = () => fetcher(`https://api.resend.com${path}`, {
      method,
      headers: { authorization: `Bearer ${this.key}`, accept: "application/json", "user-agent": "celsoft-platform-instance", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let response = await ask();
    for (let tries = 1; response.status === 429 && tries < BUSY_TRIES; tries++) {
      await new Promise((done) => setTimeout(done, 1_000));
      response = await ask();
    }
    const result = (await response.json().catch(() => undefined)) as (T & { message?: string }) | undefined;
    if (response.status === 401) throw new SetupError("Resend no longer accepts the instance's key; replace it in Settings, Email.");
    if (response.status === 403 && /domain limit/i.test(result?.message ?? "")) throw new DomainLimit(`Resend refused to ${what}: ${result!.message}.`);
    if (!response.ok) throw new ResendFailure(what, response.status, result?.message ?? "");
    return result as T;
  }

  async domains(): Promise<MailDomain[]> {
    return (await this.call<{ data: MailDomain[] }>("list sending domains", "GET", "/domains")).data;
  }

  async findDomain(name: string): Promise<MailDomain | undefined> {
    const found = (await this.domains()).find((d) => d.name === name);
    return found && this.call<MailDomain>(`read the sending domain ${name}`, "GET", `/domains/${found.id}`);
  }

  createDomain(name: string) {
    return this.call<MailDomain>(`add the sending domain ${name}`, "POST", "/domains", { name });
  }

  verify(id: string) {
    return this.call<unknown>("ask for the sending domain's verification", "POST", `/domains/${id}/verify`);
  }

  deleteDomain(id: string) {
    return this.call<unknown>("delete the sending domain", "DELETE", `/domains/${id}`);
  }

  async keys(): Promise<{ id: string; name: string }[]> {
    return (await this.call<{ data: { id: string; name: string }[] }>("list API keys", "GET", "/api-keys")).data;
  }

  sendingKey(name: string, domain: string) {
    return this.call<{ id: string; token: string }>("make a sending key", "POST", "/api-keys", { name, permission: "sending_access", domain_id: domain });
  }

  deleteKey(id: string) {
    return this.call<unknown>("delete a sending key", "DELETE", `/api-keys/${id}`);
  }
}
