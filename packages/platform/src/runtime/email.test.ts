import { describe, expect, it, vi } from "vitest";
import { cappedEmail, createEmail } from "./email.js";

const message = { to: "a@example.com", subject: "Hi", text: "Hello" };

describe("createEmail", () => {
  it("sends through Resend from the platform's noreply address", async () => {
    const fetcher = vi.fn(async () => new Response("{}"));
    await createEmail({ EMAIL_MODE: "send", EMAIL_FROM: "noreply@app.example.com", EMAIL_API_KEY: "k" }, fetcher).send(message);

    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect(JSON.parse(init.body as string)).toEqual({ from: "noreply@app.example.com", ...message });
  });

  it("only logs in capture mode", async () => {
    const fetcher = vi.fn();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await createEmail({ EMAIL_MODE: "capture" }, fetcher).send(message);
    expect(fetcher).not.toHaveBeenCalled();
    expect(log.mock.calls[0]?.[0]).toMatch(/email captured.*a@example\.com/);
    log.mockRestore();
  });

  it("in capture mode, really sends only to the listed addresses and domains", async () => {
    const fetcher = vi.fn(async () => new Response("{}"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const email = createEmail({ EMAIL_MODE: "capture", EMAIL_FROM: "noreply@app.example.com", EMAIL_API_KEY: "k", EMAIL_SEND_TO: "*@team.example,sam@example.com" }, fetcher);
    for (const to of ["ada@team.example", "Sam@Example.com", "x@other.example", "ada@team.example.evil", "ada@notteam.example", "sam@example.com.evil"]) await email.send({ ...message, to });
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).to)).toEqual(["ada@team.example", "Sam@Example.com"]);
    expect(log).toHaveBeenCalledTimes(4);
    log.mockRestore();
  });

  it("captures everything without a key, whatever is listed", async () => {
    const fetcher = vi.fn();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await createEmail({ EMAIL_MODE: "capture", EMAIL_SEND_TO: "*@team.example" }, fetcher).send({ ...message, to: "ada@team.example" });
    expect(fetcher).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("sends through the instance's Mailer when bound, never Resend directly", async () => {
    const fetcher = vi.fn();
    const send = vi.fn(async () => {});
    await createEmail({ EMAIL_MODE: "send", EMAIL_FROM: "noreply@app.example.com", EMAIL_API_KEY: "stale", EMAIL: { send } }, fetcher).send({ ...message, from: "other <noreply@app.example.com>" } as never);
    expect(fetcher).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(message);
  });

  it("in capture mode, sends a listed address through the Mailer and captures the rest", async () => {
    const send = vi.fn(async () => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const email = createEmail({ EMAIL_MODE: "capture", EMAIL_SEND_TO: "*@team.example", EMAIL: { send } });
    for (const to of ["ada@team.example", "x@other.example"]) await email.send({ ...message, to });
    expect(send.mock.calls.map(([m]) => (m as { to: string }).to)).toEqual(["ada@team.example"]);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("explains a missing email setup", async () => {
    await expect(createEmail({}).send(message)).rejects.toThrow(/platform\.jsonc/);
  });
});

describe("cappedEmail", () => {
  it("drops mail to an address over its limit, whatever the spelling, and logs it", async () => {
    const sent: string[] = [];
    const keys: string[] = [];
    const email = cappedEmail({ send: async (m) => void sent.push(m.to) }, { limit: async ({ key }) => (keys.push(key), { success: keys.filter((k) => k === key).length <= 1 }) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await email.send(message);
    await email.send({ ...message, to: " A@Example.com " });
    await email.send({ ...message, to: "b@example.com" });
    expect(sent).toEqual(["a@example.com", "b@example.com"]);
    expect(keys).toEqual(["mail to a@example.com", "mail to a@example.com", "mail to b@example.com"]);
    expect(warn.mock.calls[0]?.[0]).toMatch(/dropped/);
    warn.mockRestore();
  });
});
