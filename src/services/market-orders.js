import { state } from "../state.js";
import { getWalletForPricing } from "./market-wallet.js";
import { RequestQueue } from "../request/queue.js";
import { getActiveCurrencyContext, getCurrencyContextById } from "./currency.js";
import { getSteamId } from "../utils/steam.js";
import { fetchMarketListing, readMarketPage } from "../parsers/market-listing.js";
import { normalizeListingOrderbook } from "./market-data.js";
import { persistMarketObservations } from "./market-observations.js";
import { parseActiveBuyOrdersResponse } from "./active-buy-orders.js";

export const NO_BUY_ORDERS_ERROR_CODE = "STCH_NO_BUY_ORDERS";

function createNoBuyOrdersError() {
  const error = new Error("当前没有可用的最高求购价格");
  error.code = NO_BUY_ORDERS_ERROR_CODE;
  return error;
}

export function isNoBuyOrdersError(error) {
  return error?.code === NO_BUY_ORDERS_ERROR_CODE;
}

export function getOrderCurrencyContext() {
  const context = getActiveCurrencyContext() || getCurrencyContextById(state.cfg.currencyId);
  if (context?.verified) return context;

  throw new Error("无法确认 Steam 钱包币种");
}

export function getOrderWalletRules(queue) {
  return getWalletForPricing(queue, true);
}

export function getCurrencyMarketKey(marketHashName, currencyId = getOrderCurrencyContext().currencyId, appid = 753) {
  return JSON.stringify([String(currencyId), String(appid), String(marketHashName || "")]);
}

export async function fetchActiveBuyOrderSnapshot(queue = null) {
  const ownedQueue = queue ? null : new RequestQueue(
    state.cfg.requestInterval,
    state,
    null,
    null,
    { stopPredicate: () => false }
  );
  const requestQueue = queue || ownedQueue;
  try {
    const account = getSteamId();
    if (!account) throw new Error("Steam 会话或币种已改变");
    const currencyContext = await getWalletForPricing(requestQueue);
    const pageSize = 50;
    const orders = [];
    const diagnostics = [];
    const seen = new Set();
    let total;
    for (let page = 0; ; page++) {
      const response = await requestQueue.fetch(
        `https://steamcommunity.com/market/buyorders?p=${page + 1}`,
        { cache: "no-store" }
      );
      const { user, queries } = readMarketPage(response?.text);
      if (user?.logged_in !== true || user.steamid !== account || getSteamId() !== account
        || (await getWalletForPricing(requestQueue)).currencyId !== currencyContext.currencyId) {
        throw new Error("Steam 会话或币种已改变");
      }
      const query = queries.find(({ queryKey: key }) => Array.isArray(key) && key[0] === "buyorders"
        && key[1]?.bCountOnly === false && key[2] === page && key[3] === pageSize);
      if (query?.state?.status !== "success") throw new Error("Steam 未返回现有订购单");
      const result = parseActiveBuyOrdersResponse(query.state, { currencyContext, seen });
      total ??= result.total;
      const remaining = total - page * pageSize;
      if (total !== result.total || result.count !== Math.min(remaining, pageSize)) {
        throw new Error("Steam 未返回现有订购单");
      }
      orders.push(...result.orders);
      diagnostics.push(...result.diagnostics);
      if (remaining <= pageSize) return { account, orders, diagnostics };
    }
  } finally {
    ownedQueue?.stop();
  }
}

export function getPendingOrderExpectedQuantity(marketHashName) {
  const cacheKey = getCurrencyMarketKey(marketHashName);
  const pending = state.pendingOrderQuantities.get(cacheKey);
  if (!pending) return 0;
  if (Date.now() - pending.createdAt > 2 * 60 * 1000) {
    state.pendingOrderQuantities.delete(cacheKey);
    return 0;
  }
  return pending.account === getSteamId() ? pending.expectedQuantity : 0;
}

function validateListingSnapshot(snapshot, currencyId) {
  if (!snapshot) throw new Error("商品页缺少可用的 SSR 订单簿数据");
  if (!Number.isInteger(snapshot.currency) || snapshot.currency <= 0) {
    throw new Error("商品页缺少有效币种");
  }
  if (snapshot.currency !== currencyId) {
    throw new Error(`商品页币种不一致 (${snapshot.currency}/${currencyId})`);
  }
  if (snapshot.noBuyOrders) {
    throw createNoBuyOrdersError();
  }
  if (!(Number.isFinite(snapshot.highestBuyCents) && snapshot.highestBuyCents > 0)) {
    throw new Error("商品页缺少可用的最高求购价格");
  }
}

export async function fetchHighestBuyPrice(marketHashName, queue = null, options = {}) {
  const currencyContext = getOrderCurrencyContext();
  const appid = options.appid || "753";
  const cacheKey = getCurrencyMarketKey(marketHashName, currencyContext.currencyId, appid);
  const cached = state.highestBuyPrices.get(cacheKey);
  if (
    Number.isFinite(cached?.priceCents)
    && cached.priceCents > 0
    && Date.now() - cached.fetchedAt < 30000
  ) {
    if (typeof options.onCache === "function") options.onCache(cached);
    if (typeof options.onMetadata === "function") {
      options.onMetadata({
        displayName: cached.displayName || "",
        imageUrl: cached.imageUrl || "",
        sellOrderCount: cached.sellOrderCount ?? null,
        observedAt: cached.fetchedAt,
      });
    }
    return cached.priceCents;
  }

  const ownedQueue = queue ? null : new RequestQueue(
    state.cfg.requestInterval,
    state,
    null,
    null,
    { stopPredicate: () => false }
  );
  const requestQueue = queue || ownedQueue;
  const observeRecord = record => {
    if (!record) return;
    if (typeof options.onRecord === "function") options.onRecord(record);
    if (options.persistMarketCache !== false) {
      const persistence = persistMarketObservations(record);
      if (typeof options.onPersist === "function") options.onPersist(persistence);
    }
  };
  try {
    const { snapshot: listingSnapshot } = await fetchMarketListing(requestQueue, marketHashName, {
      appid, includeHistory: false,
    });
    const observedAt = Date.now();
    if (listingSnapshot && typeof options.onMetadata === "function") {
      options.onMetadata({
        displayName: listingSnapshot.displayName || "",
        imageUrl: listingSnapshot.imageUrl || "",
        sellOrderCount: listingSnapshot.sellOrderCount,
        observedAt,
      });
    }
    validateListingSnapshot(listingSnapshot, currencyContext.currencyId);
    observeRecord(normalizeListingOrderbook(listingSnapshot, {
      appid, marketHashName, currencyId: currencyContext.currencyId,
      currencyCode: currencyContext.code, observedAt,
    }));
    state.highestBuyPrices.set(cacheKey, {
      currencyId: currencyContext.currencyId,
      priceCents: listingSnapshot.highestBuyCents,
      fetchedAt: observedAt,
      displayName: listingSnapshot.displayName,
      imageUrl: listingSnapshot.imageUrl,
      sellOrderCount: listingSnapshot.sellOrderCount,
    });
    return listingSnapshot.highestBuyCents;
  } finally {
    ownedQueue?.stop();
  }
}

export async function fetchMarketOrderDepth(marketHashName, queue = null, options = {}) {
  const currencyContext = getOrderCurrencyContext();
  const appid = options.appid || "753";
  const cacheKey = getCurrencyMarketKey(marketHashName, currencyContext.currencyId, appid);
  const depthKey = options.sell ? `${cacheKey}:sell` : cacheKey;
  const cached = state.marketOrderDepths.get(depthKey);
  if (cached?.depth && Date.now() - cached.fetchedAt < 30000) {
    return cached.depth;
  }

  const ownedQueue = queue ? null : new RequestQueue(
    state.cfg.requestInterval,
    state,
    null,
    null,
    { stopPredicate: () => false }
  );
  const requestQueue = queue || ownedQueue;
  try {
    const { snapshot, depth } = await fetchMarketListing(requestQueue, marketHashName, {
      appid, includeHistory: false, includeDepth: true, sell: options.sell,
    });
    if (!depth) {
      if (!options.sell) validateListingSnapshot(snapshot, currencyContext.currencyId);
      throw new Error(`商品页缺少有效的完整${options.sell ? "卖" : "买"}单深度`);
    }
    if (depth.currencyId !== currencyContext.currencyId) {
      throw new Error(
        `商品页币种不一致 (${depth.currencyId}/${currencyContext.currencyId})`
      );
    }

    const observedAt = Date.now();
    const record = normalizeListingOrderbook({
      eCurrency: depth.currencyId,
      amtMaxBuyOrder: depth.highestBuyMinor,
      amtMinSellOrder: depth.lowestSellMinor,
    }, {
      appid,
      marketHashName,
      currencyId: currencyContext.currencyId,
      currencyCode: currencyContext.code,
      observedAt,
    });
    if (record && typeof options.onRecord === "function") options.onRecord(record);
    state.highestBuyPrices.set(cacheKey, {
      currencyId: currencyContext.currencyId,
      priceCents: depth.highestBuyMinor,
      fetchedAt: observedAt,
      displayName: snapshot?.displayName || "",
      imageUrl: snapshot?.imageUrl || "",
      sellOrderCount: depth.sellOrderCount ?? snapshot?.sellOrderCount ?? null,
    });
    state.marketOrderDepths.set(depthKey, { depth, fetchedAt: observedAt });
    return depth;
  } finally {
    ownedQueue?.stop();
  }
}

