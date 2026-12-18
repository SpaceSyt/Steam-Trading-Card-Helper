import {
  decodeObservationStore, getInputRecords, isObject, loadObservationStore, resolveGMSetValue, saveObservationStore,
} from "./market-storage.js";
import {
  MARKET_DATA_SCHEMA_VERSION,
  normalizeMarketRecord,
} from "./market-data.js";

export const MARKET_HISTORY_SCHEMA_VERSION = 1;
export const MARKET_HISTORY_STORAGE_KEY = "stch_market_history";
export const DEFAULT_MARKET_HISTORY_SAMPLE_INTERVAL_MS = 60 * 60 * 1000;
export const DEFAULT_MARKET_HISTORY_TTL_MS = 365 * 24 * 60 * 60 * 1000;
export const DEFAULT_MARKET_HISTORY_MAX_ENTRIES = 20000;
export const DEFAULT_MARKET_HISTORY_MAX_POINTS = 480;
export const DEFAULT_MARKET_HISTORY_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

function getSampleIntervalMs(options = {}) {
  const value = options.sampleIntervalMs === undefined
    ? DEFAULT_MARKET_HISTORY_SAMPLE_INTERVAL_MS
    : Number(options.sampleIntervalMs);
  return Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : DEFAULT_MARKET_HISTORY_SAMPLE_INTERVAL_MS;
}

function getNormalizedSampleKey(record, sampleIntervalMs) {
  if (!record || record.currencyId === null || record.observedAt === null) return null;
  return JSON.stringify([
    record.appid,
    record.marketHashName,
    record.currencyId,
    record.source,
    Math.floor(record.observedAt / sampleIntervalMs),
  ]);
}

function normalizeHistoryRecord(record) {
  if (
    isObject(record)
    && record.schemaVersion !== undefined
    && Number(record.schemaVersion) !== MARKET_DATA_SCHEMA_VERSION
  ) {
    return null;
  }
  const normalized = normalizeMarketRecord(record);
  if (!normalized || normalized.currencyId === null || normalized.observedAt === null) {
    return null;
  }
  if (
    normalized.lowestSellMinor === null
    && normalized.medianMinor === null
    && normalized.highestBuyMinor === null
    && normalized.volume === null
  ) {
    return null;
  }
  return normalized;
}

function normalizeHistoryRecords(records, options = {}) {
  const sampleIntervalMs = getSampleIntervalMs(options);
  const byKey = new Map();
  let invalidCount = 0;
  let duplicateCount = 0;
  let migratedSchemaCount = 0;
  let unsupportedSchemaCount = 0;

  records.forEach(record => {
    if (!isObject(record)) {
      invalidCount += 1;
      return;
    }
    if (record.schemaVersion === undefined || record.schemaVersion === null) {
      migratedSchemaCount += 1;
    } else if (Number(record.schemaVersion) !== MARKET_DATA_SCHEMA_VERSION) {
      unsupportedSchemaCount += 1;
      return;
    }

    const normalized = normalizeHistoryRecord(record);
    const key = getNormalizedSampleKey(normalized, sampleIntervalMs);
    if (!normalized || key === null) {
      invalidCount += 1;
      return;
    }

    const previous = byKey.get(key);
    if (previous) duplicateCount += 1;
    if (!previous || normalized.observedAt >= previous.observedAt) {
      byKey.set(key, normalized);
    }
  });

  return {
    records: [...byKey.values()],
    invalidCount,
    duplicateCount,
    migratedSchemaCount,
    unsupportedSchemaCount,
  };
}

export function createMarketHistoryEnvelope(records = [], options = {}) {
  return normalizeMarketHistory({
    schemaVersion: MARKET_HISTORY_SCHEMA_VERSION,
    records,
  }, options);
}

export function normalizeMarketHistory(value, options = {}) {
  return {
    schemaVersion: MARKET_HISTORY_SCHEMA_VERSION,
    records: normalizeHistoryRecords(getInputRecords(value), options).records,
  };
}

/** Decode persisted history without rewriting damaged or legacy storage. */
export function decodeMarketHistory(raw, options = {}) {
  return decodeObservationStore(raw, "history", MARKET_HISTORY_SCHEMA_VERSION, records => normalizeHistoryRecords(records, options));
}

function historyTimeBounds({ now = Date.now(), ttlMs = DEFAULT_MARKET_HISTORY_TTL_MS,
  futureToleranceMs = DEFAULT_MARKET_HISTORY_FUTURE_TOLERANCE_MS }) {
  const time = Number(now);
  const ttl = Number(ttlMs);
  return {
    from: Number.isFinite(time) && Number.isFinite(ttl) ? time - Math.max(0, ttl) : -Infinity,
    to: Number.isFinite(time) ? time + Math.max(0, Number(futureToleranceMs) || 0) : Infinity,
  };
}

function pruneNormalizedMarketHistory(envelope, options) {
  const { from, to } = historyTimeBounds(options);
  const maxEntries = Number(options.maxEntries === undefined ? DEFAULT_MARKET_HISTORY_MAX_ENTRIES : options.maxEntries);
  let records = envelope.records.filter(record => record.observedAt >= from && record.observedAt <= to);

  if (Number.isFinite(maxEntries)) {
    const limit = Math.max(0, Math.floor(maxEntries));
    if (records.length > limit) {
      const groups = new Map();
      records.forEach((record, index) => {
        const key = JSON.stringify([record.appid, record.marketHashName, record.currencyId]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ index, observedAt: record.observedAt });
      });
      const rankedGroups = [...groups.values()]
        .map(group => group.sort((left, right) => (
          right.observedAt - left.observedAt || right.index - left.index
        )))
        .sort((left, right) => (
          right[0].observedAt - left[0].observedAt || right[0].index - left[0].index
        ));
      const retained = new Set();
      for (let depth = 0; retained.size < limit; depth++) {
        // Keep only groups with another sample, in their original priority order.
        let remaining = 0;
        for (const group of rankedGroups) {
          retained.add(group[depth].index);
          if (retained.size === limit) break;
          if (depth + 1 < group.length) rankedGroups[remaining++] = group;
        }
        rankedGroups.length = remaining;
      }
      records = records.filter((_, index) => retained.has(index));
    }
  }
  return { ...envelope, records };
}

export function pruneMarketHistory(history, options = {}) {
  return pruneNormalizedMarketHistory(normalizeMarketHistory(history, options), options);
}

function mergeMarketHistoryRecords(envelope, records, options) {
  const sampleIntervalMs = getSampleIntervalMs(options);
  const byKey = new Map();
  for (const record of envelope.records) byKey.set(getNormalizedSampleKey(record, sampleIntervalMs), record);

  records.forEach(record => {
    const normalized = normalizeHistoryRecord(record);
    const key = getNormalizedSampleKey(normalized, sampleIntervalMs);
    if (!normalized || key === null) {
      throw new TypeError(
        "A history record requires appid, marketHashName, currencyId, source, and observedAt."
      );
    }
    const previous = byKey.get(key);
    if (!previous || previous.observedAt <= normalized.observedAt) byKey.set(key, normalized);
  });

  return pruneNormalizedMarketHistory({ ...envelope, records: [...byKey.values()] }, options);
}

export function upsertManyMarketHistory(history, records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError("Market history records must be an array.");
  return mergeMarketHistoryRecords(normalizeMarketHistory(history, options), records, options);
}

export function upsertMarketHistory(history, record, options = {}) {
  return upsertManyMarketHistory(history, [record], options);
}

export function loadMarketHistory(options = {}) {
  const key = options.storageKey || options.key || MARKET_HISTORY_STORAGE_KEY;
  return loadObservationStore("history", key, options, raw => (
    typeof raw === "string" && options.previous?.ok && options.previous.raw === raw
      ? options.previous
      : decodeMarketHistory(raw, options)
  ));
}

/** Read, sample, prune, and persist observations in one GM storage transaction. */
export function upsertManyStoredMarketHistory(records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError("Market history records must be an array.");
  const loaded = loadMarketHistory(options);
  if (!loaded.ok || !loaded.envelope || records.length === 0) {
    return { ...loaded, saved: false };
  }
  const updated = mergeMarketHistoryRecords(loaded.envelope, records, options);
  const saved = saveObservationStore("history", loaded.storageKey, resolveGMSetValue(options.setValue), updated);
  return { ...saved, saved: saved.ok };
}

function normalizeIdentity(identity) {
  const appid = String(identity?.appid ?? "753").trim();
  const marketHashName = String(
    identity?.marketHashName ?? identity?.market_hash_name ?? ""
  ).trim();
  const currencyId = Number(identity?.currencyId ?? identity?.currency);
  if (!appid || !marketHashName || !Number.isSafeInteger(currencyId) || currencyId <= 0) {
    return null;
  }
  return { appid, marketHashName, currencyId };
}

export function selectMarketHistoryRecords(history, identity, options = {}) {
  const normalizedIdentity = normalizeIdentity(identity);
  if (!normalizedIdentity) return [];
  const bounds = historyTimeBounds(options);
  const from = options.from === undefined ? bounds.from : Math.max(bounds.from, Number(options.from));
  const to = options.to === undefined ? bounds.to : Math.min(bounds.to, Number(options.to));
  return normalizeMarketHistory(history, options).records
    .filter(record => (
      record.appid === normalizedIdentity.appid
      && record.marketHashName === normalizedIdentity.marketHashName
      && record.currencyId === normalizedIdentity.currencyId
      && record.observedAt >= from
      && record.observedAt <= to
    ))
    .sort((left, right) => left.observedAt - right.observedAt);
}

/** Normalize once and index a currency partition for multi-item overview rendering. */
export function groupMarketHistoryRecordsByItem(history, scope, options = {}) {
  const appid = String(scope?.appid ?? "753").trim();
  const currencyId = Number(scope?.currencyId ?? scope?.currency);
  if (!appid || !Number.isSafeInteger(currencyId) || currencyId <= 0) return new Map();
  const { from, to } = historyTimeBounds(options);
  const groups = new Map();
  const envelope = options.normalized === true
    ? history
    : normalizeMarketHistory(history, options);
  (Array.isArray(envelope?.records) ? envelope.records : []).forEach(record => {
    if (
      record.appid !== appid
      || record.currencyId !== currencyId
      || record.observedAt < from
      || record.observedAt > to
    ) return;
    if (!groups.has(record.marketHashName)) groups.set(record.marketHashName, []);
    groups.get(record.marketHashName).push(record);
  });
  groups.forEach(records => records.sort((left, right) => left.observedAt - right.observedAt));
  return groups;
}

const SERIES_FIELDS = ["lowestSellMinor", "medianMinor", "highestBuyMinor", "volume"];

/** Merge endpoint-specific observations into bounded display buckets. */
export function aggregateMarketHistoryRecords(records, options = {}) {
  const normalized = normalizeHistoryRecords(Array.isArray(records) ? records : [], {
    ...options,
    sampleIntervalMs: 1,
  }).records.sort((left, right) => left.observedAt - right.observedAt);
  if (normalized.length === 0) return [];

  const maxPointsValue = options.maxPoints === undefined
    ? DEFAULT_MARKET_HISTORY_MAX_POINTS
    : Number(options.maxPoints);
  const maxPoints = Number.isFinite(maxPointsValue)
    ? Math.max(1, Math.floor(maxPointsValue))
    : DEFAULT_MARKET_HISTORY_MAX_POINTS;
  const firstAt = normalized[0].observedAt;
  const lastAt = normalized.at(-1).observedAt;
  const bucketMs = Math.max(1, Math.ceil(Math.max(1, lastAt - firstAt + 1) / maxPoints));
  const buckets = new Map();

  normalized.forEach(record => {
    const bucketKey = Math.floor((record.observedAt - firstAt) / bucketMs);
    let point = buckets.get(bucketKey);
    if (!point) {
      point = {
        observedAt: record.observedAt,
        lowestSellMinor: null,
        medianMinor: null,
        highestBuyMinor: null,
        volume: null,
      };
      buckets.set(bucketKey, point);
    }
    point.observedAt = Math.max(point.observedAt, record.observedAt);
    SERIES_FIELDS.forEach(field => {
      if (record[field] !== null) point[field] = record[field];
    });
  });

  return [...buckets.values()].sort((left, right) => left.observedAt - right.observedAt);
}

export function getMarketHistoryStatistics(points, field) {
  if (!SERIES_FIELDS.includes(field)) return null;
  const values = (Array.isArray(points) ? points : [])
    .map(point => point?.[field])
    .filter(value => value !== null && value !== undefined && value !== "")
    .map(Number)
    .filter(value => Number.isFinite(value) && value >= 0);
  if (values.length === 0) return null;
  const first = values[0];
  const current = values.at(-1);
  const change = current - first;
  return {
    first,
    current,
    low: Math.min(...values),
    high: Math.max(...values),
    change,
    percentChange: first > 0 ? (change / first) * 100 : null,
    sampleCount: values.length,
  };
}

function getRollingPriceRecords(records, sorted = false) {
  const overview = (Array.isArray(records) ? records : [])
    .filter(record => (
      record?.source === "priceoverview" || record?.source === "listing-page"
    ));
  return sorted
    ? overview
    : overview.sort((left, right) => Number(left.observedAt) - Number(right.observedAt));
}

/** Build the current row metrics without mixing endpoint snapshots. */
export function getMarketOverviewMetrics(records, options = {}) {
  const overview = getRollingPriceRecords(records, options.sorted === true);
  const prices = overview.filter(record => (
    Number.isFinite(Number(record.lowestSellMinor))
    && Number(record.lowestSellMinor) > 0
  ));
  const volumes = overview.filter(record => (
    record.volume !== null
    && record.volume !== undefined
    && record.volume !== ""
    && Number.isFinite(Number(record.volume))
    && Number(record.volume) >= 0
  ));
  const latestRecord = overview.at(-1) || null;
  const latestHasPrice = latestRecord
    && Number.isFinite(Number(latestRecord.lowestSellMinor))
    && Number(latestRecord.lowestSellMinor) > 0;
  const currentRecord = latestHasPrice ? latestRecord : null;
  const previousRecord = currentRecord
    ? prices.filter(record => record !== currentRecord).at(-1) || null
    : null;
  const currentMinor = currentRecord ? Number(currentRecord.lowestSellMinor) : null;
  const previousMinor = previousRecord ? Number(previousRecord.lowestSellMinor) : null;
  const changeMinor = currentMinor !== null && previousMinor !== null
    ? currentMinor - previousMinor
    : null;
  return {
    currentMinor,
    previousMinor,
    changeMinor,
    percentChange: changeMinor !== null && previousMinor > 0
      ? (changeMinor / previousMinor) * 100
      : null,
    volume24h: volumes.length > 0 ? Number(volumes.at(-1).volume) : null,
    observedAt: latestRecord?.observedAt ?? null,
    priceSampleCount: prices.length,
  };
}

/** Return a bounded lowest-sell series for a compact row sparkline. */
export function getMarketSparklinePoints(records, options = {}) {
  const from = options.from === undefined ? -Infinity : Number(options.from);
  const maxValue = options.maxPoints === undefined ? 96 : Number(options.maxPoints);
  const maxPoints = Number.isFinite(maxValue) ? Math.max(1, Math.floor(maxValue)) : 96;
  const points = getRollingPriceRecords(records, options.sorted === true)
    .filter(record => (
      Number(record.observedAt) >= from
      && Number.isFinite(Number(record.lowestSellMinor))
      && Number(record.lowestSellMinor) > 0
    ))
    .map(record => ({
      observedAt: Number(record.observedAt),
      value: Number(record.lowestSellMinor),
    }));
  if (points.length <= maxPoints) return points;
  if (maxPoints === 1) return [points.at(-1)];
  const selected = [];
  for (let index = 0; index < maxPoints; index += 1) {
    selected.push(points[Math.round(index * (points.length - 1) / (maxPoints - 1))]);
  }
  return selected;
}
