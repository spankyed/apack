// apack db repl: console code line by line, on the data dir's database
import type { AppDatabase } from '@apackdev/host/database';
import * as readline from 'node:readline/promises';
import { runQueryCode, runTransactionCode } from '@apackdev/sdk/database-console';
import {
  ALLOW_RUNNING_APP_OPTION,
  ALLOW_RUNNING_APP_USAGE,
  connectRunningAppTransactions,
  consoleScope,
  openTarget,
  parseDbArgs,
  TARGET_USAGE,
  withDatabase,
  type DbIo,
} from './target';

/** What elmdb's refusal says when another process changed the schema after this handle opened */
const SCHEMA_CHANGED_MESSAGE = 'Another process changed the database schema';
import { toPretty } from './output';

const OPTIONS = {
  write: { type: 'boolean', default: false },
  ...ALLOW_RUNNING_APP_OPTION,
} as const;

export const REPL_USAGE = [
  'Usage: apack db repl [--write] [options]',
  '',
  'Runs each line you enter as query code (with --write, as transaction code) and prints its result. A line is a',
  'function body: `return query(EARS.Entity.Note).count()`. .exit (or Ctrl+D) closes the database and exits.',
  'With --write while apack is running, routes each line through the running app\'s local tool socket.',
  '',
  'Options:',
  '  --write                Transaction code: the write helpers too. Each line is saved',
  ALLOW_RUNNING_APP_USAGE,
  TARGET_USAGE,
].join('\n');

export async function dbRepl(args: string[], io: DbIo, input: NodeJS.ReadableStream = process.stdin): Promise<void> {
  const { values, positionals, target } = parseDbArgs(args, OPTIONS, REPL_USAGE);
  if (positionals.length > 0) throw new Error(`Unexpected argument ${positionals[0]}\n\n${REPL_USAGE}`);
  const write = values.write as boolean;
  const allowRunningApp = values['allow-running-app'] as boolean;

  if (write && !allowRunningApp) {
    const routed = await connectRunningAppTransactions(target, io);
    if (routed) {
      const lines = readline.createInterface({ input, terminal: false });
      io.err('Transaction code, one line at a time; .exit to quit');
      try {
        for await (const line of lines) {
          const code = line.trim();
          if (code === '.exit') break;
          if (!code) continue;
          try {
            const answer = await routed.execute(code);
            io.out(toPretty(answer));
          } catch (error) {
            io.err(`Error: ${(error as Error).message}`);
          }
        }
      } finally {
        lines.close();
        await routed.close();
      }
      return;
    }
  }

  const open = () => openTarget(target, { changes: write ? 'rows' : 'nothing', command: 'repl', allowRunningApp }, io);
  let db = await open();
  let dbClosed = false;
  let scope = consoleScope(db);
  const run = write ? runTransactionCode : runQueryCode;
  const lines = readline.createInterface({ input, terminal: false });
  io.err(`${write ? 'Transaction' : 'Query'} code, one line at a time; .exit to quit`);
  const session: AppDatabase = {
    ...db,
    close: () => {
      if (dbClosed) return;
      dbClosed = true;
      db.close();
    },
  };
  await withDatabase(session, async () => {
    try {
      for await (const line of lines) {
        const code = line.trim();
        if (code === '.exit') break;
        if (!code) continue;
        try {
          let answer;
          try {
            answer = await run(code, scope);
          } catch (error) {
            // The app declared a schema after this session opened, as it may on restarting, or the data was replaced
            // under it: nothing was written, and what it had read is gone
            const replaced = [error, (error as { cause?: unknown }).cause].some((each) => (each as { code?: unknown } | undefined)?.code === 'DATA_REPLACED');
            const stale = (error as Error).message.includes(SCHEMA_CHANGED_MESSAGE) || replaced;
            if (!stale) throw error;
            dbClosed = true;
            db.close();
            try {
              db = await open();
              dbClosed = false;
            } catch (reopenError) {
              io.err(`Error: ${(reopenError as Error).message}`);
              break;
            }
            scope = consoleScope(db);
            answer = await run(code, scope);
          }
          io.out(toPretty(answer));
        } catch (error) {
          io.err(`Error: ${(error as Error).message}`);
        }
      }
    } finally {
      lines.close();
    }
  });
}
