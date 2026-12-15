import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import * as root from "../../src/index.mjs";
import * as publicData from "security-api-reference/public-data";
import { BrokerError } from "../../src/core/index.mjs";
import { DailyMarketCapService } from "../../src/public-data/index.mjs";
import { FSC_STOCK_PRICE_SOURCE, marketCapError } from "../../src/public-data/fscStockPrice.mjs";
import { pageBytes, row } from "./fixtures.mjs";

const scope = { basDt: "20261214", market: "KOSDAQ" };

function rowsFor(total) {
  return Array.from({ length: total }, (_, i) => {
    const code = String(100000 + i);
    return row({ srtnCd: code, isinCd: `KR7${code}00${i % 10}`, mrktCtg: "KOSDAQ", clpr: String(1000 + i), lstgStCnt: "1000000" });
  });
}

function pagesFor(total, size = 1000) {
  const rows = rowsFor(total);
  const count = Math.ceil(total / size);
  return Array.from({ length: count }, (_, i) =>
    pageBytes({ pageNo: i + 1, numOfRows: size, totalCount: total, rows: rows.slice(i * size, (i + 1) * size) }));
}

function fakeClient(pages, { failAt, wrongPageNo } = {}) {
  const calls = [];
  return {
    calls,
    async getStockPricePage(request) {
      calls.push(request);
      if (failAt === request.pageNo) throw BrokerError.http("boom", { status: 502 });
      const index = wrongPageNo === request.pageNo ? 0 : request.pageNo - 1;
      return { bytes: pages[index], receivedAt: `2026-12-15T07:26:5${request.pageNo}.000Z` };
    },
  };
}

test("exports through security-api-reference/public-data and the root entry", () => {
  for (const name of [
    "DataGoKrClient", "DailyMarketCapService", "serviceKeyFromEnv", "DATA_GO_KR_SERVICE_KEY_ENV",
    "FSC_STOCK_PRICE_SOURCE", "FSC_STOCK_PRICE_ENDPOINT", "inspectStockPricePage", "normalizeDailyMarketCapPages",
  ]) {
    assert.ok(publicData[name], `public-data missing ${name}`);
    assert.equal(root[name], publicData[name], `root missing ${name}`);
  }
});

test("fetches page 1, derives page count from totalCount/numOfRows, fetches the rest in order", async () => {
  const client = fakeClient(pagesFor(2500));
  const result = await new DailyMarketCapService({ client }).getDailyMarketCap(scope);

  assert.equal(result.ok, true, result.error?.message);
  assert.deepEqual(client.calls.map((c) => c.pageNo), [1, 2, 3]);
  assert.deepEqual(client.calls[0], { tradeDate: "20261214", market: "KOSDAQ", pageNo: 1, numOfRows: 1000 });
  assert.equal(result.requests, 3);
  assert.deepEqual(result.pages.map((p) => p.page), [1, 2, 3]);
  assert.equal(result.data.totalRows, 2500);
  assert.equal(result.data.rows.length, 2500);
  assert.deepEqual(result.source, FSC_STOCK_PRICE_SOURCE);
});

test("pages[].bytes and sha256 equal what the client returned", async () => {
  const pages = pagesFor(1500);
  const result = await new DailyMarketCapService({ client: fakeClient(pages) }).getDailyMarketCap(scope);
  result.pages.forEach((page, i) => {
    assert.equal(page.bytes, pages[i]);
    assert.equal(page.sha256, createHash("sha256").update(pages[i]).digest("hex"));
  });
});

test("receivedAt is the latest page receivedAt", async () => {
  const result = await new DailyMarketCapService({ client: fakeClient(pagesFor(1500)) }).getDailyMarketCap(scope);
  assert.equal(result.receivedAt, "2026-12-15T07:26:52.000Z");
});

test("pageSource pages are used and not counted in requests", async () => {
  const pages = pagesFor(2500);
  const client = fakeClient(pages);
  const pageSource = async (pageNo) => (pageNo === 2 ? null : { bytes: pages[pageNo - 1], receivedAt: "2026-12-15T07:00:00.000Z" });
  const result = await new DailyMarketCapService({ client }).getDailyMarketCap({ ...scope, pageSource });

  assert.equal(result.ok, true);
  assert.deepEqual(client.calls.map((c) => c.pageNo), [2]);
  assert.equal(result.requests, 1);
  assert.equal(result.receivedAt, "2026-12-15T07:26:52.000Z");
});

test("works with pageSource only and no client", async () => {
  const pages = pagesFor(10);
  const pageSource = async (pageNo) => ({ bytes: pages[pageNo - 1], receivedAt: "2026-12-15T07:00:00.000Z" });
  const result = await new DailyMarketCapService().getDailyMarketCap({ ...scope, pageSource });
  assert.equal(result.ok, true);
  assert.equal(result.requests, 0);
});

test("rejects response pageNo different from requested -> MARKET_CAP_PAGE_IDENTITY_MISMATCH", async () => {
  const result = await new DailyMarketCapService({ client: fakeClient(pagesFor(1500), { wrongPageNo: 2 }) }).getDailyMarketCap(scope);
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, "MARKET_CAP_PAGE_IDENTITY_MISMATCH");
});

test("stops before exceeding maxRequests -> MARKET_CAP_REQUEST_BUDGET, requests === maxRequests", async () => {
  const client = fakeClient(pagesFor(2500));
  const result = await new DailyMarketCapService({ client }).getDailyMarketCap({ ...scope, maxRequests: 2 });
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, "MARKET_CAP_REQUEST_BUDGET");
  assert.equal(result.requests, 2);
  assert.equal(client.calls.length, 2);
});

test("maxRequests outside 1..12 -> VALIDATION_ERROR MARKET_CAP_REQUEST_BUDGET without calling client", async () => {
  for (const maxRequests of [0, 13, 1.5, "6"]) {
    const client = fakeClient(pagesFor(10));
    const result = await new DailyMarketCapService({ client }).getDailyMarketCap({ ...scope, maxRequests });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "VALIDATION_ERROR");
    assert.equal(result.error.details.reason, "MARKET_CAP_REQUEST_BUDGET");
    assert.equal(client.calls.length, 0);
  }
});

test("a failing middle page returns ok:false, pages [] and data null", async () => {
  const result = await new DailyMarketCapService({ client: fakeClient(pagesFor(2500), { failAt: 2 }) }).getDailyMarketCap(scope);
  assert.equal(result.ok, false);
  assert.equal(result.data, null);
  assert.deepEqual(result.pages, []);
  assert.equal(result.requests, 2);
  assert.equal(result.error.code, "HTTP_ERROR");
  assert.deepEqual(result.source, FSC_STOCK_PRICE_SOURCE);
});

test("invalid scope returns ok:false without calling client", async () => {
  const client = fakeClient(pagesFor(10));
  const result = await new DailyMarketCapService({ client }).getDailyMarketCap({ basDt: "20261214", market: "KONEX" });
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, "MARKET_CAP_SCOPE_INVALID");
  assert.equal(client.calls.length, 0);
});

test("non-BrokerError thrown by a pageSource is wrapped without its message", async () => {
  const pageSource = async () => {
    throw new Error("disk /secret/path failed");
  };
  const result = await new DailyMarketCapService().getDailyMarketCap({ ...scope, pageSource });
  assert.equal(result.ok, false);
  assert.ok(result.error instanceof BrokerError);
  assert.equal(result.error.details.reason, "MARKET_CAP_PAGE_SOURCE_FAILED");
  assert.ok(!result.error.message.includes("/secret/path"));
  assert.ok(marketCapError);
});

// receivedAt은 소비자가 「언제부터 쓸 수 있나」를 판단하는 값이다. 시간대 표기가 섞여도 실제 가장 늦은 시각을 UTC로.
function twoPageSource(times) {
  const pages = pagesFor(1500);
  return async (pageNo) => ({ bytes: pages[pageNo - 1], receivedAt: times[pageNo - 1] });
}

test("receivedAt is the latest instant even when offsets are mixed, normalized to UTC", async () => {
  // 16:20+09:00 = 07:20Z (이름), 07:26Z (늦음). 문자열 정렬이면 16:20+09:00을 고른다.
  const pageSource = twoPageSource(["2026-12-15T16:20:00+09:00", "2026-12-15T07:26:00.000Z"]);
  const result = await new DailyMarketCapService().getDailyMarketCap({ ...scope, pageSource });
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.receivedAt, "2026-12-15T07:26:00.000Z");
});

test("pages[].receivedAt are normalized to UTC ISO", async () => {
  const pageSource = twoPageSource(["2026-12-15T16:20:00+09:00", "2026-12-15T07:26:00Z"]);
  const result = await new DailyMarketCapService().getDailyMarketCap({ ...scope, pageSource });
  assert.deepEqual(result.pages.map((p) => p.receivedAt), ["2026-12-15T07:20:00.000Z", "2026-12-15T07:26:00.000Z"]);
});

test("receivedAt without an explicit offset or in a non-ISO form is rejected", async () => {
  for (const bad of ["2026-12-15T16:20:00", "2026-12-15", "Tue Dec 15 2026 16:20:00 GMT+0900", "2026-12-15T16:20:00+0900"]) {
    const pageSource = twoPageSource([bad, "2026-12-15T07:26:00Z"]);
    const result = await new DailyMarketCapService().getDailyMarketCap({ ...scope, pageSource });
    assert.equal(result.ok, false, bad);
    assert.equal(result.error.code, "VALIDATION_ERROR", bad);
    assert.equal(result.error.details.reason, "MARKET_CAP_RECEIVED_AT_INVALID", bad);
  }
});

test("a client returning an offset-less receivedAt is rejected too", async () => {
  const pages = pagesFor(10);
  const client = { async getStockPricePage() { return { bytes: pages[0], receivedAt: "2026-12-15T16:20:00" }; } };
  const result = await new DailyMarketCapService({ client }).getDailyMarketCap(scope);
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, "MARKET_CAP_RECEIVED_AT_INVALID");
});
