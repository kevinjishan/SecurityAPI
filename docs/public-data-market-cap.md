# 공공데이터포털 일별 시가총액 (`security-api-reference/public-data`)

금융위원회 주식시세정보 `GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2`를 **증권사와 분리된 읽기 공급원**으로 제공한다.
한 번에 한 시장(KOSPI·KOSDAQ)·한 기준일의 전체 페이지를 받아, 검증한 원 단위 시가총액 행과 페이지 원문을 돌려준다.
설계: [docs/superpowers/specs/2026-12-15-data-go-kr-market-cap-design.md](superpowers/specs/2026-12-15-data-go-kr-market-cap-design.md)

## 사용

```js
import { DailyMarketCapService, DataGoKrClient, serviceKeyFromEnv } from "security-api-reference/public-data";

const client = new DataGoKrClient({ serviceKey: serviceKeyFromEnv() }); // DATA_GO_KR_SERVICE_KEY
const service = new DailyMarketCapService({ client });
const result = await service.getDailyMarketCap({ basDt: "20261214", market: "KOSPI" });

if (result.ok) {
  result.data.rows;     // [{ symbol, isin, close_krw, listed_shares, market_cap_krw }] — 원 단위 정수 문자열, 종목코드순
  result.pages;         // [{ page, sha256, receivedAt, bytes }] — 포털 응답 원문 바이트와 그 SHA-256
  result.receivedAt;    // 페이지 중 가장 늦게 받은 시각 — UTC ISO(…Z)로 통일
} else {
  result.error.code;            // BrokerError 코드 (AUTH_ERROR, HTTP_ERROR, API_ERROR, …)
  result.error.details.reason;  // MARKET_CAP_* 이유 코드 (strategy-lab과 같은 이름)
}
```

- 서비스는 예외를 던지지 않고 `ok: false`를 돌려준다. 페이지 하나라도 실패하면 부분 결과 없이 실패한다.
- 이미 받아 둔 원문이 있으면 `pageSource: async (pageNo) => ({ bytes, receivedAt }) | null`로 넘긴다. `receivedAt`은 시간대 표기(`Z` 또는 `±HH:MM`)가 있는 ISO 8601이어야 하며, 없으면 `MARKET_CAP_RECEIVED_AT_INVALID`로 실패한다. 서로 다른 시간대 표기가 섞여도 시각으로 비교해 가장 늦은 시각을 고른다. 넘긴 페이지는 요청 수(`requests`)에 세지 않으며, 모든 페이지를 넘기면 `client` 없이도 동작한다.
- `maxRequests` 기본 6, 상한 12. 요청 시작 간격은 클라이언트 인스턴스당 최소 1.1초.

## 인증키

- 라이브러리는 `.env`를 읽지 않는다. 부르는 프로세스가 `serviceKeyFromEnv()` 또는 `serviceKey` 옵션으로 주입한다.
- 포털의 Encoding 값과 Decoding 값 모두 받는다(한 번 복원한 뒤 쿼리에 다시 인코딩).
- 키는 오류 메시지·`details`·반환값·`JSON.stringify`·`util.inspect` 어디에도 나오지 않는다. 키가 든 URL은 반환하지 않는다.

## 단위와 비교

| 원천 | 시가총액 필드 | 단위 |
|---|---|---|
| 공공데이터포털 주식시세정보 | `mrktTotAmt` → `market_cap_krw` | **원** |
| LS증권 `t1305` 기간별주가 | `marketcap` | **백만 원** |

두 원천을 비교할 때는 각 원천의 원래 단위 값을 따로 보존하고, 환산은 비교하는 쪽에서 명시적으로 한다.

## 백테스트 주의

포털은 기준일 자료를 **다음 영업일 오후 1시 이후** 갱신한다. 이 공급원은 실제로 받은 시각(`receivedAt`)만 제공하고,
공급자가 언제 처음 공개했는지는 판단하지 않는다. 다음 날 시가에 기준일 시총을 이미 알았다고 가정하면 미래 정보가 된다 —
결정 시각 이전 자료만 허용하는 차단은 소비자(strategy-lab) 몫이다.

## M1 회귀 대조

strategy-lab이 봉인한 원문으로 네트워크·인증키 없이 SecurityAPI 정규화를 다시 돌려 저장된 스냅샷과 대조한다.

```sh
node examples/public-data/market-cap-regression.mjs \
  --root /Volumes/CRUCIALP3PLUS/Dev/strategy-lab --date 20261214 --market KOSPI
```

행 수·불일치 수·시총 합계·페이지 지문 일치만 출력하며, 모두 일치하면 종료 코드 0. 2026-12-14 기준 기대값은 KOSPI 934행, KOSDAQ 1,837행, 불일치 0.
