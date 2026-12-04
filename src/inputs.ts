const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function normalizeAnswer(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\p{White_Space}\p{P}\p{S}]/gu, "");
}

export function normalizeCode(value: string): string {
  return value.normalize("NFKC").toUpperCase()
    .replace(/[\s\p{White_Space}-]/gu, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

export function formatCode(code: string): string {
  return [code.slice(0, 4), code.slice(4, 8), code.slice(8, 12), code.slice(12)].join("-");
}

export function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => CROCKFORD[byte & 31]).join("");
}

export function randomSlug(): string {
  let slug = "";
  while (slug.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(8))) {
      // 252 is the largest multiple of the alphabet size below 256.
      if (byte < 252) slug += SLUG_ALPHABET[byte % SLUG_ALPHABET.length];
      if (slug.length === 8) break;
    }
  }
  return slug;
}
