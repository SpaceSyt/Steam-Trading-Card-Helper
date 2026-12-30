import { state } from "../state.js";

import { DEFAULT_CONFIG } from "../config.js";

import {
  ORDER_CACHE_KEY,
  ORDER_CACHE_SCHEMA_VERSION,
} from "../constants.js";

import { getBadgeTargetLevel } from "../utils/badge.js";

import { getCurrencyContextById } from "./currency.js";

import { getResultKey } from "./result-info.js";

const LEGACY_ORDER_CACHE_CURRENCY_ID = 23;
const normalizedOrderResults = new WeakSet();

function normalizeCurrencyId(value, fallback = null) {
  const currencyId = Number(value);
  if (Number.isInteger(currencyId) && currencyId > 0) return currencyId;
  const fallbackId = Number(fallback);
  return Number.isInteger(fallbackId) && fallbackId > 0
    ? fallbackId
    : null;
}

export function getActiveOrderCurrencyId() {
  return normalizeCurrencyId(
    state.currencyContext ? state.currencyContext.currencyId : state.cfg.currencyId
  );
}

export function createOrderCacheEnvelope(updatedAt = Date.now()) {
  return {
    schemaVersion: ORDER_CACHE_SCHEMA_VERSION,
    updatedAt: Number(updatedAt) || Date.now(),
    partitions: {},
  };
}

export function normalizeOrderResult(info, cachedAt = Date.now(), currencyId = null) {
  if (!info?.appid) return null;
  return normalizeParsedResult(JSON.parse(JSON.stringify(info)), cachedAt, currencyId);
}

function normalizeParsedResult(copy, cachedAt, currencyId) {
  if (!copy?.appid) return null;
  copy.appid = String(copy.appid).trim();
  copy.isFoil = !!copy.isFoil;
  copy.targetLevel = getBadgeTargetLevel(copy);
  copy.cachedAt = Number(copy.cachedAt || cachedAt) || cachedAt;
  copy.currencyId = normalizeCurrencyId(
    copy.currencyId,
    currencyId ?? getActiveOrderCurrencyId()
  );
  if (!copy.currencyId || (currencyId && copy.currencyId !== currencyId)) return null;
  copy.cards = Array.isArray(copy.cards) ? copy.cards : [];
  if (!Array.isArray(copy.cardPrices)) delete copy.cardPrices;
  copy.hasIncompletePricing = copy.hasIncompletePricing === true;
  copy.cheapestSetCostCents = copy.hasIncompletePricing
    ? null
    : Number(copy.cheapestSetCostCents) || 0;
  copy.fullSetCostCents = copy.hasIncompletePricing
    ? null
    : Number(copy.fullSetCostCents) || 0;
  copy.level5CostCents = copy.hasIncompletePricing
    ? null
    : Number(copy.level5CostCents) || 0;
  const currencyContext = getCurrencyContextById(copy.currencyId);
  if (copy.currencyCode && copy.currencyCode !== currencyContext.code && copy.currencyCode !== `STEAM-${copy.currencyId}`) return null;
  if ([copy.cards, copy.cardPrices || []].some(list => list.some(card => card?.currencyId != null && Number(card.currencyId) !== copy.currencyId))) return null;
  copy.currencyCode = currencyContext.code;
  normalizedOrderResults.add(copy);
  return copy.appid ? copy : null;
}

function normalizePartition(value, currencyId, now, normalize = normalizeOrderResult) {
  const items = Array.isArray(value) ? value : value?.items;
  return {
    currencyId,
    updatedAt: Number(value?.updatedAt) || now,
    items: (Array.isArray(items) ? items : [])
      .map(item => normalize(item, item?.cachedAt || now, currencyId))
      .filter(Boolean),
  };
}

function reuseOrderResult(item, cachedAt, currencyId) {
  return normalizedOrderResults.has(item) && item.currencyId === currencyId
    ? item
    : normalizeOrderResult(item, cachedAt, currencyId);
}

function replaceDecodedOrderCachePartition(
  envelope,
  currencyId,
  items,
  now,
  reuseNormalized = false
) {
  const normalizedCurrencyId = normalizeCurrencyId(currencyId);
  if (!normalizedCurrencyId) return envelope;
  return {
    schemaVersion: ORDER_CACHE_SCHEMA_VERSION,
    updatedAt: now,
    partitions: {
      ...envelope.partitions,
      [String(normalizedCurrencyId)]: normalizePartition(
        { items, updatedAt: now },
        normalizedCurrencyId,
        now,
        reuseNormalized ? reuseOrderResult : normalizeOrderResult
      ),
    },
  };
}

export function decodeOrderCache(raw, options = {}) {
  const now = Number(options.now) || Date.now();
  let parsed = raw;
  try {
    if (typeof parsed === "string") parsed = JSON.parse(parsed || "[]");
  } catch (error) {
    return {
      envelope: createOrderCacheEnvelope(now),
      migrated: false,
      corrupt: true,
      error,
      raw,
    };
  }

  if (Array.isArray(parsed)) {
    parsed = { schemaVersion: 2, partitions: { [LEGACY_ORDER_CACHE_CURRENCY_ID]: parsed } };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed.partitions)) {
    return {
      envelope: createOrderCacheEnvelope(now),
      migrated: false,
      corrupt: true,
      error: new Error("Invalid order cache envelope"),
      raw,
    };
  }

  const migrated = Number(parsed.schemaVersion) === 2;
  if (!migrated && Number(parsed.schemaVersion) !== ORDER_CACHE_SCHEMA_VERSION) {
    return {
      envelope: createOrderCacheEnvelope(now),
      migrated: false,
      corrupt: true,
      error: new Error(`Unsupported order cache schema: ${parsed.schemaVersion}`),
      raw,
    };
  }

  const envelope = createOrderCacheEnvelope(parsed.updatedAt || now);
  const partitions = Object.entries(parsed.partitions || {});
  for (const [key, value] of partitions) {
    const currencyId = Number(value?.currencyId ?? key);
    if (!Number.isInteger(currencyId) || currencyId <= 0) continue;
    // A checkpoint replaces this entire partition. Other currencies still need migration and validation.
    if (typeof raw === "string" && partitions.length === 1 && currencyId === options.replacingCurrencyId) continue;
    // JSON.parse already gave us private rows. Object inputs still belong to the caller.
    const normalize = typeof raw === "string" ? normalizeParsedResult : normalizeOrderResult;
    const partition = normalizePartition(value, currencyId, now, normalize);
    if (migrated) {
      partition.items = partition.items.filter(item => !item.isFoil || !item.cards.some(card =>
        typeof card?.name === "string" && card.marketHashName === `${item.appid}-${card.name}` && !card.name.endsWith(" (Foil)")
      ));
    }
    envelope.partitions[String(currencyId)] = partition;
  }
  return { envelope, migrated, corrupt: false, error: null, raw };
}

export function replaceOrderCachePartition(envelope, currencyId, items, now = Date.now()) {
  const next = decodeOrderCache(envelope, { now });
  const safeEnvelope = next.corrupt ? createOrderCacheEnvelope(now) : next.envelope;
  return replaceDecodedOrderCachePartition(safeEnvelope, currencyId, items, now);
}

// The page edits a snapshot. Serialize only the read/merge/write, never a network request.
const snapshots = new WeakMap();
// One nonblocking marker per live writer. Only the revision is visible to other tabs.
const lockName = ORDER_CACHE_KEY + (typeof GM_info !== "undefined" && GM_info.script?.name?.includes("(English)") ? ":en" : "");
const marker = lockName + ":revision:";
let releaseMarker;
let revision = 0;

function getRevision(raw) {
  if (typeof raw === "string") {
    const prefix = /^\{"revision":(\d+),/.exec(raw);
    if (prefix && Number.isSafeInteger(Number(prefix[1]))) return Number(prefix[1]);
    if (!raw.includes('"revision"')) return 0;
    try { raw = JSON.parse(raw); } catch { return 0; }
  }
  return Number.isSafeInteger(raw?.revision) ? raw.revision : 0;
}

function publishRevision(locks) {
  return new Promise((resolve, reject) => {
    locks.request(marker + revision, { mode: "shared" }, () => new Promise(release => {
      releaseMarker?.();
      releaseMarker = release;
      resolve();
    })).catch(reject);
  });
}

globalThis.addEventListener?.("pagehide", () => releaseMarker?.());

async function lockedWrite(locks, write) {
  const stale = Symbol();
  const deadline = performance.now() + 1500;
  for (;;) {
    const result = await locks.request(lockName, async () => {
      const { held } = await locks.query();
      const raw = GM_getValue(ORDER_CACHE_KEY, "[]");
      revision = getRevision(raw);
      if (held.some(lock => lock.name.startsWith(marker) && Number(lock.name.slice(marker.length)) > revision)) {
        return stale;
      }
      const before = revision;
      const value = write(raw);
      if (revision !== before) await publishRevision(locks);
      return value;
    });
    if (result !== stale) return result;
    if (performance.now() >= deadline) throw new Error("缓存项已变更，请重新查价");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function withOrderCacheLock(write) {
  const locks = globalThis.navigator?.locks;
  if (locks?.query) return lockedWrite(locks, write);
  const raw = GM_getValue(ORDER_CACHE_KEY, "[]");
  revision = getRevision(raw);
  return write(raw);
}

function serializeNext(envelope) {
  if (!Number.isSafeInteger(revision + 1)) throw new Error("缓存项已变更，请重新查价");
  return JSON.stringify({ revision: revision + 1, ...envelope });
}

export function restoreWithOrderCache(backup, restore) {
  if (!Object.hasOwn(backup.storage, ORDER_CACHE_KEY)) return restore(backup);
  return withOrderCacheLock(() => {
    const decoded = decodeOrderCache(backup.storage[ORDER_CACHE_KEY] ?? "[]");
    if (decoded.corrupt) throw decoded.error;
    const result = restore({
      ...backup, storage: { ...backup.storage, [ORDER_CACHE_KEY]: serializeNext(decoded.envelope) },
    });
    revision++;
    return result;
  });
}

function persist(envelope) {
  const raw = serializeNext(envelope);
  GM_setValue(ORDER_CACHE_KEY, raw);
  revision++;
  return raw;
}

function remember(currencyId, items, raw, envelope) {
  const singleCurrency = envelope && Object.keys(envelope.partitions).every(key => Number(key) === currencyId);
  snapshots.set(items, { currencyId, items: items.slice(), raw, singleCurrency });
  return items;
}

function retainRows(rows) {
  const snapshot = snapshots.get(state.orderResults);
  if (snapshot) snapshots.set(rows, snapshot);
  state.orderResults = rows;
}

function byKey(items) {
  const groups = new Map();
  for (const item of items) {
    const key = getResultKey(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

// Keep remote changes unless this page edited the same, still-unchanged group.
function mergeOrders(before, local, remote) {
  const original = byKey(before);
  const edited = byKey(local);
  const latest = byKey(remote);
  let conflicts = 0;
  for (const key of new Set([...original.keys(), ...edited.keys()])) {
    const was = original.get(key) || [];
    const next = edited.get(key) || [];
    const current = latest.get(key) || [];
    const unchanged = was.length === next.length && was.every((row, i) => row === next[i]);
    if (unchanged && !state.selectedOrderResults.has(key)) continue;
    if (JSON.stringify(was) === JSON.stringify(current)) {
      latest.set(key, next);
    } else if (JSON.stringify(next) !== JSON.stringify(current)) {
      if (!unchanged) conflicts++;
      state.selectedOrderResults.delete(key);
    }
  }
  return { items: [...latest.values()].flat(), conflicts };
}

function maintainCache(write) {
  try {
    Promise.resolve(withOrderCacheLock(write)).catch(error => console.warn("[STCH] Order cache:", error));
  } catch (error) {
    console.warn("[STCH] Order cache:", error);
  }
}

export function getOrderCacheDays() {
  const days = Number(state?.cfg?.orderCacheDays ?? DEFAULT_CONFIG.orderCacheDays);
  return Number.isFinite(days) ? Math.max(0, Math.floor(days)) : DEFAULT_CONFIG.orderCacheDays;
}

export function getOrderCacheAgeDays(cachedAt) {
  const ts = Number(cachedAt) || Date.now();
  return Math.max(0, Math.floor((Date.now() - ts) / 86400000));
}

export function isOrderCacheFresh(info) {
  return getOrderCacheAgeDays(info?.cachedAt) <= getOrderCacheDays();
}

export function loadOrderCache(currencyId = getActiveOrderCurrencyId()) {
  const id = normalizeCurrencyId(currencyId);
  try {
    const raw = GM_getValue(ORDER_CACHE_KEY, "[]");
    const decoded = decodeOrderCache(raw);
    if (decoded.corrupt) throw decoded.error;
    const items = decoded.envelope.partitions[id]?.items || [];
    const fresh = items.filter(isOrderCacheFresh);
    remember(id, fresh, raw, decoded.envelope);
    if (decoded.migrated || fresh.length !== items.length) {
      const view = snapshots.get(fresh);
      maintainCache(current => {
        if (current !== raw && (typeof raw === "string" || JSON.stringify(raw) !== JSON.stringify(current))) return;
        const next = fresh.length === items.length ? decoded.envelope
          : replaceDecodedOrderCachePartition(decoded.envelope, id, fresh, Date.now(), true);
        view.raw = persist(next);
      });
    }
    return fresh;
  } catch (error) {
    console.warn("[STCH] Order cache load failed; original value was preserved:", error);
    return remember(id, [], null);
  }
}

function pruneOrderSelection() {
  if (!state.selectedOrderResults.size) return;
  const retained = new Set(state.orderResults.map(getResultKey));
  for (const key of state.selectedOrderResults) if (!retained.has(key)) state.selectedOrderResults.delete(key);
}

function writeOrders(currencyId, raw) {
  if (currencyId !== getActiveOrderCurrencyId()) throw new Error("钱包币种已改变，请重新查价");
  const now = Date.now();
  const view = snapshots.get(state.orderResults);
  if (view && view.currencyId !== currencyId) throw new Error("钱包币种已改变，请重新查价");
  const changed = view && (typeof raw !== "string" || raw !== view.raw);
  const local = state.orderResults;
  // A preceding checkpoint may have already saved later arrivals while waiting for the lock.
  if (state.scanning && view && !changed && local.length === view.items.length
    && local.every((row, i) => row === view.items[i] && isOrderCacheFresh(row))) {
    pruneOrderSelection();
    return 0;
  }
  // An unchanged, already validated single-currency snapshot will be replaced in full.
  const decoded = view?.singleCurrency && !changed
    ? { envelope: createOrderCacheEnvelope(now) }
    : decodeOrderCache(raw, { now, replacingCurrencyId: changed ? null : currencyId });
  if (decoded.corrupt) throw decoded.error;
  const { items, conflicts } = changed
    ? mergeOrders(view.items, local, decoded.envelope.partitions[currencyId]?.items || [])
    : { items: local, conflicts: 0 };
  const next = replaceDecodedOrderCachePartition(
    decoded.envelope, currencyId, items.filter(isOrderCacheFresh), now, true
  );
  const serialized = persist(next);
  state.orderResults = remember(currencyId, next.partitions[currencyId].items, serialized, next);
  pruneOrderSelection();
  return conflicts;
}

export async function saveOrderCache(currencyId = getActiveOrderCurrencyId()) {
  if (!currencyId) return;
  const view = snapshots.get(state.orderResults);
  try {
    return await withOrderCacheLock(raw => writeOrders(currencyId, raw));
  } catch (error) {
    if (view && view === snapshots.get(state.orderResults)) {
      retainRows(view.items.filter(isOrderCacheFresh));
      pruneOrderSelection();
    }
    throw error;
  }
}

export function clearOrderCache(expected) {
  const id = getActiveOrderCurrencyId();
  if (!id) return;
  return withOrderCacheLock(current => {
    if (id !== getActiveOrderCurrencyId()) throw new Error("钱包币种已改变，请重新查价");
    const decoded = decodeOrderCache(current);
    if (decoded.corrupt) throw decoded.error;
    if (expected && JSON.stringify(expected) !== JSON.stringify(decoded.envelope.partitions[id]?.items || [])) {
      throw new Error("缓存项已变更，请重新查价");
    }
    const raw = persist(replaceDecodedOrderCachePartition(decoded.envelope, id, [], Date.now()));
    state.orderResults = remember(id, [], raw);
    state.selectedOrderResults = new Set();
    state.pendingOrderQuantities = new Map();
    state.highestBuyPrices = new Map();
  });
}

export function pruneOrderCache(shouldPersist = false) {
  const previous = state.orderResults;
  const before = previous.length;
  let fresh;
  for (let i = 0; i < before; i++) {
    const item = previous[i];
    const row = normalizedOrderResults.has(item)
      ? item
      : normalizeOrderResult(item, item?.cachedAt, getActiveOrderCurrencyId());
    const keep = row && isOrderCacheFresh(row);
    if (!fresh && (!keep || row !== item)) fresh = previous.slice(0, i);
    if (fresh && keep) fresh.push(row);
  }
  if (fresh) retainRows(fresh);
  if (shouldPersist && state.orderResults.length !== before) {
    const id = getActiveOrderCurrencyId();
    if (id) maintainCache(raw => {
      const decoded = decodeOrderCache(raw);
      if (decoded.corrupt) throw decoded.error;
      const latest = decoded.envelope.partitions[id]?.items || [];
      const retained = latest.filter(isOrderCacheFresh);
      if (retained.length !== latest.length) {
        const next = replaceDecodedOrderCachePartition(decoded.envelope, id, retained, Date.now(), true);
        persist(next);
      }
    });
    pruneOrderSelection();
  }
  return before - state.orderResults.length;
}

// Rows are replaced on reload, removal and checkpoints. Positions survive same-key edits.
const positions = new WeakMap();

function orderPositions(persist) {
  const rows = state.orderResults;
  const days = getOrderCacheDays();
  const index = positions.get(rows);
  if (index && index.length === rows.length && index.days === days && Date.now() < index.expires) return index;
  pruneOrderCache(persist);
  return indexOrderRows(days);
}

function indexOrderRows(days = getOrderCacheDays()) {
  const current = state.orderResults;
  const byKey = new Map();
  let oldest = Infinity;
  current.forEach((item, i) => {
    const key = getResultKey(item);
    if (!byKey.has(key)) byKey.set(key, i);
    oldest = Math.min(oldest, item.cachedAt || 0);
  });
  const next = { byKey, days, length: current.length, expires: oldest + (days + 1) * 86400000 };
  positions.set(current, next);
  return next;
}

// Match cache lookup before sorting, without rewriting duplicate entries in storage.
export function getOrderRows() {
  const rows = state.orderResults;
  const index = positions.get(rows);
  const { byKey } = index?.length === rows.length ? index : indexOrderRows();
  return byKey.size === rows.length ? rows : Array.from(byKey.values(), i => rows[i]);
}

export function getSelectedOrderResults(rows = getOrderRows()) {
  const selected = state.selectedOrderResults;
  return selected.size ? rows.filter(info => selected.has(getResultKey(info))) : [];
}

export function getCachedOrderResult(info, index) {
  const key = getResultKey(info);
  const position = index ? null : orderPositions(true).byKey.get(key);
  const item = index ? index.get(key) : state.orderResults[position];
  return item && item.currencyId === getActiveOrderCurrencyId() && isOrderCacheFresh(item) ? item : null;
}

export function upsertOrderResult(info, options = {}) {
  const currencyId = getActiveOrderCurrencyId();
  if (!currencyId) return null;
  const item = normalizeOrderResult(info, options.cachedAt || Date.now(), currencyId);
  if (!item) return null;
  item.cachedAt = options.cachedAt || Date.now();
  item.currencyId = currencyId;
  const index = orderPositions(false);
  const key = getResultKey(item);
  const position = index.byKey.get(key);
  if (position === undefined) {
    index.byKey.set(key, index.length++);
    state.orderResults.push(item);
  } else state.orderResults[position] = item;
  index.expires = Math.min(index.expires, Number(item.cachedAt) + (index.days + 1) * 86400000);
  if (options.select) state.selectedOrderResults.add(key);
  if (options.persist !== false) maintainCache(raw => writeOrders(currencyId, raw));
  return item;
}

export function removeOrderResultByKey(key, options = {}) {
  const before = state.orderResults.length;
  retainRows(state.orderResults.filter(item => getResultKey(item) !== key));
  state.selectedOrderResults.delete(key);
  if (state.orderResults.length !== before && options.persist !== false) {
    return saveOrderCache();
  }
}

export function readRawOrderCache(currencyId = getActiveOrderCurrencyId()) {
  try {
    const decoded = decodeOrderCache(GM_getValue(ORDER_CACHE_KEY, "[]"));
    if (decoded.corrupt) return [];
    const normalizedCurrencyId = normalizeCurrencyId(currencyId);
    return decoded.envelope.partitions[String(normalizedCurrencyId)]?.items || [];
  } catch (_) {
    return [];
  }
}
