// 금융위원회 주식시세정보(getStockPriceInfo_V2) 페이지 검증과 일별 시가총액 정규화.
// 규칙은 strategy-lab collector/daily-market-cap.mjs(3ebc0ab)와 같게 유지한다.
import { createHash } from "node:crypto";

import { BrokerError, BROKER_ERROR_CODES } from "../core/index.mjs";

export const FSC_STOCK_PRICE_SOURCE = Object.freeze({
  id: "FSC_KRX_STOCK_PRICE_V2",
  operation: "getStockPriceInfo_V2",
});

export const FSC_STOCK_PRICE_ENDPOINT =
  "https://apis.data.go.kr/1160100/GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2";

export const MARKETS = Object.freeze(["KOSPI", "KOSDAQ"]);

const MARKET_SET = new Set(MARKETS);
const SYMBOL_RE = /^[A-Z0-9]{6}$/;
const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function marketCapError(reason, { code = BROKER_ERROR_CODES.API_ERROR, status, retryable, details, message } = {}) {
  return new BrokerError(message ? `${reason}: ${message}` : reason, {
    code,
    status,
    retryable,
    operation: FSC_STOCK_PRICE_SOURCE.operation,
    details: { ...details, source: FSC_STOCK_PRICE_SOURCE.id, reason },
  });
}

function validDate(text) {
  if (typeof text !== "string" || !/^\d{8}$/.test(text)) return false;
  const iso = `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  const date = new Date(iso);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === iso;
}

function integer(value) {
  if (typeof value === "string" && /^\d{1,24}$/.test(value)) return BigInt(value);
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw marketCapError("MARKET_CAP_INTEGER_INVALID");
}

function pageInteger(value, maximum) {
  const parsed = integer(value);
  if (parsed === 0n || parsed > BigInt(maximum)) throw marketCapError("MARKET_CAP_PAGE_INVALID");
  return Number(parsed);
}

export function assertMarketCapScope(tradeDate, market) {
  if (!validDate(tradeDate) || !MARKET_SET.has(market)) {
    throw marketCapError("MARKET_CAP_SCOPE_INVALID", { code: BROKER_ERROR_CODES.VALIDATION_ERROR });
  }
}

export function inspectStockPricePage(bytes) {
  let parsed;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    throw marketCapError("MARKET_CAP_SOURCE_JSON_INVALID");
  }

  const response = parsed?.response;
  if (response?.header?.resultCode !== "00") throw marketCapError("MARKET_CAP_SOURCE_REJECTED");

  const body = response.body;
  const rows = body?.items?.item;
  if (!Array.isArray(rows)) throw marketCapError("MARKET_CAP_PAGE_INVALID");

  return {
    number: pageInteger(body.pageNo, 10_000),
    size: pageInteger(body.numOfRows, 100_000),
    total: pageInteger(body.totalCount, 100_000),
    rows,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function normalizeRow(row, tradeDate, market) {
  if (row?.basDt !== tradeDate || row.mrktCtg !== market) throw marketCapError("MARKET_CAP_SCOPE_MISMATCH");
  if (typeof row.srtnCd !== "string" || !SYMBOL_RE.test(row.srtnCd)
    || typeof row.isinCd !== "string" || !ISIN_RE.test(row.isinCd)) {
    throw marketCapError("MARKET_CAP_SECURITY_INVALID");
  }

  const close = integer(row.clpr);
  const shares = integer(row.lstgStCnt);
  const marketCap = integer(row.mrktTotAmt);
  if (close * shares !== marketCap) throw marketCapError("MARKET_CAP_VALUE_MISMATCH");

  return {
    symbol: row.srtnCd,
    isin: row.isinCd,
    close_krw: close.toString(),
    listed_shares: shares.toString(),
    market_cap_krw: marketCap.toString(),
  };
}

export function normalizeDailyMarketCapPages({ tradeDate, market, pages }) {
  assertMarketCapScope(tradeDate, market);
  if (!Array.isArray(pages) || pages.length === 0) throw marketCapError("MARKET_CAP_PAGES_INCOMPLETE");

  const ordered = pages.map(inspectStockPricePage).sort((a, b) => a.number - b.number);
  const { total, size } = ordered[0];
  const incomplete = ordered.length !== Math.ceil(total / size)
    || ordered.some((page, index) => page.number !== index + 1
      || page.total !== total
      || page.size !== size
      || page.rows.length !== Math.min(size, total - index * size));
  if (incomplete) throw marketCapError("MARKET_CAP_PAGES_INCOMPLETE");

  const rows = ordered.flatMap((page) => page.rows.map((row) => normalizeRow(row, tradeDate, market)));
  if (new Set(rows.map((row) => row.symbol)).size !== rows.length
    || new Set(rows.map((row) => row.isin)).size !== rows.length) {
    throw marketCapError("MARKET_CAP_SYMBOL_DUPLICATE");
  }
  rows.sort((a, b) => (a.symbol < b.symbol ? -1 : Number(a.symbol > b.symbol)));

  return {
    tradeDate,
    market,
    currency: "KRW",
    unit: "KRW",
    totalRows: total,
    rows,
  };
}
