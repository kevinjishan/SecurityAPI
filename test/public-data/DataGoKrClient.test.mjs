import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { BrokerError } from "../../src/core/index.mjs";
import {
  DATA_GO_KR_SERVICE_KEY_ENV,
  DataGoKrClient,
  serviceKeyFromEnv,
} from "../../src/public-data/DataGoKrClient.mjs";
import { FSC_STOCK_PRICE_ENDPOINT } from "../../src/public-data/fscStockPrice.mjs";
import { bytesOf, pageBytes, row, SAMSUNG } from "./fixtures.mjs";

const KEY = "abc+def/GHI_jk-l==";
const ENCODED_KEY = encodeURIComponent(KEY);
const request = { tradeDate: "20261214", market: "KOSPI", pageNo: 1 };
const okBytes = () => pageBytes({ pageNo: 1, numOfRows: 1000, totalCount: 1, rows: [row(SAMSUNG)] });

function fakeClock() {
  const clock = { t: 0, sleeps: [] };
  clock.monotonicNow = () => clock.t;
  clock.sleep = async (ms) => {
    clock.sleeps.push(ms);
    clock.t += ms;
  };
  return clock;
}

function makeClient({ fetch, serviceKey = KEY, ...rest } = {}) {
  const clock = fakeClock();
  const calls = [];
  const client = new DataGoKrClient({
    serviceKey,
    fetch: async (url, init) => {
      calls.push({ url: new URL(url), init });
      return fetch ? fetch(url, init) : new Response(okBytes(), { status: 200 });
    },
    monotonicNow: clock.monotonicNow,
    sleep: clock.sleep,
    now: () => new Date("2026-12-15T07:26:56.000Z"),
    ...rest,
  });
  return { client, calls, clock };
}

function assertNoKey(value) {
  const text = typeof value === "string" ? value : `${JSON.stringify(value)} ${inspect(value, { depth: 8 })}`;
  for (const fragment of [KEY, ENCODED_KEY, "abc+def", "abc%2Bdef", "GHI_jk"]) {
    assert.ok(!text.includes(fragment), `key fragment leaked: ${fragment}`);
  }
}

async function captureError(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected rejection");
}

test("decodes an Encoding key once and sends identical query to a Decoding key", async () => {
  const decoded = makeClient({ serviceKey: KEY });
  const encoded = makeClient({ serviceKey: ENCODED_KEY });
  await decoded.client.getStockPricePage(request);
  await encoded.client.getStockPricePage(request);

  const [a] = decoded.calls;
  const [b] = encoded.calls;
  assert.equal(a.url.href, b.url.href);
  assert.equal(`${a.url.origin}${a.url.pathname}`, FSC_STOCK_PRICE_ENDPOINT);
  assert.equal(a.url.searchParams.get("serviceKey"), KEY);
  assert.equal(a.url.searchParams.get("resultType"), "json");
  assert.equal(a.url.searchParams.get("basDt"), "20261214");
  assert.equal(a.url.searchParams.get("mrktCls"), "KOSPI");
  assert.equal(a.url.searchParams.get("pageNo"), "1");
  assert.equal(a.url.searchParams.get("numOfRows"), "1000");
});

test("rejects key with illegal characters -> CONFIG_ERROR MARKET_CAP_SERVICE_KEY_INVALID, message has no key", () => {
  for (const serviceKey of ["abc def", "abc%ZZ", "", undefined, "키값"]) {
    assert.throws(() => new DataGoKrClient({ serviceKey, fetch: async () => {} }), (error) => {
      assert.ok(error instanceof BrokerError);
      assert.equal(error.code, "CONFIG_ERROR");
      assert.equal(error.details.reason, "MARKET_CAP_SERVICE_KEY_INVALID");
      if (serviceKey) assert.ok(!error.message.includes(serviceKey));
      return true;
    });
  }
});

test("serviceKeyFromEnv reads DATA_GO_KR_SERVICE_KEY and errors with only the variable name", () => {
  assert.equal(DATA_GO_KR_SERVICE_KEY_ENV, "DATA_GO_KR_SERVICE_KEY");
  assert.equal(serviceKeyFromEnv({ DATA_GO_KR_SERVICE_KEY: KEY }), KEY);
  assert.equal(serviceKeyFromEnv({ OTHER: KEY }, "OTHER"), KEY);
  assert.throws(() => serviceKeyFromEnv({}), (error) => {
    assert.equal(error.code, "CONFIG_ERROR");
    assert.equal(error.details.reason, "MARKET_CAP_SERVICE_KEY_INVALID");
    assert.match(error.message, /DATA_GO_KR_SERVICE_KEY/);
    return true;
  });
});

test("never exposes the key via JSON.stringify, util.inspect, or thrown errors", async () => {
  const { client } = makeClient();
  assertNoKey(client);
  assert.equal(JSON.parse(JSON.stringify(client)).serviceKey, "[REDACTED]");

  const http = makeClient({ fetch: async () => new Response("server error", { status: 500 }) });
  const httpError = await captureError(http.client.getStockPricePage(request));
  assertNoKey(httpError);
  assertNoKey(httpError.message);

  const network = makeClient({
    fetch: async (url) => {
      throw new TypeError(`fetch failed for ${url}`);
    },
  });
  const networkError = await captureError(network.client.getStockPricePage(request));
  assert.equal(networkError.code, "NETWORK_ERROR");
  assert.equal(networkError.cause, undefined);
  assertNoKey(networkError);
  assertNoKey(networkError.message);
});

test("passes redirect: 'error' and an AbortSignal to fetch", async () => {
  const { client, calls } = makeClient();
  await client.getStockPricePage(request);
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.method, "GET");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("waits minIntervalMs between request starts", async () => {
  const { client, clock } = makeClient();
  await client.getStockPricePage(request);
  assert.deepEqual(clock.sleeps, []);
  clock.t += 300;
  await client.getStockPricePage({ ...request, pageNo: 2 });
  assert.deepEqual(clock.sleeps, [800]);
  clock.t += 5000;
  await client.getStockPricePage({ ...request, pageNo: 3 });
  assert.deepEqual(clock.sleeps, [800]);
});

test("returns raw bytes untouched including a UTF-8 BOM, with receivedAt", async () => {
  const body = new Uint8Array([0xef, 0xbb, 0xbf, ...okBytes()]);
  const { client } = makeClient({ fetch: async () => new Response(body, { status: 200 }) });
  const page = await client.getStockPricePage(request);
  assert.ok(page.bytes instanceof Uint8Array);
  assert.deepEqual([...page.bytes], [...body]);
  assert.equal(page.receivedAt, "2026-12-15T07:26:56.000Z");
});

test("aborts when body exceeds maxResponseBytes -> MARKET_CAP_RESPONSE_TOO_LARGE", async () => {
  const { client } = makeClient({
    maxResponseBytes: 16,
    fetch: async () => new Response(new Uint8Array(17), { status: 200 }),
  });
  const error = await captureError(client.getStockPricePage(request));
  assert.equal(error.code, "API_ERROR");
  assert.equal(error.details.reason, "MARKET_CAP_RESPONSE_TOO_LARGE");
});

test("HTTP 503 -> HTTP_ERROR reason MARKET_CAP_HTTP_503 retryable true", async () => {
  const { client } = makeClient({ fetch: async () => new Response("busy", { status: 503 }) });
  const error = await captureError(client.getStockPricePage(request));
  assert.equal(error.code, "HTTP_ERROR");
  assert.equal(error.status, 503);
  assert.equal(error.retryable, true);
  assert.equal(error.details.reason, "MARKET_CAP_HTTP_503");
});

function portalXml(authMsg, reasonCode) {
  return bytesOf(
    "<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg>"
      + `<returnAuthMsg>${authMsg}</returnAuthMsg><returnReasonCode>${reasonCode}</returnReasonCode>`
      + `</cmmMsgHeader><echo>${ENCODED_KEY}</echo></OpenAPI_ServiceResponse>`,
  );
}

test("HTTP 200 XML SERVICE_KEY_IS_NOT_REGISTERED_ERROR -> AUTH_ERROR, details.returnReasonCode kept, body not kept", async () => {
  const { client } = makeClient({
    fetch: async () => new Response(portalXml("SERVICE_KEY_IS_NOT_REGISTERED_ERROR", "30"), { status: 200 }),
  });
  const error = await captureError(client.getStockPricePage(request));
  assert.equal(error.code, "AUTH_ERROR");
  assert.equal(error.details.reason, "MARKET_CAP_SOURCE_REJECTED");
  assert.equal(error.details.returnAuthMsg, "SERVICE_KEY_IS_NOT_REGISTERED_ERROR");
  assert.equal(error.details.returnReasonCode, "30");
  assertNoKey(error);
});

test("HTTP 200 XML LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR -> API_ERROR (not auth)", async () => {
  const { client } = makeClient({
    fetch: async () => new Response(portalXml("LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR", "22"), { status: 200 }),
  });
  const error = await captureError(client.getStockPricePage(request));
  assert.equal(error.code, "API_ERROR");
  assert.equal(error.details.returnReasonCode, "22");
});

test("timeout -> TIMEOUT", async () => {
  const { client } = makeClient({
    timeoutMs: 5,
    fetch: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    }),
  });
  const error = await captureError(client.getStockPricePage(request));
  assert.equal(error.code, "TIMEOUT");
  assert.equal(error.retryable, true);
});

test("invalid request scope or page number -> VALIDATION_ERROR without fetching", async () => {
  const { client, calls } = makeClient();
  for (const bad of [{ ...request, market: "KONEX" }, { ...request, pageNo: 0 }, { ...request, numOfRows: 0 }]) {
    const error = await captureError(client.getStockPricePage(bad));
    assert.equal(error.code, "VALIDATION_ERROR");
  }
  assert.equal(calls.length, 0);
});

test("HTTP 401 and 403 -> AUTH_ERROR keeping MARKET_CAP_HTTP_<status>", async () => {
  for (const status of [401, 403]) {
    const { client } = makeClient({ fetch: async () => new Response("denied", { status }) });
    const error = await captureError(client.getStockPricePage(request));
    assert.equal(error.code, "AUTH_ERROR");
    assert.equal(error.status, status);
    assert.equal(error.details.reason, `MARKET_CAP_HTTP_${status}`);
  }
});
