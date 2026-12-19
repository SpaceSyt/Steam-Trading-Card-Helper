import {
  decodeObservationStore, getInputRecords, isObject, loadObservationStore, resolveGMSetValue, saveObservationStore,
} from "./market-storage.js";
import {
  MARKET_DATA_SCHEMA_VERSION,
  normalizeMarketRecord,
} from "./market-data.js";

export const MARKET_CACHE_SCHEMA_VERSION = 1;
export const MARKET_CACHE_STORAGE_KEY = "stch_market_cache";
export const DEFAULT_MARKET_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MARKET_CACHE_MAX_ENTRIES = 5000;

function getNormalizedMarketCacheKey(record) {
  if (!record || record.currencyId === null) return null;
  return JSON.stringify([
    record.appid,
    record.marketHashName,
    record.currencyId,
    record.source,
  ]);
}

function normalizeCacheRecords(records, byKey = new Map()) {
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
    } else {
      const recordSchemaVersion = Number(record.schemaVersion);
      if (!Number.isInteger(recordSchemaVersion) || recordSchemaVersion <= 0) {
        migratedSchemaCount += 1;
      } else if (recordSchemaVersion !== MARKET_DATA_SCHEMA_VERSION) {
        unsupportedSchemaCount += 1;
        return;
      }
    }

    const normalized = normalizeMarketRecord(record);
    const key = getNormalizedMarketCacheKey(normalized);
    if (!normalized || key === null || normalized.observedAt === null) {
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

export function createMarketCacheEnvelope(records = []) {
  return normalizeMarketCache({
    schemaVersion: MARKET_CACHE_SCHEMA_VERSION,
    records,
  });
}

/**
 * A JSON tuple avoids collisions when names contain delimiters. Unknown
 * currencies are intentionally not cacheable, preventing cross-currency reuse.
 */
export function getMarketCacheKey(identity) {
  const normalized = normalizeMarketRecord(identity);
  return getNormalizedMarketCacheKey(normalized);
}

/** Normalize and de-duplicate an envelope without mutating the input. */
export function normalizeMarketCache(value) {
  const records = normalizeCacheRecords(getInputRecords(value)).records;
  return {
    schemaVersion: MARKET_CACHE_SCHEMA_VERSION,
    records,
  };
}

/**
 * Decode persisted data and return diagnostics instead of hiding corruption.
 * This function never writes or mutates the supplied raw value.
 */
export function decodeMarketCache(raw, byKey) {
  return decodeObservationStore(raw, "cache", MARKET_CACHE_SCHEMA_VERSION, records => normalizeCacheRecords(records, byKey));
}

function normalizeMarketCacheUpsertRecord(record) {
  if (
    isObject(record)
    && record.schemaVersion !== undefined
    && Number(record.schemaVersion) !== MARKET_DATA_SCHEMA_VERSION
  ) {
    throw new TypeError(`Unsupported market record schema ${record.schemaVersion}.`);
  }
  const normalized = normalizeMarketRecord(record);
  const key = getNormalizedMarketCacheKey(normalized);
  if (!normalized || key === null || normalized.observedAt === null) {
    throw new TypeError("A cache record requires appid, marketHashName, currencyId, source, and observedAt.");
  }
  if (normalized.schemaVersion !== MARKET_DATA_SCHEMA_VERSION) {
    throw new TypeError(`Unsupported market record schema ${normalized.schemaVersion}.`);
  }
  return { normalized, key };
}

function indexMarketRecords(records) {
  return new Map(records.map(record => [getNormalizedMarketCacheKey(record), record]));
}

function mergeMarketRecord(byKey, record, options, limit = Infinity) {
  const { key, normalized } = normalizeMarketCacheUpsertRecord(record);
  // New keys can be trimmed together. A repeated key may have been evicted and must re-enter at the end.
  if (byKey.size > limit && byKey.has(key)) trimMarketRecords(byKey, limit);
  const previous = byKey.get(key);
  if (!previous || options.preferNewest === false || previous.observedAt <= normalized.observedAt) {
    byKey.set(key, normalized);
  }
  return key;
}

/** Upsert one exact app/item/currency/source identity without mutating input. */
export function upsertMarketCache(cache, record, options = {}) {
  return upsertManyMarketCache(cache, [record], options);
}

/** Upsert multiple records with the same ordering and newest-value semantics as sequential calls. */
export function upsertManyMarketCache(cache, records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError("Market cache records must be an array.");
  const byKey = new Map();
  normalizeCacheRecords(getInputRecords(cache), byKey);
  for (const record of records) mergeMarketRecord(byKey, record, options);
  return { schemaVersion: MARKET_CACHE_SCHEMA_VERSION, records: [...byKey.values()] };
}

export function isMarketCacheRecordFresh(record, options = {}) {
  const observedAt = Number(record?.observedAt);
  if (!Number.isFinite(observedAt)) return false;

  const ttlMs = options.ttlMs === undefined
    ? DEFAULT_MARKET_CACHE_TTL_MS
    : Number(options.ttlMs);
  if (ttlMs === Infinity) return true;
  if (!Number.isFinite(ttlMs)) return false;

  const now = options.now === undefined ? Date.now() : Number(options.now);
  if (!Number.isFinite(now)) return false;
  return now - observedAt <= Math.max(0, ttlMs);
}

/** Find only an exact cache identity; source and currency are never optional. */
export function findMarketCache(cache, identity, options = {}) {
  const key = getMarketCacheKey(identity);
  if (key === null) return null;

  const record = normalizeMarketCache(cache).records.find(
    item => getNormalizedMarketCacheKey(item) === key
  ) || null;
  if (!record) return null;
  if (options.ttlMs !== undefined || options.now !== undefined) {
    return isMarketCacheRecordFresh(record, options) ? record : null;
  }
  return record;
}

function getCacheLimits(options) {
  const now = options.now === undefined ? Date.now() : Number(options.now);
  const ttlMs = options.ttlMs === undefined
    ? DEFAULT_MARKET_CACHE_TTL_MS
    : Number(options.ttlMs);
  const maxEntries = options.maxEntries === undefined
    ? DEFAULT_MARKET_CACHE_MAX_ENTRIES
    : Number(options.maxEntries);

  return {
    cutoff: Number.isFinite(ttlMs) && Number.isFinite(now) ? now - Math.max(0, ttlMs) : -Infinity,
    limit: Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : Infinity,
  };
}

function trimMarketRecords(byKey, limit) {
  if (byKey.size <= limit) return;
  if (!limit) return byKey.clear();
  if (byKey.size === limit + 1) {
    let oldestKey, oldestTime = Infinity;
    for (const [key, record] of byKey) {
      if (record.observedAt < oldestTime) {
        oldestTime = record.observedAt;
        oldestKey = key;
      }
    }
    byKey.delete(oldestKey);
    return;
  }
  const oldest = [...byKey].sort((a, b) => a[1].observedAt - b[1].observedAt);
  for (let i = 0; byKey.size > limit; i++) byKey.delete(oldest[i][0]);
}

/** Apply TTL and maximum-entry eviction while preserving retained record order. */
export function pruneMarketCache(cache, options = {}) {
  const envelope = normalizeMarketCache(cache);
  const { limit, cutoff } = getCacheLimits(options);
  const byKey = indexMarketRecords(envelope.records.filter(record => record.observedAt >= cutoff));
  trimMarketRecords(byKey, limit);
  return { ...envelope, records: [...byKey.values()] };
}

export function loadMarketCache(options = {}, byKey) {
  const key = options.storageKey || options.key || MARKET_CACHE_STORAGE_KEY;
  return loadObservationStore("cache", key, options, raw => decodeMarketCache(raw, byKey));
}

export function saveMarketCache(cache, options = {}) {
  const storageKey = options.storageKey || options.key || MARKET_CACHE_STORAGE_KEY;
  const setValue = resolveGMSetValue(options.setValue);
  if (!setValue) return saveObservationStore("cache", storageKey, null, null);
  const decoded = decodeMarketCache(cache);
  if (!decoded.ok) return { ...decoded, raw: undefined, storageKey };
  return saveObservationStore("cache", storageKey, setValue, decoded.envelope, decoded.diagnostics);
}

/**
 * Safe convenience wrapper: corrupt/unsupported stored data blocks the update,
 * so an upsert cannot silently destroy the original raw value.
 */
export function upsertStoredMarketCache(record, options = {}) {
  return upsertManyStoredMarketCache([record], options);
}
/** Read, upsert, prune, and persist a group of observations in one storage transaction. */
export function upsertManyStoredMarketCache(records, options = {}) {
  if (!Array.isArray(records)) {
    throw new TypeError("Market cache records must be an array.");
  }
  const byKey = new Map();
  const loaded = loadMarketCache(options, byKey);
  if (!loaded.ok || !loaded.envelope || records.length === 0) {
    return { ...loaded, saved: false };
  }

  const { limit, cutoff } = getCacheLimits(options);
  // A large scan usually displaces older records. Sort those candidates only once.
  let oldest;
  if (records.length > 32 && byKey.size + records.length > limit && limit > 0) {
    let earliest = Infinity;
    for (const record of records) {
      if (!Number.isSafeInteger(record?.observedAt)) { earliest = -Infinity; break; }
      earliest = Math.min(earliest, record.observedAt);
    }
    oldest = [...byKey].filter(([, item]) => item.observedAt < earliest)
      .sort((a, b) => a[1].observedAt - b[1].observedAt).values();
  }
  for (let index = 0; index < records.length; index++) {
    const key = mergeMarketRecord(byKey, records[index], options, index ? limit : Infinity);
    if (index === 0) {
      // A fresh first observation can renew an expired entry in its original position.
      for (const [existingKey, entry] of byKey) {
        if (entry.observedAt < cutoff) byKey.delete(existingKey);
      }
    } else if (byKey.get(key).observedAt < cutoff) {
      byKey.delete(key);
    }
    while (oldest && byKey.size > limit) {
      const entry = oldest.next().value;
      if (!entry) oldest = null;
      else if (byKey.get(entry[0]) === entry[1]) byKey.delete(entry[0]);
    }
    // Bound temporary growth on scans much larger than the saved cache.
    if (byKey.size >= limit + 1024) trimMarketRecords(byKey, limit);
  }
  trimMarketRecords(byKey, limit);
  const updated = { ...loaded.envelope, records: [...byKey.values()] };
  const saved = saveObservationStore("cache", loaded.storageKey, resolveGMSetValue(options.setValue), updated);
  return { ...saved, saved: saved.ok };
}
