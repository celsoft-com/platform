// The super admin's settings, one category per connection, rendered by Service Dark's Settings.
import { z } from "zod";

// Write-only: the page never holds a saved key, so these are drawn by a custom page that shows only whether one is set.
const secret = (title: string, description: string, placeholder: string) => z.string().default("").meta({ title, description, placeholder });

export const InstanceSettings = z.object({
  cloudflare: z
    .object({ token: secret("API token", "The instance's Cloudflare token. Create token fills in only what the running instance uses; on Cloudflare's page, pick only the zones apps use. The new one is checked before it replaces this one, which you then delete in Cloudflare.", "Paste a new token") })
    .meta({ title: "Cloudflare", icon: "cloud", description: "The token the instance uses for your account." }),
  github: z
    .object({
      app: z.string().default("").meta({ title: "GitHub App", description: "The instance's own private app.", mono: true, readOnly: true }),
      owner: z.string().default("").meta({ title: "Owner", description: "Where the app belongs, and where it keeps each Source's repo.", mono: true, readOnly: true }),
    })
    .meta({ title: "GitHub", icon: "git-branch", description: "Manages each Source's repo, merges updates into it, and hears its pushes and pull requests." }),
  database: z
    .object({ neonKey: secret("Neon API key", "An organization API key; the instance makes each app's database with it.", "Paste a Neon organization API key") })
    .meta({ title: "Database", icon: "database", description: "Where apps' databases live." }),
  email: z
    .object({
      resendKey: secret("Resend API key", "A key with Full access. Only the instance holds it: it adds sending domains, and every app sends through the instance, which sets the app's from-address, so no app can send as another.", "Paste a Resend API key"),
      sender: z.string().default("").meta({ title: "Default sender", description: "Every app sends email from this app's address, under its own name, unless it is set to send from its own." }),
    })
    .meta({ title: "Email", icon: "mail", description: "How apps send email. Resend Free holds one sending domain, so apps share the default sender's, each under its own name; an app sends from its own address only on a Resend plan with room for another domain." }),
  admins: z
    .object({
      emails: z
        .array(z.email("Enter a valid email address, like ann@example.com."))
        .default([])
        .meta({ title: "Platform admins", description: "People who add and manage apps. They sign in with an emailed code and never see these settings." }),
    })
    .meta({ title: "Platform admins", icon: "users", description: "Who manages apps.", save: "button" }),
  addresses: z
    .object({
      domains: z
        .array(z.string())
        .default([])
        .meta({ title: "Domains apps may use", description: "One per line: a domain of the account's, or a subdomain such as apps.example.com. A new app address must be one of these or under one; apps already elsewhere stay. None listed lets apps use any of the account's domains." }),
    })
    .meta({ title: "App addresses", icon: "globe", description: "Where apps may be.", save: "button" }),
  agents: z.object({}).meta({ title: "Agents", icon: "terminal", description: "Programs, such as coding agents, that work the instance for the admin who approved them." }),
  connectors: z
    .object({
      callbacks: z
        .array(z.string().min(1, "Enter an address, like https://claude.ai/api/mcp/auth_callback."))
        .default([])
        .meta({
          title: "Connector callbacks",
          description: "One per line. Where an MCP client's sign-in may send its code, the only addresses that can act for whoever approves it. An address with no path allows any path on its host; one on localhost, 127.0.0.1 or [::1] with no port allows any port.",
          mono: true,
        }),
    })
    .meta({ title: "Connectors", icon: "link", description: "Which MCP clients, such as claude.ai, may sign in to the instance.", save: "button" }),
});

export type InstanceSettings = z.infer<typeof InstanceSettings>;
