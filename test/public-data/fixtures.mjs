const encoder = new TextEncoder();

export function row({
  srtnCd,
  isinCd = `KR7${srtnCd}00${srtnCd.at(-1)}`,
  basDt = "20261214",
  mrktCtg = "KOSPI",
  clpr,
  lstgStCnt,
  mrktTotAmt = (BigInt(clpr) * BigInt(lstgStCnt)).toString(),
  ...rest
}) {
  return {
    basDt,
    srtnCd,
    isinCd,
    itmsNm: `종목${srtnCd}`,
    mrktCtg,
    clpr: String(clpr),
    lstgStCnt: String(lstgStCnt),
    mrktTotAmt: String(mrktTotAmt),
    ...rest,
  };
}

export function pageJson({ pageNo, numOfRows, totalCount, rows, resultCode = "00", items }) {
  return {
    response: {
      header: { resultCode, resultMsg: resultCode === "00" ? "NORMAL SERVICE." : "ERROR" },
      body: {
        numOfRows,
        pageNo,
        totalCount,
        items: items ?? { item: rows },
      },
    },
  };
}

export function pageBytes(options) {
  return encoder.encode(JSON.stringify(pageJson(options)));
}

export function bytesOf(text) {
  return encoder.encode(text);
}

export const SAMSUNG = { srtnCd: "005930", isinCd: "KR7005930003", clpr: "107000", lstgStCnt: "5919637922" };
export const HYNIX = { srtnCd: "000660", isinCd: "KR7000660001", clpr: "560000", lstgStCnt: "728002365" };
export const DONGWHA = { srtnCd: "000020", isinCd: "KR7000020008", clpr: "6500", lstgStCnt: "27931470" };

export function threeRowPages({ tradeDate = "20261214", market = "KOSPI" } = {}) {
  const r = (s) => row({ ...s, basDt: tradeDate, mrktCtg: market });
  return [
    pageBytes({ pageNo: 1, numOfRows: 2, totalCount: 3, rows: [r(HYNIX), r(SAMSUNG)] }),
    pageBytes({ pageNo: 2, numOfRows: 2, totalCount: 3, rows: [r(DONGWHA)] }),
  ];
}
