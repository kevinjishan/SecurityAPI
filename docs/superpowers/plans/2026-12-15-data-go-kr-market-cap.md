# 공공데이터포털 일별 시가총액 공급원 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 금융위원회 주식시세정보 `getStockPriceInfo_V2`를 증권사와 분리된 읽기 공급원 `security-api-reference/public-data`로 추가한다.

**Architecture:** `src/public-data/`에 순수 검증·정규화 모듈(`fscStockPrice.mjs`), 바이트 수신 클라이언트(`DataGoKrClient.mjs`), 시장·기준일 단위 조립 서비스(`DailyMarketCapService.mjs`)를 둔다. 증권사 계층(`BROKERS`, capability, manifest)은 변경하지 않는다. 오류는 기존 `BrokerError`를 쓴다.

**Tech Stack:** Node ≥20 ESM(`.mjs`), `node:test` + `node:assert/strict`, `node:crypto`. 새 의존성 없음.

**Spec:** `docs/superpowers/specs/2026-12-15-data-go-kr-market-cap-design.md`

## Global Constraints

- 엔드포인트: `https://apis.data.go.kr/1160100/GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2`
- 쿼리: `serviceKey, resultType=json, basDt=YYYYMMDD, mrktCls=KOSPI|KOSDAQ, pageNo, numOfRows=1000`
- 출처 ID 문자열: `FSC_KRX_STOCK_PRICE_V2`, 오퍼레이션 `getStockPriceInfo_V2`
- 환경 변수 이름: `DATA_GO_KR_SERVICE_KEY`. 라이브러리는 `.env` 파일을 읽지 않는다.
- 키 형식 검사(복원 후): `/^[A-Za-z0-9+/=_-]+$/`
- 기본값: `minIntervalMs = 1100`, `timeoutMs = 20000`, `maxResponseBytes = 8_388_608`, `maxRequests` 기본 6, 상한 12
- 금액·수량은 BigInt로 검증하고 **원 단위 정수 문자열**로 반환한다. `Number` 변환 금지.
- 인증키는 오류 `message`·`details`·반환값·`JSON.stringify(client)`·`util.inspect(client)` 어디에도 나오지 않는다.
- 실패 이유 코드는 strategy-lab과 같은 이름을 `error.details.reason`에 둔다: `MARKET_CAP_SCOPE_INVALID`, `MARKET_CAP_SERVICE_KEY_INVALID`, `MARKET_CAP_SOURCE_JSON_INVALID`, `MARKET_CAP_SOURCE_REJECTED`, `MARKET_CAP_PAGE_INVALID`, `MARKET_CAP_PAGE_IDENTITY_MISMATCH`, `MARKET_CAP_PAGES_INCOMPLETE`, `MARKET_CAP_SCOPE_MISMATCH`, `MARKET_CAP_SECURITY_INVALID`, `MARKET_CAP_INTEGER_INVALID`, `MARKET_CAP_VALUE_MISMATCH`, `MARKET_CAP_SYMBOL_DUPLICATE`, `MARKET_CAP_REQUEST_BUDGET`, `MARKET_CAP_RESPONSE_TOO_LARGE`, `MARKET_CAP_HTTP_<status>`
- 한국어 커밋 메시지, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`

## Review Focus

1. 포털이 HTTP 200으로 XML 오류(`<returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg>`)를 돌려줄 때 → `ok:false`, `BrokerError` code `AUTH_ERROR`, 본문·키 미포함. (Task 2 테스트)
2. Encoding 키(`%2B`, `%3D` 포함)와 Decoding 키가 같은 요청 쿼리를 만든다. (Task 2 테스트)
3. 해당 기준일 자료가 없음(`totalCount: 0`, `items: ""`) — 휴장일·미갱신 → `ok:false`, reason `MARKET_CAP_PAGE_INVALID`(strategy-lab과 동일), 성공처럼 빈 배열을 돌려주지 않는다. (Task 1 테스트)
4. 중간 페이지 요청이 실패하면 앞 페이지를 포함한 부분 결과 없이 `ok:false`, `requests`는 실제 보낸 수. (Task 3 테스트)
5. 포털이 `items.item`을 행 1개일 때 배열이 아닌 객체로 주는 경우 → 거부(`MARKET_CAP_PAGE_INVALID`). strategy-lab과 같은 동작을 유지한다. (Task 1 테스트)

---

### Task 1: 순수 검증·정규화 모듈 `fscStockPrice.mjs`

strategy-lab `collector/daily-market-cap.mjs`(커밋 `3ebc0ab`)의 `validDate`, `integer`, `pageInteger`, `inspectDailyMarketCapPage`, `normalizeRow`, `normalizeDailyMarketCap` 규칙을 바꾸지 않고 옮긴다. 다른 점은 (a) `throw Error(code)` 대신 `BrokerError`(`details.reason = code`, `details.source = "FSC_KRX_STOCK_PRICE_V2"`)를 던지고, (b) 입력이 `Uint8Array`이며, (c) 반환 객체가 스펙 4.5의 `data` 형태라는 것이다.

**Files:**
- Create: `src/public-data/fscStockPrice.mjs`
- Test: `test/public-data/fscStockPrice.test.mjs`
- Create: `test/public-data/fixtures.mjs` (테스트 공용 픽스처 생성기)

**Interfaces:**
- Produces:
  - `FSC_STOCK_PRICE_SOURCE = Object.freeze({ id: "FSC_KRX_STOCK_PRICE_V2", operation: "getStockPriceInfo_V2" })`
  - `FSC_STOCK_PRICE_ENDPOINT` (Global Constraints의 URL)
  - `MARKETS = Object.freeze(["KOSPI", "KOSDAQ"])`
  - `marketCapError(reason: string, { code = "API_ERROR", status, cause } = {}) -> BrokerError` — `message`는 reason 그대로.
  - `assertMarketCapScope(tradeDate: string, market: string) -> void` (실패 시 `MARKET_CAP_SCOPE_INVALID`, code `VALIDATION_ERROR`)
  - `inspectStockPricePage(bytes: Uint8Array) -> { number, size, total, rows: object[], sha256: string }` — UTF-8 디코딩 후 JSON 파싱, `sha256`은 **bytes**의 hex.
  - `normalizeDailyMarketCapPages({ tradeDate, market, pages: Uint8Array[] }) -> { tradeDate, market, currency: "KRW", unit: "KRW", totalRows: number, rows: Array<{symbol, isin, close_krw, listed_shares, market_cap_krw}> }`
- fixtures.mjs Produces: `pageBytes({ tradeDate, market, pageNo, numOfRows, totalCount, rows }) -> Uint8Array`, `row({ srtnCd, isinCd, basDt, mrktCtg, clpr, lstgStCnt, mrktTotAmt? }) -> object` (`mrktTotAmt` 기본값 = `clpr*lstgStCnt` BigInt 문자열).

- [ ] **Step 1: 실패하는 테스트 작성** — `test/public-data/fscStockPrice.test.mjs`

```js
test("normalizes two complete pages sorted by symbol with won-unit strings", () => {
  // total 3, size 2: page1 [000660, 005930], page2 [000020]
  const data = normalizeDailyMarketCapPages({ tradeDate: "20261214", market: "KOSPI", pages: [p1, p2] });
  assert.deepEqual(data.rows.map((r) => r.symbol), ["000020", "000660", "005930"]);
  assert.equal(data.totalRows, 3);
  assert.equal(data.unit, "KRW");
  // 005930 픽스처: clpr "107000", lstgStCnt "5919637922" → mrktTotAmt "633401257654000"
  assert.equal(data.rows[2].market_cap_krw, "633401257654000");
  assert.equal(typeof data.rows[2].listed_shares, "string");
});
test("page sha256 is over raw bytes", () => { /* assert.equal(inspectStockPricePage(b).sha256, createHash("sha256").update(b).digest("hex")) */ });
test("accepts pages given out of order");
test("rejects missing page -> MARKET_CAP_PAGES_INCOMPLETE");
test("rejects zero totalCount (holiday / not yet published) -> MARKET_CAP_PAGE_INVALID");
test("rejects items.item given as a single object -> MARKET_CAP_PAGE_INVALID");
test("rejects resultCode other than '00' -> MARKET_CAP_SOURCE_REJECTED");
test("rejects non-JSON bytes -> MARKET_CAP_SOURCE_JSON_INVALID");
test("rejects row with other basDt or mrktCtg -> MARKET_CAP_SCOPE_MISMATCH");
test("rejects bad srtnCd or isinCd -> MARKET_CAP_SECURITY_INVALID");
test("rejects clpr * lstgStCnt != mrktTotAmt -> MARKET_CAP_VALUE_MISMATCH");
test("rejects negative or decimal numbers -> MARKET_CAP_INTEGER_INVALID");
test("rejects duplicate symbol or isin -> MARKET_CAP_SYMBOL_DUPLICATE");
test("rejects invalid date 20261332 and market KONEX -> MARKET_CAP_SCOPE_INVALID");
```

모든 거부 테스트는 `assert.throws(fn, (e) => e instanceof BrokerError && e.details.reason === "<CODE>")` 형태. Review Focus 3번 주의: `totalCount: 0`은 `pageInteger`가 0을 거부하므로 strategy-lab과 같게 `MARKET_CAP_PAGE_INVALID`가 맞다(스펙의 "부분·빈 결과 성공 금지"를 충족).

- [ ] **Step 2: 실패 확인** — Run: `node --test test/public-data/fscStockPrice.test.mjs` / Expected: FAIL, `Cannot find module .../src/public-data/fscStockPrice.mjs`

- [ ] **Step 3: 구현** — 위 Interfaces의 함수들을 `src/public-data/fscStockPrice.mjs`에. 디코딩은 `new TextDecoder("utf-8", { fatal: true })`(실패 시 `MARKET_CAP_SOURCE_JSON_INVALID`).

- [ ] **Step 4: 통과 확인** — Run: `node --test test/public-data/fscStockPrice.test.mjs` / Expected: 모두 PASS

- [ ] **Step 5: 커밋**

```bash
git add src/public-data/fscStockPrice.mjs test/public-data/
git commit -m "공공데이터 주식시세 페이지 검증·시총 정규화 추가"
```

---

### Task 2: 바이트 수신 클라이언트 `DataGoKrClient.mjs`

**Files:**
- Create: `src/public-data/DataGoKrClient.mjs`
- Test: `test/public-data/DataGoKrClient.test.mjs`

**Interfaces:**
- Consumes: `FSC_STOCK_PRICE_ENDPOINT`, `marketCapError`, `assertMarketCapScope` (Task 1)
- Produces:
  - `DATA_GO_KR_SERVICE_KEY_ENV = "DATA_GO_KR_SERVICE_KEY"`
  - `serviceKeyFromEnv(env = process.env, name = DATA_GO_KR_SERVICE_KEY_ENV) -> string` — 값이 없으면 `BrokerError` code `CONFIG_ERROR`, reason `MARKET_CAP_SERVICE_KEY_INVALID`, 메시지에 변수 이름만.
  - `class DataGoKrClient { constructor({ serviceKey, fetch = globalThis.fetch, now = () => new Date(), monotonicNow = () => performance.now(), sleep, minIntervalMs = 1100, timeoutMs = 20000, maxResponseBytes = 8_388_608 }) ; async getStockPricePage({ tradeDate, market, pageNo, numOfRows = 1000 }) -> { bytes: Uint8Array, receivedAt: string /* ISO */ } }` — 실패는 **던진다**(BrokerError). 조립·`ok:false` 변환은 Task 3.
  - `toJSON()` → `{ source: "data.go.kr", serviceKey: "[REDACTED]" }`, `[Symbol.for("nodejs.util.inspect.custom")]` 동일.

- [ ] **Step 1: 실패하는 테스트 작성**

```js
test("decodes an Encoding key once and sends identical query to a Decoding key", async () => {
  // encoded "abc%2Bdef%3D%3D" vs decoded "abc+def=="; 두 클라이언트의 fetch 호출 URL의 searchParams.get("serviceKey") === "abc+def=="
  // 그리고 나머지 쿼리: resultType=json, basDt=20261214, mrktCls=KOSPI, pageNo=1, numOfRows=1000
});
test("rejects key with illegal characters -> CONFIG_ERROR MARKET_CAP_SERVICE_KEY_INVALID, message has no key");
test("serviceKeyFromEnv reads DATA_GO_KR_SERVICE_KEY and errors with only the variable name");
test("never exposes the key via JSON.stringify, util.inspect, or thrown errors", async () => {
  // fetch가 500을 돌려주고, 이어서 throw new Error(url) 하는 경우 모두 → 오류의 message, JSON.stringify(details), String(cause) 어디에도 키 부분 문자열 없음
});
test("passes redirect: 'error' and an AbortSignal to fetch");
test("waits minIntervalMs between request starts", async () => {
  // 가짜 monotonicNow/sleep: 두 번째 호출 전 sleep(1100 - 경과) 호출 확인
});
test("returns raw bytes untouched including a UTF-8 BOM");
test("aborts when body exceeds maxResponseBytes -> MARKET_CAP_RESPONSE_TOO_LARGE");
test("HTTP 503 -> HTTP_ERROR reason MARKET_CAP_HTTP_503 retryable true");
test("HTTP 200 XML SERVICE_KEY_IS_NOT_REGISTERED_ERROR -> AUTH_ERROR, details.returnReasonCode kept, body not kept");
test("HTTP 200 XML LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR -> API_ERROR (not auth)");
test("timeout -> TIMEOUT");
```

본문 읽기는 `response.body`의 async iterator(가짜 응답은 `new Response(bytes)`로 만든다). XML 판정: 바이트를 디코딩한 앞부분이 `<`로 시작하면 `<returnAuthMsg>`·`<returnReasonCode>` 값만 정규식으로 뽑는다. 인증 계열(`SERVICE_KEY_IS_NOT_REGISTERED_ERROR`, `SERVICE_ACCESS_DENIED_ERROR`, `UNREGISTERED_IP_ERROR`, `DEADLINE_HAS_EXPIRED_ERROR`, reasonCode `30`·`20`·`31`·`32`)은 `AUTH_ERROR`, 그 밖은 `API_ERROR`.

- [ ] **Step 2: 실패 확인** — Run: `node --test test/public-data/DataGoKrClient.test.mjs` / Expected: FAIL, module not found

- [ ] **Step 3: 구현** — 위 시그니처. fetch 예외의 `cause`는 보존하지 않는다(키 포함 URL이 들어 있을 수 있음).

- [ ] **Step 4: 통과 확인** — Run: `node --test test/public-data/` / Expected: 모두 PASS

- [ ] **Step 5: 커밋** — `git commit -m "공공데이터포털 클라이언트 — 키 주입·간격·바이트 수신"`

---

### Task 3: 조립 서비스 `DailyMarketCapService.mjs`와 공개 진입점

**Files:**
- Create: `src/public-data/DailyMarketCapService.mjs`, `src/public-data/index.mjs`
- Modify: `package.json` (`exports`에 `"./public-data": "./src/public-data/index.mjs"`, `description`·`keywords`에 공공데이터 추가)
- Modify: `src/index.mjs` (public-data 재수출)
- Test: `test/public-data/DailyMarketCapService.test.mjs`

**Interfaces:**
- Consumes: Task 1 전부, `DataGoKrClient#getStockPricePage` (Task 2)
- Produces:
  - `class DailyMarketCapService { constructor({ client }) ; async getDailyMarketCap({ basDt, market, maxRequests = 6, pageSource }) -> Result }`
  - `pageSource?: async (pageNo: number) => ({ bytes: Uint8Array, receivedAt: string } | null)` — null이면 클라이언트로 요청.
  - `Result` 성공: `{ ok: true, source: FSC_STOCK_PRICE_SOURCE, data, pages: [{ page, sha256, receivedAt, bytes }], receivedAt /* pages 중 최대 */, requests }`; 실패: `{ ok: false, source, data: null, pages: [], requests, error: BrokerError }`. 서비스는 **던지지 않는다**.
  - `index.mjs` 재수출: `DataGoKrClient`, `DailyMarketCapService`, `serviceKeyFromEnv`, `DATA_GO_KR_SERVICE_KEY_ENV`, `FSC_STOCK_PRICE_SOURCE`, `FSC_STOCK_PRICE_ENDPOINT`, `inspectStockPricePage`, `normalizeDailyMarketCapPages`.

- [ ] **Step 1: 실패하는 테스트 작성**

```js
test("exports through security-api-reference/public-data and the root entry");
test("fetches page 1, derives page count from totalCount/numOfRows, fetches the rest in order", async () => {
  // total 2500 → pageNo 1,2,3 순서로 호출; result.requests === 3; result.pages.map(p=>p.page) [1,2,3]
});
test("pages[].bytes and sha256 equal what the client returned");
test("receivedAt is the latest page receivedAt");
test("pageSource pages are used and not counted in requests");
test("rejects response pageNo different from requested -> MARKET_CAP_PAGE_IDENTITY_MISMATCH");
test("stops before exceeding maxRequests -> MARKET_CAP_REQUEST_BUDGET, requests === maxRequests");
test("maxRequests outside 1..12 -> VALIDATION_ERROR MARKET_CAP_REQUEST_BUDGET without calling client");
test("a failing middle page returns ok:false, pages [] and data null", async () => {
  // page 2에서 client가 HTTP_ERROR → result.ok false, result.pages.length 0, result.requests 2
});
test("invalid scope returns ok:false without calling client");
```

- [ ] **Step 2: 실패 확인** — Run: `node --test test/public-data/DailyMarketCapService.test.mjs` / Expected: FAIL

- [ ] **Step 3: 구현** — 첫 페이지를 받은 뒤 `inspectStockPricePage`로 `total/size`를 읽어 페이지 수를 정하고, 각 페이지 `number`가 요청한 번호와 같은지 검사한 다음 `normalizeDailyMarketCapPages`로 넘긴다(strategy-lab `daily-market-cap-source.mjs`의 `collectDailyMarketCap` 한 시장분과 같은 흐름). 예산 검사는 요청 **직전**.

- [ ] **Step 4: 통과 확인** — Run: `npm test` / Expected: 기존 테스트 포함 전부 PASS

- [ ] **Step 5: 커밋** — `git commit -m "시가총액 조립 서비스와 public-data 진입점 추가"`

---

### Task 4: 문서·M1 회귀 절차·전체 검증

**Files:**
- Create: `docs/public-data-market-cap.md` — 사용 예(`serviceKeyFromEnv` → `DataGoKrClient` → `DailyMarketCapService`), 응답 계약, 단위 표(공공포털 `mrktTotAmt` 원 / LS `t1305.marketcap` 백만 원, 비교 시 원천 단위 별도 보존), T+1 13시 이후 갱신과 `receivedAt`만 제공한다는 주의, 키 취급 규칙.
- Create: `examples/public-data/market-cap-regression.mjs` — M1에서 strategy-lab 원문(`data/kr-daily-market-cap-source/<기준일>/<시장>/page-N.json`의 `body_base64`)을 `pageSource`로 넣어 네트워크 없이 서비스를 돌리고, `rows`를 strategy-lab 스냅샷(`data/kr-daily-market-cap/<기준일>/<시장>/<sha>.json`의 `rows`)과 비교해 행 수·불일치 수·시총 합계·페이지 sha 일치 여부만 출력. 인자: `--root <strategy-lab 경로> --date 20261214 --market KOSPI`. 키를 읽지 않는다.
- Modify: `README.md` 사용법 절에 public-data 한 단락과 위 문서 링크, `package.json` `files`에 `docs/public-data-market-cap.md`.
- Test: `test/public-data/regressionScript.test.mjs` — 임시 디렉터리에 Task 1 픽스처로 원문·스냅샷을 만들고 스크립트를 `node`로 실행해 `mismatches: 0` 출력과 종료 코드 0 확인, 한 행 값을 바꾸면 종료 코드 1.

- [ ] **Step 1: 회귀 스크립트 테스트 작성 → 실패 확인** (`node --test test/public-data/regressionScript.test.mjs`)
- [ ] **Step 2: 스크립트·문서 작성 → 통과 확인**
- [ ] **Step 3: 전체 검증** — Run: `npm run validate:all` / Expected: exit 0
- [ ] **Step 4: 커밋** — `git commit -m "공공데이터 시총 사용 문서와 M1 회귀 대조 스크립트"`

M1 실행(이 작업 밖, 대표 또는 M1 세션): `node examples/public-data/market-cap-regression.mjs --root /Volumes/CRUCIALP3PLUS/Dev/strategy-lab --date 20261214 --market KOSPI` → 934행 / KOSDAQ 1,837행, 불일치 0 기대.
