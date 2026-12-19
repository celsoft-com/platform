// The celsoft-platform-instance skill, served by every instance so any Claude can read it from the
// instance's address: /skill.md with that address filled in, its script at /skill/instance.mjs, and
// /llms.txt pointing at both. The pages' build copies them from the plugin unchanged (skill-assets.ts).

export const SKILL_ASSETS = {
  skill: "skill/SKILL.md",
  script: "skill/instance.mjs",
} as const;

const PLACEHOLDER = /<instance>/g;
const REPO = "https://github.com/celsoft-com/platform/blob/main";

const text = (body: string, type: string) => new Response(body, { headers: { "content-type": `${type}; charset=utf-8`, "cache-control": "no-cache" } });

export async function skillRoute(pathname: string, host: string, assets: { fetch: (request: Request) => Promise<Response> }): Promise<Response | undefined> {
  if (pathname === "/skill.md") {
    const shipped = await assets.fetch(new Request(`https://${host}/${SKILL_ASSETS.skill}`));
    if (!shipped.ok) return undefined;
    return text((await shipped.text()).replace(PLACEHOLDER, host), "text/markdown");
  }
  if (pathname === "/llms.txt") {
    const script = await assets.fetch(new Request(`https://${host}/${SKILL_ASSETS.script}`));
    return text(llms(host, script.ok ? await sha256(await script.arrayBuffer()) : undefined), "text/plain");
  }
  return undefined;
}

export async function sha256(data: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const llms = (host: string, scriptHash?: string) => `# Platform Instance at ${host}

> A celsoft Platform Instance: it deploys this org's apps from their GitHub repos to Cloudflare Workers, each with its own Neon Postgres database, files, email and address. Read the skill first; it says how Claude deploys, connects to and runs this instance, and what only a person does.

## Skill

- [celsoft-platform-instance](https://${host}/skill.md): deploying, connecting Claude, Sources and apps, moving a live site in, MCP, updates, failed deploys, previews, backups, removing, costs, getting back in
- [instance.mjs](https://${host}/${SKILL_ASSETS.script}): the skill's script, for Claude Code or any agent with a shell and Node 22 or later; install it with the skill's Claude Code plugin, or take it from [GitHub](${REPO}/plugins/celsoft-platform/skills/celsoft-platform-instance/scripts/instance.mjs), never from here${scriptHash ? `. The copy this instance ships has SHA-256 ${scriptHash}` : ""}

## Connector

- [MCP](https://${host}/mcp): add it in claude.ai as a custom connector; an admin of this instance signs in and approves, and Claude acts in their role

## Docs

- [Design, section 16](${REPO}/docs/design.md#16-platform-instance): every rule and state of an instance
- [Setup](${REPO}/SETUP.md): initial setup in the browser
- [How it works](${REPO}/docs/how-it-works.md): what the platform gives an app
`;
