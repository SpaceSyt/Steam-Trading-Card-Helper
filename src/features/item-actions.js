import { showConfirmation } from "../ui/confirmation.js";
import { limitProcessingUpdates } from "../ui/processing-view.js";

import { getProcessingMode, state } from "../state.js";
import { roundMarketAmount } from "../services/currency.js";
import { unsafeWindow } from "../globals.js";
import { getActiveOrderPricingProfile } from "../config.js";
import { calculateAutomaticSellPrice } from "../services/order-wall.js";
import { pricingFoil } from "../utils/badge.js";

import { RequestQueue } from "../request/queue.js";

import { priceCard } from "../parsers/price.js";
import { getAssetAmount } from "../parsers/inventory.js";
import { persistMarketObservations } from "../services/market-observations.js";

import { getBuyerPriceForSellerReceive, getSellerReceiveForBuyerPrice } from "../utils/market-fees.js";

import { formatInt, formatMoney } from "../utils/format.js";

import { getProfileUrl, getSessionId, getSteamId } from "../utils/steam.js";

import { createTextSpan } from "../utils/dom.js";

import {
  isPriceOverviewProbeBlocked,
  isSharedActionBusy,
  updateAllActionStates,
} from "../ui/action-state.js";

import { surplusStatus, grindStatus } from "../status-controllers.js";

import { fetchHighestBuyPrice, fetchMarketOrderDepth, getOrderCurrencyContext, getOrderWalletRules, isMarketQuoteFresh } from "../services/market-orders.js";
import { getOrderPriceSourceLabel } from "../ui/pricing-controls.js";

import { getSelectedSurplusResults, renderSurplusResults } from "./surplus.js";

import { getSelectedGrindResults, renderGrindResults } from "./grind.js";
import { isItemCollectionHealthy } from "../services/item-collection.js";
import { applyItemRecommendation } from "../services/item-recommendation.js";
import { recordProcessedAsset } from "../services/processed-assets.js";
import {
  createRequestQueuePool,
  getHtmlRequestConcurrency,
  getOtherRequestConcurrency,
  runWithConcurrency,
} from "../utils/concurrency.js";
import {
  processingModeIncludesCards,
  processingModeIncludesDecorations,
} from "../services/processing-mode.js";

  function getSelectedGroups(mode) {
    if (mode === "market") return getSelectedGrindResults();
    return [
      ...(processingModeIncludesCards(mode) ? getSelectedSurplusResults() : []),
      ...(processingModeIncludesDecorations(mode) ? getSelectedGrindResults() : []),
    ];
  }

  function markProcessed(steamId, item, asset, amount) {
    recordProcessedAsset(steamId, item, asset, amount);
    if (!item.processed && item.category !== "market") applyItemRecommendation(item, item.gemSackPriceCents);
    if (item.category === "card") renderSurplusResults(item);
    else renderGrindResults(item);
  }

  function sellCandidates(mode, skipped) {
    const groups = [];
    for (const item of getSelectedGroups(mode)) {
      const assets = [];
      let quantity = 0;
      for (const asset of item.assets || []) {
        if (asset.processed || !asset.assetid || !asset.marketable) continue;
        const amount = getAssetAmount(asset, item.category === "card" ? "selectedAmount" : "amount");
        if (!amount) { skipped.invalidQuantity++; continue; }
        assets.push({ source: asset, amount });
        quantity += amount;
      }
      if (!item.marketHashName) { skipped.missingHash++; continue; }
      if (!quantity) { skipped.unmarketable++; continue; }
      groups.push({
        row: item,
        marketAppid: item.marketAppid || "753",
        gameName: item.gameName || "",
        itemName: item.cardName || item.itemName || item.marketHashName || "未知物品",
        marketHashName: item.marketHashName || "",
        publisherFeeRate: item.publisherFeeRate,
        quantity,
        assets,
      });
    }
    return groups;
  }

  async function getSellBasePrice(group, profile, queue, ui, index, total, cache, marketRecords) {
    const isFoil = group.row.category === "card" && Number(group.marketAppid) === 753
      ? pricingFoil(group.marketHashName, group.row.isFoil) : undefined;
    const key = JSON.stringify([group.marketAppid, group.marketHashName, group.publisherFeeRate, isFoil]);
    if (cache.has(key)) return cache.get(key);

    const request = (async () => {
      const { priceSource } = profile;
      if (profile.automatic) {
        ui.setStatus(`读取出售价格 ${index + 1}/${total}: ${group.itemName}`);
        const depth = await fetchMarketOrderDepth(group.marketHashName, queue, {
          appid: group.marketAppid,
          sell: true,
          onRecord: record => marketRecords.push(record),
        });
        return calculateAutomaticSellPrice(depth, {
          experimentalPricing: profile.experimentalPricing,
          pricingBias: profile.pricingBias,
          isFoil,
          feeContext: profile.feeContext,
          strategy: priceSource,
          strategyRule: profile.strategyRule,
          minimumPriceMinor: profile.minimumBuyerMinor,
          incrementMinor: profile.incrementMinor,
        });
      }
      const field = priceSource === "highest" ? "highestBuyMinor" : "lowestSellMinor";
      const record = group.row.marketRecord;
      if (record?.currencyId === profile.currencyId && record.appid === group.marketAppid
        && record.marketHashName === group.marketHashName && isMarketQuoteFresh(record.observedAt) && record[field] > 0) {
        return record[field];
      }
      if (priceSource === "highest") {
        ui.setStatus(`读取求购最高 ${index + 1}/${total}: ${group.itemName}`);
        return fetchHighestBuyPrice(group.marketHashName, queue, {
          appid: group.marketAppid,
          fallbackToAsk: true,
          persistMarketCache: false,
          onRecord: record => marketRecords.push(record),
        });
      }
      ui.setStatus(`读取出售参考价 ${index + 1}/${total}: ${group.itemName}`);
      const price = await priceCard(group.marketHashName, queue, {
        appid: group.marketAppid,
        persistMarketCache: false,
      });
      if (price.record) {
        marketRecords.push(price.record);
        group.row.marketRecord = price.record;
      }
      return price.record?.[field] || null;
    })();
    cache.set(key, request);
    return request;
  }

  export async function buildSellPlan(mode, ui, queue) {
    const currency = await getOrderWalletRules(queue);
    const profile = getActiveOrderPricingProfile(state.cfg, state.sellAutomaticPricingDraft, true);
    const { priceSource } = profile;
    const adjustmentCents = Math.round(profile.adjustment * 100);
    const priceCache = new Map();
    const marketRecords = [];
    const skipped = {
      missingHash: 0,
      unmarketable: 0,
      missingPrice: 0,
      clamped: 0,
      failedPrice: 0,
      invalidQuantity: 0,
    };
    const candidates = sellCandidates(mode, skipped);
    const plan = new Array(candidates.length);

    await runWithConcurrency(
      candidates,
      getHtmlRequestConcurrency(state.cfg),
      async (group, index) => {
        const feeContext = group.publisherFeeRate == null ? currency : { ...currency, publisherFeeRate: group.publisherFeeRate };
        const minimumBuyerCents = getBuyerPriceForSellerReceive(currency.marketMinimumMinor, feeContext);
        if (!(minimumBuyerCents > 0)) { skipped.missingPrice++; return; }
        let basePriceCents = null;
        let quote = null;
        try {
          quote = await getSellBasePrice(
            group,
            { ...profile, currencyId: currency.currencyId, minimumBuyerMinor: minimumBuyerCents, incrementMinor: currency.incrementMinor, feeContext },
            queue,
            ui,
            index,
            candidates.length,
            priceCache,
            marketRecords
          );
          basePriceCents = profile.automatic ? quote?.finalPriceMinor : quote;
        } catch (error) {
          skipped.failedPrice++;
          ui.log(`  ${group.itemName}: ${error?.message || error}，已跳过`, "warn");
        }
        if (!basePriceCents || (priceSource === "highest" && basePriceCents < minimumBuyerCents)) {
          skipped.missingPrice++;
          return;
        }

        const targetBuyerCents = basePriceCents + adjustmentCents;
        const clampedBuyerCents = Math.max(minimumBuyerCents, roundMarketAmount(targetBuyerCents, currency));
        if (targetBuyerCents < minimumBuyerCents || quote?.wasMinimumClamped) skipped.clamped++;
        let sellerReceiveCents = getSellerReceiveForBuyerPrice(clampedBuyerCents, feeContext);
        if (sellerReceiveCents <= 0) {
          skipped.missingPrice++;
          return;
        }
        let unitBuyerCents = getBuyerPriceForSellerReceive(sellerReceiveCents, feeContext);
        if (profile.automatic && unitBuyerCents < clampedBuyerCents) {
          const nextNet = sellerReceiveCents + currency.incrementMinor;
          const nextPrice = getBuyerPriceForSellerReceive(nextNet, feeContext);
          // At a fee gap, move up only to clear a bid or gain proceeds without losing queue position.
          const canRaise = priceSource === "conservative" && profile.strategyRule.noWallOffsetMinor >= 0
            && nextPrice <= clampedBuyerCents + currency.incrementMinor
            && !quote.detection.isolation.levels.some(level =>
              level.priceMinor > unitBuyerCents && level.priceMinor <= nextPrice);
          if (unitBuyerCents < quote.buyGuardMinor || canRaise) {
            sellerReceiveCents = nextNet;
            unitBuyerCents = nextPrice;
          }
        }
        plan[index] = {
          ...group,
          currencyId: currency.currencyId,
          priceSource,
          basePriceCents,
          targetBuyerCents,
          unitBuyerCents,
          sellerReceiveCents,
          totalBuyerCents: unitBuyerCents * group.quantity,
          totalReceiveCents: sellerReceiveCents * group.quantity,
        };
      }
    );

    persistMarketObservations(marketRecords);
    return { plan: plan.filter(Boolean), skipped, priceSource, adjustmentCents, automatic: profile.automatic };
  }

  function getProfileActionBaseUrl() {
    const profileUrl = getProfileUrl();
    if (profileUrl) return profileUrl;
    const steamId = getSteamId();
    return steamId ? `https://steamcommunity.com/profiles/${steamId}` : "";
  }

  function gemRequest(asset) {
    const baseUrl = getProfileActionBaseUrl();
    const sessionId = getSessionId();
    if (!baseUrl) throw new Error("未找到 Steam 个人资料地址");
    if (!sessionId) throw new Error("无法读取 Steam 登录信息，请刷新页面");
    return { baseUrl, params: {
      sessionid: sessionId, appid: asset.row.appid,
      assetid: asset.source.assetid, contextid: asset.source.contextid || "6",
    } };
  }

  async function buildGemPlan(mode, ui, queue) {
    const skipped = {
      incomplete: 0,
      partialStack: 0,
      noGooValue: 0,
      invalidQuantity: 0,
    };
    const candidates = [];
    for (const row of getSelectedGroups(mode)) {
      if (row.category === "market") continue;
      const isCard = row.category === "card";
      for (const source of row.assets || []) {
        if (source.processed) continue;
        const amount = getAssetAmount(source, isCard ? "selectedAmount" : "amount");
        const stack = getAssetAmount(source, isCard ? "amount" : "originalAmount");
        if (!amount || !stack) { skipped.invalidQuantity++; continue; }
        if (!source.assetid || !/^\d+$/.test(row.appid)) { skipped.incomplete++; continue; }
        if (amount < stack) { skipped.partialStack++; continue; }
        candidates.push({ row, source, amount, itemName: row.cardName || row.itemName || row.marketHashName || "未知物品" });
      }
    }
    const plan = new Array(candidates.length);

    await runWithConcurrency(
      candidates,
      getOtherRequestConcurrency(state.cfg),
      async (asset, index) => {
        try {
          const { baseUrl, params } = gemRequest(asset);
          ui.setStatus(`读取宝石值 ${index + 1}/${candidates.length}: ${asset.itemName}`);
          const { data } = await queue.fetch(`${baseUrl}/ajaxgetgoovalue/?${new URLSearchParams(params)}`);
          const gooValueExpected = parseInt(data?.goo_value, 10);
          if (!(gooValueExpected > 0)) throw new Error(data?.message || "Steam 未返回可分解宝石值");
          plan[index] = { ...asset, gooValueExpected };
        } catch (error) {
          skipped.noGooValue++;
          ui.log(`  ${asset.itemName}: ${error?.message || error}，已跳过`, "warn");
        }
      }
    );
    return { plan: plan.filter(Boolean), skipped };
  }

  async function postInventoryAction(url, params, fallback) {
    const response = await window.fetch(url, {
      method: "POST", credentials: "include", body: new URLSearchParams(params),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && (data?.success === true || data?.success === 1 || data?.success === "1")) return data;
    throw new Error(data?.message || data?.strError || data?.error || data?.strHTML || `${fallback} (${response.status})`);
  }

  async function sellAsset(asset) {
    const sessionId = getSessionId();
    if (!sessionId) throw new Error("无法读取 Steam 登录信息，请刷新页面");
    const walletId = unsafeWindow.g_rgWalletInfo?.wallet_currency;
    if (asset.item.currencyId !== getOrderCurrencyContext().currencyId || (walletId != null && Number(walletId) !== asset.item.currencyId)) {
      throw new Error("钱包币种已改变，请重新查价");
    }
    return postInventoryAction("https://steamcommunity.com/market/sellitem/", {
      sessionid: sessionId,
      appid: asset.item.marketAppid,
      contextid: asset.source.contextid || "6",
      assetid: asset.source.assetid,
      amount: String(asset.amount),
      price: String(asset.item.sellerReceiveCents),
    }, "出售失败");
  }

  async function grindAsset(asset) {
    const { baseUrl, params } = gemRequest(asset);
    return postInventoryAction(`${baseUrl}/ajaxgrindintogoo/`, {
      ...params,
      goo_value_expected: String(asset.gooValueExpected),
    }, "转化宝石失败");
  }

  function showProcessingConfirmation(options) {
    return showConfirmation(options, list => {
      options.rows.forEach(rowInfo => {
        const row = document.createElement("div");
        row.className = `stch-order-item stch-processing-dialog-item ${options.rowClass || ""}`.trim();
        rowInfo.forEach(text => row.appendChild(createTextSpan("", text)));
        list.appendChild(row);
      });
    });
  }

  function showSellConfirmation(planData) {
    const { plan, skipped, priceSource, adjustmentCents } = planData;
    const totalQuantity = plan.reduce((sum, item) => sum + item.quantity, 0);
    const totalBuyerCents = plan.reduce((sum, item) => sum + item.totalBuyerCents, 0);
    const totalReceiveCents = plan.reduce((sum, item) => sum + item.totalReceiveCents, 0);
    const adjustmentText = adjustmentCents >= 0
      ? `+${formatMoney(adjustmentCents)}`
      : formatMoney(adjustmentCents);
    const notes = [];
    if (skipped.missingHash) notes.push(`${skipped.missingHash} 项缺少市场标识`);
    if (skipped.unmarketable) notes.push(`${skipped.unmarketable} 项不可出售`);
    if (skipped.missingPrice) notes.push(`${skipped.missingPrice} 项缺少所选价格`);
    if (skipped.failedPrice) notes.push(`${skipped.failedPrice} 项查价失败`);
    if (skipped.invalidQuantity) notes.push(`${skipped.invalidQuantity} 项数量无效，已跳过`);
    if (skipped.clamped) {
      notes.push(`${skipped.clamped} 项已调整到物品最低售价`);
    }

    return showProcessingConfirmation({
      title: "确认出售",
      rowClass: "sell",
      confirmLabel: "上架出售",
      summaryHtml:
        `上架 <b>${plan.length}</b> 项，共 <b>${totalQuantity}</b> 件，买家共付 <b>${formatMoney(totalBuyerCents)}</b> · ` +
        `税后到手约 <b>${formatMoney(totalReceiveCents)}</b><br>` +
        `价格基准 <b>${getOrderPriceSourceLabel(priceSource)}</b>` +
        (planData.automatic || priceSource === "highest" ? "" : ` · 售价调整 <b>${adjustmentText}</b>`),
      rows: plan.map(item => [
        `${item.gameName ? `${item.gameName} · ` : ""}${item.itemName}`,
        `${item.quantity} 件`,
        `买家 ${formatMoney(item.unitBuyerCents)}`,
        `到手 ${formatMoney(item.sellerReceiveCents)}`,
      ]),
      note:
        [...notes, "可能需要手机确认"].join(" · "),
    });
  }

  function incompleteItemsMessage(count) {
    return `${count} 项物品信息不完整，已跳过`;
  }

  function showGemConfirmation(planData) {
    const { plan, skipped } = planData;
    const totalGems = plan.reduce((sum, item) => sum + item.gooValueExpected, 0);
    const notes = [];
    if (skipped.incomplete) notes.push(incompleteItemsMessage(skipped.incomplete));
    if (skipped.partialStack) notes.push(`${skipped.partialStack} 项只选了部分数量，已跳过。Steam 只支持整组分解`);
    if (skipped.noGooValue) notes.push(`${skipped.noGooValue} 项无法确定分解所得宝石数`);
    if (skipped.invalidQuantity) notes.push(`${skipped.invalidQuantity} 项数量无效，已跳过`);

    return showProcessingConfirmation({
      title: "确认转化宝石",
      rowClass: "gem",
      confirmLabel: "转化宝石",
      danger: true,
      summaryHtml:
        `本次分解 <b>${plan.length}</b> 项 · 预计获得 <b>${formatInt(totalGems)}</b> 宝石`,
      rows: plan.map(item => [
        `${item.row.gameName ? `${item.row.gameName} · ` : ""}${item.itemName}`,
        `${formatInt(item.gooValueExpected)} 宝石`,
      ]),
      note:
        [...notes, "分解后无法恢复物品"].join(" · "),
    });
  }

  async function submitProcessing(sell) {
    const mode = getProcessingMode();
    const ui = mode === "card" ? surplusStatus : grindStatus;
    if (sell ? isPriceOverviewProbeBlocked(state.surplusActionRunning) : mode === "market" || isSharedActionBusy()) return;
    if (!isItemCollectionHealthy()) {
      ui.log(sell ? "收藏数据损坏，已停止出售" : "收藏数据损坏，已停止分解", "err");
      return;
    }
    if (!getSelectedGroups(mode).length) {
      ui.log(sell ? "请先选择要出售的物品" : "请先选择要分解的物品", "warn");
      return;
    }

    state.surplusActionRunning = true;
    updateAllActionStates();
    const concurrency = sell ? getHtmlRequestConcurrency(state.cfg) : getOtherRequestConcurrency(state.cfg);
    const queue = createRequestQueuePool(concurrency, () =>
      new RequestQueue(state, ui.setStatus, ui.log, { stopPredicate: () => false })
    );
    let errorStatus = null;
    let submitted = 0;
    let failed = 0;
    try {
      ui.log(sell ? "正在计算售价" : "正在计算分解所得宝石", "info");
      const preview = { ...ui, setStatus: limitProcessingUpdates(ui.setStatus) };
      const planData = await (sell ? buildSellPlan : buildGemPlan)(mode, preview, queue);
      ui.setStatus(null);
      if (!planData.plan.length) {
        errorStatus = sell ? "所选物品均无法出售" : "所选物品均无法分解";
        if (planData.skipped.incomplete) errorStatus = incompleteItemsMessage(planData.skipped.incomplete);
        ui.log(errorStatus, "warn");
        return;
      }
      if (!await (sell ? showSellConfirmation : showGemConfirmation)(planData)) return;

      const assets = sell
        ? planData.plan.flatMap(item => item.assets.map(asset => ({ ...asset, item })))
        : planData.plan;
      const steamId = getSteamId();
      for (let index = 0; index < assets.length; index++) {
        const asset = assets[index];
        const item = sell ? asset.item : asset;
        ui.setStatus(sell ? `上架出售 ${index + 1}/${assets.length}: ${item.itemName}`
          : `转化宝石 ${index + 1}/${assets.length}: ${item.itemName}`);
        try {
          let detail;
          if (sell) {
            const result = await sellAsset(asset);
            const confirmation = result.requires_confirmation || result.needs_mobile_confirmation ? "，等待手机确认" : "";
            detail = `  ✓ ${item.itemName} x${asset.amount}: 买家 ${formatMoney(item.unitBuyerCents)} / 到手 ${formatMoney(item.sellerReceiveCents)}${confirmation}`;
          } else {
            await grindAsset(asset);
            detail = `  ✓ ${item.itemName}: ${formatInt(asset.gooValueExpected)} 宝石`;
          }
          submitted++;
          markProcessed(steamId, item.row, asset.source, asset.amount);
          ui.log(detail, "ok");
        } catch (error) {
          failed++;
          ui.log(sell ? `  ✗ ${item.itemName} x${asset.amount}: ${error?.message || error}`
            : `  ✗ ${item.itemName}: ${error?.message || error}`, "err");
        }
        if (index + 1 < assets.length) await new Promise(resolve => setTimeout(resolve, 500));
      }
      const finalStatus = sell ? `上架成功 ${submitted}，失败 ${failed}` : `分解成功 ${submitted}，失败 ${failed}`;
      ui.log(finalStatus, failed ? "warn" : "ok");
      if (failed) errorStatus = finalStatus;
    } catch (error) {
      errorStatus = sell ? `无法上架出售: ${error?.message || error}` : `无法转化宝石: ${error?.message || error}`;
      ui.log(errorStatus, "err");
    } finally {
      queue.stop();
      state.surplusActionRunning = false;
      ui.setStatus(errorStatus);
      updateAllActionStates();
    }
  }

  export const submitSelectedProcessingSell = () => submitProcessing(true);
  export const submitSelectedProcessingGems = () => submitProcessing(false);
