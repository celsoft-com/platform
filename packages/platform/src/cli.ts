#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { MigrationQuestions } from "./adapters/drizzle.js";
import { COMMANDS, DRY_RUN, UsageError, type Command, type Spec } from "./commands.js";
import { ConfigError, loadApp } from "./config.js";
import { DevError } from "./dev.js";
import { installedMismatch } from "./installed.js";
import { processTerminal, type Terminal } from "./terminal.js";

// The CLI's entry point: argv becomes a Command, run with what it needs, the app's folder or its
// config; commands.ts says what each one does. Apps deploy through their Platform Instance.

const usage = `usage: npx @celsoft/platform <command> [--dry-run] [--dir <app dir>]

commands:
  skills           copy the package's skills into .claude/skills/ and point AGENTS.md at them
  new              write a new app's files into this folder, then install its dependencies;
                   --name and --hostname answer its questions
  dev              run the app locally on a Postgres of its own, with secrets from .dev.vars
  db generate      write migrations for changes to the platform's tables and src/schema.ts
                   --custom <name> writes an empty one for SQL of your own, such as moving data
                   --rename <old>=<new> and --create <new> answer drizzle-kit's "created or renamed?"
                   questions, such as --rename users=accounts or --rename accounts.full_name=accounts.name
  generate         write the .platform/ files the app's code imports, such as the browser client
  upgrade          rewrite an older platform.jsonc to the current shape, and add what new now writes`;

async function main(argv: string[], terminal: Terminal): Promise<void> {
  if (Number(process.versions.node.split(".")[0]) < MIN_NODE) throw new UsageError(`@celsoft/platform needs Node ${MIN_NODE} or later, as its package.json says; this is Node ${process.versions.node}`);
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { "dry-run": { type: "boolean", default: false }, custom: { type: "string" }, rename: { type: "string", multiple: true }, create: { type: "string", multiple: true }, dir: { type: "string", default: "." }, name: { type: "string" }, hostname: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help || positionals.length === 0) return terminal.log(usage);

  const appDir = resolve(values.dir);
  const dryRun = values["dry-run"];
  const command = parseCommand(positionals);
  if (dryRun && !DRY_RUN.has(command.name)) throw new UsageError(`${command.name} has no dry run; run it without --dry-run`);

  const spec = COMMANDS[command.name] as Spec<Command["name"]>;
  const input = { appDir, dryRun, flags: values, terminal };
  if (spec.needs === "dir") return spec.run(command as never, input);
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const mismatch = await installedMismatch(appDir, version);
  if (mismatch) throw new UsageError(mismatch);
  const { config, variables } = await loadApp(appDir);
  await spec.run(command as never, { ...input, config, variables });
}

// Commands earlier versions had, which deployed the app; the Platform Instance does all of it now.
const RETIRED = new Set(["init", "deploy", "preview", "cleanup", "previews", "sweep", "destroy", "ci", "owner", "apps"]);

function parseCommand([name, sub]: string[]): Command {
  if (name === "db" && sub === "generate") return { name: "db generate" };
  if (name === "skills" || name === "new" || name === "upgrade" || name === "generate" || name === "dev") return { name };
  if (RETIRED.has(name!) || (name === "db" && (sub === "run" || sub === "stats"))) {
    throw new UsageError(`${name === "db" || name === "owner" || name === "apps" ? `${name} ${sub ?? ""}`.trimEnd() : name} is gone: apps deploy through their Platform Instance now`);
  }
  throw new UsageError(`unknown command ${name}\n\n${usage}`);
}

const MIN_NODE = 24;

const terminal = processTerminal();
main(process.argv.slice(2), terminal).catch((error: unknown) => {
  const known = error instanceof ConfigError || error instanceof DevError || error instanceof UsageError || error instanceof MigrationQuestions;
  console.error(`✗ ${known ? (error as Error).message : error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exit(1);
});
