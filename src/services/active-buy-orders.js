import { findDescriptionTag, getDescriptionImageUrl, isFoilCardDescription } from "../parsers/inventory.js";
import { pricingFoil } from "../utils/badge.js";
import { getMarketListingUrl } from "../parsers/market-listing.js";

function positiveInteger(value) {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function parseActiveBuyOrdersResponse({ data, dataUpdatedAt = Date.now() } = {}, { currencyContext, seen = new Set() } = {}) {
  if (data?.eResult !== 1 || !Number.isSafeInteger(data.cTotal) || data.cTotal < 0
    || !Array.isArray(data.rgItems) || data.rgItems.length > data.cTotal) {
    throw new Error("Steam 未返回现有订购单");
  }
  const orders = [];
  const diagnostics = [];
  for (const item of data.rgItems) {
    const order = item?.order;
    const description = item?.description;
    const id = order?.buy_orderid;
    const orderId = typeof id === "string" && /^[1-9]\d*$/.test(id) ? id : "";
    const appid = positiveInteger(order?.appid) ? String(order.appid) : "";
    const marketHashName = typeof order?.hash_name === "string" ? order.hash_name : "";
    const remainingQuantity = positiveInteger(order?.quantity_remaining);
    const quantity = positiveInteger(order?.quantity);
    const unitPriceMinor = positiveInteger(order?.price);
    const frozenMinor = unitPriceMinor * remainingQuantity;
    if (seen.has(orderId)) throw new Error("Steam 未返回现有订购单");
    if (!orderId || !appid || !marketHashName
      || order.wallet_currency !== currencyContext?.currencyId || !currencyContext?.verified
      || !remainingQuantity || !quantity || remainingQuantity > quantity
      || !unitPriceMinor || !Number.isSafeInteger(frozenMinor)
      || (description?.appid != null && String(description.appid) !== appid)
      || (description?.market_hash_name != null && description.market_hash_name !== marketHashName)) {
      diagnostics.push({ orderId, appid, marketHashName });
    } else {
      const typicalMinor = item.recent_price_currency === order.wallet_currency
        && positiveInteger(description?.appid) === Number(appid)
        && description.market_hash_name === marketHashName
        && (order.bucket_id == null || order.bucket_id === marketHashName)
        && (order.market_bucket_id == null || order.market_bucket_id === description.market_bucket_id)
        && positiveInteger(item.recent_price);
      const itemClass = findDescriptionTag(description, "item_class")?.internal_name;
      const isFoil = appid === "753" && (!itemClass || itemClass === "item_class_2")
        ? pricingFoil(marketHashName, findDescriptionTag(description, "cardborder") ? isFoilCardDescription(description) : undefined)
        : undefined;
      orders.push({
        ...(typicalMinor && Number.isSafeInteger(dataUpdatedAt) && dataUpdatedAt > 0 && dataUpdatedAt <= Date.now()
          ? { typical: { minor: typicalMinor, currencyId: order.wallet_currency, observedAt: dataUpdatedAt } }
          : {}),
        orderId, appid, marketHashName, isFoil, remainingQuantity, unitPriceMinor, frozenMinor,
        displayName: description?.name || marketHashName,
        gameName: description?.tags?.find(tag => tag.category === "Game")?.localized_tag_name || "",
        imageUrl: getDescriptionImageUrl(description),
        listingUrl: getMarketListingUrl(marketHashName, appid),
      });
    }
    if (orderId) seen.add(orderId);
  }
  return { orders, diagnostics, total: data.cTotal, count: data.rgItems.length };
}

export function aggregateActiveBuyOrders(orders) {
  const groups = new Map();
  for (const order of Array.isArray(orders) ? orders : []) {
    const key = JSON.stringify([String(order.appid || ""), String(order.marketHashName || "")]);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        appid: String(order.appid || ""),
        marketHashName: String(order.marketHashName || ""),
        isFoil: order.isFoil,
        displayName: order.displayName || order.marketHashName || "未知物品",
        gameName: order.gameName || "",
        imageUrl: order.imageUrl || "",
        listingUrl: order.listingUrl || "",
        typical: order.typical,
        orders: [],
        orderCount: 0,
        remainingQuantity: 0,
        frozenMinor: 0,
        minPriceMinor: null,
        maxPriceMinor: null,
      };
      groups.set(key, group);
    }
    if (group.typical) {
      if (group.typical.minor !== order.typical?.minor || group.typical.currencyId !== order.typical.currencyId) {
        group.typical = undefined;
      } else if (order.typical.observedAt < group.typical.observedAt) group.typical = order.typical;
    }
    group.orders.push(order);
    group.orderCount += 1;
    group.remainingQuantity += order.remainingQuantity;
    group.frozenMinor += order.frozenMinor;
    group.minPriceMinor = group.minPriceMinor == null
      ? order.unitPriceMinor
      : Math.min(group.minPriceMinor, order.unitPriceMinor);
    group.maxPriceMinor = group.maxPriceMinor == null
      ? order.unitPriceMinor
      : Math.max(group.maxPriceMinor, order.unitPriceMinor);
  }
  return [...groups.values()].sort((left, right) => (
    left.gameName.localeCompare(right.gameName, "zh-CN")
      || left.displayName.localeCompare(right.displayName, "zh-CN")
      || left.marketHashName.localeCompare(right.marketHashName)
  ));
}

export function isCancelBuyOrderResponseSuccessful(responseOk, data) {
  if (!responseOk || !data || typeof data !== "object" || Array.isArray(data)) return false;
  return data.success === 1;
}
