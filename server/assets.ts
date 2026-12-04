import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";

interface HeaderRuleAction {
  type: "set" | "delete";
  name: string;
  value: string;
}

interface HeaderRule {
  pattern: string;
  regex: RegExp;
  actions: HeaderRuleAction[];
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const STATIC_EXTENSIONS = new Set(Object.keys(MIME_TYPES));
const RESERVED_FILES = new Set(["/_headers", "/_redirects"]);

function compileHeaderPattern(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      out += ".*";
    } else if (ch === ":") {
      let j = i + 1;
      while (j < pattern.length && /[A-Za-z0-9_]/.test(pattern[j])) j++;
      if (j > i + 1) {
        out += "[^/]+";
        i = j - 1;
      } else {
        out += ":";
      }
    } else if (/[.+?^${}()|[\]\\]/.test(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

export function parseHeadersFile(content: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | null = null;
  const lines = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (/^[ \t]/.test(rawLine)) {
      if (!current) continue;
      if (trimmed.startsWith("!")) {
        const name = trimmed.slice(1).trim();
        if (name) current.actions.push({ type: "delete", name, value: "" });
        continue;
      }
      const colon = trimmed.indexOf(":");
      if (colon <= 0) continue;
      const name = trimmed.slice(0, colon).trim();
      const value = trimmed.slice(colon + 1).trim();
      if (name) {
        current.actions.push({ type: "set", name, value });
      }
    } else {
      current = {
        pattern: trimmed,
        regex: compileHeaderPattern(trimmed),
        actions: [],
      };
      rules.push(current);
    }
  }

  return rules;
}

function applyHeaderRules(rules: HeaderRule[], pathname: string, headers: Headers): void {
  for (const rule of rules) {
    if (!rule.regex.test(pathname)) continue;
    for (const action of rule.actions) {
      if (action.type === "delete") {
        headers.delete(action.name);
      } else {
        headers.set(action.name, action.value);
      }
    }
  }
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const strippedTarget = etag.replace(/^W\//, "");
  for (const part of ifNoneMatch.split(",")) {
    const candidate = part.trim();
    if (candidate === "*") return true;
    if (candidate.replace(/^W\//, "") === strippedTarget) return true;
  }
  return false;
}

function isWithinRoot(rootReal: string, candidatePath: string): string | null {
  const resolved = resolve(candidatePath);
  if (resolved !== rootReal && !resolved.startsWith(rootReal + sep)) {
    return null;
  }
  if (!existsSync(resolved)) return null;
  let real: string;
  try {
    real = realpathSync(resolved);
  } catch {
    return null;
  }
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    return null;
  }
  try {
    const st = statSync(real);
    if (!st.isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

function decodePathname(rawPathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith("/") || decoded.includes("\0") || decoded.includes("\\")) {
    return null;
  }
  const segments = decoded.split("/");
  for (const seg of segments) {
    if (seg === "..") return null;
  }
  return decoded;
}

function shouldFallbackToSpa(decodedPath: string): boolean {
  if (decodedPath.startsWith("/assets/")) return false;
  const ext = extname(decodedPath).toLowerCase();
  if (ext && STATIC_EXTENSIONS.has(ext)) return false;
  return true;
}

export function createAssetsFetcher(publicDir: string): Fetcher {
  const rootReal = realpathSync(resolve(publicDir));
  const headersPath = resolve(rootReal, "_headers");
  const headerRules = existsSync(headersPath)
    ? parseHeadersFile(readFileSync(headersPath, "utf8"))
    : [];

  const resolveFile = (decodedPath: string): { filePath: string; effectivePath: string } | null => {
    if (RESERVED_FILES.has(decodedPath)) return null;

    const exact = isWithinRoot(rootReal, resolve(rootReal, "." + decodedPath));
    if (exact) return { filePath: exact, effectivePath: decodedPath };

    if (decodedPath.endsWith("/")) {
      const idxPath = decodedPath + "index.html";
      const idxFile = isWithinRoot(rootReal, resolve(rootReal, "." + idxPath));
      if (idxFile) return { filePath: idxFile, effectivePath: idxPath };
    } else {
      const ext = extname(decodedPath);
      if (!ext) {
        const htmlPath = decodedPath + ".html";
        const htmlFile = isWithinRoot(rootReal, resolve(rootReal, "." + htmlPath));
        if (htmlFile) return { filePath: htmlFile, effectivePath: htmlPath };

        const dirIdxPath = decodedPath + "/index.html";
        const dirIdxFile = isWithinRoot(rootReal, resolve(rootReal, "." + dirIdxPath));
        if (dirIdxFile) return { filePath: dirIdxFile, effectivePath: dirIdxPath };
      }
    }

    if (shouldFallbackToSpa(decodedPath)) {
      const spaFile = isWithinRoot(rootReal, resolve(rootReal, "index.html"));
      if (spaFile) return { filePath: spaFile, effectivePath: "/index.html" };
    }

    return null;
  };

  const fetchAsset = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    const url = new URL(request.url);
    const decodedPath = decodePathname(url.pathname);
    if (decodedPath === null) {
      return new Response("Bad Request", { status: 400 });
    }

    const matched = resolveFile(decodedPath);
    if (!matched) {
      const notFoundHeaders = new Headers({
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      applyHeaderRules(headerRules, decodedPath, notFoundHeaders);
      return new Response(request.method === "HEAD" ? null : "Not Found", {
        status: 404,
        headers: notFoundHeaders,
      });
    }

    const body = readFileSync(matched.filePath);
    const ext = extname(matched.filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const etag = '"' + createHash("sha256").update(body).digest("base64url").slice(0, 22) + '"';

    const headers = new Headers({
      "Content-Type": contentType,
      "Content-Length": String(body.byteLength),
      ETag: etag,
      "Cache-Control": ext === ".html" ? "public, max-age=0, must-revalidate" : "public, max-age=3600",
    });

    applyHeaderRules(headerRules, decodedPath, headers);

    if (etagMatches(request.headers.get("If-None-Match"), etag)) {
      headers.delete("Content-Length");
      return new Response(null, { status: 304, headers });
    }

    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    return new Response(body, { status: 200, headers });
  };

  return {
    fetch: fetchAsset,
  } as unknown as Fetcher;
}
