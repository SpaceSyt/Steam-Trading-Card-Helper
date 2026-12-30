import { getActiveCurrencyContext } from "./currency.js";
import { formatMoney } from "../utils/format.js";
import {
  getBreakEvenBuyerPriceForNet,
  getGemSackSellerNetCents,
  getGemValueFromSackNet,
  getSellerReceiveForBuyerPrice,
} from "../utils/market-fees.js";

function recommend(item, key, label, reason) {
  item.recommendationKey = key;
  item.recommendationLabel = label;
  item.recommendationClass = key === "unknown" ? "warn" : key === "grind" ? "ok" : "info";
  item.recommendationReason = reason;
  return item;
}

export function applyItemRecommendation(item, gemSackPriceCents) {
  item.gemSackPriceCents = gemSackPriceCents || 0;
  const sackNet = getGemSackSellerNetCents(gemSackPriceCents);
  item.gemValueNetCents = getGemValueFromSackNet(item.totalGems, sackNet);
  item.unitGemValueNetCents = getGemValueFromSackNet(item.gemValue, sackNet);
  item.unitGemValueText = formatMoney(item.unitGemValueNetCents, { fractionalMinor: true });
  item.breakEvenPriceCents = getBreakEvenBuyerPriceForNet(item.unitGemValueNetCents);
  const feeContext = item.publisherFeeRate == null ? undefined : { ...getActiveCurrencyContext(), publisherFeeRate: item.publisherFeeRate };
  item.marketNetCents = item.priceCents ? getSellerReceiveForBuyerPrice(item.priceCents, feeContext) : 0;

  if (!gemSackPriceCents) return recommend(item, "unknown", "缺宝石价", "宝石袋价格不可用");
  if (!item.gemValue) return recommend(item, "unknown", "缺宝石数", "物品分解所得宝石数未知");
  if (item.marketNetCents == null || item.unitGemValueNetCents == null) {
    return recommend(item, "unknown", "缺手续费", "无法确认 Steam 钱包的手续费规则");
  }
  if (!item.marketHashName || item.marketableCount <= 0) {
    return recommend(item, "grind", "分解", "不可出售或缺少市场标识");
  }
  if (item.priceLookupFailed) return recommend(item, "unknown", "缺市场价", "市场价格请求失败");
  if (!item.priceCents) return recommend(item, "grind", "分解", "市场暂无可用价格");
  if (item.marketNetCents <= item.unitGemValueNetCents) {
    return recommend(item, "grind", "分解", `卖出税后约 ${formatMoney(item.marketNetCents)}，不高于分解宝石税后约 ${item.unitGemValueText}`);
  }
  return recommend(item, "sell", "出售", `卖出税后约 ${formatMoney(item.marketNetCents)}，高于分解宝石税后约 ${item.unitGemValueText}`);
}

const FOIL_CHANCE = 0.01;

export function estimateBooster(cards, packAsk, [regularGems, foilGems], sackNet, currency) {
  const n = cards.length;
  const pack = getSellerReceiveForBuyerPrice(packAsk, currency);
  if (!n || !pack) return;
  let sales = 0, foils = 0, gapValue = 0;
  let completeFoils = true;
  for (const card of cards) {
    const net = getSellerReceiveForBuyerPrice(card.ask, currency);
    if (!net) return;
    sales += net;
    if (card.missing) gapValue += card.ask - net;
    const foil = getSellerReceiveForBuyerPrice(card.foilAsk, currency);
    if (foil) foils += foil;
    else completeFoils = false;
  }

  const p = completeFoils ? FOIL_CHANCE : 0;
  const split = 3 * ((1 - p) * sales + p * foils) / n;
  // Each missing regular type saves one purchase at most. Sell any repeats.
  const hit = 1 - (1 - (1 - p) / n) ** 3;
  const gems = regularGems && foilGems && sackNet
    ? getGemValueFromSackNet(3 * (regularGems + FOIL_CHANCE * (foilGems - regularGems)), sackNet)
    : 0;
  const unpack = Math.round(Math.max(split + hit * gapValue, gems));
  return { pack, unpack, best: unpack > pack ? "unpack" : "sell" };
}
