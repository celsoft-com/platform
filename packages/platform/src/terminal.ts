import { createInterface } from "node:readline/promises";

// Where the CLI talks to the person running it. A terminal asks; standard input answers when
// there is no terminal.
export interface Terminal {
  // Someone is there to answer: a terminal, outside CI.
  readonly interactive: boolean;
  log(line: string): void;
  ask(question: string): Promise<string>;
}

// Runs one part of a command, saying it as it starts and as it ends, and how long it took.
export type Step = <T>(what: string, work: () => Promise<T>) => Promise<T>;

export const quietly: Step = (_, work) => work();

export const steps = ({ log }: Pick<Terminal, "log">): Step => async (what, work) => {
  const started = performance.now();
  const took = () => `${((performance.now() - started) / 1000).toFixed(1)}s`;
  log(`• ${what}`);
  try {
    const made = await work();
    log(`✓ ${what} (${took()})`);
    return made;
  } catch (error) {
    log(`✗ ${what}: failed after ${took()}`);
    throw error;
  }
};

export function processTerminal(): Terminal {
  return process.stdin.isTTY ? ttyTerminal() : stdinTerminal();
}

const log = (line: string) => console.log(line);

function ttyTerminal(): Terminal {
  return {
    interactive: !process.env.CI,
    log,
    async ask(question) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}

// Piped input: each answer is the next line of it, read whole on the first question.
function stdinTerminal(): Terminal {
  let lines: Promise<string[]> | undefined;
  const next = async () => {
    lines ??= (async () => {
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      return input.split(/\r?\n/);
    })();
    return (await lines).shift() ?? "";
  };
  return { interactive: false, log, ask: next };
}
