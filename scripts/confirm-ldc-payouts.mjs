import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const wrangler = join(root, "node_modules/wrangler/bin/wrangler.js");
const responsePrefix = "HTTP 200 unexpected payload: ";

function positiveInteger(value, option) {
  const number = Number(value);
  if (!/^[1-9][0-9]*$/.test(value ?? "") || !Number.isSafeInteger(number)) {
    throw new Error(`--${option} must be a positive integer`);
  }
  return number;
}

function query(sql) {
  const output = execFileSync(process.execPath, [
    wrangler, "d1", "execute", "DB", "--remote", "--json", "--command", sql,
  ], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const [result] = JSON.parse(output);
  if (!result?.success || !Array.isArray(result.results)) {
    throw new Error("D1 did not return a successful query result");
  }
  return result.results;
}

function savedTradeNumber(row) {
  if (!row.payout_error?.startsWith(responsePrefix)) return null;
  try {
    const payload = JSON.parse(row.payout_error.slice(responsePrefix.length));
    if (payload?.code === undefined && payload?.error_msg === "" &&
        payload?.data?.out_trade_no === row.out_trade_no &&
        typeof payload.data.trade_no === "string") {
      return payload.data.trade_no.trim() || null;
    }
  } catch {
    // A truncated or malformed response cannot confirm a payout.
  }
  return null;
}

function sqlText(value) {
  return "'" + value.replaceAll("'", "''") + "'";
}

export function buildConfirmationSql(campaignId, candidates, confirmedAt) {
  const snapshot = candidates.map((row) => `(
    ${row.id}, ${sqlText(row.out_trade_no)}, ${sqlText(row.payout_error)},
    ${sqlText(row.trade_no)}, ${row.ldc_amount_cents}
  )`).join(",\n");
  return `
    WITH snapshot(id, out_trade_no, payout_error, trade_no, amount_cents) AS (
      VALUES ${snapshot}
    ), ready AS MATERIALIZED (
      SELECT snapshot.id AS claim_id, snapshot.trade_no
      FROM snapshot JOIN claims c ON c.id = snapshot.id
      WHERE c.campaign_id = ${campaignId}
        AND c.payout_status = 'uncertain'
        AND c.payout_error_code = 'invalid_response'
        AND c.payout_attempts = 1
        AND c.ldc_trade_no IS NULL
        AND c.paid_at IS NULL
        AND c.out_trade_no = snapshot.out_trade_no
        AND c.ldc_amount_cents = snapshot.amount_cents
        AND c.payout_error = snapshot.payout_error
        AND NOT EXISTS (
          SELECT 1 FROM claims other
          WHERE other.ldc_trade_no = snapshot.trade_no
        )
    )
    UPDATE claims
    SET payout_status = 'paid',
        ldc_trade_no = ready.trade_no,
        paid_at = ${confirmedAt},
        payout_error = NULL,
        payout_error_code = NULL
    FROM ready
    WHERE claims.id = ready.claim_id
      AND (SELECT count(*) FROM ready) = ${candidates.length}
    RETURNING id, out_trade_no, ldc_trade_no, paid_at
  `;
}

function main() {
  const { values } = parseArgs({ options: {
    campaign: { type: "string" },
    "expected-count": { type: "string" },
    apply: { type: "boolean" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: node scripts/confirm-ldc-payouts.mjs --campaign ID --expected-count COUNT [--apply]");
    return;
  }
  const campaignId = positiveInteger(values.campaign, "campaign");
  const expectedCount = positiveInteger(values["expected-count"], "expected-count");
  if (!process.env.CLOUDFLARE_ACCOUNT_ID || !process.env.CLOUDFLARE_API_TOKEN) {
    throw new Error("Load the project's Cloudflare account ID and API token before running this script");
  }

  const [campaign] = query(`
    SELECT id, slug, title FROM campaigns
    WHERE id = ${campaignId} AND reward_type = 'ldc'
  `);
  if (!campaign) throw new Error(`LDC campaign ${campaignId} was not found`);

  const rows = query(`
    SELECT id, out_trade_no, ldc_amount_cents, payout_status, payout_error_code,
           payout_error, payout_attempts, payout_started_at, ldc_trade_no, paid_at
    FROM claims
    WHERE campaign_id = ${campaignId}
      AND payout_status = 'uncertain' AND payout_error_code = 'invalid_response'
      AND payout_attempts = 1 AND ldc_trade_no IS NULL AND paid_at IS NULL
    ORDER BY id
  `);
  const candidates = rows.flatMap((row) => {
    const tradeNo = savedTradeNumber(row);
    return tradeNo ? [{ ...row, trade_no: tradeNo }] : [];
  });
  if (candidates.length !== expectedCount) {
    throw new Error(`Expected ${expectedCount} matching claims, found ${candidates.length}`);
  }
  if (new Set(candidates.map((row) => row.trade_no)).size !== candidates.length) {
    throw new Error("The saved responses contain duplicate Credit trade numbers");
  }
  const amountCents = candidates.reduce((total, row) => total + row.ldc_amount_cents, 0);
  console.log(JSON.stringify({
    campaign, matching_claims: candidates.length, amount_cents: amountCents,
    mode: values.apply ? "apply" : "dry-run",
  }));
  if (!values.apply) return;

  const confirmedAt = Date.now();
  const backup = join(mkdtempSync(join(tmpdir(), "cdk-ldc-payouts-")), "before.json");
  writeFileSync(backup, JSON.stringify({ campaign, confirmedAt, claims: candidates }, null, 2) + "\n", {
    flag: "wx", mode: 0o600,
  });
  console.log("Saved pre-update evidence to " + backup);

  const updated = query(buildConfirmationSql(campaignId, candidates, confirmedAt));
  const confirmed = new Map(updated.map((row) => [row.id, row]));
  if (updated.length !== expectedCount || candidates.some((row) => {
    const result = confirmed.get(row.id);
    return result?.out_trade_no !== row.out_trade_no || result?.ldc_trade_no !== row.trade_no;
  })) {
    throw new Error(`D1 returned ${updated.length} confirmations for ${expectedCount} planned claims. Check D1 before retrying`);
  }
  console.log(JSON.stringify({ confirmed: updated.length, amount_cents: amountCents }));
}

if (import.meta.main) main();
