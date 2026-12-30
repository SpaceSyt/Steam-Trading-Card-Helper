import { getProcessingMode, state } from "../state.js";
import { scanBoosters, renderBoosters } from "./boosters.js";
import { summarizeProcessingItem } from "../services/processed-assets.js";

import { scanQueueFactory } from "../request/queue.js";

import { fetchItemTypeGemValue } from "../services/inventory.js";
import { readInventoryPages } from "../services/inventory-pages.js";

import { formatInt, formatMoney, selectionText } from "../utils/format.js";

import { getSteamId } from "../utils/steam.js";

import { loadSidebarGemPrice } from "../sidebar/gems.js";

import {
  isPriceCardError,
  isPriceCardNoPrice,
  isPriceCardPriced,
  createScanPricer,
} from "../parsers/price.js";
import { persistMarketObservations } from "../services/market-observations.js";

import { isGemSackDescription, isLooseGemDescription, getCardGameAppid, getCardGameName, getCommunityItemType, getCommunityItemCategory, getDescriptionImageUrl, getDescriptionColor, getAssetAmount, parseGemValueFromDescription, parseGooValueParams, getDescriptionKey, isPointsShopCommunityItemDescription } from "../parsers/inventory.js";

import { getGemSackSellerNetCents } from "../utils/market-fees.js";

import { applyItemRecommendation } from "../services/item-recommendation.js";
import { isItemCollected } from "../services/item-collection.js";

import {
  isPriceOverviewProbeBlocked,
  updateAllActionStates,
  updateSurplusActionState,
} from "../ui/action-state.js";

import { grindStatus } from "../status-controllers.js";
import { enableTileDragSelection } from "../ui/checkbox-drag.js";
import { appendInventoryTileText, createInventoryTile, inventoryTileTitle, renderInventoryTiles, selectInventoryTiles, createFrameScheduler } from "../utils/dom.js";
import { getInventoryResultKey as getGrindResultKey } from "../utils/selection.js";
import { getProcessingDecorationCategories, WINTER_SALE_APPID } from "../services/processing-mode.js";
import { createProcessingRefresh, limitProcessingUpdates, syncProcessingView } from "../ui/processing-view.js";
import {
  createRequestQueuePool,
  getHtmlRequestConcurrency,
  getOtherRequestConcurrency,
  runWithConcurrency,
} from "../utils/concurrency.js";

const { log: grindLog, setStatus: setGrindStatus, setProgress: setGrindProgress, hideProgress: hideGrindProgress } = grindStatus;

  let cachedBlacklistSource = null;
  let cachedBlacklistAppids = new Set();

  function readBlacklistAppids() {
    const source = state.cfg.blacklist || "";
    if (source !== cachedBlacklistSource) {
      cachedBlacklistSource = source;
      cachedBlacklistAppids = new Set(
        source.split(",").map(value => value.trim()).filter(Boolean)
      );
    }
    return cachedBlacklistAppids;
  }

  export function isBlacklistedAppid(appid) {
    return !!appid && readBlacklistAppids().has(String(appid));
  }

  function addGrindItem(groupMap, candidate, gemValue) {
    const { key, appid, marketHashName, asset, description, assetAmount, pointsShop, category } = candidate;
    let item = groupMap.get(key);
    if (!item) {
      item = {
        category,
        appid,
        gameName: getCardGameName(description),
        type: getCommunityItemType(description),
        itemName: String(description.name || marketHashName || "未知物品").trim(),
        publisherFeeRate: description.market_fee,
        marketHashName,
        imageUrl: getDescriptionImageUrl(description, category === "background" ? "256fx144f" : undefined),
        nameColor: getDescriptionColor(description, "name_color"),
        backgroundColor: getDescriptionColor(description, "background_color"),
        gemValue,
        quantity: 0,
        descriptionKey: getDescriptionKey(description),
        assets: [],
      };
      groupMap.set(key, item);
    }
    if (gemValue > item.gemValue) item.gemValue = gemValue;
    if (!item.gameName) item.gameName = getCardGameName(description);

    item.quantity += assetAmount;
    item.assets.push({
      assetid: String(asset.assetid || ""),
      contextid: String(asset.contextid || "6"),
      amount: assetAmount,
      originalAmount: assetAmount,
      pendingQuantity: asset.pendingQuantity,
      marketable: Number(description.marketable) === 1,
      tradable: Number(description.tradable) === 1,
      pointsShop,
    });
  }

  function selectDuplicateSurplusItem(item, reserveCopies, preferPointsShop) {
    const sourceAssets = item.assets;
    const inventoryCount = item.quantity;
    const pendingQuantity = sourceAssets.reduce((sum, asset) => sum + (asset.pendingQuantity || 0), 0);
    const available = inventoryCount - pendingQuantity;
    const keepPointsCopy = preferPointsShop && available > 1 && sourceAssets.some(asset => asset.pointsShop);
    const reservedCount = Math.min(available, Math.max(reserveCopies, Number(keepPointsCopy)));
    let remaining = available - reservedCount;
    if (!remaining && !pendingQuantity) return null;

    const assets = [...sourceAssets]
      .sort((left, right) => {
        const marketCompare = Number(right.marketable) - Number(left.marketable);
        if (marketCompare) return marketCompare;
        const tradeCompare = Number(right.tradable) - Number(left.tradable);
        if (tradeCompare) return tradeCompare;
        if (preferPointsShop) {
          // Surplus assets are taken from the front; keep point-shop copies at the end.
          const pointsCompare = Number(left.pointsShop) - Number(right.pointsShop);
          if (pointsCompare) return pointsCompare;
        }
        return String(left.assetid || "").localeCompare(String(right.assetid || ""), "en");
      })
      .flatMap(asset => {
        const pending = asset.pendingQuantity || 0;
        const amount = Math.min(Math.max(0, Number(asset.amount) - pending || 0), remaining);
        remaining -= amount;
        return amount || pending ? [{ ...asset, amount: amount + pending }] : [];
      });
    const usableAssets = preferPointsShop
      ? assets.filter(asset => !asset.pointsShop)
      : assets;
    const quantity = usableAssets.reduce((sum, asset) => sum + asset.amount, 0);
    if (quantity <= 0) return null;

    return summarizeProcessingItem({
      ...item,
      inventoryCount,
      reservedCount,
      quantity,
      assets: usableAssets,
    });
  }

  export async function loadGrindInventoryItems(steamId, queue, snapshot) {
    const groupMap = new Map();
    const candidates = [];
    const inventoryCounts = new Map();
    const pendingGroups = new Set();
    const gemValues = new Map();
    const reserveCopies = Math.max(0, Math.floor(Number(state.cfg.grindReserveCopies) || 0));
    const preferPointsShopItems = !!state.cfg.grindIncludePointsShopItems;
    const itemCategories = getProcessingDecorationCategories(state.cfg.surplusItemMode);
    const eventOnly = state.cfg.surplusItemMode === "event";
    let totalInventoryCount = 0;
    let totalAssetsSeen = 0;
    const skipped = {
      noGemValue: 0,
      blacklisted: 0,
      gems: 0,
      pointsShop: 0,
      reserved: 0,
    };

    for await (const inventoryPage of readInventoryPages(steamId, queue, {
      snapshot,
      shouldStop: () => state.grindStopRequested,
      onPage: number => setGrindProgress(0, 1, `读取库存第 ${number} 页`),
    })) {
      totalInventoryCount = inventoryPage.totalInventoryCount || totalInventoryCount;
      const { assets, descriptions } = inventoryPage;
      totalAssetsSeen += assets.length;
      for (const asset of assets) {
        if (state.grindStopRequested) break;
        const description = descriptions.get(getDescriptionKey(asset));
        if (!description) continue;
        const assetAmount = getAssetAmount(asset);
        if (!assetAmount) continue;
        if (isGemSackDescription(description) || isLooseGemDescription(description)) {
          skipped.gems += assetAmount;
          continue;
        }
        const appid = getCardGameAppid(description);
        if (eventOnly && appid !== WINTER_SALE_APPID) continue;
        if (isBlacklistedAppid(appid)) {
          skipped.blacklisted += assetAmount;
          continue;
        }
        const category = getCommunityItemCategory(description);
        if (!itemCategories.includes(category)) {
          continue;
        }
        const pointsShop = isPointsShopCommunityItemDescription(description);
        if (pointsShop && !preferPointsShopItems) {
          skipped.pointsShop += assetAmount;
          continue;
        }
        const marketHashName = String(description.market_hash_name || "").trim();
        const key = `${appid || "0"}|${marketHashName || getDescriptionKey(description)}`;
        inventoryCounts.set(key, (inventoryCounts.get(key) || 0) + assetAmount);
        if (asset.pendingQuantity) pendingGroups.add(key);
        candidates.push({ key, appid, marketHashName, asset, description, assetAmount, pointsShop, category });
      }
    }
    await runWithConcurrency(candidates, getOtherRequestConcurrency(state.cfg), async candidate => {
      if (state.grindStopRequested) return;
      const { key, asset, description, assetAmount, pointsShop } = candidate;
      if (inventoryCounts.get(key) <= reserveCopies && !pendingGroups.has(key)) {
        skipped.reserved += assetAmount;
        return;
      }
      const gemValue = pointsShop || asset.pendingQuantity === assetAmount ? 0 : parseGemValueFromDescription(description)
        || await fetchItemTypeGemValue(parseGooValueParams(description), queue, gemValues);
      if (!gemValue && !pointsShop && !asset.pendingQuantity && Number(description.marketable) !== 1) skipped.noGemValue += assetAmount;
      else if (!isBlacklistedAppid(candidate.appid)) addGrindItem(groupMap, candidate, gemValue);
    });

    const items = [...groupMap.values()].flatMap(item => {
      const surplus = selectDuplicateSurplusItem(item, reserveCopies, preferPointsShopItems);
      skipped.reserved += surplus ? surplus.reservedCount : item.quantity;
      return surplus ? [surplus] : [];
    }).sort((left, right) => {
      const adviceCompare = Number(right.totalGems) - Number(left.totalGems);
      if (adviceCompare) return adviceCompare;
      const gameCompare = (left.gameName || "").localeCompare(right.gameName || "", "zh-CN");
      if (gameCompare) return gameCompare;
      return (left.itemName || "").localeCompare(right.itemName || "", "zh-CN");
    });

    return {
      items,
      totalInventoryCount,
      totalAssetsSeen,
      skipped,
    };
  }

  async function loadMarketableItems(app, steamId, queue) {
    const items = new Map();
    const contexts = Object.values(app.rgContexts).filter(context =>
      /^\d+$/.test(context.id) && !context.hide_context && Number(context.asset_count) !== 0
    );
    await runWithConcurrency(contexts, getOtherRequestConcurrency(state.cfg), async context => {
      const contextid = String(context.id);
      for await (const { assets, descriptions } of readInventoryPages(steamId, queue, {
        appid: String(app.appid), contextid, shouldStop: () => state.grindStopRequested,
      })) {
        for (const asset of assets) {
          const description = descriptions.get(getDescriptionKey(asset));
          const hash = description?.market_hash_name;
          const marketable = Number(description?.marketable) === 1;
          const originalAmount = getAssetAmount(asset);
          const amount = marketable ? originalAmount : asset.pendingQuantity;
          if (!hash || !amount || !asset.assetid) continue;
          let item = items.get(hash);
          if (!item) {
            item = {
              category: "market", marketAppid: String(app.appid), marketHashName: hash,
              gameName: app.name, itemName: description.name || hash, publisherFeeRate: description.market_fee,
              imageUrl: getDescriptionImageUrl(description), nameColor: getDescriptionColor(description, "name_color"),
              quantity: 0, assets: [],
            };
            items.set(hash, item);
          }
          item.assets.push({ assetid: String(asset.assetid), contextid, amount, originalAmount, marketable,
            pendingQuantity: asset.pendingQuantity });
          item.quantity += amount;
        }
      }
    });
    return [...items.values()].map(summarizeProcessingItem);
  }

  export function getVisibleGrindResults() {
    const categories = getProcessingDecorationCategories(state.cfg.surplusItemMode);
    return (state.grindResults || []).filter(item => {
      if (item.category === "market") return !!state.processingApp;
      const category = item.category || "background";
      if (!categories.includes(category)) return false;
      if (isItemCollected(item, category)) return false;
      if (state.cfg.surplusOnlyRecommended && !item.processed && item.recommendationKey !== "grind") return false;
      if (state.cfg.surplusOnlyMarketable && !item.marketableCount && !item.processed) return false;
      return true;
    });
  }

  export { getGrindResultKey };

  export function getSelectedGrindResults() {
    return (state.grindResults || []).filter(item =>
      !item.processed && state.selectedGrindResults.has(getGrindResultKey(item))
      && !isItemCollected(item, item.category || "background")
    );
  }

  export function setAllVisibleGrindSelection(selected) {
    const visible = getVisibleGrindResults();
    selectInventoryTiles(visible, state.selectedGrindResults, getGrindResultKey, selected);
    updateGrindSummary(visible);
  }

  export function updateGrindSummary(visible = getVisibleGrindResults()) {
    const row = document.getElementById("stch-surplus-summary-row");
    const summary = document.getElementById("stch-grind-summary");
    if (!row || !summary) return;
    if (visible.length === 0) {
      summary.textContent = "";
      syncProcessingView();
      return;
    }

    let visibleQuantity = 0, recommendedQuantity = 0, recommendedGems = 0;
    for (const item of visible) {
      visibleQuantity += item.quantity;
      if (!item.processed && item.recommendationKey === "grind") {
        recommendedQuantity += item.quantity;
        recommendedGems += item.totalGems;
      }
    }
    const gemPrice = state.grindGemPrice || {};
    const priceText = gemPrice.priceCents
      ? `宝石袋 ${formatMoney(gemPrice.priceCents)} / 税后 ${formatMoney(getGemSackSellerNetCents(gemPrice.priceCents))}`
      : "暂无宝石袋价格";
    summary.innerHTML =
      `显示 <b>${visible.length}</b> 种 / <b>${visibleQuantity}</b> 件` +
      selectionText(state.selectedGrindResults.size, " · ") +
      (state.processingApp ? "" : ` · 建议分解 <b>${recommendedQuantity}</b> 件 · <b>${formatInt(recommendedGems)}</b> 宝石 · ${priceText}`);
    syncProcessingView();
  }

  const scheduleGrindSelection = createFrameScheduler(() => {
    updateGrindSummary();
    updateSurplusActionState();
  });

  export function renderGrindResults(changed) {
    const list = document.getElementById("stch-grind-list");
    if (!list) return;
    if (getProcessingMode() === "booster") {
      renderBoosters(list, state.grindResults);
      syncProcessingView();
      updateSurplusActionState();
      return;
    }
    enableTileDragSelection(list, {
      isSelected: tile => state.selectedGrindResults?.has(tile.dataset.key),
      setSelected: (tile, selected) => {
        if (selected) state.selectedGrindResults.add(tile.dataset.key);
        else state.selectedGrindResults.delete(tile.dataset.key);
      },
      onSelectionChange: scheduleGrindSelection,
    });

    const visible = getVisibleGrindResults();
    renderInventoryTiles(list, visible, state.selectedGrindResults, getGrindResultKey, (item, key) => {
      const marketText = item.priceCents
        ? formatMoney(item.priceCents)
        : item.marketHashName && item.marketableCount > 0
          ? "无价"
          : "不可售";
      const marketTitle = item.priceCents
        ? `${item.priceSource || "市场价"}；卖出税后约 ${formatMoney(item.marketNetCents)}`
        : item.recommendationReason || "";
      const breakEvenText = item.breakEvenPriceCents
        ? formatMoney(item.breakEvenPriceCents)
        : "—";

      const saleOnly = item.category === "market";
      const label = item.itemName || item.marketHashName;
      const title = item.processed ? label : saleOnly ? `${item.itemName}\n可出售 ${item.quantity}` : [
        `${item.gameName || "未知游戏"} · ${item.itemName || item.marketHashName || "未知物品"}`,
        `类型 ${item.type || "物品"}；库存 ${item.inventoryCount}，保留 ${item.reservedCount}，多余 ${item.quantity}`,
        item.gemValue && `${item.gemValue} 宝石/件，共 ${formatInt(item.totalGems)} 宝石`,
        `市场 ${marketText}${marketTitle ? `；${marketTitle}` : ""}`,
        `分解临界 ${breakEvenText}`,
        item.recommendationReason ? `建议：${item.recommendationLabel || "—"}，${item.recommendationReason}` : "",
      ].filter(Boolean).join("\n");
      const tile = createInventoryTile({
        key,
        selected: state.selectedGrindResults?.has(key),
        title: inventoryTileTitle(item, title),
        imageUrl: item.imageUrl,
        label,
        volumeZero: item.volume === 0,
        nameColor: item.nameColor,
        backgroundColor: item.backgroundColor,
      });
      appendInventoryTileText(tile, "span", "stch-inv-badge", item.priceCents ? formatMoney(item.priceCents) : `x${item.quantity || item.processedQuantity}`, marketTitle || "数量");
      if (!saleOnly && !item.processed) {
        appendInventoryTileText(tile, "span", `stch-inv-badge stch-inv-badge-left ${item.recommendationClass || ""}`.trim(), item.recommendationLabel || "—", item.recommendationReason || "");
      }
      appendInventoryTileText(tile, "div", "stch-inv-name", label || "未知物品");

      return tile;
    }, changed);

    updateGrindSummary(visible);
    if (!state.surplusActionRunning) updateSurplusActionState();
  }

  export async function startGrindScan(options = {}) {
    if (isPriceOverviewProbeBlocked(state.surplusScanning || state.grindScanning)) return;

    if (location.hostname !== "steamcommunity.com") {
      grindLog("请在 Steam 社区徽章页或库存页使用物品处理", "warn");
      return;
    }

    const steamId = getSteamId();
    if (!steamId) {
      grindLog("未找到 SteamID，无法读取库存", "err");
      return;
    }

    state.grindScanning = true;
    state.grindStopRequested = false;
    state.grindResults = [];
    state.selectedGrindResults = new Set();
    state.grindGemPrice = null;
    const logBox = document.getElementById("stch-surplus-log");
    if (logBox && !options.preserveLog) logBox.innerHTML = "";
    renderGrindResults();
    updateAllActionStates();

    const cfg = state.cfg;
    const createQueue = scanQueueFactory(setGrindStatus, () => state.grindStopRequested);
    const htmlQueue = createRequestQueuePool(getHtmlRequestConcurrency(cfg), createQueue);
    const otherQueue = createRequestQueuePool(getOtherRequestConcurrency(cfg), createQueue);
    const stopQueues = () => {
      htmlQueue.stop();
      otherQueue.stop();
    };
    state.grindQueue = { stop: stopQueues };
    const refresh = createProcessingRefresh(htmlQueue, renderGrindResults);
    const marketRecords = [];
    const scanPrice = createScanPricer(marketRecords);

    try {
      setGrindProgress(0, 1, "正在读取库存");
      if (state.processingApp) {
        state.grindResults = await loadMarketableItems(state.processingApp, steamId, otherQueue);
        grindLog(state.grindStopRequested ? "已停止扫描" : `可出售物品 ${state.grindResults.length} 种`);
        return;
      }
      if (cfg.surplusItemMode === "booster") {
        state.grindResults = await scanBoosters(steamId, htmlQueue, otherQueue, setGrindProgress);
        if (state.grindStopRequested) grindLog("已停止扫描", "warn");
        else if (!state.grindResults.length) grindLog("库存中没有补充包", "info");
        return;
      }
      const inventory = await loadGrindInventoryItems(steamId, otherQueue, options.inventorySnapshot);
      if (state.grindStopRequested) {
        grindLog("已停止扫描", "warn");
        return;
      }

      const { noGemValue, reserved, pointsShop, blacklisted } = inventory.skipped;
      grindLog([
        `库存 ${inventory.totalInventoryCount || inventory.totalAssetsSeen} 件，候选 ${inventory.items.length} 种`,
        noGemValue && `无宝石值 ${noGemValue} 件`,
        reserved && `保留 ${reserved} 件`,
        pointsShop && `跳过点数商店物品 ${pointsShop} 件`,
        blacklisted && `黑名单 ${blacklisted} 件`,
      ].filter(Boolean).join(" · "), "ok");

      if (inventory.items.length === 0) {
        if (cfg.surplusItemMode !== "event") grindLog("没有可供分解估价的物品", "warn");
        return;
      }

      const toPrice = inventory.items.filter(item => !item.processed);
      state.grindResults = inventory.items.filter(item => item.processed);
      if (!toPrice.length) return;
      setGrindProgress(0, 1, "查询宝石袋价格");
      const gemPrice = await loadSidebarGemPrice(htmlQueue);
      state.grindGemPrice = gemPrice;
      if (!gemPrice.priceCents) grindLog("查不到宝石袋价格，本次检测无法比较出售和分解收益", "warn");
      const pricedCandidates = toPrice.filter(item => item.marketHashName && item.marketableCount > 0);
      let priced = 0;
      let failed = 0;

      let completed = 0;
      const priceProgress = limitProcessingUpdates(setGrindProgress);
      await runWithConcurrency(
        toPrice,
        getHtmlRequestConcurrency(cfg),
        async item => {
          if (state.grindStopRequested) return;
          priceProgress(
            completed,
            toPrice.length,
            `查价 ${completed + 1}/${toPrice.length} · ${item.itemName || item.marketHashName}`
          );

          if (item.marketHashName && item.marketableCount > 0) {
            const price = await scanPrice(item.marketHashName, htmlQueue);
            item.marketRecord = price.record;
            item.volume = price.record?.volume ?? null;
            if (isPriceCardPriced(price)) {
              item.priceCents = price.lowestSellCents;
              item.medianCents = price.medianCents;
              item.priceSource = price.priceSource === "lowest" ? "在售最低" : "成交中位价";
              priced++;
            } else if (isPriceCardNoPrice(price)) {
              item.priceSource = "无可用价格";
              item.priceLookupFailed = false;
            } else if (isPriceCardError(price)) {
              failed++;
              item.priceSource = "查价失败";
              item.priceLookupFailed = true;
            }
          } else {
            item.priceSource = "缺少市场信息";
            item.priceLookupFailed = true;
          }

          applyItemRecommendation(item, gemPrice.priceCents);
          state.grindResults.push(item);
          completed++;
          refresh();
        }
      );

      state.grindResults.sort((left, right) => {
        const recommendCompare = Number(right.recommendationKey === "grind") - Number(left.recommendationKey === "grind");
        if (recommendCompare) return recommendCompare;
        const gemCompare = right.totalGems - left.totalGems;
        if (gemCompare) return gemCompare;
        const gameCompare = (left.gameName || "").localeCompare(right.gameName || "", "zh-CN");
        if (gameCompare) return gameCompare;
        return (left.itemName || "").localeCompare(right.itemName || "", "zh-CN");
      });

      if (state.grindStopRequested) {
        grindLog("已停止扫描", "warn");
      } else {
        const recommended = state.grindResults.filter(item => item.recommendationKey === "grind");
        const recommendedQuantity = recommended.reduce((sum, item) => sum + item.quantity, 0);
        const recommendedGems = recommended.reduce((sum, item) => sum + item.totalGems, 0);
        grindLog(
          `扫描完成：查价 ${priced}/${pricedCandidates.length} 种，建议分解 ${recommended.length} 种 / ${recommendedQuantity} 件 / ${formatInt(recommendedGems)} 宝石`
          + (failed ? `，查价失败 ${failed} 种` : ""),
          failed ? "warn" : "ok"
        );
      }
    } catch (error) {
      if (!state.grindStopRequested) {
        grindLog(`扫描中断: ${error?.message || error?.status || error}`, "err");
      }
    } finally {
      stopQueues();
      persistMarketObservations(marketRecords);
      state.grindQueue = null;
      state.grindScanning = false;
      state.grindStopRequested = false;
      hideGrindProgress();
      setGrindStatus(null);
      renderGrindResults();
      updateAllActionStates();
    }
  }

  export function requestGrindStop() {
    if (!state.grindScanning) return;
    state.grindStopRequested = true;
    state.grindQueue?.stop();
    grindLog("正在停止扫描…", "warn");
    updateSurplusActionState();
  }
