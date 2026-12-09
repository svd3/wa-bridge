#!/usr/bin/env bun
/**
 * Optional tool: read-only SQL against the Postgres database named by
 * SUPABASE_DB_URL in `<workDir>/.env.local`. Enable it by adding
 * "Bash(bun <this folder>/db.ts:*)" to extraTools in config.json.
 * Every statement runs inside `set transaction read only`, so writes fail.
 *
 * Usage: bun db.ts "select ... "
 *        echo "select ..." | bun db.ts
 */
import { SQL } from "bun";
import { loadConfig, loadEnvLocal } from "./shared";

const MAX_ROWS = 200;

const config = loadConfig();
loadEnvLocal(config.workDir);

const argQuery = process.argv.slice(2).join(" ").trim();
const query = argQuery || (await Bun.stdin.text()).trim();
if (!query) {
  console.error('Usage: bun db.ts "select ..."');
  process.exit(1);
}

const url = process.env.SUPABASE_DB_URL;
if (!url) {
  console.error("SUPABASE_DB_URL missing from <workDir>/.env.local");
  process.exit(1);
}

const sql = new SQL(url, { max: 1, tls: true, prepare: false });
try {
  const rows = await sql.begin(async (tx) => {
    await tx`set transaction read only`;
    return tx.unsafe(query);
  });
  const list = Array.isArray(rows) ? rows : [];
  const shown = list.slice(0, MAX_ROWS);
  console.log(JSON.stringify(shown, null, 1));
  if (list.length > MAX_ROWS) console.log(`… ${list.length - MAX_ROWS} more rows not shown`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
} finally {
  await sql.end();
}
