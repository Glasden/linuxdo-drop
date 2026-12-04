import { resolve } from "node:path";
import { defaultProjectRoot } from "./app";
import { loadLocalConfig, parseConfigArg } from "./config-loader";
import { runMigrations, SqliteD1Database } from "./sqlite-d1";

function main(): void {
  const configPath = parseConfigArg(process.argv.slice(2));
  const config = loadLocalConfig({ configPath });
  const migrationsDir = resolve(defaultProjectRoot(), "migrations");

  const db = SqliteD1Database.open(config.server.dbPath);
  try {
    const result = runMigrations(db, migrationsDir);
    console.log(`[cdk] sqlite: ${config.server.dbPath}`);
    if (result.applied.length > 0) {
      console.log(`[cdk] applied migrations (${result.applied.length}): ${result.applied.join(", ")}`);
    } else {
      console.log(`[cdk] database is already up-to-date (${result.skipped.length} migrations).`);
    }
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error("[cdk] migration failed:", error instanceof Error ? error.message : error);
  process.exit(1);
}
