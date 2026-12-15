import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { BrokerError } from "../../src/core/index.mjs";
import {
  FSC_STOCK_PRICE_SOURCE,
  assertMarketCapScope,
  inspectStockPricePage,
  normalizeDailyMarketCapPages,
} from "../../src/public-data/fscStockPrice.mjs";
import { HYNIX, SAMSUNG, bytesOf, pageBytes, row, threeRowPages } from "./fixtures.mjs";

const scope = { tradeDate: "20261214", market: "KOSPI" };

function rejectsWith(reason) {
  return (error) => {
    assert.ok(error instanceof BrokerError, `expected BrokerError, got ${error}`);
    assert.equal(error.details.reason, reason);
    assert.equal(error.details.source, FSC_STOCK_PRICE_SOURCE.id);
    return true;
  };
}

function onePage(rows, overrides = {}) {
  return pageBytes({ pageNo: 1, numOfRows: 1000, totalCount: rows.length, rows, ...overrides });
}

test("normalizes two complete pages sorted by symbol with won-unit strings", () => {
  const data = normalizeDailyMarketCapPages({ ...scope, pages: threeRowPages() });

  assert.deepEqual(data.rows.map((r) => r.symbol), ["000020", "000660", "005930"]);
  assert.equal(data.tradeDate, "20261214");
  assert.equal(data.market, "KOSPI");
  assert.equal(data.currency, "KRW");
  assert.equal(data.unit, "KRW");
  assert.equal(data.totalRows, 3);
  // 005930 픽스처: clpr "107000", lstgStCnt "5919637922" → mrktTotAmt "633401257654000"
  assert.deepEqual(data.rows[2], {
    symbol: "005930",
    isin: "KR7005930003",
    close_krw: "107000",
    listed_shares: "5919637922",
    market_cap_krw: "633401257654000",
  });
});

test("page sha256 is over raw bytes", () => {
  const [bytes] = threeRowPages();
  const page = inspectStockPricePage(bytes);

  assert.equal(page.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(page.number, 1);
  assert.equal(page.size, 2);
  assert.equal(page.total, 3);
  assert.equal(page.rows.length, 2);
});

test("accepts pages given out of order", () => {
  const [p1, p2] = threeRowPages();
  const data = normalizeDailyMarketCapPages({ ...scope, pages: [p2, p1] });
  assert.equal(data.rows.length, 3);
});

test("rejects missing page -> MARKET_CAP_PAGES_INCOMPLETE", () => {
  const [p1] = threeRowPages();
  assert.throws(() => normalizeDailyMarketCapPages({ ...scope, pages: [p1] }), rejectsWith("MARKET_CAP_PAGES_INCOMPLETE"));
  assert.throws(() => normalizeDailyMarketCapPages({ ...scope, pages: [] }), rejectsWith("MARKET_CAP_PAGES_INCOMPLETE"));
});

test("rejects a short non-final page -> MARKET_CAP_PAGES_INCOMPLETE", () => {
  const r = (s) => row(s);
  const p1 = pageBytes({ pageNo: 1, numOfRows: 2, totalCount: 3, rows: [r(HYNIX)] });
  const p2 = pageBytes({ pageNo: 2, numOfRows: 2, totalCount: 3, rows: [r(SAMSUNG)] });
  assert.throws(() => normalizeDailyMarketCapPages({ ...scope, pages: [p1, p2] }), rejectsWith("MARKET_CAP_PAGES_INCOMPLETE"));
});

test("rejects zero totalCount (holiday / not yet published) -> MARKET_CAP_PAGE_INVALID", () => {
  const empty = pageBytes({ pageNo: 1, numOfRows: 1000, totalCount: 0, rows: [], items: "" });
  assert.throws(() => normalizeDailyMarketCapPages({ ...scope, pages: [empty] }), rejectsWith("MARKET_CAP_PAGE_INVALID"));
});

test("rejects items.item given as a single object -> MARKET_CAP_PAGE_INVALID", () => {
  const single = pageBytes({ pageNo: 1, numOfRows: 1000, totalCount: 1, rows: [], items: { item: row(SAMSUNG) } });
  assert.throws(() => inspectStockPricePage(single), rejectsWith("MARKET_CAP_PAGE_INVALID"));
});

test("rejects resultCode other than '00' -> MARKET_CAP_SOURCE_REJECTED", () => {
  const rejected = onePage([row(SAMSUNG)], { resultCode: "99" });
  assert.throws(() => inspectStockPricePage(rejected), rejectsWith("MARKET_CAP_SOURCE_REJECTED"));
});

test("rejects non-JSON bytes -> MARKET_CAP_SOURCE_JSON_INVALID", () => {
  assert.throws(() => inspectStockPricePage(bytesOf("<OpenAPI_ServiceResponse/>")), rejectsWith("MARKET_CAP_SOURCE_JSON_INVALID"));
  assert.throws(() => inspectStockPricePage(new Uint8Array([0xff, 0xfe, 0x7b])), rejectsWith("MARKET_CAP_SOURCE_JSON_INVALID"));
});

test("rejects row with other basDt or mrktCtg -> MARKET_CAP_SCOPE_MISMATCH", () => {
  for (const bad of [row({ ...SAMSUNG, basDt: "20261211" }), row({ ...SAMSUNG, mrktCtg: "KOSDAQ" })]) {
    assert.throws(() => normalizeDailyMarketCapPages({ ...scope, pages: [onePage([bad])] }), rejectsWith("MARKET_CAP_SCOPE_MISMATCH"));
  }
});

test("rejects bad srtnCd or isinCd -> MARKET_CAP_SECURITY_INVALID", () => {
  for (const bad of [row({ ...SAMSUNG, srtnCd: "5930" }), row({ ...SAMSUNG, isinCd: "KR700593000X" })]) {
    assert.throws(() => normalizeDailyMarketCapPages({ ...scope, pages: [onePage([bad])] }), rejectsWith("MARKET_CAP_SECURITY_INVALID"));
  }
});

test("rejects clpr * lstgStCnt != mrktTotAmt -> MARKET_CAP_VALUE_MISMATCH", () => {
  const bad = row({ ...SAMSUNG, mrktTotAmt: "633401257654001" });
  assert.throws(() => normalizeDailyMarketCapPages({ ...scope, pages: [onePage([bad])] }), rejectsWith("MARKET_CAP_VALUE_MISMATCH"));
});

test("rejects negative or decimal numbers -> MARKET_CAP_INTEGER_INVALID", () => {
  for (const bad of [
    { ...row(SAMSUNG), clpr: "-107000" },
    { ...row(SAMSUNG), clpr: "107000.5" },
    { ...row(SAMSUNG), lstgStCnt: "" },
  ]) {
    assert.throws(() => normalizeDailyMarketCapPages({ ...scope, pages: [onePage([bad])] }), rejectsWith("MARKET_CAP_INTEGER_INVALID"));
  }
});

test("rejects duplicate symbol or isin -> MARKET_CAP_SYMBOL_DUPLICATE", () => {
  const dupSymbol = [row(SAMSUNG), row({ ...HYNIX, srtnCd: "005930" })];
  const dupIsin = [row(SAMSUNG), row({ ...HYNIX, isinCd: SAMSUNG.isinCd })];
  for (const rows of [dupSymbol, dupIsin]) {
    assert.throws(() => normalizeDailyMarketCapPages({ ...scope, pages: [onePage(rows)] }), rejectsWith("MARKET_CAP_SYMBOL_DUPLICATE"));
  }
});

test("rejects invalid date 20261332 and market KONEX -> MARKET_CAP_SCOPE_INVALID", () => {
  assert.throws(() => assertMarketCapScope("20261332", "KOSPI"), rejectsWith("MARKET_CAP_SCOPE_INVALID"));
  assert.throws(() => assertMarketCapScope("2026-12-14", "KOSPI"), rejectsWith("MARKET_CAP_SCOPE_INVALID"));
  assert.throws(() => assertMarketCapScope("20261214", "KONEX"), rejectsWith("MARKET_CAP_SCOPE_INVALID"));
  assert.throws(
    () => normalizeDailyMarketCapPages({ tradeDate: "20261214", market: "KONEX", pages: threeRowPages() }),
    rejectsWith("MARKET_CAP_SCOPE_INVALID"),
  );
  assert.doesNotThrow(() => assertMarketCapScope("20261214", "KOSDAQ"));
});

test("scope errors are VALIDATION_ERROR, source errors are API_ERROR", () => {
  assert.throws(() => assertMarketCapScope("x", "KOSPI"), (e) => e.code === "VALIDATION_ERROR");
  assert.throws(() => inspectStockPricePage(bytesOf("nope")), (e) => e.code === "API_ERROR");
});

// strategy-lab은 JSON.parse(Buffer)로 읽는다: BOM은 남아 거부되고, 잘못된 UTF-8은 대체 문자로 관대하게 읽힌다.
test("parity: a page starting with a UTF-8 BOM is rejected like strategy-lab", () => {
  const [bytes] = threeRowPages();
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]);
  assert.throws(() => inspectStockPricePage(withBom), rejectsWith("MARKET_CAP_SOURCE_JSON_INVALID"));
});

test("parity: invalid UTF-8 inside an unused field is accepted like strategy-lab", () => {
  const text = new TextDecoder().decode(onePage([row({ ...SAMSUNG, itmsNm: "AB" })]));
  const [before, after] = text.split('"AB"');
  const bytes = new Uint8Array([...bytesOf(`${before}"A`), 0xec, 0x82, ...bytesOf(`B"${after}`)]);
  const data = normalizeDailyMarketCapPages({ ...scope, pages: [bytes] });
  assert.equal(data.rows[0].market_cap_krw, "633401257654000");
});

test("JSON resultCode auth failures map to AUTH_ERROR and keep only the code", () => {
  const auth = onePage([row(SAMSUNG)], { resultCode: "30" });
  assert.throws(() => inspectStockPricePage(auth), (e) => {
    assert.equal(e.code, "AUTH_ERROR");
    assert.equal(e.details.reason, "MARKET_CAP_SOURCE_REJECTED");
    assert.equal(e.details.resultCode, "30");
    return true;
  });
  const other = onePage([row(SAMSUNG)], { resultCode: "22" });
  assert.throws(() => inspectStockPricePage(other), (e) => e.code === "API_ERROR" && e.details.resultCode === "22");
});
