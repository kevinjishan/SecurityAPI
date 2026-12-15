# 공공데이터포털 일별 시가총액 공급원 설계 (Approach A)

- 날짜: 2026-12-15
- 상태: 설계 승인 대기
- 인계 원문: strategy-lab `collector/MARKET-CAP.md` 「SecurityAPI 인계 정보」 (커밋 `3ebc0ab`)
- 참고 구현: strategy-lab `collector/fetch-daily-market-cap.mjs`, `daily-market-cap.mjs`, `daily-market-cap-source.mjs`

## 1. 목적

한국 주식 백테스트에서 **각 기준일에 확인 가능했던 시가총액**으로 종목을 거르거나 순위를 매긴다.
금융위원회 주식시세정보(`GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2`)를 SecurityAPI의
**증권사와 분리된 읽기 공급원**으로 추가해, strategy-lab 수집기와 비서실 등 다른 내부 시스템이
같은 호출·인증·정규화 계약을 쓰게 한다.

역할 경계(인계 문서 기준):

| 쪽 | 맡는 일 |
|---|---|
| SecurityAPI (이번 작업) | 자격 주입, 직렬 페이지 조회, 호출 간격·예산, 시장·날짜·건수 검증, 원 단위 시총 정규화, 페이지 원문·지문·수신 시각 반환 |
| strategy-lab (후속, 별도 저장소) | SSD 봉인 저장, 잠금, 스냅샷 지문, 재실행 재사용, 결정 시각 이전 자료 차단(`historical_availability`) |
| 비서실 (후속) | strategy-lab 스냅샷 조회 연결 |

## 2. 목표 · 비목표 · 반목표

- **목표**: `basDt` + `mrktCls`(KOSPI·KOSDAQ) 하나에 대해 전체 페이지를 받아 검증된 정규화 행과 원문 페이지를 돌려준다.
  strategy-lab의 현재 정규화 결과(`normalizeDailyMarketCap`)와 **행 단위로 같은 값**을 낸다.
- **비목표**: 파일 저장·잠금·스냅샷 SHA 계산(strategy-lab 몫), 기간 일괄 수집, 수정주가 처리,
  LS `t1305.marketcap` 비교 구현(단위 보존 규칙만 문서화), 증권사 레지스트리(`BROKERS`·capability·manifest) 편입.
- **반목표(돌아가도 실패)**: 인증키가 오류 메시지·`details`·로그·반환값 URL에 섞이는 것.
  페이지 일부만 받은 결과를 성공으로 반환하는 것. 원문 바이트가 디코딩·재직렬화되어
  strategy-lab 페이지 지문과 달라지는 것. 시총을 `Number`로 다뤄 정밀도를 잃는 것.

## 3. 구현 방식 검토

| 방식 | 내용 | 판단 |
|---|---|---|
| **A. 분리된 공공데이터 공급원** | `src/public-data/`에 클라이언트 + 서비스. 증권사 계층 무변경 | **선택** (대표 승인 2026-12-15). 인증 모델(serviceKey 하나, 토큰·mock 환경·주문 없음)이 증권사와 달라 분리가 자연스럽다 |
| B. `fsc`를 5번째 증권사로 | `BROKERS`·capability·manifest에 편입 | 기각. 토큰·환경·주문 검사에 예외가 퍼진다 |
| C. 원문 호출 함수만 | 정규화는 strategy-lab에 잔류 | 기각. 「SecurityAPI가 정규화를 맡는다」는 인계 계약과 어긋나고 비서실이 로직을 중복한다 |

## 4. 설계

### 4.1 모듈 배치

```
src/public-data/
  DataGoKrClient.mjs          # 자격·요청·바이트 수신·간격·예산
  fscStockPrice.mjs           # 페이지 검사·행 정규화(순수 함수)
  DailyMarketCapService.mjs   # 시장·기준일 단위 전체 페이지 조회 조립
  index.mjs
```

`package.json` `exports`에 `"./public-data"` 추가, `src/index.mjs`에서 재수출. 증권사 파일은 건드리지 않는다.

### 4.2 자격 주입

- `new DataGoKrClient({ serviceKey, fetch?, now?, sleep?, minIntervalMs = 1100, timeoutMs = 20000, maxResponseBytes = 8 MiB })`.
- 보조 함수 `serviceKeyFromEnv(env = process.env, name = "DATA_GO_KR_SERVICE_KEY")`. 라이브러리는 `.env` 파일을 직접 읽지 않는다 — 호출 프로세스가 주입한다.
- 키는 생성 시 한 번 `decodeURIComponent`로 복원해 Encoding·Decoding 값을 모두 받고, `^[A-Za-z0-9+/=_-]+$`로 검사한다. 이후 `URLSearchParams`가 다시 인코딩한다(strategy-lab 현재 동작과 동일).
- 키는 비공개 필드(`#serviceKey`)에 두고, `toJSON`·`inspect`·오류 어디에도 나오지 않는다. 요청 URL은 반환하지 않는다.

### 4.3 요청과 수신

- `GET https://apis.data.go.kr/1160100/GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2`
  쿼리 `serviceKey, resultType=json, basDt, mrktCls, pageNo, numOfRows=1000`.
- **기존 `HttpClient`를 쓰지 않는다**: 응답을 문자열로 디코딩·JSON 파싱해 원문 바이트 지문이 보존되지 않기 때문. 주입 가능한 `fetch`를 직접 호출하고 `redirect: "error"`, `AbortSignal.timeout`, 바이트 상한으로 본문을 `Uint8Array`로 모은다.
- 요청 시작 간격 최소 `minIntervalMs`(기본 1.1초), 클라이언트 인스턴스 안에서 직렬.
- 오류는 `BrokerError`로 표현하되 `broker` 대신 `details.source = "FSC_KRX_STOCK_PRICE_V2"`를 둔다.
  HTTP 비정상 → `http`, 타임아웃 → `timeout`, 바이트 초과·JSON 아님 → `api`,
  `resultCode !== "00"` 또는 포털 XML 오류(`returnReasonCode` 등 인증 실패) → `auth`/`api` (코드값만 보존, 본문 미보존).

### 4.4 검증·정규화 (strategy-lab 로직 이식)

`fscStockPrice.mjs`의 순수 함수로 옮기며 규칙을 바꾸지 않는다.

- 페이지: `resultCode "00"`, `items.item` 배열, `pageNo·numOfRows·totalCount` 양의 정수, 응답 `pageNo`가 요청 번호와 일치.
- 전체: 페이지 수 = `ceil(total/size)`, 각 페이지 행 수 = `min(size, total - i*size)`, `total`·`size` 일관.
- 행: `basDt`·`mrktCtg`가 요청과 일치, `srtnCd` 6자리 영숫자, `isinCd` ISIN 형식,
  `clpr × lstgStCnt === mrktTotAmt` (BigInt), 종목코드·ISIN 중복 없음, 종목코드 오름차순 정렬.
- 정규화 행: `{ symbol, isin, close_krw, listed_shares, market_cap_krw }` — 값은 **원 단위 정수 문자열**
  (strategy-lab 스냅샷 `rows`와 동일한 필드·형식).
- 실패 시 부분 결과 없이 `ok: false` 와 원인 코드(`MARKET_CAP_PAGES_INCOMPLETE` 등 strategy-lab과 같은 이름을 `details.reason`에).

### 4.5 서비스 응답 계약

```js
const service = new DailyMarketCapService({ client });
const result = await service.getDailyMarketCap({ basDt: "20261214", market: "KOSPI", maxRequests: 6 });
// ok: true 일 때
{
  ok: true,
  source: { id: "FSC_KRX_STOCK_PRICE_V2", operation: "getStockPriceInfo_V2" },
  data: {
    tradeDate: "20261214", market: "KOSPI", currency: "KRW", unit: "KRW",
    totalRows: 934,
    rows: [{ symbol, isin, close_krw, listed_shares, market_cap_krw }, ...],
  },
  pages: [{ page: 1, sha256, receivedAt, bytes /* Uint8Array 원문 */ }, ...],
  receivedAt: "<마지막 페이지 수신 ISO 시각>",
  requests: 1,
}
// ok: false 일 때 { ok: false, source, data: null, pages: [], requests, error: BrokerError }
```

- `pages[].bytes`와 `sha256`은 strategy-lab이 그대로 봉인·대조할 수 있는 원문이다.
- 이미 받은 페이지 재사용(캐시)은 strategy-lab 몫이므로, 서비스는 선택적 `pageSource(pageNo)` 훅을 받아
  호출 전 원문을 공급받을 수 있게 한다(없으면 매번 요청). 이 훅으로 받은 페이지는 `requests`에 세지 않는다.
- `maxRequests` 기본 6(시장 1개 기준), 상한 12. 넘으면 `MARKET_CAP_REQUEST_BUDGET`.
- 기준일·시장이 수신 시각보다 언제 공개됐는지는 판단하지 않는다(`receivedAt`만 제공).

### 4.6 단위 규칙(문서화)

공공포털 `mrktTotAmt`는 **원**, LS `t1305.marketcap`은 **백만 원**이다. 이번 작업은 LS를 바꾸지 않으며,
README/사용 가이드에 두 원천의 단위 차이와 비교 시 원천 단위를 별도 보존해야 함을 적는다.

## 5. 검증

- 단위 테스트(`test/public-data/`): 가짜 `fetch`로 키 복원·검사, 키 비노출(오류 문자열·JSON 직렬화 검사),
  간격·예산, 바이트 상한, 페이지 누락·중복·범위 불일치·시총 불일치, 포털 XML 인증 오류, 원문 바이트 SHA 보존.
- 동등성 테스트: strategy-lab `normalizeDailyMarketCap`과 같은 입력에서 같은 `rows`를 내는지 고정 픽스처로 확인.
- 실제 회귀(M1에서, 이 저장소 밖): 2026-12-14 KOSPI 934행·KOSDAQ 1,837행 원문을 `pageSource`로 넣어
  저장된 스냅샷과 행·합계·페이지 지문이 같은지 대조. 이 M4에는 M1 SSD가 없어 이번 작업에서는 실행하지 않는다.
- `npm run validate:all` 통과. 실제 포털 호출은 이번 작업에 포함하지 않는다(키가 M1에만 있음).

## 6. 빌더 재량

파일 내부 함수 분리, 테스트 픽스처 구성, 오류 메시지 문구, README 위치는 빌더가 정한다.
