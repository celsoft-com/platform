// Whether this instance's build machine can start. Cloudflare starts a Builder Container only when a
// container application serves the Builder Durable Object namespace, and only a deploy that builds and
// pushes the machine's image makes one: a deploy that skips that step updates the Worker and leaves
// every app's first run failing with "no container application assigned".

import { APP_PERMISSIONS, MissingPermission, type Cloudflare } from "./cloudflare.ts";

export const BUILDER_CLASS = "Builder";

// What a deploy that builds the container does, and the deploy Workers Builds must run.
export const MACHINE_FIX =
  "Deploy the instance once with `npx wrangler deploy` from its repo on a computer with Docker running, which builds the machine's image and makes the application; Workers Builds keeps it up to date only when its deploy command is `npx wrangler deploy`, since `wrangler versions upload` skips containers. Then reload this page.";

// `missing` is certain: no machine can start. Otherwise the check itself could not be made.
export type MachineProblem = { missing: boolean; problem: string };

export async function machineProblem(cf: Cloudflare, account: string, script: string): Promise<MachineProblem | undefined> {
  const namespace = (await cf.durableObjectNamespaces(account)).find((n) => n.class === BUILDER_CLASS && n.script === script);
  if (!namespace) return { missing: true, problem: `This instance's Worker, ${script}, has no ${BUILDER_CLASS} Durable Object, so it has no build machine. ${MACHINE_FIX}` };
  let applications: Awaited<ReturnType<Cloudflare["containerApplications"]>>;
  try {
    applications = await cf.containerApplications(account);
  } catch (error) {
    if (!(error instanceof MissingPermission)) throw error;
    // Cloudflare refuses every Containers call on Workers Free with the same 401 as a missing permission.
    if (error.message.includes("Workers Paid")) return { missing: true, problem: `This instance has no build machine: Cloudflare Containers need the Workers Paid plan, and this account is on Workers Free. Upgrade at https://dash.cloudflare.com/?to=/:account/workers/plans, then deploy the instance again (Update, or any push to its repo) so Cloudflare makes the machine.` };
    return {
      missing: false,
      problem: `The instance cannot check its build machine: its Cloudflare token lacks ${APP_PERMISSIONS.containers}. In Cloudflare, open Manage Account, then Account API Tokens, edit this token, add ${APP_PERMISSIONS.containers} and save; editing keeps its value, and the instance checks again on your next visit. ${error.message}`,
    };
  }
  if (applications.some((a) => a.durable_objects?.namespace_id === namespace.id)) return undefined;
  const named = applications.find((a) => a.name.toLowerCase() === `${script}-${BUILDER_CLASS}`.toLowerCase());
  const elsewhere = named ? ` Its container application ${named.name} exists but serves another Durable Object namespace (${named.durable_objects?.namespace_id ?? "none"}), likely an earlier Worker of the same name; deploying makes a new one only once that one is deleted.` : "";
  return {
    missing: true,
    problem: `This instance has no build machine: Cloudflare has no container application for its ${BUILDER_CLASS} (Worker ${script}, namespace ${namespace.id}), so no app can be built or deployed and Update cannot merge.${elsewhere} The deploy that made this version updated the Worker without deploying its container. ${MACHINE_FIX}`,
  };
}

// Part of what starting a machine answers when Cloudflare has no container application for it.
export const NO_APPLICATION = "no container application assigned";
