import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, unique, uniqueIndex, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";

// Better Auth's tables, with its core and admin fields, transcribed from
// getAuthTables() in the installed version; schema.test.ts fails when they drift apart.
// Property keys stay camelCase because the Drizzle adapter matches Better Auth's field names
// against them; column names are snake_case like the rest of an app's tables.

// Every id is a UUIDv7 filled by Postgres 18, so ids sort by creation time and are never
// supplied by code. An id is not a secret: anything unguessable gets its own token.
export const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
export const timestamps = () => ({
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const user = pgTable("user", {
  id: id(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  role: text("role"),
  banned: boolean("banned").default(false),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires", { withTimezone: true }),
  ...timestamps(),
});

export const session = pgTable(
  "session",
  {
    id: id(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    impersonatedBy: uuid("impersonated_by"),
    ...timestamps(),
  },
  (t) => [index("session_user_id_idx").on(t.userId)],
);

export const account = pgTable(
  "account",
  {
    id: id(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps(),
  },
  (t) => [index("account_user_id_idx").on(t.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: id(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps(),
  },
  (t) => [index("verification_identifier_idx").on(t.identifier)],
);

// The JWT and MCP plugins: signing keys, and the OAuth clients, tokens and consents of AI clients
// that sign in to an app's MCP server. Installed for every app with auth, used when MCP is on.

const at = (name: string) => timestamp(name, { withTimezone: true });
const texts = (name: string) => text(name).array();

export const jwks = pgTable("jwks", {
  id: id(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: at("created_at").notNull().defaultNow(),
  expiresAt: at("expires_at"),
  alg: text("alg"),
  crv: text("crv"),
});

export const oauthClient = pgTable(
  "oauth_client",
  {
    id: id(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: boolean("disabled").default(false),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    scopes: texts("scopes"),
    clientCredentialsScopes: texts("client_credentials_scopes"),
    userId: uuid("user_id").references(() => user.id, { onDelete: "cascade" }),
    createdAt: at("created_at").defaultNow(),
    updatedAt: at("updated_at").defaultNow(),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: texts("contacts"),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: texts("redirect_uris").notNull(),
    postLogoutRedirectUris: texts("post_logout_redirect_uris"),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: texts("grant_types"),
    responseTypes: texts("response_types"),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    metadata: jsonb("metadata"),
  },
  (t) => [index("oauth_client_user_id_idx").on(t.userId)],
);

export const oauthResource = pgTable("oauth_resource", {
  id: id(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: texts("allowed_scopes"),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required").default(false),
  disabled: boolean("disabled").default(false),
  createdAt: at("created_at").defaultNow(),
  updatedAt: at("updated_at").defaultNow(),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});

export const oauthClientResource = pgTable(
  "oauth_client_resource",
  {
    id: id(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: "cascade" }),
    metadata: jsonb("metadata"),
    createdAt: at("created_at").defaultNow(),
  },
  (t) => [index("oauth_client_resource_client_id_idx").on(t.clientId), index("oauth_client_resource_resource_id_idx").on(t.resourceId)],
);

export const oauthRefreshToken = pgTable(
  "oauth_refresh_token",
  {
    id: id(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => session.id, { onDelete: "set null" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: texts("resources"),
    requestedUserInfoClaims: texts("requested_user_info_claims"),
    expiresAt: at("expires_at"),
    createdAt: at("created_at").defaultNow(),
    revoked: at("revoked"),
    rotatedAt: at("rotated_at"),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: at("rotation_replay_expires_at"),
    authTime: at("auth_time"),
    confirmation: jsonb("confirmation"),
    scopes: texts("scopes").notNull(),
  },
  (t) => [
    index("oauth_refresh_token_client_id_idx").on(t.clientId),
    index("oauth_refresh_token_session_id_idx").on(t.sessionId),
    index("oauth_refresh_token_user_id_idx").on(t.userId),
    index("oauth_refresh_token_authorization_code_id_idx").on(t.authorizationCodeId),
  ],
);

export const oauthAccessToken = pgTable(
  "oauth_access_token",
  {
    id: id(),
    token: text("token").unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => session.id, { onDelete: "set null" }),
    userId: uuid("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: texts("resources"),
    requestedUserInfoClaims: texts("requested_user_info_claims"),
    refreshId: uuid("refresh_id").references(() => oauthRefreshToken.id, { onDelete: "cascade" }),
    expiresAt: at("expires_at"),
    createdAt: at("created_at").defaultNow(),
    revoked: at("revoked"),
    confirmation: jsonb("confirmation"),
    scopes: texts("scopes").notNull(),
  },
  (t) => [
    index("oauth_access_token_client_id_idx").on(t.clientId),
    index("oauth_access_token_session_id_idx").on(t.sessionId),
    index("oauth_access_token_user_id_idx").on(t.userId),
    index("oauth_access_token_authorization_code_id_idx").on(t.authorizationCodeId),
    index("oauth_access_token_refresh_id_idx").on(t.refreshId),
  ],
);

export const oauthConsent = pgTable(
  "oauth_consent",
  {
    id: id(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    resources: texts("resources"),
    requestedUserInfoClaims: texts("requested_user_info_claims"),
    scopes: texts("scopes").notNull(),
    createdAt: at("created_at").defaultNow(),
    updatedAt: at("updated_at").defaultNow(),
  },
  (t) => [index("oauth_consent_client_id_idx").on(t.clientId), index("oauth_consent_user_id_idx").on(t.userId)],
);

// The level a person chose on the consent screen for an AI client, which caps every MCP call it
// makes as them; a consent with no row, from before levels existed, is uncapped.
export const mcpCap = pgTable(
  "mcp_cap",
  {
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    cap: text("cap").notNull(),
    ...timestamps(),
  },
  (t) => [primaryKey({ columns: [t.clientId, t.userId] }), index("mcp_cap_user_id_idx").on(t.userId), check("mcp_cap_level", sql`${t.cap} in ('read', 'create', 'write', 'delete', 'manage')`)],
);

// Its id is a client assertion's jti, chosen by the client, so it is text rather than a UUID.
export const oauthClientAssertion = pgTable("oauth_client_assertion", {
  id: text("id").primaryKey(),
  expiresAt: at("expires_at").notNull(),
});

// Better Auth's API key plugin: personal API tokens, stored only as hashes. A token acts as the user
// it names, capped at the level in its metadata; see docs/design.md, App Code, API tokens.
export const apikey = pgTable(
  "apikey",
  {
    id: id(),
    configId: text("config_id").notNull().default("default"),
    name: text("name"),
    start: text("start"),
    referenceId: uuid("reference_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    prefix: text("prefix"),
    key: text("key").notNull(),
    refillInterval: integer("refill_interval"),
    refillAmount: integer("refill_amount"),
    lastRefillAt: at("last_refill_at"),
    enabled: boolean("enabled").default(true),
    rateLimitEnabled: boolean("rate_limit_enabled").default(true),
    rateLimitTimeWindow: integer("rate_limit_time_window"),
    rateLimitMax: integer("rate_limit_max"),
    requestCount: integer("request_count").default(0),
    remaining: integer("remaining"),
    lastRequest: at("last_request"),
    expiresAt: at("expires_at"),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
    permissions: text("permissions"),
    metadata: text("metadata"),
  },
  (t) => [index("apikey_config_id_idx").on(t.configId), index("apikey_reference_id_idx").on(t.referenceId), index("apikey_key_idx").on(t.key)],
);

// The platform's own organizations, replacing Better Auth's organization plugin so no role checks
// run beside control points; see docs/design.md, Auth behavior, Organizations. Members carry no
// roles: each organization's built-in Admins team, the one team with `admins` set, does what an
// admin role would. The tables exist whenever auth is on, so turning organizations off and on
// again only hides and restores routes.

export const organization = pgTable("organization", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  ...timestamps(),
});

export const member = pgTable(
  "member",
  {
    id: id(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ...timestamps(),
  },
  (t) => [unique("member_once").on(t.organizationId, t.userId), index("member_user_id_idx").on(t.userId)],
);

export const team = pgTable(
  "team",
  {
    id: id(),
    name: text("name").notNull(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    admins: boolean("admins").notNull().default(false),
    ...timestamps(),
  },
  (t) => [index("team_organization_id_idx").on(t.organizationId), uniqueIndex("team_one_admins").on(t.organizationId).where(sql`${t.admins}`)],
);

// A team member is also a member of the team's organization; leaving the organization leaves its
// teams in the same transaction, and checks ignore a team row whose user left anyway.
export const teamMember = pgTable(
  "team_member",
  {
    id: id(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => team.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ...timestamps(),
  },
  (t) => [unique("team_member_once").on(t.teamId, t.userId), index("team_member_user_id_idx").on(t.userId)],
);

// Accepted by a signed-in user whose confirmed email matches, so the id in the link is no secret.
export const invitation = pgTable(
  "invitation",
  {
    id: id(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "cascade" }),
    expiresAt: at("expires_at").notNull(),
    inviterId: uuid("inviter_id").references(() => user.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [unique("invitation_once").on(t.organizationId, t.email), index("invitation_email_idx").on(t.email), check("invitation_email_lower", sql`${t.email} = lower(${t.email})`)],
);

// Access: control points, their grants and links behind app.access; see docs/design.md, App Code,
// Access. Levels are stored as numbers, 1 read to 5 manage. A point's id is the resource it gates,
// any globally unique text the app chooses; ids starting `organization:` and `team:` belong to the
// points the platform makes for each organization and team. `organization_id` is the organization
// a point sits under, kept on every point so admins and the across-organization rule need no walk.

export const accessPoint = pgTable(
  "access_point",
  {
    id: text("id").primaryKey(),
    parentId: text("parent_id").references((): AnyPgColumn => accessPoint.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    forOrganization: uuid("for_organization")
      .unique()
      .references(() => organization.id, { onDelete: "cascade" }),
    forTeam: uuid("for_team")
      .unique()
      .references(() => team.id, { onDelete: "cascade" }),
    inherits: boolean("inherits").notNull().default(false),
    static: boolean("static").notNull().default(false),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [
    index("access_point_parent_idx").on(t.parentId),
    index("access_point_organization_idx").on(t.organizationId),
    check("access_point_id", sql`length(${t.id}) between 1 and 200`),
    check("access_point_not_own_parent", sql`${t.parentId} is distinct from ${t.id}`),
    check("access_point_organization_id", sql`(${t.forOrganization} is not null) = (${t.id} like 'organization:%')`),
    check("access_point_team_id", sql`(${t.forTeam} is not null) = (${t.id} like 'team:%')`),
  ],
);

// Each point's chain, stored: the point itself at depth 0 and, while each point inherits, its
// parents above it. Kept by triggers on access_point that the platform installs after migrations,
// so a check reads the chain with one index lookup instead of walking it.
export const accessAncestor = pgTable(
  "access_ancestor",
  {
    pointId: text("point_id")
      .notNull()
      .references(() => accessPoint.id, { onDelete: "cascade" }),
    ancestorId: text("ancestor_id")
      .notNull()
      .references(() => accessPoint.id, { onDelete: "cascade" }),
    depth: smallint("depth").notNull(),
  },
  (t) => [primaryKey({ columns: [t.pointId, t.ancestorId] }), index("access_ancestor_ancestor_idx").on(t.ancestorId)],
);

export const accessGrant = pgTable(
  "access_grant",
  {
    id: id(),
    pointId: text("point_id")
      .notNull()
      .references(() => accessPoint.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => user.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    everyone: boolean("everyone"),
    // Whoever has the owner role when a check runs, so a new owner takes the grant with it.
    owner: boolean("owner"),
    email: text("email"),
    level: smallint("level").notNull(),
    grantedBy: uuid("granted_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [
    unique("access_grant_once").on(t.pointId, t.userId, t.teamId, t.organizationId, t.everyone, t.owner, t.email).nullsNotDistinct(),
    check("access_grant_one_grantee", sql`num_nonnulls(${t.userId}, ${t.teamId}, ${t.organizationId}, ${t.everyone}, ${t.owner}, ${t.email}) = 1`),
    check("access_grant_level", sql`${t.level} between 1 and 5`),
    check("access_grant_everyone", sql`${t.everyone} is null or (${t.everyone} and ${t.level} = 1)`),
    check("access_grant_owner", sql`${t.owner} is null or ${t.owner}`),
    check("access_grant_email_lower", sql`${t.email} = lower(${t.email})`),
    index("access_grant_point_idx").on(t.pointId),
    index("access_grant_user_idx").on(t.userId),
    index("access_grant_team_idx").on(t.teamId),
    index("access_grant_organization_idx").on(t.organizationId),
    index("access_grant_email_idx").on(t.email),
    // A check looks up each kind of grantee on each point of a chain.
    index("access_grant_point_user_idx").on(t.pointId, t.userId).where(sql`${t.userId} is not null`),
    index("access_grant_point_team_idx").on(t.pointId, t.teamId).where(sql`${t.teamId} is not null`),
    index("access_grant_point_organization_idx").on(t.pointId, t.organizationId).where(sql`${t.organizationId} is not null`),
    index("access_grant_point_email_idx").on(t.pointId, t.email).where(sql`${t.email} is not null`),
    index("access_grant_point_everyone_idx").on(t.pointId).where(sql`${t.everyone}`),
  ],
);

// Only a hash of each link's token is stored, so the database never holds a working link.
export const accessLink = pgTable(
  "access_link",
  {
    id: id(),
    pointId: text("point_id")
      .notNull()
      .references(() => accessPoint.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    level: smallint("level").notNull(),
    label: text("label"),
    expiresAt: at("expires_at"),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [
    check("access_link_level", sql`${t.level} between 1 and 3`),
    check("access_link_label", sql`${t.label} is null or length(${t.label}) between 1 and 100`),
    index("access_link_point_idx").on(t.pointId),
  ],
);

// An invitation to sign up, once sign-up is invite-only: one address, used up when it signs up.
// Only a hash of its link's token is stored; an invitation made before tokens has none and works
// again once renewed.
export const signupInvite = pgTable(
  "signup_invite",
  {
    id: id(),
    email: text("email").notNull().unique(),
    tokenHash: text("token_hash"),
    expiresAt: at("expires_at").notNull(),
    invitedBy: uuid("invited_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [check("signup_invite_email_lower", sql`${t.email} = lower(${t.email})`)],
);

export const authSchema = {
  user,
  session,
  account,
  verification,
  jwks,
  oauthClient,
  oauthResource,
  oauthClientResource,
  oauthRefreshToken,
  oauthAccessToken,
  oauthConsent,
  oauthClientAssertion,
  apikey,
};

export const organizationSchema = { organization, member, team, teamMember, invitation };

export const inviteSchema = { signupInvite };

export const accessSchema = { accessPoint, accessAncestor, accessGrant, accessLink };
