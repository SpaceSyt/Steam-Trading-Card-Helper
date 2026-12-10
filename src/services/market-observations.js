import { upsertManyStoredMarketCache } from "./market-cache.js";
import { upsertManyStoredMarketHistory } from "./market-history.js";

const HISTORY_FIELDS = [
  "lowestSellMinor",
  "medianMinor",
  "highestBuyMinor",
  "volume",
];

function hasHistoryData(record) {
  return HISTORY_FIELDS.some(field => record?.[field] !== null && record?.[field] !== undefined);
}

function saveBatch(label, save, records, options) {
  let result;
  try {
    result = save(records, options);
  } catch (error) {
    result = { ok: false, saved: false, diagnostics: [{ code: "save-failed", message: String(error) }] };
  }
  if (result.diagnostics?.some(item => item.code !== "gm-get-unavailable" && item.code !== "gm-set-unavailable")) {
    console.warn(`[STCH] ${label} update skipped:`, result.diagnostics);
  }
  return result;
}

function skippedHistoryResult() {
  return {
    ok: true,
    saved: false,
    skipped: true,
    diagnostics: [],
  };
}

/**
 * Persist canonical market observations to both the latest-value cache and the
 * bounded time-series store. Callers should pass a complete logical batch so
 * each store performs at most one read/write transaction.
 */
export function persistMarketObservations(observations, options = {}) {
  const records = (Array.isArray(observations) ? observations : [observations]).filter(Boolean);
  if (records.length === 0) {
    const skipped = skippedHistoryResult();
    return {
      ok: true,
      saved: false,
      cache: { ...skipped },
      history: skipped,
    };
  }

  const cache = saveBatch("Market cache", upsertManyStoredMarketCache, records, options.cacheOptions);

  const historyRecords = records.filter(hasHistoryData);
  const history = historyRecords.length > 0
    ? saveBatch("Market history", upsertManyStoredMarketHistory, historyRecords, options.historyOptions)
    : skippedHistoryResult();

  return {
    ok: Boolean(cache?.ok) && Boolean(history?.ok),
    saved: Boolean(cache?.saved) || Boolean(history?.saved),
    cache,
    history,
  };
}
