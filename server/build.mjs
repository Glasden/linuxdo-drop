import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "dist");
mkdirSync(outDir, { recursive: true });

const common = {
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  sourcemap: true,
  logLevel: "info",
};

await Promise.all([
  build({
    ...common,
    entryPoints: [join(root, "server/index.ts")],
    outfile: join(outDir, "server.mjs"),
  }),
  build({
    ...common,
    entryPoints: [join(root, "server/migrate.ts")],
    outfile: join(outDir, "migrate.mjs"),
  }),
]);
