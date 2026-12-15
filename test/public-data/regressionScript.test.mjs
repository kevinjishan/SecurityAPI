import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { normalizeDailyMarketCapPages } from "../../src/public-data/index.mjs";
import { threeRowPages } from "./fixtures.mjs";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../../examples/public-data/market-cap-regression.mjs", import.meta.url));
const sha256 = (input) => createHash("sha256").update(input).digest("hex");

// strategy-lab 저장 형식(collector/daily-market-cap-source.mjs, daily-market-cap.mjs)을 흉내 낸다.
function makeStrategyLabRoot({ tamper } = {}) {
  const root = mkdtempSync(join(tmpdir(), "market-cap-regression-"));
  const pages = threeRowPages();
  const rawDir = join(root, "data/kr-daily-market-cap-source/20261214/KOSPI");
  mkdirSync(rawDir, { recursive: true });
  pages.forEach((bytes, i) => {
    writeFileSync(join(rawDir, `page-${i + 1}.json`), JSON.stringify({
      schema: 1, trade_date: "20261214", market: "KOSPI", page: i + 1,
      received_at: `2026-12-15T07:26:5${i}.000Z`, sha256: sha256(bytes),
      body_base64: Buffer.from(bytes).toString("base64"),
    }));
  });

  const data = normalizeDailyMarketCapPages({ tradeDate: "20261214", market: "KOSPI", pages });
  const rows = data.rows.map((r) => ({ ...r }));
  if (tamper) rows[0].market_cap_krw = "1";
  const snapshot = {
    schema: 1, source: "FSC_KRX_STOCK_PRICE_V2", trade_date: "20261214", market: "KOSPI", currency: "KRW",
    historical_availability: "UNVERIFIED", total_rows: data.totalRows,
    source_pages: pages.map((bytes, i) => ({ page: i + 1, sha256: sha256(bytes) })), rows,
  };
  const snapDir = join(root, "data/kr-daily-market-cap/20261214/KOSPI");
  mkdirSync(snapDir, { recursive: true });
  const text = JSON.stringify(snapshot);
  writeFileSync(join(snapDir, `${sha256(text)}.json`), `${text}\n`); // AtomicStore.write는 끝에 줄바꿈을 붙인다
  return root;
}

async function runScript(root) {
  try {
    const { stdout } = await run(process.execPath, [SCRIPT, "--root", root, "--date", "20261214", "--market", "KOSPI"], {
      env: { PATH: process.env.PATH },
    });
    return { code: 0, report: JSON.parse(stdout) };
  } catch (error) {
    return { code: error.code, report: error.stdout ? JSON.parse(error.stdout) : null, stderr: error.stderr };
  }
}

test("regression script reports zero mismatches against a matching strategy-lab snapshot", async () => {
  const root = makeStrategyLabRoot();
  try {
    const { code, report, stderr } = await runScript(root);
    assert.equal(code, 0, stderr);
    assert.equal(report.rows, 3);
    assert.equal(report.snapshotRows, 3);
    assert.equal(report.mismatches, 0);
    assert.equal(report.pageSha256Match, true);
    assert.equal(report.marketCapSumKrw, report.snapshotMarketCapSumKrw);
    assert.equal(report.requests, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("regression script exits 1 when a snapshot value differs", async () => {
  const root = makeStrategyLabRoot({ tamper: true });
  try {
    const { code, report } = await runScript(root);
    assert.equal(code, 1);
    assert.equal(report.mismatches, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
