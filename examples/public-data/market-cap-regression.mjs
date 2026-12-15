#!/usr/bin/env node
// M1 회귀 대조: strategy-lab이 봉인한 공공포털 원문을 네트워크·인증키 없이 SecurityAPI로 다시 정규화하고,
// strategy-lab 스냅샷 rows와 행·값·합계·페이지 지문을 비교한다. 종목별 값은 출력하지 않는다.
//
//   node examples/public-data/market-cap-regression.mjs \
//     --root /Volumes/CRUCIALP3PLUS/Dev/strategy-lab --date 20261214 --market KOSPI [--sha256 <snapshot sha>]
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { DailyMarketCapService } from "../../src/public-data/index.mjs";

const sha256 = (input) => createHash("sha256").update(input).digest("hex");

function fail(message) {
  console.error(message);
  process.exit(2);
}

const { values } = parseArgs({
  options: { root: { type: "string" }, date: { type: "string" }, market: { type: "string" }, sha256: { type: "string" } },
});
const { root, date, market } = values;
if (!root || !date || !market) fail("usage: --root <strategy-lab> --date YYYYMMDD --market KOSPI|KOSDAQ [--sha256 <snapshot>]");

const rawDir = join(root, "data/kr-daily-market-cap-source", date, market);
const snapDir = join(root, "data/kr-daily-market-cap", date, market);
if (!existsSync(rawDir) || !existsSync(snapDir)) fail(`missing ${existsSync(rawDir) ? snapDir : rawDir}`);

function readCapture(pageNo) {
  const path = join(rawDir, `page-${pageNo}.json`);
  if (!existsSync(path)) return null;
  const capture = JSON.parse(readFileSync(path, "utf8"));
  const bytes = new Uint8Array(Buffer.from(capture.body_base64, "base64"));
  if (sha256(bytes) !== capture.sha256) fail(`raw page ${pageNo} sha256 mismatch`);
  return { bytes, receivedAt: capture.received_at };
}

const snapshots = readdirSync(snapDir).filter((name) => name.endsWith(".json"));
const chosen = values.sha256 ? `${values.sha256}.json` : snapshots.length === 1 ? snapshots[0] : null;
if (!chosen || !snapshots.includes(chosen)) fail(`choose a snapshot with --sha256 (found ${snapshots.length})`);
// strategy-lab은 sha256(JSON.stringify(snapshot))를 파일 이름으로 쓰고, 파일에는 끝 줄바꿈을 붙여 저장한다.
const snapshot = JSON.parse(readFileSync(join(snapDir, chosen), "utf8"));
if (sha256(JSON.stringify(snapshot)) !== chosen.replace(/\.json$/, "")) fail("snapshot sha256 mismatch");

const result = await new DailyMarketCapService().getDailyMarketCap({
  basDt: date,
  market,
  pageSource: async (pageNo) => readCapture(pageNo),
});
if (!result.ok) fail(`SecurityAPI normalization failed: ${result.error.details?.reason ?? result.error.code}`);

const ours = new Map(result.data.rows.map((row) => [row.symbol, row]));
const theirs = new Map(snapshot.rows.map((row) => [row.symbol, row]));
const fields = ["isin", "close_krw", "listed_shares", "market_cap_krw"];
let mismatches = 0;
for (const symbol of new Set([...ours.keys(), ...theirs.keys()])) {
  const a = ours.get(symbol);
  const b = theirs.get(symbol);
  if (!a || !b || fields.some((field) => a[field] !== b[field])) mismatches += 1;
}

const sum = (rows) => rows.reduce((total, row) => total + BigInt(row.market_cap_krw), 0n).toString();
const pageSha256Match = JSON.stringify(result.pages.map(({ page, sha256: sha }) => ({ page, sha256: sha })))
  === JSON.stringify(snapshot.source_pages);

const report = {
  tradeDate: date,
  market,
  snapshot: chosen,
  rows: result.data.rows.length,
  snapshotRows: snapshot.rows.length,
  totalRows: result.data.totalRows,
  mismatches,
  marketCapSumKrw: sum(result.data.rows),
  snapshotMarketCapSumKrw: sum(snapshot.rows),
  pageSha256Match,
  pages: result.pages.length,
  requests: result.requests,
};
console.log(JSON.stringify(report, null, 2));

const ok = mismatches === 0
  && pageSha256Match
  && report.rows === report.snapshotRows
  && report.totalRows === snapshot.total_rows
  && report.marketCapSumKrw === report.snapshotMarketCapSumKrw;
process.exitCode = ok ? 0 : 1;
