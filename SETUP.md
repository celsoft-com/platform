# Setup

Initial setup of a Platform Instance, all in the browser. [docs/design.md](docs/design.md)
section 16 is the full design, including what happens in each state.

Claude can do all of this with you: in Claude Code, `/plugin install celsoft-platform --marketplace
celsoft-com/platform` installs the `celsoft-platform-instance` skill; in claude.ai, point Claude at
`https://<your instance>/skill.md`, and once the instance is claimed, add `https://<your instance>/mcp`
as a custom connector so Claude acts on it there too. Keep the skill in step with this guide; its
tests check it.

## You need

1. **Cloudflare Workers Paid, $5 a month:** the instance builds every app in a Cloudflare
   Container, which Workers Free refuses. It covers the instance and all its apps, with about 100
   builds a month included and about $0.004 a build after that. Upgrade before you click Deploy to
   Cloudflare, so its first deploy makes the build machine.
2. **Cloudflare Zero Trust Free:** signs admins in to the instance (Access), free for up to 50
   people. Reserving switches it on for you.
3. **GitHub Free:** an account, or an org, to hold your clone of this repo, `platform-deployed`,
   which Deploy to Cloudflare creates, and one Source for each app upstream, a private clone such
   as `pages-deployed`, however many apps run from it.
4. **Neon and Resend, optional:** each one's free plan is enough to start. Neon gives apps their
   databases and Resend sends their email; add their keys under Settings when an app needs them.
   Resend Free covers one sending domain, which is enough for every app: they all send from the
   first app's address, each under its own name. An app that sends from its own address needs a
   Resend plan with room for another domain; one that sends from a domain Resend already holds and
   has verified, under one of your domains, needs none.

## Steps

1. **Start:** on this repo's GitHub page, click **Deploy to Cloudflare**.
2. **Sign in:** sign in to Cloudflare. The first time, connect GitHub and pick the account or org
   that will hold the clone.
3. **Create:** confirm the repo and Worker names, `platform` by default, and click **Create and
   deploy**. The build runs on Cloudflare and takes about two minutes.
4. **Open it:** visit the Worker's address, which shows the setup form.
5. **Reserve it:** click **Create token**. The Cloudflare dashboard opens with every permission the
   instance needs to set itself up filled in; pick only the zones apps will use, create it, copy it,
   paste it into the form with your email, and submit. This setup token is replaced right after you
   sign in. The page shows each step as it happens, up to the instance running with the token.
6. **Claim it:** the page lists what setup did and says one step is left. Click **Sign in as**
   your email, enter the code Cloudflare emails to that same address, and you are the super admin.

## After you sign in

Setup has three steps; each checks its own work and says what it confirmed, or what stopped it.

1. **Running token:** click **Create token** for the token the instance runs with from now on, which
   cannot change your account's sign-in as the setup token can; pick the same zones, create it, and
   paste it. Then delete the setup token, `platform-setup`, in Cloudflare, under **Manage Account**,
   **Account API Tokens**.
2. **GitHub App:** name the GitHub org your app repos live in, or leave it empty for your own
   account, then create the app on GitHub.
3. **Install it:** GitHub's install page opens next. Choose **Only select repositories**, pick the
   repo Deploy to Cloudflare made, and install. The instance learns its own repo from that, once it
   runs with the app's credentials, each step shown on the page; each Source's repo joins the same installation when you adopt it.

Then you are in the admin interface: Apps, Sources, and Settings, where you connect Neon (a Neon
organization API key) and Resend (an API key with Full access) and name platform admins whenever
you want.

## Adopting a Source

A Source is a repo the instance's GitHub App manages; every app deploys one. Only the super admin
adopts them.

1. **Open Sources** and click **Adopt a Source**.
2. **Name the upstream:** `owner/name` or its link, such as `celsoft-com/pages`; click **Read repo**.
3. **Continue on GitHub:** GitHub asks you once to let the instance make
   `<owner>/<upstream>-deployed`, a private clone of it. Sources then shows each step of the clone on its row.
   A repo already in your owner is adopted as it is instead, once the GitHub App is on it.
   Either way it holds none of the upstream's GitHub workflows, which would run in your account.
4. **From then on:** when the upstream makes a newer release, Sources shows it waiting. The instance
   looks every 15 minutes and whenever you open Sources, which says when it last did; **Look again**
   looks now. **Update** lists every commit the release brings, with a link to compare them on GitHub;
   confirm, and it merges exactly that release and deploys every app on the Source, showing each step there until every app is
   live. If something stops it, it says what and how to fix it, and **Try again** goes on from there. **Remove** works once no app uses it,
   and leaves the repo on GitHub.

## Adding an app

1. **Open Apps** and click **Add app**.
2. **Pick its Source,** and its folder if the app is not at the root; click **Read Source**. The page
   shows what the app needs.
3. **Fill in:** a name, an address under one of your domains such as `notes.example.com` (or, once
   you list some in Settings, App addresses, under one of those), and the app's admins. Leave the build commands empty to use the repo's own. An app that sends email also
   picks where it sends from: the default sender's domain, its own address, or a domain Resend
   already holds and has verified. On a Resend plan at its domain limit, a new app shares the
   default sender's domain.
4. **Click Add and deploy:** the app's page shows each step as it runs, and links to the app once
   it is live. A database needs a Neon key in Settings, and email a Resend key.
5. **From then on:** pushes to its Source deploy it, and pull requests there get previews.

## Moving a live site in

1. **Add it at a temporary address,** such as `new-notes.example.com`, while the old Worker still
   serves `notes.example.com`. If Resend already holds `notes.example.com` for the old site, pick it
   under **Email from**, so the first deploy needs no new Resend domain.
2. **Bring its content over:** an agent runs the site's migration under the managed script
   `instance-with-tokens`, which is `mise run instance:with-tokens -- TARGET=<app>@<old worker>
   SITE=<old worker>:manage -- <migrate command>` (anywhere else, the skill's `node
   scripts/instance.mjs with-tokens` with the same arguments). The instance makes short-lived tokens
   in each site's own database and revokes them when the command ends, so nobody makes or pastes one;
   `@<old worker>` brings the old site's owner over first, so they sign in as before. Run the
   migration's dry run first, then the real one, and check the new site at its temporary address.
3. **Move it:** in the app's Settings, change its address to `notes.example.com` and confirm taking
   it over from the old Worker. Its email does not change, and the instance never deletes a Resend
   domain it did not make.
4. **Retire the old site later:** the old Worker now serves nothing but keeps its data. Share links,
   API tokens and accounts other than the owner's never move, so keep it a while. Then an agent posts
   `retire` with its name, `mise run instance:api -- POST retire '{"worker":"<old worker>"}'`, which
   only lists what it would delete and keep; add `"dryRun":false` to delete the old Worker, its
   Hyperdrive connections, R2 buckets and Neon project, each step shown on the app's page. What an app or another Worker still uses
   stays, and so does its sending domain.

## Updating the instance

1. **Its repo:** Sources lists it first, as this instance's own Source.
2. **Update:** when a newer platform version is out, Sources shows it waiting; **Update** lists
   its commits, and those of the other Sources waiting, which come along; confirm, and it merges it
   into that repo, and Cloudflare builds and deploys it, usually in a few minutes. Each step shows on
   the row, through the restart, until this instance runs the new version and its build machine does
   too. The update then brings every app and preview along by itself, one at a time: it puts back
   anything missing and deploys the ones that need it. When it says done, nothing is left to do.
3. **What goes first:** the update restarts this instance, so it waits until every deploy, check,
   removal and other update already running has ended, and Sources says which. Whatever is asked for
   after it is queued until the new version runs. If a run it waits for is stuck, open it to stop it,
   or press **Update without waiting**, which says what is cut off. A push you make to that repo by
   hand is deployed by Cloudflare at once and waits for nothing; runs it cuts off go on by themselves.
4. **If its build fails:** the row says so with what Cloudflare said and a link to the build; **Try
   again** builds the same version once more.
5. **If something needs you:** whatever fails, or goes missing later, stays at the top of every admin
   page with its reason and a button that puts it right. The instance checks every app every 15
   minutes, shows what it is checking when you click **Check again**, and never deletes or replaces anything holding data to put one right.
6. **If it can't see the build:** an older GitHub App lacks the Checks permission; the notice on
   every admin page leads you through giving it. The update works without it, and shows the build once it has it.

## Before adopting Sources with an older GitHub App

An instance whose GitHub App was made before Sources were cloned needs two changes to it, which
Settings, GitHub lists with links: give it Administration and Contents read and write, set its
Callback URL to the address shown, then accept the new permissions where it is installed.

Whenever the App lacks a permission this version uses, such as Checks, which lets an update show how
Cloudflare's build of the instance goes, a notice on every admin page says so. **Add on GitHub** opens
where you set it and save; the notice then turns to **Accept on GitHub**, and goes by itself once you have.

It no longer needs Workflows once the next update of this instance and of each Source has removed the
workflows an earlier clone brought from its upstream. A notice on every admin page says when that is
done, with the link to where you set Workflows to No access.

## Narrowing an older instance's token

An instance set up before the setup and running tokens were apart keeps working with its one token. To
narrow it, open **Settings**, **Cloudflare**: **Create token**, pick only the zones apps use, create it,
paste it with **Replace**, and delete the old one in Cloudflare. A token that misses a zone an app has its
address in is refused, naming it.

## If the GitHub App is put on all repositories

Every admin page says so, with a link to the App's installation settings, until you choose **Only select
repositories** there, pick the repos the page names, and save. Your apps deploy as before meanwhile.

## Getting back in

1. **Restarted before Create and deploy:** click the button again.
2. **Restarted after it:** the build carries on without you; open the Worker's address from
   **Workers & Pages** in the Cloudflare dashboard.
3. **Lost the token before pasting it:** Cloudflare shows a token once, so create another and
   delete the unused one.
4. **Token refused:** the form says why; fix it and submit again. One that says
   the instance restarted before the token could be saved kept nothing of it: submit it again.
5. **Mistyped email, restarted while waiting, or the code expired:** submit a token with the right
   email again, or ask Cloudflare's sign-in for a new code.
6. **Access not switched on:** if the form says so, open **Zero Trust** in the dashboard, click
   **Enable Access**, choose the Free plan, and submit again.
7. **Lost access to your email later:** open the instance's address, click **Lost access to your
   sign-in email?**, and submit a fresh token with your new email.

## Keep it safe

1. **Your clone of the repo:** Cloudflare deploys every push to its `main`, so give push access only
   to super admins.
2. **The Cloudflare account:** anyone who is a member can go around the instance, so keep members
   to super admins.
