import { getWalletForPricing } from "../services/market-wallet.js";
import { EARLY_PREDICTION_STAGES } from "../constants.js";
import {
  getActiveCurrencyContext,
  getCurrencyContextById,
  resolveCurrencyContext,
} from "../services/currency.js";
import {
  MARKET_DATA_SOURCES,
  isMarketQuoteSource,
  normalizeListingPage,
  normalizePriceOverview,
  toLegacyPriceResult,
} from "../services/market-data.js";
import { persistMarketObservations } from "../services/market-observations.js";
import { loadMarketCache } from "../services/market-cache.js";
import { fetchCardHistory, isScanQuoteFresh, SCAN_QUOTE_TTL } from "../services/badge-prices.js";
import { fetchMarketListing } from "./market-listing.js";

export const PRICE_CARD_OUTCOMES = Object.freeze({
  PRICED: "priced",
  NO_PRICE: "no-price",
  ERROR: "error",
});

export const PRICE_CARD_ERROR_KINDS = Object.freeze({
  INVALID_INPUT: "invalid-input",
  CURRENCY: "currency",
  HTTP: "http",
  NETWORK: "network",
  PARSE: "parse",
  RESPONSE: "response",
  STOPPED: "stopped",
});

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSuccessfulResponse(value) {
  return value === true || value === 1 || value === "1";
}

function makePriceCardError(errorKind, options = {}) {
  const httpStatus = Number(options.httpStatus);
  return {
    outcome: PRICE_CARD_OUTCOMES.ERROR,
    errorKind,
    errorMessage: String(options.errorMessage || "价格请求失败"),
    httpStatus: Number.isSafeInteger(httpStatus) && httpStatus > 0 ? httpStatus : null,
    record: null,
    currencyId: options.currencyId ?? null,
    observedAt: null,
  };
}

function classifyRequestError(error, currencyId) {
  const httpStatus = Number(error?.status);
  const message = String(error?.error || error?.message || error || "价格请求失败");
  if (httpStatus === 0 || /\b(?:stopped|skipped)\b/i.test(message)) {
    return makePriceCardError(PRICE_CARD_ERROR_KINDS.STOPPED, {
      errorMessage: message,
      currencyId,
    });
  }
  if (Number.isSafeInteger(httpStatus) && httpStatus > 0) {
    return makePriceCardError(PRICE_CARD_ERROR_KINDS.HTTP, {
      errorMessage: message,
      httpStatus,
      currencyId,
    });
  }
  return makePriceCardError(PRICE_CARD_ERROR_KINDS.NETWORK, {
    errorMessage: message,
    currencyId,
  });
}

function hasNonEmptyPriceField(data) {
  return ["lowest_price", "median_price"].some(key => (
    hasOwn(data, key) && String(data[key] ?? "").trim() !== ""
  ));
}

export function isPriceCardPriced(result) {
  return result?.outcome === PRICE_CARD_OUTCOMES.PRICED;
}

export function isPriceCardNoPrice(result) {
  return result?.outcome === PRICE_CARD_OUTCOMES.NO_PRICE;
}

export function isPriceCardError(result) {
  return result?.outcome === PRICE_CARD_OUTCOMES.ERROR;
}

/**
 * Apply one structured market price result to a parsed card. Missing values are
 * deliberately stored as null so aggregate callers cannot accidentally add a
 * partial price to a complete-set total.
 */
export function applyPriceCardResult(card, result, fallbackCurrencyId = null) {
  const target = card && typeof card === "object" ? card : {};
  const normalized = isPriceCardPriced(result) || isPriceCardNoPrice(result) || isPriceCardError(result)
    ? result
    : makePriceCardError(PRICE_CARD_ERROR_KINDS.PARSE, {
      errorMessage: "未知查价结果",
      currencyId: fallbackCurrencyId,
    });

  target.lowestCents = null;
  target.medianCents = null;
  target.volume = null;
  target.priceOutcome = normalized.outcome;
  target.currencyId = normalized.currencyId ?? fallbackCurrencyId;
  target.observedAt = normalized.observedAt ?? null;
  delete target.priceErrorKind;
  delete target.priceErrorStatus;

  if (isPriceCardPriced(normalized)) {
    target.lowestCents = normalized.lowestSellCents;
    target.medianCents = normalized.medianCents;
    target.volume = normalized.volume;
    target.priceSource = normalized.priceSource;
  } else if (isPriceCardNoPrice(normalized)) {
    target.volume = normalized.record?.volume ?? null;
    target.priceSource = "none";
  } else {
    target.priceSource = "failed";
    target.priceErrorKind = normalized.errorKind;
    target.priceErrorStatus = normalized.httpStatus;
  }

  return normalized;
}

function getPriceCurrencyContext(options = {}) {
  if (options.currencyContext) return resolveCurrencyContext(options.currencyContext);
  if (options.currencyId != null) return getCurrencyContextById(options.currencyId);
  return getActiveCurrencyContext();
}

function makePriceCardResult(record, currencyContext, options, observedAt, legacy = toLegacyPriceResult(record)) {
  if (!record || !legacy) {
    return makePriceCardError(PRICE_CARD_ERROR_KINDS.PARSE, {
      errorMessage: "无法识别返回的价格",
      currencyId: currencyContext.currencyId,
    });
  }
  if (options.persistMarketCache !== false) {
    const persistence = persistMarketObservations(record);
    if (typeof options.onPersist === "function") options.onPersist(persistence);
  }
  if (legacy.noPriceData) {
    return {
      outcome: PRICE_CARD_OUTCOMES.NO_PRICE,
      noPriceData: true,
      volume: legacy.volume || 0,
      record,
      currencyId: currencyContext.currencyId,
      observedAt,
    };
  }
  return {
    outcome: PRICE_CARD_OUTCOMES.PRICED,
    ...legacy,
    record,
    currencyId: currencyContext.currencyId,
    observedAt,
  };
}

// Build one index per scan. Reused quotes keep their observation time and never enter history again.
export function createScanPricer(observations) {
  let prices;
  let historyAvailable = true;
  return async (name, queue, reuse = true, quote) => {
    const currency = getActiveCurrencyContext();
    if ((reuse || quote) && currency?.verified) {
      if (reuse && !prices) {
        prices = new Map();
        const cache = loadMarketCache();
        const cutoff = Date.now() - SCAN_QUOTE_TTL;
        for (const record of cache.ok ? cache.envelope.records : []) {
          if (record.appid !== "753" || record.currencyId !== currency.currencyId
            || record.currencyCode !== currency.code || record.observedAt <= cutoff
            || !isMarketQuoteSource(record.source)) continue;
          const key = record.marketHashName;
          if ((prices.get(key)?.observedAt ?? 0) <= record.observedAt) prices.set(key, record);
        }
      }
      const ask = quote?.currencyId === currency.currencyId && isScanQuoteFresh(quote.time) && quote.cards.get(name);
      const record = reuse && prices.get(name);
      if (record && record.currencyId === currency.currencyId && record.currencyCode === currency.code
        && record.lowestSellMinor > 0 && record.volume != null && (record.volume === 0 || record.medianMinor > 0)
        && (!ask || record.lowestSellMinor === ask) && isScanQuoteFresh(record.observedAt)) {
        return makePriceCardResult(record, currency, { persistMarketCache: false }, record.observedAt);
      }
      if (historyAvailable && ask > 0) {
        try {
          const history = await fetchCardHistory(name, queue);
          if (history && history.historyCurrency !== currency.currencyId) historyAvailable = false;
          if (history?.historyCurrency === currency.currencyId && isScanQuoteFresh(quote.time)) {
            const combined = normalizeListingPage({ ...history, currency: quote.currencyId, lowestSellCents: ask }, {
              appid: "753", marketHashName: name, currencyId: currency.currencyId, currencyCode: currency.code,
              decimalDigits: currency.decimalDigits, observedAt: quote.time,
            });
            if (combined?.lowestSellMinor && (combined.volume === 0 || combined.medianMinor > 0)) {
              combined.source = MARKET_DATA_SOURCES.SEARCH_HISTORY;
              observations.push(combined);
              return makePriceCardResult(combined, currency, { persistMarketCache: false }, quote.time);
            }
          }
        } catch (error) {
          const failure = classifyRequestError(error, currency.currencyId);
          if (failure.errorKind === PRICE_CARD_ERROR_KINDS.STOPPED) return failure;
          historyAvailable = false;
          if (failure.httpStatus === 429) return failure;
        }
      }
    }
    const price = await priceBadgeCard(name, queue);
    if (price.record) observations.push(price.record);
    return price;
  };
}

export async function priceBadgeCard(marketHashName, queue) {
  const result = await priceCard(marketHashName, queue, {
    includeHistory: true,
    persistMarketCache: false,
  });
  if (isPriceCardPriced(result)) result.volume = result.record.volume;
  return result;
}

export async function priceCard(marketHashName, queue, options = {}) {
  const normalizedMarketHashName = String(marketHashName || "").trim();
  if (!normalizedMarketHashName || typeof queue?.fetch !== "function") {
    return makePriceCardError(PRICE_CARD_ERROR_KINDS.INVALID_INPUT, {
      errorMessage: !normalizedMarketHashName ? "缺少市场物品名" : "价格请求队列不可用",
    });
  }

  let currencyContext = null;
  try {
    currencyContext = getPriceCurrencyContext(options);
    if (!currencyContext?.currencyId && !options.currencyContext && options.currencyId == null) {
      try {
        currencyContext = await getWalletForPricing(queue);
      } catch (error) {
        return makePriceCardError(PRICE_CARD_ERROR_KINDS.CURRENCY, { errorMessage: error.message });
      }
    }
    if (!currencyContext?.verified) {
      return makePriceCardError(PRICE_CARD_ERROR_KINDS.CURRENCY, {
        errorMessage: "无法确认市场币种",
      });
    }
    const appid = String(options.appid || 753);
    try {
      const { snapshot, depth } = await fetchMarketListing(queue, normalizedMarketHashName, {
        appid: options.appid, includeDepth: options.includeBuyDepth,
        includeHistory: Boolean(options.includeHistory || options.requireMedian || options.requireVolume),
      });
      const observedAt = Date.now();
      if (snapshot && typeof options.onMetadata === "function") {
        options.onMetadata({
          displayName: snapshot.displayName || "",
          imageUrl: snapshot.imageUrl || "",
          sellOrderCount: snapshot.sellOrderCount,
          observedAt,
        });
      }
      const record = snapshot && (snapshot.currency || snapshot.historyCurrency)
        ? normalizeListingPage(snapshot, {
          appid,
          marketHashName: normalizedMarketHashName,
          currencyId: currencyContext.currencyId,
          currencyCode: currencyContext.code,
          decimalDigits: currencyContext.decimalDigits,
          observedAt,
        })
        : null;
      const currencyMatches = record?.currencyId === currencyContext.currencyId
        && record?.currencyCode === currencyContext.code;
      const hasRequiredFields = (record?.lowestSellMinor || record?.medianMinor
        || (!options.includeHistory && snapshot?.sellOrderCount === 0)
        || depth?.currencyId === currencyContext.currencyId)
        && (!options.requireMedian || record?.medianMinor != null)
        && (!options.requireVolume || record?.volume != null);
      if (record && currencyMatches && hasRequiredFields) {
        const result = makePriceCardResult(record, currencyContext, options, observedAt);
        if (depth?.currencyId === currencyContext.currencyId) result.buyDepth = depth;
        return result;
      }
    } catch (error) {
      const classified = classifyRequestError(error, currencyContext.currencyId);
      if (classified.httpStatus === 429 || classified.errorKind === PRICE_CARD_ERROR_KINDS.STOPPED) return classified;
    }
    const params = new URLSearchParams({
      appid,
      currency: String(currencyContext.currencyId),
      market_hash_name: normalizedMarketHashName,
    });
    const url = `https://steamcommunity.com/market/priceoverview/?${params.toString()}`;
    const res = await queue.fetch(url, {
      ...(options.fetchOptions || {}),
      requestPolicy: options.requestPolicy || "priceoverview",
    });
    const responseStatus = Number(res?.status);
    if (
      Number.isSafeInteger(responseStatus)
      && responseStatus > 0
      && (responseStatus < 200 || responseStatus >= 300)
    ) {
      return makePriceCardError(PRICE_CARD_ERROR_KINDS.HTTP, {
        errorMessage: `价格接口返回 HTTP ${responseStatus}`,
        httpStatus: responseStatus,
        currencyId: currencyContext.currencyId,
      });
    }
    if (!isObject(res?.data)) {
      return makePriceCardError(PRICE_CARD_ERROR_KINDS.PARSE, {
        errorMessage: "价格接口未返回有效 JSON",
        currencyId: currencyContext.currencyId,
      });
    }
    if (!hasOwn(res.data, "success")) {
      return makePriceCardError(PRICE_CARD_ERROR_KINDS.PARSE, {
        errorMessage: "价格响应缺少 success 字段",
        currencyId: currencyContext.currencyId,
      });
    }
    if (!isSuccessfulResponse(res.data.success)) {
      return makePriceCardError(PRICE_CARD_ERROR_KINDS.RESPONSE, {
        errorMessage: "Steam 返回查价失败",
        currencyId: currencyContext.currencyId,
      });
    }

    const observedAt = Date.now();
    const record = normalizePriceOverview(res?.data, {
      appid,
      marketHashName: normalizedMarketHashName,
      currencyId: currencyContext.currencyId,
      currencyCode: currencyContext.code,
      decimalDigits: currencyContext.decimalDigits,
      observedAt,
    });
    const legacy = toLegacyPriceResult(record);
    if (!record || !legacy) {
      return makePriceCardError(PRICE_CARD_ERROR_KINDS.PARSE, {
        errorMessage: "无法识别返回的价格",
        currencyId: currencyContext.currencyId,
      });
    }
    if (legacy.noPriceData && hasNonEmptyPriceField(res.data)) {
      return makePriceCardError(PRICE_CARD_ERROR_KINDS.PARSE, {
        errorMessage: "价格字段无法解析",
        currencyId: currencyContext.currencyId,
      });
    }
    return makePriceCardResult(record, currencyContext, options, observedAt, legacy);
  } catch (e) {
    return classifyRequestError(e, currencyContext?.currencyId ?? null);
  }
}

export function predictFullSetLowerBound(cardPrices, totalCards, knownTotalCents) {
  const sampleCount = cardPrices.length;
  const stage = EARLY_PREDICTION_STAGES[sampleCount];
  if (!stage || totalCards <= sampleCount) return null;

  const prices = cardPrices.map(card => card.lowestCents);
  if (cardPrices.some(card => card.volume <= 0) || prices.some(price => !Number.isFinite(price) || price <= 0)) {
    return null;
  }

  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  if (maxPrice / minPrice >= 2) return null;

  const representativePrice = minPrice + stage.highWeight * (maxPrice - minPrice);
  const remainingAverage = representativePrice * stage.factor;
  return {
    sampleCount,
    minPrice,
    maxPrice,
    predictedCents: Math.ceil(
      knownTotalCents + (totalCards - sampleCount) * remainingAverage
    ),
  };
}
