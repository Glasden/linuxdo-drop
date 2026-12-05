#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLACEHOLDER_DB_ID = "00000000-0000-0000-0000-000000000000";

function unescapeDoubleQuoted(value) {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\" && i + 1 < value.length) {
      const next = value[++i];
      switch (next) {
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        default:
          out += "\\" + next;
          break;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function parseQuotedValue(raw, quote, lineNo) {
  let end = -1;
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"' && ch === "\\") {
      i++;
      continue;
    }
    if (ch === quote) {
      end = i;
      break;
    }
  }
  if (end === -1) {
    throw new Error(`配置文件第 ${lineNo} 行引号未闭合`);
  }
  const trailing = raw.slice(end + 1).trim();
  if (trailing && !trailing.startsWith("#")) {
    throw new Error(`配置文件第 ${lineNo} 行引号后存在多余字符`);
  }
  const inner = raw.slice(1, end);
  return quote === '"' ? unescapeDoubleQuoted(inner) : inner;
}

function parseUnquotedValue(raw) {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

export function parseEnvText(content) {
  const result = {};
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    let line = lines[idx].trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ") || line.startsWith("export\t")) {
      line = line.slice(6).trim();
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      throw new Error(`配置文件第 ${lineNo} 行格式错误：应为 KEY=VALUE`);
    }
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`配置文件第 ${lineNo} 行变量名无效：${key}`);
    }
    const rawVal = line.slice(eqIndex + 1).trim();
    if (!rawVal) {
      result[key] = "";
    } else if (rawVal[0] === '"' || rawVal[0] === "'") {
      result[key] = parseQuotedValue(rawVal, rawVal[0], lineNo);
    } else {
      result[key] = parseUnquotedValue(rawVal);
    }
  }
  return result;
}

/**
 * Strip single-line (//) and multi-line comments plus trailing commas from JSONC,
 * strictly preserving string literals such as "/api/*" or "https://...".
 */
export function stripJsoncComments(source) {
  let out = "";
  let inString = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[++i];
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  // Remove trailing commas before } or ] outside strings.
  let cleaned = "";
  inString = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (ch === "\\" && j + 1 < out.length) {
        cleaned += out[++j];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    cleaned += ch;
  }

  return cleaned;
}

function formatDevVars(cfg) {
  const lines = [
    "# 由 `npm run config:sync` 自动从 config.env 生成，切勿提交到 Git",
    "",
    "# 站点品牌",
    `SITE_NAME=${JSON.stringify(cfg.SITE_NAME ?? "")}`,
    `SITE_SUBTITLE=${JSON.stringify(cfg.SITE_SUBTITLE ?? "")}`,
    `SITE_FOOTER=${JSON.stringify(cfg.SITE_FOOTER ?? "")}`,
    `CARD_BRAND=${JSON.stringify(cfg.CARD_BRAND ?? "")}`,
    "",
    "# 认证与管理员",
    `ADMIN_USER_IDS=${JSON.stringify(cfg.ADMIN_USER_IDS ?? "")}`,
    `LINUXDO_CLIENT_ID=${JSON.stringify(cfg.LINUXDO_CLIENT_ID ?? "")}`,
    `LINUXDO_CLIENT_SECRET=${JSON.stringify(cfg.LINUXDO_CLIENT_SECRET ?? "")}`,
    `SESSION_SECRET=${JSON.stringify(cfg.SESSION_SECRET ?? "")}`,
    `DEV_LOGIN=${JSON.stringify(cfg.DEV_LOGIN ?? "")}`,
    `ALLOW_HTTP=${JSON.stringify(cfg.ALLOW_HTTP ?? "")}`,
    "",
    "# LDC 红包发放（可选）",
    `LDC_CLIENT_ID=${JSON.stringify(cfg.LDC_CLIENT_ID ?? "")}`,
    `LDC_CLIENT_SECRET=${JSON.stringify(cfg.LDC_CLIENT_SECRET ?? "")}`,
  ];
  if (cfg.LDC_API_BASE?.trim()) {
    lines.push(`LDC_API_BASE=${JSON.stringify(cfg.LDC_API_BASE.trim())}`);
  }
  if (cfg.LDC_HOLD_GRACE_MINUTES?.trim()) {
    lines.push(`LDC_HOLD_GRACE_MINUTES=${JSON.stringify(cfg.LDC_HOLD_GRACE_MINUTES.trim())}`);
  }
  lines.push("");
  return lines.join("\n");
}

function parseOptionalBool(raw, key) {
  if (raw === undefined || raw.trim() === "") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  throw new Error(`${key} 的值无效："${raw}"（应为 true 或 false）`);
}

function buildWranglerConfig(template, cfg) {
  const result = structuredClone(template);

  const workerName = cfg.CF_WORKER_NAME?.trim();
  if (workerName) result.name = workerName;

  const workersDev = parseOptionalBool(cfg.CF_WORKERS_DEV, "CF_WORKERS_DEV");
  if (workersDev !== undefined) result.workers_dev = workersDev;

  const routePattern = cfg.CF_ROUTE_PATTERN?.trim();
  const zoneName = cfg.CF_ZONE_NAME?.trim();
  if (routePattern) {
    result.routes = [zoneName ? { pattern: routePattern, zone_name: zoneName } : { pattern: routePattern }];
  } else {
    delete result.routes;
  }

  if (Array.isArray(result.d1_databases)) {
    const dbEntry = result.d1_databases.find((entry) => entry && entry.binding === "DB") ?? result.d1_databases[0];
    if (dbEntry) {
      if (cfg.CF_D1_DATABASE_NAME?.trim()) {
        dbEntry.database_name = cfg.CF_D1_DATABASE_NAME.trim();
      }
      if (cfg.CF_D1_DATABASE_ID?.trim()) {
        dbEntry.database_id = cfg.CF_D1_DATABASE_ID.trim();
      }
    }
  }

  const vars = { ...(result.vars ?? {}) };
  vars.ADMIN_USER_IDS = (cfg.ADMIN_USER_IDS ?? "").trim();
  if (cfg.SITE_NAME?.trim()) vars.SITE_NAME = cfg.SITE_NAME.trim();
  if (cfg.SITE_SUBTITLE?.trim()) vars.SITE_SUBTITLE = cfg.SITE_SUBTITLE.trim();
  if (cfg.SITE_FOOTER?.trim()) vars.SITE_FOOTER = cfg.SITE_FOOTER.trim();
  if (cfg.CARD_BRAND?.trim()) vars.CARD_BRAND = cfg.CARD_BRAND.trim();

  if (cfg.ALLOW_HTTP?.trim() === "1") {
    vars.ALLOW_HTTP = "1";
  } else {
    delete vars.ALLOW_HTTP;
  }

  if (cfg.LDC_API_BASE?.trim()) {
    vars.LDC_API_BASE = cfg.LDC_API_BASE.trim();
  } else {
    delete vars.LDC_API_BASE;
  }

  if (cfg.LDC_HOLD_GRACE_MINUTES?.trim()) {
    vars.LDC_HOLD_GRACE_MINUTES = cfg.LDC_HOLD_GRACE_MINUTES.trim();
  } else {
    delete vars.LDC_HOLD_GRACE_MINUTES;
  }

  result.vars = vars;
  return result;
}

export function syncConfig(options = {}) {
  const rootDir = options.rootDir ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const configPath = resolve(rootDir, options.configPath ?? "config.env");
  const templatePath = resolve(rootDir, options.templatePath ?? "wrangler.jsonc");
  const devVarsOut = resolve(rootDir, options.devVarsOut ?? ".dev.vars");
  const wranglerOut = resolve(rootDir, options.wranglerOut ?? "wrangler.local.jsonc");
  const dryRun = Boolean(options.dryRun);

  if (!existsSync(configPath)) {
    throw new Error(`找不到配置文件 ${configPath}，请先运行 \`cp config.env.example config.env\` 并填写配置。`);
  }
  if (!existsSync(templatePath)) {
    throw new Error(`找不到模板文件 ${templatePath}。`);
  }

  const cfg = parseEnvText(readFileSync(configPath, "utf8"));
  const template = JSON.parse(stripJsoncComments(readFileSync(templatePath, "utf8")));
  const wranglerConfig = buildWranglerConfig(template, cfg);

  const devVarsContent = formatDevVars(cfg);
  const wranglerContent =
    "// 由 `npm run config:sync` 自动从 config.env + wrangler.jsonc 生成，已被 .gitignore 忽略。\n" +
    JSON.stringify(wranglerConfig, null, 2) +
    "\n";

  if (!dryRun) {
    mkdirSync(dirname(devVarsOut), { recursive: true });
    mkdirSync(dirname(wranglerOut), { recursive: true });
    writeFileSync(devVarsOut, devVarsContent, "utf8");
    writeFileSync(wranglerOut, wranglerContent, "utf8");
  }

  const dbEntry = Array.isArray(wranglerConfig.d1_databases) ? wranglerConfig.d1_databases[0] : null;
  const dbName = dbEntry?.database_name || "cdk";
  const dbId = dbEntry?.database_id || "";
  const needsRealDbId = !dbId || dbId === PLACEHOLDER_DB_ID;

  return {
    configPath,
    devVarsOut,
    wranglerOut,
    devVarsContent,
    wranglerContent,
    wranglerConfig,
    dbName,
    needsRealDbId,
    hasLdc: Boolean(cfg.LDC_CLIENT_ID?.trim() || cfg.LDC_CLIENT_SECRET?.trim()),
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const readNext = (flag) => {
      const val = argv[++i];
      if (!val) throw new Error(`${flag} 需要指定路径`);
      return val;
    };
    if (arg === "--config") opts.configPath = readNext(arg);
    else if (arg.startsWith("--config=")) opts.configPath = arg.slice("--config=".length);
    else if (arg === "--template") opts.templatePath = readNext(arg);
    else if (arg.startsWith("--template=")) opts.templatePath = arg.slice("--template=".length);
    else if (arg === "--dev-vars-out") opts.devVarsOut = readNext(arg);
    else if (arg.startsWith("--dev-vars-out=")) opts.devVarsOut = arg.slice("--dev-vars-out=".length);
    else if (arg === "--wrangler-out") opts.wranglerOut = readNext(arg);
    else if (arg.startsWith("--wrangler-out=")) opts.wranglerOut = arg.slice("--wrangler-out=".length);
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "用法: node scripts/sync-config.mjs [选项]",
          "",
          "选项:",
          "  --config <path>         统一配置文件路径（默认 ./config.env）",
          "  --template <path>       Wrangler 模板路径（默认 ./wrangler.jsonc）",
          "  --dev-vars-out <path>   输出 .dev.vars 路径（默认 ./.dev.vars）",
          "  --wrangler-out <path>   输出 wrangler.local.jsonc 路径（默认 ./wrangler.local.jsonc）",
          "  --dry-run               仅检查并打印结果，不写入文件",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const res = syncConfig(opts);
    console.log(opts.dryRun ? "[config:sync] dry-run 检查通过：" : "[config:sync] 已生成本地 Cloudflare 配置文件：");
    console.log(`  - ${res.devVarsOut}`);
    console.log(`  - ${res.wranglerOut}`);
    if (res.needsRealDbId) {
      console.log("");
      console.log("提示：CF_D1_DATABASE_ID 尚未填写（当前仍为占位 UUID）。");
      console.log(`如需部署到远端 Cloudflare D1，请先运行 \`npx wrangler d1 create ${res.dbName}\` 获取 database_id，填入 config.env 后重新执行 \`npm run config:sync\`。`);
    }
    console.log("");
    console.log("下一步可手动执行的命令（本脚本不会自动修改或部署任何远端资源）：");
    console.log("  1) 本地 Wrangler 开发预览：");
    console.log("     npx wrangler dev -c wrangler.local.jsonc --infer-origin-from-routes=false");
    console.log("  2) 同步远端 D1 数据库迁移：");
    console.log(`     npx wrangler d1 migrations apply ${res.dbName} --remote -c wrangler.local.jsonc`);
    console.log("  3) 配置远端 Worker Secrets（按提示粘贴对应密钥）：");
    console.log("     npx wrangler secret put LINUXDO_CLIENT_ID -c wrangler.local.jsonc");
    console.log("     npx wrangler secret put LINUXDO_CLIENT_SECRET -c wrangler.local.jsonc");
    console.log("     npx wrangler secret put SESSION_SECRET -c wrangler.local.jsonc");
    if (res.hasLdc) {
      console.log("     npx wrangler secret put LDC_CLIENT_ID -c wrangler.local.jsonc");
      console.log("     npx wrangler secret put LDC_CLIENT_SECRET -c wrangler.local.jsonc");
    }
    console.log("  4) 部署到 Cloudflare Workers：");
    console.log("     npx wrangler deploy -c wrangler.local.jsonc");
  } catch (error) {
    console.error("[config:sync] 错误：", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
