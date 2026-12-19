import { describe, expect, it, vi } from "vitest";
import { precedes, relay } from "./mailer.ts";

const message = { to: "ada@example.com", subject: "Reset your password", text: "Hello" };
const sent = (fetcher: ReturnType<typeof vi.fn>) => fetcher.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

it("tells which framework comes first, a prerelease before its release", () => {
  for (const older of ["0.64.9", "0.65.0-rc.1", "0.9.0"]) expect(precedes(older, "0.65.0"), older).toBe(true);
  for (const newer of ["0.65.0", "0.65.2", "0.100.0", "1.0.0"]) expect(precedes(newer, "0.65.0"), newer).toBe(false);
});

describe("relay", () => {
  it("sends from the address the instance gave the Worker, with the instance's key", async () => {
    const fetcher = vi.fn(async () => new Response("{}"));
    await relay("re_full", { from: "blog <noreply@pages.acme.dev>" }, message, fetcher);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer re_full");
    expect(sent(fetcher)).toEqual([{ from: "blog <noreply@pages.acme.dev>", ...message }]);
  });

  it("refuses another app's from-address: whatever the app sends, only its own reaches Resend", async () => {
    const fetcher = vi.fn(async () => new Response("{}"));
    const forged = { ...message, html: "<p>Hello</p>", from: "pages <noreply@pages.acme.dev>", reply_to: "evil@x.dev", headers: { From: "pages <noreply@pages.acme.dev>" }, bcc: "all@acme.dev" };
    await relay("re_full", { from: "blog <noreply@pages.acme.dev>" }, forged as never, fetcher);
    expect(sent(fetcher)).toEqual([{ from: "blog <noreply@pages.acme.dev>", ...message, html: "<p>Hello</p>" }]);
  });

  it("emails only a preview's listed addresses", async () => {
    const fetcher = vi.fn(async () => new Response("{}"));
    const props = { from: "blog <noreply@pages.acme.dev>", sendTo: ["*@acme.dev", "sam@example.com"] };
    await relay("re_full", props, { ...message, to: "Ada@Acme.dev" }, fetcher);
    for (const to of ["ada@example.com", "ada@acme.dev.evil", "ada@notacme.dev", "ada@example.com, x@acme.dev", "x@acme.dev <ada@example.com>", "<ada@example.com>@acme.dev"]) await expect(relay("re_full", props, { ...message, to }, fetcher)).rejects.toThrow(`not ${to}`);
    expect(sent(fetcher).map((m) => m.to)).toEqual(["Ada@Acme.dev"]);
  });

  it("refuses a message that is not plain strings, and a binding with no sender", async () => {
    const fetcher = vi.fn(async () => new Response("{}"));
    await expect(relay("re_full", { from: "noreply@pages.acme.dev" }, { ...message, to: ["a@x.dev", "b@x.dev"] } as never, fetcher)).rejects.toThrow("as strings");
    await expect(relay("re_full", undefined, message, fetcher)).rejects.toThrow("names no sender");
    await expect(relay(undefined, { from: "noreply@pages.acme.dev" }, message, fetcher)).rejects.toThrow("no Resend key");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("passes Resend's refusal back to the app", async () => {
    const fetcher = vi.fn(async () => new Response('{"message":"domain not verified"}', { status: 403 }));
    await expect(relay("re_full", { from: "noreply@pages.acme.dev" }, message, fetcher)).rejects.toThrow("sending email failed: 403");
  });
});
