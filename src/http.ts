export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

export function errorResponse(error: HttpError): Response {
  return json({ error: { code: error.code, message: error.message } }, error.status);
}

export function notFound(): HttpError {
  return new HttpError(404, "not_found", "找不到该资源。");
}

export function invalidInput(field: string, message: string): HttpError {
  return new HttpError(400, "invalid_input", field + "：" + message);
}

export function methodNotAllowed(methods: string[]): Response {
  return json(
    { error: { code: "method_not_allowed", message: "此接口不支持该请求方法。" } },
    405,
    { Allow: methods.join(", ") },
  );
}

export function empty(): Response {
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

export function checkOrigin(request: Request, url: URL): void {
  if (request.headers.get("Origin") !== url.origin) {
    throw new HttpError(403, "bad_origin", "请求必须来自本站。");
  }
}

/** 读到第一个非空分片就停：只用来区分"没有正文"和"有正文"。 */
async function isEmptyBody(body: ReadableStream<Uint8Array>): Promise<boolean> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      if (value.byteLength > 0) return false;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function requestBody(request: Request): Promise<unknown> {
  if (request.body === null) return undefined;
  const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    // 经过真实 HTTP 到达时，不带正文的 DELETE / POST（作废 CDK、退出登录……）也带着一个空的 body 流，
    // 不是 null。空正文不算"提交了非 JSON"，只有真的带了内容才拒绝。
    if (await isEmptyBody(request.body)) return undefined;
    throw new HttpError(415, "unsupported_media_type", "请使用 application/json 提交。");
  }
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "invalid_json", "请求中的 JSON 格式有误。");
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireObject(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw invalidInput("body", "请提交 JSON 对象。");
  return value;
}

export function positiveInteger(value: unknown): number | null {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}
