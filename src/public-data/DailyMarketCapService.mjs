// 시장·기준일 하나의 전체 페이지를 모아 검증된 일별 시가총액을 돌려준다. 던지지 않는다.
import { BROKER_ERROR_CODES, BrokerError } from "../core/index.mjs";
import {
  FSC_STOCK_PRICE_SOURCE,
  assertMarketCapScope,
  inspectStockPricePage,
  marketCapError,
  normalizeDailyMarketCapPages,
} from "./fscStockPrice.mjs";

const NUM_OF_ROWS = 1000;
const MAX_REQUESTS_LIMIT = 12;
// 시간대 표기(Z 또는 ±HH:MM)가 있는 ISO 8601 시각만 받는다. 표기가 없으면 해석이 실행 환경에 따라 달라진다.
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function source() {
  return { ...FSC_STOCK_PRICE_SOURCE };
}

export class DailyMarketCapService {
  constructor({ client } = {}) {
    this.client = client ?? null;
  }

  async getDailyMarketCap({ basDt, market, maxRequests = 6, pageSource } = {}) {
    let requests = 0;

    try {
      assertMarketCapScope(basDt, market);
      if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > MAX_REQUESTS_LIMIT) {
        throw marketCapError("MARKET_CAP_REQUEST_BUDGET", { code: BROKER_ERROR_CODES.VALIDATION_ERROR });
      }

      const fetchPage = async (pageNo) => {
        const supplied = pageSource ? await callPageSource(pageSource, pageNo) : null;
        let page = supplied;
        if (!page) {
          if (!this.client) {
            throw marketCapError("MARKET_CAP_CLIENT_MISSING", { code: BROKER_ERROR_CODES.CONFIG_ERROR });
          }
          if (requests >= maxRequests) throw marketCapError("MARKET_CAP_REQUEST_BUDGET");
          requests += 1;
          page = await this.client.getStockPricePage({ tradeDate: basDt, market, pageNo, numOfRows: NUM_OF_ROWS });
        }

        const header = inspectStockPricePage(page.bytes);
        if (header.number !== pageNo) throw marketCapError("MARKET_CAP_PAGE_IDENTITY_MISMATCH");
        return { page: pageNo, sha256: header.sha256, receivedAt: toUtcInstant(page.receivedAt), bytes: page.bytes, header };
      };

      const first = await fetchPage(1);
      const pageCount = Math.ceil(first.header.total / first.header.size);
      const captured = [first];
      for (let pageNo = 2; pageNo <= pageCount; pageNo += 1) {
        captured.push(await fetchPage(pageNo));
      }

      const data = normalizeDailyMarketCapPages({ tradeDate: basDt, market, pages: captured.map((p) => p.bytes) });
      const pages = captured.map(({ header, ...page }) => page);

      return {
        ok: true,
        source: source(),
        data,
        pages,
        receivedAt: new Date(Math.max(...pages.map((p) => Date.parse(p.receivedAt)))).toISOString(),
        requests,
      };
    } catch (error) {
      return { ok: false, source: source(), data: null, pages: [], requests, error: toMarketCapError(error) };
    }
  }
}

async function callPageSource(pageSource, pageNo) {
  let supplied;
  try {
    supplied = await pageSource(pageNo);
  } catch (error) {
    if (error instanceof BrokerError) throw error;
    throw marketCapError("MARKET_CAP_PAGE_SOURCE_FAILED");
  }
  if (supplied == null) return null;
  if (!(supplied.bytes instanceof Uint8Array)) {
    throw marketCapError("MARKET_CAP_PAGE_SOURCE_FAILED", { code: BROKER_ERROR_CODES.VALIDATION_ERROR });
  }
  return supplied;
}

// 소비자가 자료 사용 가능 시점을 판단하는 값이므로 시각으로 비교하고 UTC ISO로 통일한다.
function toUtcInstant(value) {
  const time = typeof value === "string" && ISO_INSTANT_RE.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) {
    throw marketCapError("MARKET_CAP_RECEIVED_AT_INVALID", { code: BROKER_ERROR_CODES.VALIDATION_ERROR });
  }
  return new Date(time).toISOString();
}

function toMarketCapError(error) {
  if (error instanceof BrokerError) return error;
  return marketCapError("MARKET_CAP_UNEXPECTED", { code: BROKER_ERROR_CODES.UNKNOWN_ERROR });
}
