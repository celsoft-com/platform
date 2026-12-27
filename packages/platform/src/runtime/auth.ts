import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { apiKey } from "@better-auth/api-key";
import { mcp } from "@better-auth/mcp";
// Lets the declaration of createAuth name the OAuth provider types the MCP plugin brings.
import type {} from "@better-auth/oauth-provider";
// Lets the declaration of createAuth name the schema types the API key plugin brings.
import type {} from "@better-auth/core/db/internal";
import { admin, jwt } from "better-auth/plugins";
import { adminAc, userAc } from "better-auth/plugins/admin/access";
import { sql } from "drizzle-orm";
import { APIError } from "better-auth/api";
import { generateId } from "better-auth";
import { INVITE_FIELD, INVITE_ONLY, signupWay, useInvite } from "./invites.js";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { readJsonBody } from "./shared.js";
import { authSchema } from "../schema.js";
import type { Email } from "./email.js";
import { AUTH_COOKIES, cookiePrefix } from "./cookies.js";
import { endConnections } from "./connections.js";

export const AUTH_PATH = "/api/auth";
export const TOKEN_DAYS = 90;
export const MAX_TOKEN_DAYS = 365;
export const TOKEN_PREFIX = "pat_";
export const OWNER_ROLE = "owner";
const RESET_SECONDS = 60 * 60;

export interface AuthSettings {
  db: NodePgDatabase<Record<string, unknown>>;
  secret: string;
  baseURL: string;
  email: Email;
  requireVerification: boolean;
  signup: "invite" | "open";
  appName: string;
  // The address the app's first owner signs up with, lowercased, when the instance named one.
  owner?: string | undefined;
}

// Whether this account becomes the app's owner: only while it is the app's one account, so never once
// another has existed beside it, and only at the address the instance named, when it named one.
async function becomesOwner(db: NodePgDatabase<Record<string, unknown>>, user: { id?: string; email: string }, owner: string | undefined): Promise<boolean> {
  if (owner && user.email.trim().toLowerCase() !== owner) return false;
  const id = user.id ?? null;
  const [row] = (await db.execute(sql`select not exists (select 1 from "user" where ${id}::uuid is null or id <> ${id}::uuid) as alone`)).rows as { alone: boolean }[];
  return row!.alone;
}

export function createAuth({ db, secret, baseURL, email, requireVerification, signup, appName, owner }: AuthSettings) {
  const auth = betterAuth({
    secret,
    baseURL,
    basePath: AUTH_PATH,
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
    // The JWT plugin's session-to-token route is not part of the platform.
    disabledPaths: ["/token"],
    // Postgres fills every id with uuidv7(), so Better Auth leaves the column out.
    // Over https its cookies are __Host- (see cookies.ts) rather than Better Auth's __Secure-, which
    // it adds itself unless told not to.
    advanced: {
      database: { generateId: "uuid" },
      ...(cookiePrefix(baseURL) && { cookiePrefix: `${cookiePrefix(baseURL)}${AUTH_COOKIES}`, useSecureCookies: false, defaultCookieAttributes: { secure: true } }),
    },
    // The Workers rate limiting binding guards these routes before Better Auth sees them.
    rateLimit: { enabled: false },
    session: {
      // Most requests read the session from a signed cookie instead of the database; a revoked
      // session therefore keeps working until this copy expires.
      cookieCache: { enabled: true, maxAge: 60 },
    },
    // Reset tokens and the like are kept only as hashes, so reading the database resets no password.
    verification: { storeIdentifier: "hashed" },
    emailAndPassword: {
      enabled: true,
      revokeSessionsOnPasswordReset: true,
      // An MCP client's tokens outlive the session they were issued in, so they end here.
      onPasswordReset: async ({ user }) => endConnections(db, user.id),
      requireEmailVerification: requireVerification,
      // A refused sign-up answers like a sign-up that worked, as Better Auth already does for an
      // address with an account, so the answer never tells who is invited; the admin plugin's
      // fields are filled in as a real account's are.
      customSyntheticUser: ({ coreFields, additionalFields, id }) => ({ ...coreFields, role: "user", banned: false, banReason: null, banExpires: null, ...additionalFields, id }),
      sendResetPassword: async ({ user, url }) => {
        await email.send({ to: user.email, subject: "Reset your password", text: `Reset your password:\n\n${url}\n\nIf you did not ask for this, ignore this email.` });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      // An account whose confirmation never arrived, such as before the sending domain verified,
      // gets another each time it tries to sign in, so it is never stuck.
      sendOnSignIn: true,
      autoSignInAfterVerification: true,
      // Where an app confirms addresses, the owner is chosen once theirs is confirmed, so an address
      // nobody can confirm never takes the app.
      beforeEmailVerification: async (user) => {
        if (await becomesOwner(db, user, owner)) await db.execute(sql`update "user" set role = ${OWNER_ROLE} where id = ${user.id}::uuid`);
      },
      sendVerificationEmail: async ({ user, url }) => {
        if (user.emailVerified) return;
        await email.send({ to: user.email, subject: "Confirm your email", text: `Confirm your email address:\n\n${url}` });
      },
      // Anyone may have set the password before the address was confirmed, so on its first
      // confirmation it is dropped, with any sessions, and the person confirming chooses their own.
      afterEmailVerification: async (user, request) => {
        const dropped = await db.execute(sql`update account set password = null where user_id = ${user.id}::uuid and provider_id = 'credential' and password is not null`);
        if (!dropped.rowCount) return;
        await db.execute(sql`delete from session where user_id = ${user.id}::uuid`);
        const token = generateId(24);
        const context = await auth.$context;
        await context.internalAdapter.createVerificationValue({ identifier: `reset-password:${token}`, value: user.id, expiresAt: new Date(Date.now() + RESET_SECONDS * 1000) });
        const target = new URL(`${baseURL}/reset`);
        // The sign-up's next page, organization invitation and AI client ride along, as sign-in carries them.
        const callback = request && new URL(request.url).searchParams.get("callbackURL");
        if (callback) for (const [k, v] of new URL(callback, baseURL).searchParams) target.searchParams.append(k, v);
        target.searchParams.set("token", token);
        target.searchParams.set("email", user.email);
        target.searchParams.set("confirmed", "1");
        throw new APIError("FOUND", undefined, { location: `${target.pathname}${target.search}` });
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Where addresses go unconfirmed, as in local dev and tests, the first account is saved as
          // the owner, so the sign-up reply and its session say so. Two sign-ups at the same instant
          // on a new app may both become owner; that is accepted.
          // A sign-up through an invitation's own link has its address proven by the link's token.
          before: async (user, ctx) => {
            let verified = false;
            if (ctx?.path === "/sign-up/email") {
              const way = await signupWay(db, user.email, (ctx.body as Record<string, unknown> | undefined)?.[INVITE_FIELD], { open: signup === "open", owner });
              if (!way) {
                await email.send({ to: user.email, subject: `${appName} is invite-only`, text: `Someone tried to create an account on ${appName} with this address. ${INVITE_ONLY}.\n\nIf it was not you, ignore this email.` });
                throw APIError.from("FORBIDDEN", { message: INVITE_ONLY, code: "INVITE_ONLY" });
              }
              verified = way === "invited";
            }
            const owns = !requireVerification && (await becomesOwner(db, user, owner));
            return { data: { ...user, ...(owns && { role: OWNER_ROLE }), ...(verified && { emailVerified: true }) } };
          },
          // Its invitation, if it had one, is used up.
          after: async (user) => {
            await useInvite(db, user.email);
          },
        },
      },
    },
    // Always installed so their tables and types never change; the runtime hides the MCP routes
    // unless platform.jsonc turns MCP on. Organizations are the platform's own, in organizations.ts.
    plugins: [
      admin({ defaultRole: "user", adminRoles: [OWNER_ROLE, "admin"], roles: { [OWNER_ROLE]: adminAc, admin: adminAc, user: userAc } }),
      // Personal API tokens: hashed, 90 days unless the creator picks another length up to 365, with
      // the cap in their metadata. The platform verifies them itself on /api/ and never lets Better
      // Auth turn one into a session, so no token reaches /api/auth/*.
      apiKey({
        defaultPrefix: TOKEN_PREFIX,
        requireName: true,
        maximumNameLength: 100,
        enableMetadata: true,
        enableSessionForAPIKeys: false,
        // Read from no header, so Better Auth itself never accepts a token.
        apiKeyHeaders: [],
        keyExpiration: { defaultExpiresIn: TOKEN_DAYS * 24 * 60 * 60, minExpiresIn: 1, maxExpiresIn: MAX_TOKEN_DAYS },
        rateLimit: { enabled: false },
      }),
      // The OAuth server AI clients sign in through to reach the app's MCP endpoints; its tokens
      // are JWTs bound to the app's /mcp, signed with keys the JWT plugin keeps.
      // Without this, every session lookup signs a JWT into a set-auth-jwt header, reading the
      // signing keys from the database; nothing the platform serves reads that header.
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: `${baseURL}/mcp`,
        scopes: ["openid", "profile", "email", "offline_access"],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Clients that leave out their type are judged by their redirect URIs, so local ones work.
        clientRegistrationDefaultApplicationType: "infer",
      }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

const isOwner = (role: unknown) => typeof role === "string" && role.split(",").some((r) => r.trim() === OWNER_ROLE);

// Better Auth lets every admin role act on any account. Only an owner may act on an owner's
// account, its sessions included, or give anyone the owner role.
export async function touchesOwner(request: Request, path: string, db: NodePgDatabase<Record<string, unknown>>, callerId: string | undefined): Promise<boolean> {
  if (request.method !== "POST" || !callerId || !path.startsWith(`${AUTH_PATH}/admin/`) || path === `${AUTH_PATH}/admin/has-permission`) return false;
  const body = await readJsonBody<{ userId?: unknown; sessionToken?: unknown; role?: unknown; data?: { role?: unknown } }>(request, { clone: true });
  // Better Auth turns any userId into text, and Postgres takes an id in braces or without hyphens, so
  // an owner's id is known by its digits however it is spelled.
  const digits = String(body?.userId).replace(/[^0-9a-f]/gi, "");
  const target = digits.length === 32 ? digits : null;
  const token = typeof body?.sessionToken === "string" ? body.sessionToken : null;
  const [row] = (
    await db.execute(sql`select (select role from "user" where id = ${callerId}::uuid) as caller,
      (select role from "user" where id = ${target}::uuid) as target,
      (select u.role from "session" s join "user" u on u.id = s.user_id where s.token = ${token}) as holder`)
  ).rows as { caller: string | null; target: string | null; holder: string | null }[];
  if (isOwner(row?.caller)) return false;
  const granted = [body?.role, body?.data?.role].flat();
  return isOwner(row?.target) || isOwner(row?.holder) || granted.some(isOwner);
}

export const RESET_SCREEN = "/reset";

// The reset link always leads to the reset screen, so it can never carry its token anywhere else.
export async function pinResetRedirect(request: Request): Promise<Request> {
  const body = await readJsonBody<Record<string, unknown>>(request);
  const email = typeof body?.email === "string" ? body.email : undefined;
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const redirectTo = email === undefined ? RESET_SCREEN : `${RESET_SCREEN}?email=${encodeURIComponent(email)}`;
  return new Request(request.url, { method: "POST", headers, body: JSON.stringify({ ...body, redirectTo }) });
}
