import { readInventoryPages } from "../services/inventory-pages.js";
import { getWalletForPricing } from "../services/market-wallet.js";
import { state } from "../state.js";

import { SIDEBAR_GEM_SACK_HASH, GEM_SACK_SIZE } from "../constants.js";

import { isGemSackDescription, isLooseGemDescription, getDescriptionKey, getAssetAmount } from "../parsers/inventory.js";

import { stchRequestJson } from "../request/http.js";
import { RequestQueue } from "../request/queue.js";

import { isPriceCardPriced, priceCard } from "../parsers/price.js";
import { getActiveCurrencyContext } from "../services/currency.js";

  let sessionGemPricePromise = null;
  let sessionGemCurrencyId;

  export async function loadSidebarGemInfo(steamId) {
    if (!steamId) throw new Error("未找到 SteamID，无法读取库存");

    let looseGems = 0;
    let sackCount = 0;
    let totalInventoryCount = 0;

    for await (const inventoryPage of readInventoryPages(steamId, {
      fetch: async url => ({ data: await stchRequestJson(url) }),
    })) {
      totalInventoryCount = inventoryPage.totalInventoryCount || totalInventoryCount;
      for (const asset of inventoryPage.assets) {
        const description = inventoryPage.descriptions.get(getDescriptionKey(asset));
        const amount = getAssetAmount(asset);
        if (isGemSackDescription(description)) {
          sackCount += amount;
        } else if (isLooseGemDescription(description)) {
          looseGems += amount;
        }
      }

    }

    return {
      looseGems,
      sackCount,
      totalGems: looseGems + sackCount * GEM_SACK_SIZE,
      totalInventoryCount,
    };
  }

  async function loadSessionGemPrice(queue) {
    const ownedQueue = queue ? null : new RequestQueue(
      state,
      null,
      null,
      { stopPredicate: () => false }
    );
    const requestQueue = queue || ownedQueue;
    try {
      const currencyContext = await getWalletForPricing(requestQueue, true);
      const price = await priceCard(SIDEBAR_GEM_SACK_HASH, requestQueue, {
        currencyContext,
        requestPolicy: { base: "priceoverview", retry429: false },
      });
      const priced = isPriceCardPriced(price);
      const priceCents = priced ? price.lowestSellCents || 0 : 0;
      return {
        priceCents,
        medianCents: priced ? price.medianCents || 0 : 0,
        source: priced && price.priceSource === "lowest"
          ? "在售最低"
          : priced && price.priceSource === "median"
            ? "成交中位价"
            : "暂无价格",
        volume: priced ? price.volume || 0 : 0,
        currencyId: currencyContext.currencyId,
        observedAt: price?.observedAt || Date.now(),
        record: price?.record || null,
      };
    } finally {
      ownedQueue?.stop();
    }
  }

  export function loadSidebarGemPrice(queue = null) {
    const currencyId = getActiveCurrencyContext()?.currencyId;
    if (!sessionGemPricePromise || sessionGemCurrencyId !== currencyId) {
      sessionGemCurrencyId = currencyId;
      const pending = loadSessionGemPrice(queue);
      sessionGemPricePromise = pending;
      const settle = value => {
        if (sessionGemPricePromise !== pending) return;
        if (value?.priceCents) sessionGemCurrencyId = value.currencyId;
        else sessionGemPricePromise = null;
      };
      pending.then(settle, () => settle(null));
    }
    return sessionGemPricePromise;
  }

  export function resetSessionGemPrice() {
    sessionGemPricePromise = null;
  }
