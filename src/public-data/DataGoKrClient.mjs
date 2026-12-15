// 공공데이터포털(data.go.kr) 읽기 클라이언트.
// 원문 바이트를 그대로 돌려준다(지문 보존). 인증키는 어떤 출력에도 싣지 않는다.
import { BROKER_ERROR_CODES } from "../core/index.mjs";
import { AUTH_RESULT_CODES, FSC_STOCK_PRICE_ENDPOINT, assertMarketCapScope, marketCapError } from "./fscStockPrice.mjs";

export const DATA_GO_KR_SERVICE_KEY_ENV = "DATA_GO_KR_SERVICE_KEY";

const KEY_RE = /^[A-Za-z0-9+/=_-]+$/;
const PORTAL_CODE_RE = /^[A-Z0-9_]{1,80}$/;
const AUTH_MESSAGES = new Set([
  "SERVICE_KEY_IS_NOT_REGISTERED_ERROR",
  "SERVICE_ACCESS_DENIED_ERROR",
  "UNREGISTERED_IP_ERROR",
  "DEADLINE_HAS_EXPIRED_ERROR",
]);
const REDACTED = Object.freeze({ source: "data.go.kr", serviceKey: "[REDACTED]" });
const lenientDecoder = new TextDecoder("utf-8");

function invalidKey(message) {
  return marketCapError("MARKET_CAP_SERVICE_KEY_INVALID", { code: BROKER_ERROR_CODES.CONFIG_ERROR, message });
}

function restoreServiceKey(value) {
  if (typeof value !== "string" || value === "") throw invalidKey("serviceKey is required");
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw invalidKey("serviceKey is not valid percent-encoding");
  }
  if (!KEY_RE.test(decoded)) throw invalidKey("serviceKey has unexpected characters");
  return decoded;
}

export function serviceKeyFromEnv(env = process.env, name = DATA_GO_KR_SERVICE_KEY_ENV) {
  const value = env?.[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw marketCapError("MARKET_CAP_SERVICE_KEY_INVALID", {
      code: BROKER_ERROR_CODES.CONFIG_ERROR,
      message: `${name} is not set`,
    });
  }
  return value.trim();
}

function positiveInteger(value, maximum) {
  return Number.isSafeInteger(value) && value >= 1 && value <= maximum;
}

function portalTag(text, tag) {
  const match = text.match(new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`));
  const value = match?.[1];
  return value && PORTAL_CODE_RE.test(value) ? value : null;
}

function portalXmlError(bytes) {
  const text = lenientDecoder.decode(bytes).replace(/^﻿/, "").trimStart();
  if (!text.startsWith("<")) return null;

  const returnAuthMsg = portalTag(text, "returnAuthMsg");
  const returnReasonCode = portalTag(text, "returnReasonCode");
  const isAuth = AUTH_MESSAGES.has(returnAuthMsg) || AUTH_RESULT_CODES.has(returnReasonCode);
  return marketCapError("MARKET_CAP_SOURCE_REJECTED", {
    code: isAuth ? BROKER_ERROR_CODES.AUTH_ERROR : BROKER_ERROR_CODES.API_ERROR,
    details: { returnAuthMsg, returnReasonCode },
  });
}

export class DataGoKrClient {
  #serviceKey;
  #lastStartAt = null;
  #queue = Promise.resolve();

  constructor({
    serviceKey,
    fetch = globalThis.fetch,
    now = () => new Date(),
    monotonicNow = () => performance.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    minIntervalMs = 1100,
    timeoutMs = 20_000,
    maxResponseBytes = 8_388_608,
  } = {}) {
    this.#serviceKey = restoreServiceKey(serviceKey);
    if (typeof fetch !== "function") {
      throw marketCapError("MARKET_CAP_FETCH_MISSING", { code: BROKER_ERROR_CODES.CONFIG_ERROR });
    }
    this.fetch = fetch;
    this.now = now;
    this.monotonicNow = monotonicNow;
    this.sleep = sleep;
    this.minIntervalMs = minIntervalMs;
    this.timeoutMs = timeoutMs;
    this.maxResponseBytes = maxResponseBytes;
  }

  toJSON() {
    return { ...REDACTED };
  }

  [Symbol.for("nodejs.util.inspect.custom")]() {
    return `DataGoKrClient ${JSON.stringify(REDACTED)}`;
  }

  // 같은 인스턴스의 요청은 직렬로, 시작 간격 minIntervalMs 이상.
  getStockPricePage(request) {
    const run = this.#queue.then(() => this.#getStockPricePage(request));
    this.#queue = run.catch(() => {});
    return run;
  }

  async #getStockPricePage({ tradeDate, market, pageNo, numOfRows = 1000 } = {}) {
    assertMarketCapScope(tradeDate, market);
    if (!positiveInteger(pageNo, 10_000) || !positiveInteger(numOfRows, 10_000)) {
      throw marketCapError("MARKET_CAP_PAGE_INVALID", { code: BROKER_ERROR_CODES.VALIDATION_ERROR });
    }

    await this.#waitForSlot();

    const url = new URL(FSC_STOCK_PRICE_ENDPOINT);
    url.search = new URLSearchParams({
      serviceKey: this.#serviceKey,
      resultType: "json",
      basDt: tradeDate,
      mrktCls: market,
      pageNo: String(pageNo),
      numOfRows: String(numOfRows),
    }).toString();

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      let response;
      try {
        response = await this.fetch(url, { method: "GET", redirect: "error", signal: controller.signal });
      } catch {
        throw this.#transportError(timedOut);
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const status = Number(response.status ?? 0);
        throw marketCapError(`MARKET_CAP_HTTP_${status}`, {
          code: status === 401 || status === 403 ? BROKER_ERROR_CODES.AUTH_ERROR : BROKER_ERROR_CODES.HTTP_ERROR,
          status,
          retryable: status >= 500 || status === 429,
        });
      }

      let bytes;
      try {
        bytes = await this.#readBody(response);
      } catch (error) {
        if (error?.details?.reason) throw error;
        throw this.#transportError(timedOut);
      }

      const xmlError = portalXmlError(bytes);
      if (xmlError) throw xmlError;

      return { bytes, receivedAt: this.now().toISOString() };
    } finally {
      clearTimeout(timer);
    }
  }

  async #waitForSlot() {
    if (this.#lastStartAt !== null) {
      const waitMs = this.#lastStartAt + this.minIntervalMs - this.monotonicNow();
      if (waitMs > 0) await this.sleep(waitMs);
    }
    this.#lastStartAt = this.monotonicNow();
  }

  async #readBody(response) {
    if (!response.body) return new Uint8Array(0);
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > this.maxResponseBytes) {
        await response.body.cancel?.().catch(() => {});
        throw marketCapError("MARKET_CAP_RESPONSE_TOO_LARGE");
      }
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  // fetch 예외의 cause·message에는 키가 든 URL이 있을 수 있어 보존하지 않는다.
  #transportError(timedOut) {
    return timedOut
      ? marketCapError("MARKET_CAP_TIMEOUT", { code: BROKER_ERROR_CODES.TIMEOUT, retryable: true })
      : marketCapError("MARKET_CAP_NETWORK", { code: BROKER_ERROR_CODES.NETWORK_ERROR, retryable: true });
  }
}
