import { createLocalServer } from "./app";
import { parseConfigArg } from "./config-loader";

export { createLocalServer } from "./app";

async function main(): Promise<void> {
  const configPath = parseConfigArg(process.argv.slice(2));
  const app = createLocalServer({ configPath });
  const addr = await app.listen();

  const { server: cfg } = app.config;
  console.log(`[cdk] listening on ${addr.url} (bind ${addr.host}:${addr.port})`);
  if (cfg.configPath) {
    console.log(`[cdk] config: ${cfg.configPath}`);
  }
  console.log(
    `[cdk] sqlite: ${cfg.dbPath} (migrations: ${app.migrations.applied.length} applied, ${app.migrations.skipped.length} up-to-date)`,
  );
  if (cfg.publicOrigin) {
    console.log(`[cdk] public origin: ${cfg.publicOrigin}`);
  } else if (cfg.trustProxy) {
    console.log("[cdk] trust proxy: enabled (X-Forwarded-Proto / X-Forwarded-Host)");
  }
  if (cfg.ldcSettleIntervalSeconds > 0) {
    console.log(`[cdk] LDC settlement interval: ${cfg.ldcSettleIntervalSeconds}s`);
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[cdk] received ${signal}, shutting down...`);
    void app
      .close()
      .then(() => {
        console.log("[cdk] shutdown complete.");
        process.exit(0);
      })
      .catch((error) => {
        console.error("[cdk] shutdown error:", error);
        process.exit(1);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("[cdk] failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
