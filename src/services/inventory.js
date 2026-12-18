import { state } from "../state.js";
import { unsafeWindow } from "../globals.js";

import { readInventoryPages } from "./inventory-pages.js";

import { addInventoryCard, getCardGameAppid, getDescriptionKey } from "../parsers/inventory.js";
import { WINTER_SALE_APPID } from "./processing-mode.js";

import { surplusStatus } from "../status-controllers.js";

export async function loadInventoryApps() {
  let apps = unsafeWindow.g_rgAppContextData;
  if (!apps || unsafeWindow.g_bViewingOwnProfile === false) {
    const response = await window.fetch("https://steamcommunity.com/my/inventory/", { credentials: "include" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = (await response.text()).match(/^\s*(?:var\s+)?g_rgAppContextData\s*=\s*(\{[^\r\n]*\})\s*;/m)?.[1];
    if (!json) throw new Error("未找到库存应用");
    apps = JSON.parse(json);
  }
  return Object.values(apps).filter(app => /^\d+$/.test(app.appid) && Number(app.appid) !== 753 && app.rgContexts);
}

  export async function fetchItemTypeGemValue(params, queue, cache) {
    if (!params) return 0;
    const { appid, itemType, borderColor } = params;
    const url = `https://steamcommunity.com/auction/ajaxgetgoovalueforitemtype/?appid=${appid}&item_type=${itemType}&border_color=${borderColor}`;
    if (!cache.has(url)) {
      cache.set(url, (async () => {
        try {
          const response = await queue.fetch(url);
          const data = response?.data;
          const value = Number(data?.success) === 1 ? Number(data.goo_value) : 0;
          return Number.isSafeInteger(value) && value > 0 ? value : 0;
        } catch {
          return 0;
        }
      })());
    }
    return cache.get(url);
  }

  export async function loadCommunityInventoryCards(steamId, queue, snapshot) {
    const eventOnly = state.cfg.surplusItemMode === "event";
    const groupMap = new Map();
    let totalInventoryCount = 0;
    let totalAssetsSeen = 0;
    let totalCards = 0;

    for await (const inventoryPage of readInventoryPages(steamId, queue, {
      snapshot,
      shouldStop: () => state.surplusStopRequested,
      onPage: number => surplusStatus.setProgress(0, 1, `读取库存第 ${number} 页`),
    })) {
      totalInventoryCount = inventoryPage.totalInventoryCount || totalInventoryCount;
      const { assets, descriptions } = inventoryPage;
      totalAssetsSeen += assets.length;
      for (const asset of assets) {
        const description = descriptions.get(getDescriptionKey(asset));
        if (eventOnly && getCardGameAppid(description) !== WINTER_SALE_APPID) continue;
        totalCards += addInventoryCard(groupMap, asset, description);
      }
    }

    const groups = [...groupMap.values()].sort((left, right) => {
      const nameCompare = (left.gameName || "").localeCompare(right.gameName || "", "zh-CN");
      if (nameCompare) return nameCompare;
      if (left.appid !== right.appid) return Number(left.appid) - Number(right.appid);
      return Number(left.isFoil) - Number(right.isFoil);
    });

    return {
      groups,
      totalInventoryCount,
      totalAssetsSeen,
      totalCards,
      cardTypeCount: groups.reduce((sum, group) => sum + group.cardsByHash.size, 0),
    };
  }
