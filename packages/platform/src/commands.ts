import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DrizzleMigrator } from "./adapters/drizzle.js";
import { CONFIG_FILE, readConfigText, upgradeConfigText, type Config } from "./config.js";
import { dev, DEV_URL } from "./dev.js";
import { generate } from "./generate.js";
import { invalid, rules, scaffold, upgradeScaffold, type Answers } from "./scaffold.js";
import { packageManager, packageScripts, startScript } from "./scripts.js";
import { AGENT_SKILLS_DIR, installSkills } from "./skills.js";
import { steps, type Terminal } from "./terminal.js";

// What each command does, given what it needs: the app's folder or its loaded config; every word
// to the person goes through the Terminal. Nothing here deploys: the Platform Instance does that.

export type Command =
  | { name: "skills" }
  | { name: "new" }
  | { name: "generate" }
  | { name: "db generate" }
  | { name: "upgrade" }
  | { name: "dev" };

export class UsageError extends Error {}

export interface Flags {
  custom?: string;
  rename?: string[];
  create?: string[];
  name?: string;
  hostname?: string;
}

export interface Input {
  appDir: string;
  dryRun: boolean;
  flags: Flags;
  terminal: Terminal;
}
export interface AppInput extends Input {
  config: Config;
  variables: Record<string, string>;
}

type Of<N extends Command["name"]> = Extract<Command, { name: N }>;

// What a command needs before it runs: only the folder, or the app's config.
export type Spec<N extends Command["name"]> =
  | { needs: "dir"; run(command: Of<N>, input: Input): Promise<void> }
  | { needs: "app"; run(command: Of<N>, input: AppInput): Promise<void> };

// Only `new` has a dry run; the rest refuse --dry-run rather than ignore it.
export const DRY_RUN = new Set(["new"]);

export const SETUP_SKILL = join(AGENT_SKILLS_DIR, "celsoft-platform-setup", "SKILL.md");

export const COMMANDS: { [N in Command["name"]]: Spec<N> } = {
  upgrade: {
    needs: "dir",
    async run(_, { appDir, terminal }) {
      const { text, changes } = upgradeConfigText(await readConfigText(appDir));
      if (changes.length > 0) await writeFile(join(appDir, CONFIG_FILE), text);
      const scaffolded = await upgradeScaffold(appDir);
      if (changes.length === 0 && scaffolded.length === 0) return terminal.log("✓ this app already has the current shape");
      if (changes.length > 0) terminal.log(`✓ ${CONFIG_FILE}: ${changes.join(", ")}`);
      for (const change of scaffolded) terminal.log(`✓ ${change}`);
      terminal.log("review and commit the changes");
    },
  },
  skills: {
    needs: "dir",
    async run(_, { appDir, terminal }) {
      const changed = await installSkills(appDir);
      for (const file of changed) terminal.log(`✓ ${file}`);
      terminal.log(`${changed.length === 0 ? "skills already current; " : ""}next: read ${SETUP_SKILL} and follow it`);
    },
  },
  new: {
    needs: "dir",
    async run(_, { appDir, dryRun, flags, terminal }) {
      const name = flags.name ?? (rules.name.pattern.test(basename(appDir)) ? basename(appDir) : undefined);
      await newApp(appDir, { name, hostname: flags.hostname }, dryRun, terminal);
    },
  },
  generate: {
    needs: "dir",
    async run(_, { appDir, terminal }) {
      for (const file of (await generate(appDir, steps(terminal))).files) terminal.log(`✓ ${file}`);
    },
  },
  "db generate": {
    needs: "app",
    async run(_, { appDir, config, flags, terminal }) {
      const custom = flags.custom;
      if (custom !== undefined && !/^[a-z0-9][a-z0-9_-]*$/.test(custom)) throw new UsageError("--custom takes a name of lowercase letters, digits, - and _, such as place-notes");
      if (custom !== undefined && (flags.rename || flags.create)) throw new UsageError("--custom writes an empty migration, so drizzle-kit asks nothing; drop --rename and --create");
      const renames: Record<string, string> = {};
      for (const flag of flags.rename ?? []) {
        const [from, to, more] = flag.split("=");
        if (!from || !to || more !== undefined) throw new UsageError(`--rename takes <old>=<new>, such as users=accounts or accounts.full_name=accounts.name; got ${flag}`);
        renames[to] = from;
      }
      await steps(terminal)(custom === undefined ? "Comparing the schema with the last migration" : `Writing an empty migration, ${custom}`, () => new DrizzleMigrator(appDir, config).generate({ custom, answers: { renames, creates: flags.create ?? [] } }));
    },
  },
  dev: {
    needs: "app",
    async run(_, { appDir, config, terminal }) {
      // The app's code imports the generated files, so they are fresh for every run.
      const { pages, staticPoints, uploads } = await generate(appDir, steps(terminal));
      await devWithFrontend({ appDir, config, terminal, pages, staticPoints, uploads });
    },
  },
};

export const DEV_SERVER_PORT = 5173;

// With a `dev` script, the frontend's dev server runs beside the local Worker and is where the app
// is opened; it forwards the Worker's paths, as the package's Vite plugin sets up.
async function devWithFrontend(input: Parameters<typeof dev>[0]): Promise<void> {
  const { appDir } = input;
  if (!(await packageScripts(appDir)).dev) return dev(input);
  const appUrl = `http://localhost:${DEV_SERVER_PORT}`;
  const frontend = startScript(appDir, await packageManager(gitRoot(appDir) ?? appDir), "dev", { PLATFORM_WORKER_URL: DEV_URL, PLATFORM_DEV_PORT: String(DEV_SERVER_PORT) });
  // The Worker goes on without it, so its address would otherwise look like the app's.
  frontend.on("exit", (code) => code && input.terminal.log(`✗ The app's own dev script stopped with code ${code}, saying why above; nothing of this app is at ${appUrl}`));
  try {
    await dev({ ...input, appUrl });
  } finally {
    frontend.kill();
  }
}

// Asks for whatever the flags left out when someone is there to answer; elsewhere a missing answer
// stops it with the flag to pass.
async function newApp(appDir: string, answers: Partial<Answers>, dryRun: boolean, terminal: Terminal): Promise<void> {
  if (terminal.interactive) {
    const labels: Record<keyof Answers, string> = { name: "App name", hostname: "Prod hostname" };
    for (const key of Object.keys(labels) as (keyof Answers)[]) {
      while (!rules[key].pattern.test(answers[key] ?? "")) {
        if (answers[key]) terminal.log(`  must be ${rules[key].hint}`);
        answers[key] = (await terminal.ask(`${labels[key]}: `)).trim();
      }
    }
  }
  const flags: Record<keyof Answers, string> = { name: "--name", hostname: "--hostname" };
  const bad = invalid(answers);
  if (bad.length > 0) throw new UsageError(bad.map((key) => `${flags[key]}: ${rules[key].hint}`).join("\n"));

  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const { written, kept } = await scaffold(appDir, answers as Answers, version, dryRun);
  for (const file of written) terminal.log(dryRun ? `~ would write ${file}` : `✓ ${file}`);
  for (const file of kept) terminal.log(`• ${file} already there, kept`);
  // A new app may not be in a repository yet; then its own folder is the root.
  const manager = await packageManager(gitRoot(appDir) ?? appDir);
  if (dryRun) return terminal.log(`~ would run ${manager} install`);
  terminal.log(`\n${manager} install`);
  execFileSync(manager, ["install"], { cwd: appDir, stdio: "inherit" });
  terminal.log(`\nnext: continue ${SETUP_SKILL} at "Write the app"`);
}

// The git repository holding `dir`, asked of git once per run; undefined outside one.
const roots = new Map<string, string | undefined>();
export function gitRoot(dir: string): string | undefined {
  if (!roots.has(dir)) {
    try {
      roots.set(dir, execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    } catch {
      roots.set(dir, undefined);
    }
  }
  return roots.get(dir);
}
