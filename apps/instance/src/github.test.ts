import { beforeAll, expect, test } from "vitest";
import { SetupError } from "./cloudflare.ts";
import { checkApp, createRepo, GitHubRepo, type GitHubApp } from "./github.ts";
import { testApp } from "./test-keys.ts";

let app: GitHubApp;
beforeAll(async () => {
  app = await testApp("ann");
});

// Records every call, and answers only those made signed in: GitHub's anonymous reads run out on Cloudflare's shared addresses.
function signedOnly(answers: Record<string, unknown>) {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (!new Headers(init?.headers).get("authorization")) return Response.json({ message: "API rate limit exceeded" }, { status: 403 });
    const answer = answers[`${init?.method ?? "GET"} ${url.pathname}`];
    return answer === undefined ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json(answer);
  }) as typeof fetch;
  return { fetcher, calls };
}

test("the app check signs every read, and names what the app and its installation lack", async () => {
  const { fetcher } = signedOnly({
    "GET /app": { owner: { type: "User" }, permissions: { administration: "write", contents: "write", metadata: "read", pull_requests: "write", statuses: "write" } },
    "GET /users/ann/installation": { id: 9, permissions: { contents: "write", metadata: "read" } },
  });
  const check = await checkApp(app, fetcher);
  expect(check.app).toEqual(["workflows: read and write", "checks: read"]);
  expect(check.installation).toContain("administration: read and write");
  expect(check.settings).toBe("https://github.com/settings/apps/platform-acme/permissions");
  expect(check.installationUrl).toBe("https://github.com/settings/installations/9");
});

test("reading a repo when the app is not installed on its owner says so, instead of falling back to an anonymous read", async () => {
  const { fetcher, calls } = signedOnly({});
  const read = new GitHubRepo("celsoft-com", "pages", app, fetcher).repo();
  await expect(read).rejects.toThrow(SetupError);
  await expect(read).rejects.toThrow("not installed on ann");
  expect(calls).not.toContain("/repos/celsoft-com/pages");
});

test("making an app's repo waits for GitHub to put the app on it, and never asks the admin's token to add it", async () => {
  const made = { id: 99, name: "site", private: true, default_branch: "main", owner: { login: "ann", id: 3 } };
  const asked = (on: boolean) => signedOnly({ "GET /user": { login: "ann" }, "POST /user/repos": made, ...(on ? { "GET /repos/ann/site/installation": { id: 9 } } : {}) });

  const reached = asked(true);
  expect(await createRepo(app, "gho_user", "site", "", reached.fetcher, Date.now(), 0)).toMatchObject({ owner: "ann", name: "site", id: 99 });
  expect(reached.calls.filter((c) => c.startsWith("/user/installations"))).toEqual([]);

  const never = asked(false);
  await expect(createRepo(app, "gho_user", "site", "", never.fetcher, Date.now(), 0)).rejects.toThrow("installations/new/permissions?suggested_target_id=3&repository_ids[]=99");
  expect(never.calls.filter((c) => c === "/repos/ann/site/installation")).toHaveLength(5);
});
