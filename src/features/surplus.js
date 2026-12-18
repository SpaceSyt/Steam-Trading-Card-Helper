import { state } from "../state.js";
import { summarizeProcessingItem } from "../services/processed-assets.js";

import { RequestQueue } from "../request/queue.js";

import { parseGameCardsHtml } from "../parsers/gamecards.js";

import { getGameCardsUrl } from "../utils/badge.js";

import { getProfileUrl, getSteamId } from "../utils/steam.js";

import { fetchItemTypeGemValue, loadCommunityInventoryCards } from "../services/inventory.js";

import { loadSidebarGemPrice } from "../sidebar/gems.js";

import {
  isPriceCardNoPrice,
  isPriceCardPriced,
  priceCard,
} from "../parsers/price.js";
import { persistMarketObservations } from "../services/market-observations.js";

import { formatMoney } from "../utils/format.js";

import { applyItemRecommendation } from "../services/item-recommendation.js";
import { getSurplusReservePolicy } from "../services/surplus-policy.js";
import { findFullyReservedGroups } from "../services/badge-pages.js";
import { isItemCollected } from "../services/item-collection.js";

import { findInventoryCardForBadgeCard, selectSurplusAssets } from "../parsers/inventory.js";

import {
  isPriceOverviewProbeBlocked,
  updateAllActionStates,
  updateSurplusActionState,
} from "../ui/action-state.js";

import { surplusStatus } from "../status-controllers.js";
import { enableTileDragSelection } from "../ui/checkbox-drag.js";
import {
  createRequestQueuePool,
  getHtmlRequestConcurrency,
  runWithConcurrency,
} from "../utils/concurrency.js";
import { appendInventoryTileText, createInventoryTile, renderInventoryTiles, createFrameScheduler } from "../utils/dom.js";
import { countSelected, getInventoryResultKey as getSurplusResultKey, pruneSelection, setItemsSelected } from "../utils/selection.js";
import { processingModeIncludesCards } from "../services/processing-mode.js";
import { syncProcessingView } from "../ui/processing-view.js";

const { log: surplusLog, setStatus: setSurplusStatus, setProgress: setSurplusProgress, hideProgress: hideSurplusProgress } = surplusStatus;

  function applySurplusMarketInfo(result, price, gemSackPriceCents) {
    const priced = isPriceCardPriced(price);
    const noPrice = isPriceCardNoPrice(price);
    const failed = !priced && !noPrice;
    result.marketRecord = price?.record;
    result.priceCents = priced ? price.lowestSellCents || 0 : 0;
    result.medianCents = priced ? price.medianCents || 0 : 0;
    result.volume = price?.record?.volume ?? null;
    result.priceSource = priced ? price.priceSource : (noPrice ? "none" : "failed");
    result.priceLookupFailed = failed;
    applyItemRecommendation(result, gemSackPriceCents);
  }

  function createCardResult(group, inventoryCard, options = {}) {
    const reservedCount = Math.max(0, Number(options.reservePerCard) || 0);
    const pending = inventoryCard.assets.reduce((sum, asset) => sum + (asset.pendingQuantity || 0), 0);
    const available = Math.max(0, inventoryCard.totalCount - pending - reservedCount);
    const surplusCount = available + pending;
    if (!surplusCount) return null;
    const assets = selectSurplusAssets(inventoryCard.assets, available);
    return summarizeProcessingItem({
      category: "card",
      appid: group.appid,
      isFoil: group.isFoil,
      gameName: options.gameName || group.gameName || "",
      level: options.level || 0,
      targetLevel: options.targetLevel || 0,
      isUnlimitedLevelBadge: !!options.isUnlimitedLevelBadge,
      keepMaxLevelCards: !!options.keepMaxLevelCards,
      cardName: options.cardName || inventoryCard.name,
      marketHashName: options.marketHashName || inventoryCard.marketHashName,
      publisherFeeRate: inventoryCard.publisherFeeRate,
      imageUrl: inventoryCard.imageUrl || "",
      nameColor: inventoryCard.nameColor || "",
      backgroundColor: inventoryCard.backgroundColor || "",
      gemValue: inventoryCard.gemValue || 0,
      gooParams: inventoryCard.gooParams,
      inventoryCount: inventoryCard.totalCount,
      reservedCount,
      surplusCount,
      assets,
    });
  }

  function getAllInventoryCardResults(group) {
    return [...group.cardsByHash.values()]
      .map(card => createCardResult(group, card))
      .filter(Boolean);
  }

  async function resolveSurplusForBadge(group, profileUrl, queue) {
    const response = await queue.fetch(
      getGameCardsUrl(profileUrl, group.appid, group, { language: "english" })
    );
    if (!response?.text?.includes("badge_card_set_card")) {
      throw new Error("未找到卡牌套组");
    }

    const info = parseGameCardsHtml(response.text, group.appid, group.isFoil);
    info.appid = group.appid;
    info.isFoil = group.isFoil;
    info.gameName = info.gameName || group.gameName || "";

    const { targetLevel, level, reservePerCard } = getSurplusReservePolicy(info);
    const results = [];

    for (const badgeCard of info.cards) {
      const inventoryCard = findInventoryCardForBadgeCard(group, badgeCard);
      if (!inventoryCard) continue;

      const result = createCardResult(group, inventoryCard, {
        gameName: info.gameName,
        level,
        targetLevel,
        isUnlimitedLevelBadge: !!info.isUnlimitedLevelBadge,
        keepMaxLevelCards: true,
        reservePerCard,
        cardName: badgeCard.name,
        marketHashName: badgeCard.marketHashName,
      });
      if (result) results.push(result);
    }

    return results;
  }

  export function getVisibleSurplusResults() {
    if (!processingModeIncludesCards(state.cfg.surplusItemMode)) return [];
    return (state.surplusResults || []).filter(result => {
      if (!state.cfg.surplusIncludeFoil && result.isFoil) return false;
      if (isItemCollected(result, "card")) return false;
      if (state.cfg.surplusOnlyRecommended && !result.processed && result.recommendationKey !== "grind") return false;
      if (state.cfg.surplusOnlyMarketable && !result.marketableCount && !result.processed) return false;
      return true;
    });
  }

  export { getSurplusResultKey };

  export function getSelectedSurplusResults() {
    return (state.surplusResults || []).filter(result =>
      !result.processed && state.selectedSurplusResults.has(getSurplusResultKey(result)) && !isItemCollected(result, "card")
    );
  }

  export function setAllVisibleSurplusSelection(selected) {
    setItemsSelected(state.selectedSurplusResults, getVisibleSurplusResults().filter(item => !item.processed), getSurplusResultKey, selected);
    renderSurplusResults();
  }

  function sortSurplusResults() {
    state.surplusResults.sort((left, right) => {
      const recommendationCompare = Number(right.recommendationKey === "grind")
        - Number(left.recommendationKey === "grind");
      if (recommendationCompare) return recommendationCompare;
      const gameCompare = (left.gameName || "").localeCompare(right.gameName || "", "zh-CN");
      if (gameCompare) return gameCompare;
      if (left.appid !== right.appid) return Number(left.appid) - Number(right.appid);
      if (left.isFoil !== right.isFoil) return Number(left.isFoil) - Number(right.isFoil);
      return (left.cardName || "").localeCompare(right.cardName || "", "zh-CN");
    });
  }

  export function updateSurplusSummary(visible = getVisibleSurplusResults()) {
    const row = document.getElementById("stch-surplus-summary-row");
    const summary = document.getElementById("stch-surplus-summary");
    if (!row || !summary) return;

    if (visible.length === 0) {
      summary.textContent = "";
      syncProcessingView();
      return;
    }

    const badgeCount = new Set(visible.map(result => `${result.appid}_${result.isFoil ? 1 : 0}`)).size;
    const surplusTotal = visible.reduce((sum, result) => sum + result.surplusCount, 0);
    const marketableTotal = visible.reduce((sum, result) => sum + result.marketableCount, 0);
    const selectedCount = countSelected(state.selectedSurplusResults, visible, getSurplusResultKey);
    const unavailable = surplusTotal - marketableTotal;
    const saleText = unavailable && marketableTotal
      ? `张 · <b>${unavailable}</b> 张不可出售`
      : unavailable ? "张不可出售" : "张可出售";
    const quantityText = surplusTotal
      ? `${state.cfg.surplusKeepMaxLevelCards ? "多余 " : ""}<b>${surplusTotal}</b> ${saleText}`
      : `已处理 <b>${visible.reduce((sum, item) => sum + item.processedQuantity, 0)}</b> 张`;
    summary.innerHTML =
      `共 <b>${badgeCount}</b> 个${state.cfg.surplusKeepMaxLevelCards ? "徽章" : "卡牌组"} · ` +
      `<b>${visible.length}</b> 种卡牌 · ${quantityText}` +
      (selectedCount ? ` · 已选择 <b>${selectedCount}</b> 项` : "");
    syncProcessingView();
  }

  const scheduleSurplusSelection = createFrameScheduler(() => {
    updateSurplusSummary();
    updateSurplusActionState();
  });

  export function renderSurplusResults() {
    const list = document.getElementById("stch-surplus-list");
    if (!list) return;
    enableTileDragSelection(list, {
      isSelected: tile => state.selectedSurplusResults?.has(tile.dataset.key),
      setSelected: (tile, selected) => {
        if (selected) state.selectedSurplusResults.add(tile.dataset.key);
        else state.selectedSurplusResults.delete(tile.dataset.key);
      },
      onSelectionChange: scheduleSurplusSelection,
    });

    const visible = getVisibleSurplusResults();
    pruneSelection(state.selectedSurplusResults, visible.filter(item => !item.processed), getSurplusResultKey);
    renderInventoryTiles(list, visible, state.selectedSurplusResults, getSurplusResultKey, (result, key) => {
      const volumeZero = result.volume === 0;
      const label = result.cardName || result.marketHashName;
      const title = result.processed ? label : [
        `${result.gameName || "未知游戏"} · ${result.cardName || result.marketHashName || "未知卡牌"}`,
        result.keepMaxLevelCards
          ? result.isUnlimitedLevelBadge
            ? `特卖徽章 Lv${result.level}（Lv1 后可处理多余卡牌）`
            : `徽章 Lv${result.level}/${result.targetLevel}`
          : "未预留满级卡牌",
        result.keepMaxLevelCards
          ? `库存 ${result.inventoryCount}，预留 ${result.reservedCount}，多余 ${result.surplusCount}`
          : `库存 ${result.inventoryCount}`,
        `可出售 ${result.marketableCount}`,
        result.volume === 0
          ? "市场成交量 0"
          : Number.isFinite(result.volume)
            ? `市场成交量 ${result.volume}`
            : "近期成交量未知",
        result.priceCents
          ? `市场参考 ${formatMoney(result.priceCents)}，出售税后约 ${formatMoney(result.marketNetCents)}`
          : "",
        result.unitGemValueNetCents
          ? `${result.gemValue} 宝石/张，税后折算约 ${result.unitGemValueText}`
          : "",
        result.recommendationReason
          ? `建议：${result.recommendationLabel || "—"}，${result.recommendationReason}`
          : "",
      ].filter(Boolean).join("\n");
      const tile = createInventoryTile({
        key,
        selected: state.selectedSurplusResults?.has(key),
        title,
        imageUrl: result.imageUrl,
        label,
        volumeZero,
        nameColor: result.nameColor,
        backgroundColor: result.backgroundColor,
      });
      appendInventoryTileText(tile, "span", "stch-inv-badge", `x${result.surplusCount || result.processedQuantity}`, result.processed ? "已处理" : "数量");
      if (!result.processed) appendInventoryTileText(tile, "span", `stch-inv-badge stch-inv-badge-left ${result.recommendationClass || ""}`.trim(), result.recommendationLabel || "—", result.recommendationReason || "");
      appendInventoryTileText(tile, "div", "stch-inv-name", label || "未知卡牌");

      return tile;
    });

    updateSurplusSummary(visible);
    updateSurplusActionState();
  }

  export async function startSurplusScan(options = {}) {
    if (isPriceOverviewProbeBlocked(state.surplusScanning || state.grindScanning)) return;

    if (location.hostname !== "steamcommunity.com") {
      surplusLog("请在 Steam 社区徽章页或库存页使用物品处理", "warn");
      return;
    }

    const profileUrl = getProfileUrl();
    const steamId = getSteamId();
    if (!steamId) {
      surplusLog("未找到 SteamID", "err");
      return;
    }
    if (state.cfg.surplusKeepMaxLevelCards && !profileUrl) {
      surplusLog("未找到 Steam 个人资料地址", "err");
      return;
    }

    state.surplusScanning = true;
    state.surplusStopRequested = false;
    state.surplusResults = [];
    state.selectedSurplusResults = new Set();
    state.surplusGemPrice = null;
    const logBox = document.getElementById("stch-surplus-log");
    if (logBox) logBox.innerHTML = "";
    renderSurplusResults();
    updateAllActionStates();

    const cfg = state.cfg;
    const queue = createRequestQueuePool(
      getHtmlRequestConcurrency(cfg),
      () => new RequestQueue(
        cfg.requestInterval,
        state,
        setSurplusStatus,
        surplusLog,
        { stopPredicate: currentState => Boolean(currentState?.surplusStopRequested) }
      )
    );
    state.surplusQueue = queue;
    const marketRecords = [];

    try {
      setSurplusProgress(0, 1, "正在读取库存");
      const inventory = await loadCommunityInventoryCards(steamId, queue, options.inventorySnapshot);
      const groups = state.cfg.surplusIncludeFoil
        ? inventory.groups
        : inventory.groups.filter(group => !group.isFoil);
      if (state.surplusStopRequested) {
        surplusLog("已停止检测", "warn");
        return;
      }

      if (groups.length === 0) {
        surplusLog("库存中没有检测到集换式卡牌", "warn");
        return;
      }

      surplusLog(
        `库存读取完成：库存 ${inventory.totalInventoryCount || inventory.totalAssetsSeen} 件，` +
        `卡牌 ${inventory.totalCards} 张，${inventory.cardTypeCount} 种，` +
        `${groups.length} 个${state.cfg.surplusKeepMaxLevelCards ? "徽章候选" : "卡牌组"}`,
        "ok"
      );
      const groupAction = state.cfg.surplusKeepMaxLevelCards ? "读取徽章" : "整理卡牌";
      setSurplusProgress(0, groups.length, groupAction);
      const fullyReserved = state.cfg.surplusKeepMaxLevelCards
        ? await findFullyReservedGroups(groups, profileUrl, queue)
        : null;
      const candidates = fullyReserved?.size
        ? groups.filter(group => !fullyReserved.has(group))
        : groups;
      let completed = groups.length - candidates.length;
      let failed = 0;
      const getRows = fullyReserved ? group => resolveSurplusForBadge(group, profileUrl, queue) : getAllInventoryCardResults;
      await runWithConcurrency(
        candidates,
        getHtmlRequestConcurrency(cfg),
        async group => {
          if (state.surplusStopRequested) return;
          const label = `${group.gameName || group.appid}${group.isFoil ? "（闪亮）" : ""}`;
          setSurplusProgress(
            completed,
            groups.length,
            `${groupAction} ${completed + 1}/${groups.length} · ${label}`
          );

          try {
            const rows = await getRows(group);
            if (!rows.length) return;
            state.surplusResults.push(...rows);
            const surplusCount = rows.reduce((sum, row) => sum + row.surplusCount, 0);
            surplusLog(
              `[${group.appid}] ${label}: ${rows.length} 种卡牌，${state.cfg.surplusKeepMaxLevelCards ? "多余 " : ""}${surplusCount} 张`,
              "ok"
            );
          } catch (error) {
            if (state.surplusStopRequested) return;
            failed++;
            surplusLog(
              `[${group.appid}] ${label}: 读取失败 ${error?.message || error?.status || error}`,
              "warn"
            );
          } finally {
            completed++;
            setSurplusProgress(completed, groups.length);
            if (completed === 1 || completed % 5 === 0) renderSurplusResults();
          }
        }
      );

      sortSurplusResults();
      renderSurplusResults();

      let priceFailed = 0;
      let zeroVolume = 0;
      const toPrice = state.surplusResults.filter(item => !item.processed);
      if (!state.surplusStopRequested && toPrice.length > 0) {
        setSurplusProgress(0, 1, "查询宝石袋价格");
        try {
          state.surplusGemPrice = await loadSidebarGemPrice(queue);
          if (state.surplusGemPrice.priceCents) {
            surplusLog(
              `宝石袋 ${state.surplusGemPrice.source} ${formatMoney(state.surplusGemPrice.priceCents)}`,
              "info"
            );
          }
        } catch (error) {
          surplusLog(`宝石袋价格读取失败: ${error?.message || error}`, "warn");
        }

        const priceCache = new Map();
        const gemValues = new Map();
        let priceCompleted = 0;
        await runWithConcurrency(
          toPrice,
          getHtmlRequestConcurrency(cfg),
          async result => {
            if (state.surplusStopRequested) return;
            setSurplusProgress(
              priceCompleted,
              toPrice.length,
              `查价 ${priceCompleted + 1}/${toPrice.length} · ${result.cardName || result.marketHashName}`
            );

            if (!result.gemValue && result.gooParams) {
              result.gemValue = await fetchItemTypeGemValue(result.gooParams, queue, gemValues);
              result.totalGems = result.gemValue * result.surplusCount;
            }
            const hash = result.marketHashName;
            if (!priceCache.has(hash)) {
              priceCache.set(hash, priceCard(hash, queue, { includeHistory: true, persistMarketCache: false }).then(price => {
                if (price.record) marketRecords.push(price.record);
                return price;
              }));
            }
            applySurplusMarketInfo(result, await priceCache.get(hash), state.surplusGemPrice?.priceCents || 0);
            if (result.priceLookupFailed) priceFailed++;
            if (result.volume === 0) zeroVolume++;
            priceCompleted++;
            if (priceCompleted === 1 || priceCompleted % 5 === 0) renderSurplusResults();
          }
        );

        sortSurplusResults();
        renderSurplusResults();
      }

      if (state.surplusStopRequested) {
        surplusLog("已停止检测", "warn");
      } else {
        const totalSurplus = state.surplusResults.reduce((sum, result) => sum + result.surplusCount, 0);
        surplusLog(
          `检测完成：${completed} 个${state.cfg.surplusKeepMaxLevelCards ? "徽章" : "卡牌组"}，${state.cfg.surplusKeepMaxLevelCards ? "多余卡牌" : "卡牌"} ${state.surplusResults.length} 种 / ${totalSurplus} 张`
          + (failed ? `，读取失败 ${failed} 个` : "")
          + (zeroVolume ? `，零成交 ${zeroVolume} 种` : "")
          + (priceFailed ? `，查价失败 ${priceFailed} 种` : ""),
          failed || priceFailed ? "warn" : "ok"
        );
      }
    } catch (error) {
      if (!state.surplusStopRequested) {
        surplusLog(`检测中断: ${error?.message || error?.status || error}`, "err");
      }
    } finally {
      queue.stop();
      persistMarketObservations(marketRecords);
      state.surplusQueue = null;
      state.surplusScanning = false;
      state.surplusStopRequested = false;
      hideSurplusProgress();
      setSurplusStatus(null);
      renderSurplusResults();
      updateAllActionStates();
    }
  }

  export function requestSurplusStop() {
    if (!state.surplusScanning) return;
    state.surplusStopRequested = true;
    state.surplusQueue?.stop();
    surplusLog("已请求停止检测", "warn");
    updateSurplusActionState();
  }
