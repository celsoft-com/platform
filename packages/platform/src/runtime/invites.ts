import { EMAIL, readJsonBody, type Db } from "./shared.js";
import { sql } from "drizzle-orm";
import type { Email } from "./email.js";
import { EndpointError, refusal } from "./endpoint-error.js";
import { hashToken, newToken, requireCap, type Level } from "./access.js";

// Invite-only sign-up: once an app has its first account, a new address may sign up only with an
// invitation from the owner or an admin, an open organization invitation, or a share to that
// address. See docs/design.md, Auth, Signup.


export const INVITES_PATH = "/invites";
export const INVITES_API = "/api/platform/invites";
export const INVITE_DAYS = 14;
export const INVITE_ONLY = "This app is invite-only; ask an admin for an invitation";
// The sign-up body's field, and the sign-up link's parameter, that carries an invitation's token.
export const INVITE_FIELD = "invite";
const NOTICE = "invite-only-notice:";
const NOTICE_DAYS = 30;
export const NOTICES_A_DAY = 10;
const INVITER_ROLES = ["owner", "admin"];

export interface Invite {
  id: string;
  email: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface Invites {
  // Invites an address, or renews its invitation for another 14 days, and emails it a sign-up link
  // carrying a new token, so an earlier link stops working.
  create(email: string): Promise<Invite>;
  // The open invitations, newest first.
  list(): Promise<Invite[]>;
  revoke(id: string): Promise<void>;
}

// How this address may sign up now, or null when it may not. "invited" is an invitation's own link,
// whose token proves the address; "allowed" proves nothing, so the address must still be confirmed.
// While the app has no owner, the address the instance named for its first owner always may, when it named
// one, and nobody else until there is an account at another address: such an app can get no owner by
// signing up any more, so the usual rules hold. With none named, the first account always may, and with
// sign-up open, anyone.
export async function signupWay(db: Db, email: string, token: unknown, rules: { open: boolean; owner?: string | undefined }): Promise<"invited" | "allowed" | null> {
  const address = email.trim().toLowerCase();
  const hash = typeof token === "string" && token.length > 0 && token.length <= 200 ? await hashToken(token) : null;
  const [row] = (
    await db.execute(sql`select
      exists (select 1 from "user" where role = 'owner') as owned,
      exists (select 1 from "user" where lower(email) <> ${rules.owner ?? ""}) as others,
      exists (select 1 from signup_invite where email = ${address} and token_hash = ${hash} and expires_at > now()) as invited,
      not exists (select 1 from "user")
      or exists (select 1 from invitation where email = ${address} and expires_at > now())
      or exists (select 1 from access_grant where email = ${address}) as allowed`)
  ).rows as { owned: boolean; others: boolean; invited: boolean; allowed: boolean }[];
  if (rules.owner && !row!.owned && address === rules.owner) return "allowed";
  if (rules.owner && !row!.owned && !row!.others) return null;
  return row!.invited ? "invited" : row!.allowed || rules.open ? "allowed" : null;
}

// Tells an uninvited address that the app is invite-only. Anyone can make the app send this, so an
// address is told once in NOTICE_DAYS and the app sends at most NOTICES_A_DAY, which leaves the email
// quota for mail people asked for. Who was told is kept in Better Auth's verification table, which
// drops its expired rows. A failure is only logged, so the answer never tells who is invited.
export async function sendInviteOnlyNotice(db: Db, email: Email, to: string, appName: string): Promise<void> {
  const address = to.trim().toLowerCase();
  try {
    const due = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('@celsoft/platform invite-only notices'))`);
      const added = await tx.execute(sql`
        insert into verification (identifier, value, expires_at)
        select ${NOTICE + address}, 'sent', now() + make_interval(days => ${NOTICE_DAYS})
        where not exists (select 1 from verification where identifier = ${NOTICE + address} and expires_at > now())
          and (select count(*) from verification where starts_with(identifier, ${NOTICE}) and created_at > now() - interval '1 day') < ${NOTICES_A_DAY}`);
      return added.rowCount === 1;
    });
    if (!due) return;
    await email.send({ to: address, subject: `${appName} is invite-only`, text: `Someone tried to create an account on ${appName} with this address. ${INVITE_ONLY}.\n\nIf it was not you, ignore this email.` });
  } catch (error) {
    console.error("the invite-only notice was not sent", error);
  }
}

// Called once an address has signed up, so its invitation cannot be used again.
export async function useInvite(db: Db, email: string): Promise<void> {
  await db.execute(sql`delete from signup_invite where email = ${email.trim().toLowerCase()}`);
}

interface Caller {
  id: string;
}

// `cap` is the level the caller's API token is capped at, when it is one: inviting and revoking
// need `manage`, as inviting to an organization does.
export function createInvites(db: Db, caller: () => Promise<Caller>, email: Email, appUrl: string, appName: string, cap?: Level): Invites {
  // Read from the table, not the session's cached copy, so a new owner may invite at once and a
  // removed admin may not.
  async function inviter(needs: Level): Promise<Caller> {
    const me = await caller();
    requireCap(cap, needs);
    const [row] = (await db.execute(sql`select role from "user" where id = ${me.id}::uuid`)).rows as { role: string | null }[];
    if (!INVITER_ROLES.includes(row?.role ?? "")) throw new EndpointError(403, "only the owner and admins may invite people");
    return me;
  }
  return {
    async create(raw) {
      const me = await inviter("manage");
      const address = raw.trim().toLowerCase();
      if (!EMAIL.test(address)) throw new EndpointError(400, "that is not an email address");
      const token = newToken();
      const [existing] = (await db.execute(sql`select 1 from "user" where email = ${address}`)).rows;
      if (existing) throw new EndpointError(409, "that address already has an account");
      const [row] = (
        await db.execute(sql`
          insert into signup_invite (email, token_hash, expires_at, invited_by) values (${address}, ${await hashToken(token)}, now() + make_interval(days => ${INVITE_DAYS}), ${me.id}::uuid)
          on conflict (email) do update set token_hash = excluded.token_hash, expires_at = excluded.expires_at, invited_by = excluded.invited_by, updated_at = now()
          returning id, email, expires_at, created_at`)
      ).rows as { id: string; email: string; expires_at: Date; created_at: Date }[];
      const link = `${appUrl}/signup?email=${encodeURIComponent(address)}&${INVITE_FIELD}=${token}`;
      await email.send({ to: address, subject: `You're invited to ${appName}`, text: `You're invited to ${appName}. Create your account with this address:\n\n${link}\n\nThe invitation lasts ${INVITE_DAYS} days.` });
      return { id: row!.id, email: row!.email, expiresAt: new Date(row!.expires_at), createdAt: new Date(row!.created_at) };
    },
    async list() {
      await inviter("read");
      const rows = (await db.execute(sql`select id, email, expires_at, created_at from signup_invite where expires_at > now() order by created_at desc`)).rows as { id: string; email: string; expires_at: Date; created_at: Date }[];
      return rows.map((r) => ({ id: r.id, email: r.email, expiresAt: new Date(r.expires_at), createdAt: new Date(r.created_at) }));
    },
    async revoke(id) {
      await inviter("manage");
      if (!/^[0-9a-f-]{36}$/i.test(id)) throw new EndpointError(404, "not found");
      const gone = await db.execute(sql`delete from signup_invite where id = ${id}::uuid`);
      if (gone.rowCount === 0) throw new EndpointError(404, "not found");
    },
  };
}

// The browser's side: GET lists, POST { email } invites, DELETE /<id> revokes.
export async function serveInvites(request: Request, path: string, invites: Invites): Promise<Response> {
  try {
    if (path === INVITES_API && request.method === "GET") return Response.json(await invites.list());
    if (path === INVITES_API && request.method === "POST") {
      const body = await readJsonBody<{ email?: unknown }>(request);
      if (!body || typeof body.email !== "string") return Response.json({ error: "send { email }" }, { status: 400 });
      return Response.json(await invites.create(body.email), { status: 201 });
    }
    const id = path.startsWith(`${INVITES_API}/`) ? path.slice(INVITES_API.length + 1) : undefined;
    if (id && request.method === "DELETE") {
      await invites.revoke(id);
      return Response.json({});
    }
    return Response.json({ error: "not found" }, { status: 404 });
  } catch (thrown) {
    const refused = thrown instanceof Response ? undefined : await refusal(thrown);
    if (refused) return Response.json({ error: refused.message }, { status: refused.status });
    throw thrown;
  }
}
