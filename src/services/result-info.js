import { getWalletForPricing } from "./market-wallet.js";
import { state } from "../state.js";

import { getProfileUrl } from "../utils/steam.js";

import { getBadgeTargetLevel, getGameCardsUrl } from "../utils/badge.js";

import { parseGameCardsHtml } from "../parsers/gamecards.js";

import {
  PRICE_CARD_ERROR_KINDS,
  PRICE_CARD_OUTCOMES,
  applyPriceCardResult,
  createScanPricer,
} from "../parsers/price.js";

import { matchesSetQuote } from "./badge-prices.js";
import { persistMarketObservations } from "./market-observations.js";
import { getHtmlRequestConcurrency, runWithConcurrency } from "../utils/concurrency.js";

  export function getResultKey(info) {
    return `${info.appid}_${info.isFoil ? 1 : 0}`;
  }

  export function setResultTarget(info, targetLevel) {
    info.targetLevel = getBadgeTargetLevel(info, targetLevel);
    info.setsToLevel5 = Math.max(0, info.targetLevel - info.level);
    info.level5CostCents = info.hasIncompletePricing ? null : info.cards.reduce((sum, card) => {
      const count = info.setsToLevel5 - card.owned;
      return count > 0
        ? sum + card.lowestCents + (count - 1) * Math.max(card.lowestCents, card.medianCents || 0)
        : sum;
    }, 0);
  }

  export function getMinCardVolume(cards, total = cards.length) {
    let minimum = cards.length && cards.length === total ? Infinity : null;
    for (const { volume } of cards) {
      if (volume === 0) return 0;
      if (volume == null) minimum = null;
      else if (minimum !== null) minimum = Math.min(minimum, volume);
    }
    return minimum;
  }

  export function getSelectedResults() {
    return state.selectedResults.size ? state.results.filter(info => state.selectedResults.has(getResultKey(info))) : [];
  }

  export function getSelectedOrderResults() {
    return state.selectedOrderResults.size ? state.orderResults.filter(info => state.selectedOrderResults.has(getResultKey(info))) : [];
  }

  export async function refreshResultInfo(existing, queue, price, pendingQuote) {
    const profileUrl = getProfileUrl();
    if (!profileUrl) throw new Error("未找到个人资料地址");

    const [res, quote] = await Promise.all([
      queue.fetch(getGameCardsUrl(profileUrl, existing.appid, existing, { language: "english" })),
      pendingQuote,
    ]);
    if (!res?.text?.includes("badge_card_set_card")) {
      throw new Error("未找到卡牌套组");
    }

    const info = parseGameCardsHtml(res.text, existing.appid, existing.isFoil);
    info.appid = existing.appid;
    info.isFoil = existing.isFoil;
    info.gameName = existing.gameName || info.gameName || "";
    info.currencyId = (await getWalletForPricing(queue)).currencyId;

    let setCostCents = 0;
    let fullSetCostCents = 0;
    let noPriceDataCount = 0;
    const marketRecords = price ? null : [];
    price ??= createScanPricer(marketRecords);
    const validatedQuote = matchesSetQuote(quote, info) ? quote : undefined;
    let failedPriceCount = 0;

    try {
      await runWithConcurrency(
        info.cards,
        getHtmlRequestConcurrency(state.cfg),
        async card => {
        if (!card.marketHashName) {
          applyPriceCardResult(card, {
            outcome: PRICE_CARD_OUTCOMES.ERROR,
            errorKind: PRICE_CARD_ERROR_KINDS.INVALID_INPUT,
            errorMessage: "缺少市场物品名",
            httpStatus: null,
            record: null,
            currencyId: info.currencyId,
            observedAt: null,
          }, info.currencyId);
          failedPriceCount++;
          return;
        }
        const pk = await price(card.marketHashName, queue, false, validatedQuote);
        const appliedPrice = applyPriceCardResult(card, pk, info.currencyId);
        if (appliedPrice.outcome === PRICE_CARD_OUTCOMES.ERROR) {
          failedPriceCount++;
          return;
        }
        if (appliedPrice.outcome === PRICE_CARD_OUTCOMES.NO_PRICE) {
          noPriceDataCount++;
          return;
        }
        if (pk.estimated) {
          info.hasEstimated = true;
          info.hasMedianFallback = true;
        }
        const need1 = Math.max(0, 1 - card.owned);
        setCostCents += pk.lowestSellCents * need1;
        fullSetCostCents += pk.lowestSellCents;
        }
      );
    } finally {
      if (marketRecords) persistMarketObservations(marketRecords);
    }

    info.noPriceDataCount = noPriceDataCount;
    info.failedPriceCount = failedPriceCount;
    info.hasIncompletePricing = noPriceDataCount + failedPriceCount > 0;
    info.cheapestSetCostCents = info.hasIncompletePricing ? null : setCostCents;
    info.fullSetCostCents = info.hasIncompletePricing ? null : fullSetCostCents;
    setResultTarget(info, existing.targetLevel);
    info.minVolume = getMinCardVolume(info.cards);
    return info;
  }
