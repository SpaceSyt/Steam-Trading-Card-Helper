import { getDescriptionImageUrl } from "../parsers/inventory.js";
import { getMarketListingUrl } from "../parsers/market-listing.js";

function positiveInteger(value) {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function parseActiveBuyOrdersResponse({ data } = {}, { currencyContext, seen = new Set() } = {}) {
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
      orders.push({
        orderId, appid, marketHashName, orderedQuantity: quantity, remainingQuantity, unitPriceMinor, frozenMinor,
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
        displayName: order.displayName || order.marketHashName || "未知物品",
        gameName: order.gameName || "",
        imageUrl: order.imageUrl || "",
        listingUrl: order.listingUrl || "",
        orders: [],
        orderCount: 0,
        remainingQuantity: 0,
        frozenMinor: 0,
        minPriceMinor: null,
        maxPriceMinor: null,
      };
      groups.set(key, group);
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
