import { fetchActiveBuyOrderSnapshot, fetchHighestBuyPrice, fetchMarketOrderDepth, getCurrencyMarketKey, getOrderCurrencyContext, getOrderWalletRules, getPendingOrderExpectedQuantity, isNoBuyOrdersError } from "../services/market-orders.js";
import { roundMarketAmount } from "../services/currency.js";
import { getOrderPriceSourceLabel } from "../ui/pricing-controls.js";
import { showConfirmation } from "../ui/confirmation.js";

import { state } from "../state.js";

import { RequestQueue } from "../request/queue.js";

import { formatMoney } from "../utils/format.js";

import { getMarketMinimumPriceCents, getSessionId, getSteamId } from "../utils/steam.js";

import { getBadgeTargetLevel } from "../utils/badge.js";

import { getMultibuyQuantity } from "./multibuy.js";

import { getActiveOrderPricingProfile } from "../config.js";
import { calculateAutomaticBuyPrice } from "../services/order-wall.js";

import { upsertOrderResult, getCachedOrderResult } from "../services/order-cache.js";
import { renderOrderResults } from "../ui/render.js";

import { getSelectedResults, getSelectedOrderResults, refreshResultInfo } from "../services/result-info.js";

import {
  isPriceOverviewProbeBlocked,
  updateAllActionStates,
} from "../ui/action-state.js";

import { scanStatus, orderStatus, orderLog } from "../status-controllers.js";

import { createTextSpan } from "../utils/dom.js";
import { createRequestQueuePool, getHtmlRequestConcurrency, runWithConcurrency } from "../utils/concurrency.js";

import { unsafeWindow } from "../globals.js";
import { persistMarketObservations } from "../services/market-observations.js";

const { log, setStatus } = scanStatus;

const { setStatus: setOrderStatus } = orderStatus;

function describeOrderError(error) {
  if (Number(error?.status) > 0) return `HTTP ${error.status}`;
  return error?.message || error?.error
    || (typeof error === "string" ? error : "网络请求失败");
}

  export async function addManualOrderAppid() {
    if (isPriceOverviewProbeBlocked(state.orderActionRunning)) return;
    const input = document.getElementById("stch-order-appid");
    const appid = String(input?.value || "").trim();
    if (!/^\d+$/.test(appid)) {
      setOrderStatus("请输入有效的 AppID，例如 4761370");
      return;
    }

    const isFoil = !!document.getElementById("stch-order-manual-foil")?.checked;
    const existing = getCachedOrderResult({ appid, isFoil });
    state.orderActionRunning = true;
    updateAllActionStates();

    const cfg = state.cfg;
    const queue = createRequestQueuePool(getHtmlRequestConcurrency(cfg), () => new RequestQueue(
      cfg.requestInterval,
      state,
      setOrderStatus,
      orderLog,
      { stopPredicate: () => false }
    ));

    try {
      setOrderStatus(`读取 ${appid}${isFoil ? " 闪卡" : ""}`);
      orderLog(`[${appid}] 开始读取${isFoil ? "闪卡" : "普通卡"}卡牌页并查价`, "info");
      const info = await refreshResultInfo(
        { appid, isFoil, gameName: existing?.gameName || "" },
        queue
      );
      if (!upsertOrderResult(info, { select: true })) throw new Error("钱包币种已改变，请重新查价");
      renderOrderResults();
      if (input) input.value = "";
      orderLog(`已加入：${info.gameName || appid}`, "ok");
    } catch (error) {
      orderLog(`[${appid}] 加入失败: ${error?.message || error}`, "err");
    } finally {
      queue.stop();
      state.orderActionRunning = false;
      updateAllActionStates();
    }
  }

  export async function loadActiveBuyOrders(queue = null) {
    const snapshot = await fetchActiveBuyOrderSnapshot(queue);
    if (snapshot.diagnostics.length > 0) {
      throw new Error(`无法完整解析现有 Steam 订购单（${snapshot.diagnostics.length} 项）`);
    }
    const orders = new Map();
    snapshot.orders.filter(order => order.appid === "753").forEach(order => {
      const current = orders.get(order.marketHashName) || { quantity: 0, orderIds: [] };
      current.quantity += order.remainingQuantity;
      current.orderIds.push(order.orderId);
      orders.set(order.marketHashName, current);
    });
    return orders;
  }

  async function fetchParallelOrderPricing(candidates, pricingProfile, marketRecords) {
    if (!state.cfg.parallelOrderPricingEnabled) return null;
    if (!pricingProfile.automatic && pricingProfile.priceSource !== "highest") return null;

    const marketHashNames = [...new Set(candidates.map(({ card }) => card.marketHashName))];
    const results = new Map();
    await runWithConcurrency(
      marketHashNames,
      getHtmlRequestConcurrency(state.cfg),
      async marketHashName => {
        try {
          const value = pricingProfile.automatic
            ? await fetchMarketOrderDepth(marketHashName, null, {
              onRecord: record => marketRecords.push(record),
            })
            : await fetchHighestBuyPrice(marketHashName, null, {
              persistMarketCache: false,
              onRecord: record => marketRecords.push(record),
            });
          results.set(marketHashName, { value });
        } catch (error) {
          results.set(marketHashName, { error });
        }
      }
    );
    return results;
  }

  export async function buildBuyOrderPlan(selected, activeOrders, ui = {}) {
    const statusFn = ui.setStatus || setStatus;
    const logFn = ui.log || log;
    const pricingProfile = getActiveOrderPricingProfile(
      state.cfg,
      state.automaticPricingDraft
    );
    const priceSource = pricingProfile.priceSource;
    const adjustmentValue = pricingProfile.adjustment;
    const adjustmentCents = Math.round(
      (Number.isFinite(adjustmentValue) ? adjustmentValue : 0) * 100
    );
    const currencyContext = await getOrderWalletRules(ui.queue);
    const minimumCents = getMarketMinimumPriceCents(currencyContext);
    if (!Number.isSafeInteger(minimumCents) || minimumCents <= 0) {
      throw new Error("无法确认当前币种的 Steam 市场最低价");
    }
    const plan = [];
    const skipped = {
      covered: 0,
      notNeeded: 0,
      missingPrice: 0,
      missingHash: 0,
      clamped: 0,
      minimumClamped: 0,
      sellGuardClamped: 0,
      minimumPriceFallback: 0,
    };
    const candidates = [];
    const marketRecords = [];
    let firstPricingError = "";

    for (const info of selected) {
      if (info.currencyId != null && info.currencyId !== currencyContext.currencyId) throw new Error("钱包币种已改变，请重新查价");
      for (const card of info.cards) {
        if (card.currencyId != null && card.currencyId !== currencyContext.currencyId) throw new Error("钱包币种已改变，请重新查价");
        if (!card.marketHashName) {
          skipped.missingHash++;
          continue;
        }

        const targetQuantity = getMultibuyQuantity(
          state.cfg.buyMode || "complete1",
          info.level,
          card.owned,
          getBadgeTargetLevel(info)
        );
        if (targetQuantity <= 0) {
          skipped.notNeeded++;
          continue;
        }

        const activeQuantity = activeOrders.get(card.marketHashName)?.quantity || 0;
        const pendingQuantity = getPendingOrderExpectedQuantity(card.marketHashName);
        const reservedQuantity = Math.max(activeQuantity, pendingQuantity);
        const quantity = Math.max(0, targetQuantity - reservedQuantity);
        if (quantity <= 0) {
          skipped.covered++;
          continue;
        }

        candidates.push({
          info,
          card,
          quantity,
          reservedQuantity,
          targetQuantity,
        });
      }
    }

    const parallelPricing = await fetchParallelOrderPricing(
      candidates,
      pricingProfile,
      marketRecords
    );

    for (let index = 0; index < candidates.length; index++) {
      const { info, card, quantity, reservedQuantity, targetQuantity } = candidates[index];
      let basePriceCents = null;
      let unitPriceCents = null;
      let automaticQuote = null;
      let pricingError = null;
      let minimumFallbackReason = null;
      if (pricingProfile.automatic) {
        statusFn(`智能定价 ${index + 1}/${candidates.length}: ${card.name}`);
        try {
          const prefetched = parallelPricing?.get(card.marketHashName);
          if (prefetched?.error) throw prefetched.error;
          const depth = parallelPricing
            ? prefetched?.value
            : await fetchMarketOrderDepth(card.marketHashName, ui.queue || null, {
              onRecord: record => marketRecords.push(record),
            });
          automaticQuote = calculateAutomaticBuyPrice(depth, {
            strategy: priceSource,
            strategyRule: pricingProfile.strategyRule,
            adjustmentMinor: adjustmentCents,
            minimumPriceMinor: minimumCents,
            incrementMinor: currencyContext.incrementMinor,
          });
          basePriceCents = automaticQuote
            ? automaticQuote.wallReferencePriceMinor
              ?? automaticQuote.effectiveHighestBuyMinor
              ?? null
            : null;
          unitPriceCents = automaticQuote?.finalPriceMinor ?? null;
          if (!automaticQuote) {
            pricingError = new Error("无法根据订单簿计算智能定价");
          }
        } catch (error) {
          pricingError = error;
        }
      } else if (
        priceSource === "lowest"
        && card.priceSource === "lowest"
        && Number.isFinite(card.lowestCents)
        && card.lowestCents > 0
      ) {
        basePriceCents = card.lowestCents;
      } else if (
        priceSource === "median"
        && Number.isFinite(card.medianCents)
        && card.medianCents > 0
      ) {
        basePriceCents = card.medianCents;
      } else if (priceSource === "highest") {
        statusFn(`读取求购最高 ${index + 1}/${candidates.length}: ${card.name}`);
        try {
          const prefetched = parallelPricing?.get(card.marketHashName);
          if (prefetched?.error) throw prefetched.error;
          basePriceCents = parallelPricing
            ? prefetched?.value ?? null
            : await fetchHighestBuyPrice(card.marketHashName, ui.queue || null, {
              persistMarketCache: false,
              onRecord: record => marketRecords.push(record),
            });
        } catch (error) {
          pricingError = error;
        }
      }
      if (basePriceCents == null) {
        const canUseMinimumFallback = state.cfg.minimumPriceFallback
          && (!pricingError || isNoBuyOrdersError(pricingError));
        if (canUseMinimumFallback) {
          basePriceCents = minimumCents;
          minimumFallbackReason = isNoBuyOrdersError(pricingError)
            ? "no-buy-orders"
            : "missing-price";
          skipped.minimumPriceFallback++;
          const reasonLabel = minimumFallbackReason === "no-buy-orders"
            ? "当前无买单"
            : "缺少所选价格";
          logFn(
            `  ${info.gameName} · ${card.name}: ${reasonLabel}，使用市场最低价 ${formatMoney(minimumCents)}`,
            "warn"
          );
        } else {
          if (pricingError) {
            const message = describeOrderError(pricingError);
            if (!firstPricingError) firstPricingError = message;
            logFn(
              `  ${info.gameName} · ${card.name}: ${message}，已跳过`,
              "warn"
            );
          }
          skipped.missingPrice++;
          continue;
        }
      }

      if (unitPriceCents == null) {
        const adjustedPrice = basePriceCents + adjustmentCents;
        unitPriceCents = Math.max(minimumCents, roundMarketAmount(adjustedPrice, currencyContext));
        if (adjustedPrice < minimumCents) {
          skipped.clamped++;
          skipped.minimumClamped++;
        }
      } else {
        if (automaticQuote?.wasMinimumClamped) {
          skipped.clamped++;
          skipped.minimumClamped++;
        }
        if (automaticQuote?.wasSellGuardClamped) {
          skipped.clamped++;
          skipped.sellGuardClamped++;
        }
      }
      plan.push({
        currencyId: currencyContext.currencyId,
        appid: info.appid,
        gameName: info.gameName,
        cardName: card.name,
        marketHashName: card.marketHashName,
        quantity,
        reservedQuantity,
        targetQuantity,
        basePriceCents,
        unitPriceCents,
        automaticPricing: pricingProfile.automatic,
        strategyOffsetCents: automaticQuote && basePriceCents != null
          ? automaticQuote.strategyBasePriceMinor - basePriceCents
          : 0,
        wallClassification: minimumFallbackReason
          ? minimumFallbackReason
          : automaticQuote?.classification || null,
        isolatedHighPrice: automaticQuote?.detection?.isolation?.classification === "isolated-high",
        originalHighestBuyCents: automaticQuote?.highestBuyMinor ?? null,
        effectiveHighestBuyCents: automaticQuote?.effectiveHighestBuyMinor ?? null,
        minimumPriceFallback: minimumFallbackReason !== null,
        minimumFallbackReason,
        totalPriceCents: unitPriceCents * quantity,
      });
    }

    persistMarketObservations(marketRecords);
    return {
      plan,
      skipped,
      firstPricingError,
      priceSource,
      adjustmentCents,
      minimumCents,
      automaticPricing: pricingProfile.automatic,
      strategyRule: pricingProfile.strategyRule || null,
    };
  }

  export function showBuyOrderConfirmation(planData, selectedGameCount) {
      const {
        plan,
        skipped,
        priceSource,
        adjustmentCents,
        minimumCents,
        automaticPricing,
        strategyRule,
      } = planData;
      const totalQuantity = plan.reduce((sum, item) => sum + item.quantity, 0);
      const totalCents = plan.reduce((sum, item) => sum + item.totalPriceCents, 0);
      const plannedGameCount = new Set(plan.map(item => `${item.appid}:${item.gameName}`)).size;
      const adjustmentText = adjustmentCents >= 0
        ? `+${formatMoney(adjustmentCents)}`
        : formatMoney(adjustmentCents);
      const signedMoney = value => value >= 0
        ? `+${formatMoney(value)}`
        : formatMoney(value);
      const pricingSummary = automaticPricing
        ? `价格基准 <b>智能定价 · ${getOrderPriceSourceLabel(priceSource)}</b> · `
          + `有墙调整 <b>${signedMoney(strategyRule?.wallOffsetMinor || 0)}</b> · `
          + `无墙调整 <b>${signedMoney(strategyRule?.noWallOffsetMinor || 0)}</b>`
        : `价格基准 <b>${getOrderPriceSourceLabel(priceSource)}</b> · `
          + `买价调整 <b>${adjustmentText}</b>`;

      return showConfirmation({
        title: "确认提交长期订购单",
        confirmLabel: "提交订购单",
        summaryHtml: `游戏 <b>${plannedGameCount}</b>/${selectedGameCount} 个 · 卡牌种类 <b>${plan.length}</b> · 数量 <b>${totalQuantity}</b> 张 · 新增最高占用 <b>${formatMoney(totalCents)}</b><br>${pricingSummary}`,
      }, (list, backdrop) => {
      plan.forEach(item => {
        const row = document.createElement("div");
        row.className = "stch-order-item";
        row.title = `${item.gameName} · ${item.marketHashName}`;
        row.appendChild(createTextSpan("", `${item.gameName} · ${item.cardName}`));
        row.appendChild(createTextSpan("", `${item.quantity} 张`));
        const priceBasisLabel = item.minimumPriceFallback
          ? item.minimumFallbackReason === "no-buy-orders"
            ? "无买单 · 最低价回退"
            : "缺价 · 最低价回退"
          : item.automaticPricing
            ? `${item.isolatedHighPrice ? "孤立价已排除 · " : ""}${item.wallClassification === "near-wall" ? "有墙" : "无墙"}`
            : "";
        row.appendChild(createTextSpan(
          "stch-order-price-basis",
          `${priceBasisLabel ? `${priceBasisLabel} · ` : ""}基准 ${formatMoney(item.basePriceCents)}`
          + `${item.automaticPricing ? ` · 调整 ${signedMoney(item.strategyOffsetCents)}` : ""}`
        ));
        row.appendChild(createTextSpan("", formatMoney(item.unitPriceCents)));
        list.appendChild(row);
      });

      const notes = [];
      if (skipped.covered) notes.push(`${skipped.covered} 种卡牌已被现有订购单覆盖`);
      if (skipped.missingPrice) notes.push(`${skipped.missingPrice} 种卡牌缺少所选价格，已跳过`);
      if (skipped.missingHash) notes.push(`${skipped.missingHash} 种卡牌缺少市场标识，已跳过`);
      if (skipped.minimumPriceFallback) notes.push(
        `${skipped.minimumPriceFallback} 种卡牌缺少可用价格，已使用市场最低价 ${formatMoney(minimumCents)}`
      );
      const isolatedHighPriceCount = plan.reduce(
        (count, item) => count + Number(item.isolatedHighPrice),
        0
      );
      if (isolatedHighPriceCount) notes.push(
        `${isolatedHighPriceCount} 种卡牌已排除顶部孤立高价`
      );
      if (skipped.minimumClamped) notes.push(
        `${skipped.minimumClamped} 种卡牌低于 Steam 最低价，已调整为 ${formatMoney(minimumCents)}`
      );
      if (skipped.sellGuardClamped) notes.push(
        `${skipped.sellGuardClamped} 种卡牌已限制在最低卖价以下`
      );
      backdrop.querySelector(".stch-order-note").textContent =
        [...notes, "订单长期有效"].join("；") + "。";

    });
  }

  export function getBuyOrderSession(account) {
    const sessionId = getSessionId();
    if (!sessionId) throw new Error("未找到 Steam sessionid");
    if (account && getSteamId() !== account) throw new Error("Steam 会话或币种已改变");
    if (unsafeWindow.g_bRequiresBillingInfo === true) {
      throw new Error("Steam 要求补充账单信息，请先在市场页面手动提交一次订单");
    }

    const walletCurrency = unsafeWindow.g_rgWalletInfo?.wallet_currency;
    if (walletCurrency != null && Number(walletCurrency) !== getOrderCurrencyContext().currencyId) {
      throw new Error("钱包币种已改变，请重新查价");
    }
    return sessionId;
  }

  export async function createLongTermBuyOrder(item, ui = {}) {
    const statusFn = ui.setStatus || setStatus;
    const logFn = ui.log || log;
    const account = getSteamId();
    const sessionId = getBuyOrderSession();
    let confirmation = 0;
    for (let attempt = 0; attempt < 41; attempt++) {
      if (confirmation && getBuyOrderSession(account) !== sessionId) throw new Error("Steam 会话或币种已改变");
      const currencyId = getOrderCurrencyContext().currencyId;
      if (item.currencyId != null && item.currencyId !== currencyId) throw new Error("钱包币种已改变，请重新查价");
      const body = new URLSearchParams({
        sessionid: sessionId,
        currency: String(currencyId),
        appid: String(item.marketAppid ?? 753),
        market_hash_name: item.marketHashName,
        price_total: String(item.totalPriceCents),
        quantity: String(item.quantity),
        first_name: "",
        last_name: "",
        billing_address: "",
        billing_address_two: "",
        billing_country: "",
        billing_city: "",
        billing_state: "",
        billing_postal_code: "",
        save_my_address: "0",
        confirmation: String(confirmation || 0),
      });
      const response = await window.fetch(
        "https://steamcommunity.com/market/createbuyorder/",
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
          body: body.toString(),
        }
      );
      const text = await response.text();
      let data = null;
      try { data = JSON.parse(text); } catch (_) {}

      if (response.ok && data?.success === 1 && /^[1-9]\d*$/.test(data.buy_orderid)) return data;
      const nextConfirmation = String(data?.confirmation?.confirmation_id ?? "");
      if ((response.ok || response.status === 406) && data?.success !== 1 && [true, 1, "1"].includes(data?.need_confirmation)
        && /^[1-9]\d*$/.test(nextConfirmation) && (!confirmation || confirmation === nextConfirmation)) {
        confirmation = nextConfirmation;
        if (attempt === 0) {
          logFn(`  ${item.cardName}: 等待 Steam 移动确认`, "warn");
          statusFn(`请在 Steam 移动应用中确认: ${item.cardName}`);
        }
        await new Promise(resolve => setTimeout(resolve, 1500));
        continue;
      }
      const code = Number.isInteger(data?.success) ? `HTTP ${response.status}, Steam ${data.success}` : `HTTP ${response.status}`;
      throw new Error(data?.message ? `${data.message} (${code})` : `提交失败 (${code})`);
    }
    throw new Error("等待 Steam 移动确认超时");
  }

  async function checkSubmittedOrder(queue, account, item, activeOrders) {
    try {
      if (account === getSteamId()) {
        const snapshot = await fetchActiveBuyOrderSnapshot(queue);
        if (snapshot.account === account && getOrderCurrencyContext().currencyId === item.currencyId && !snapshot.diagnostics.length) {
          const oldIds = activeOrders.get(item.marketHashName)?.orderIds || [];
          const match = snapshot.orders.find(order => order.appid === "753" && order.marketHashName === item.marketHashName
            && order.unitPriceMinor === item.unitPriceCents && order.orderedQuantity === item.quantity && !oldIds.includes(order.orderId));
          return match ? `已查到同价新挂单，剩余 ${match.remainingQuantity} 张` : "未查到匹配挂单，请核对市场历史";
        }
      }
    } catch { /* The order may have been filled even when the account read fails. */ }
    return "未能读取买单，请核对市场历史";
  }

  export async function submitBuyOrdersForSelection(source = "scan") {
    const isOrder = source === "order";
    const statusFn = isOrder ? setOrderStatus : setStatus;
    const logFn = isOrder ? orderLog : log;
    const selected = isOrder ? getSelectedOrderResults() : getSelectedResults();
    if (state.orderSubmissionRunning) return;
    if (selected.length === 0) {
      statusFn("请先勾选要提交订购单的卡组", false);
      return;
    }

    const queue = new RequestQueue(
      state.cfg.requestInterval,
      state,
      statusFn,
      logFn,
      { stopPredicate: () => false }
    );
    const ui = { setStatus: statusFn, log: logFn, queue };

    state.orderSubmissionRunning = true;
    updateAllActionStates();
    let submitted = 0;
    let finalStatus = null;
    try {
      const account = getSteamId();
      const sessionId = getSessionId();
      statusFn("读取现有订购单");
      const activeOrders = await loadActiveBuyOrders(queue);
      const planData = await buildBuyOrderPlan(selected, activeOrders, ui);
      if (planData.plan.length === 0) {
        const { skipped, firstPricingError } = planData;
        const reasons = [];
        if (skipped.missingHash) reasons.push(`${skipped.missingHash} 种卡牌缺少市场标识`);
        if (skipped.missingPrice) reasons.push(`${skipped.missingPrice} 种卡牌无法定价`);
        if (skipped.covered) reasons.push(`${skipped.covered} 种卡牌已被订单或待同步记录覆盖`);
        if (skipped.notNeeded) reasons.push(`${skipped.notNeeded} 种卡牌在当前模式下无需购买`);
        finalStatus = `未生成订购单：${reasons.join("；") || "无可用卡牌数据"}`;
        if (firstPricingError) finalStatus += `；${firstPricingError}`;
        logFn(finalStatus, "warn");
        return;
      }

      const confirmed = await showBuyOrderConfirmation(planData, selected.length);
      if (!confirmed) {
        finalStatus = "已取消提交订购单";
        return;
      }

      for (let index = 0; index < planData.plan.length; index++) {
        const item = planData.plan[index];
        if (getBuyOrderSession(account) !== sessionId) throw new Error("Steam 会话或币种已改变");
        statusFn(`提交订购单 ${index + 1}/${planData.plan.length}: ${item.cardName}`);
        if (item.currencyId !== getOrderCurrencyContext().currencyId) throw new Error("钱包币种已改变，请重新查价");
        const key = getCurrencyMarketKey(item.marketHashName, item.currencyId);
        let result, submitError;
        try {
          result = await createLongTermBuyOrder(item, ui);
        } catch (error) {
          submitError = describeOrderError(error);
        }
        state.pendingOrderQuantities.set(key, { account, expectedQuantity: item.targetQuantity, createdAt: Date.now() });
        if (!result) {
          statusFn("正在核对买单");
          const detail = await checkSubmittedOrder(queue, account, item, activeOrders);
          finalStatus = `${item.gameName} · ${item.cardName}：${submitError}。本批已停止；${detail}`;
          logFn(finalStatus, "warn");
          return;
        }
        submitted++;
        logFn(
          `  ✓ ${item.gameName} · ${item.cardName}: ${item.quantity} 张 @ ` +
          `${formatMoney(item.unitPriceCents)}，订单 ${result.buy_orderid}`,
          "ok"
        );
        if (index + 1 < planData.plan.length) await new Promise(resolve => setTimeout(resolve, 500));
      }
      finalStatus = `已提交 ${submitted} 笔订购单`;
      logFn(finalStatus, "ok");
    } catch (error) {
      finalStatus = `无法提交长期订购单: ${describeOrderError(error)}`;
      logFn(finalStatus, "err");
    } finally {
      queue.stop();
      state.orderSubmissionRunning = false;
      if (isOrder && finalStatus) {
        statusFn(finalStatus, false);
      } else {
        statusFn(null);
      }
      updateAllActionStates();
    }
  }

  export async function submitSelectedBuyOrders() {
    return submitBuyOrdersForSelection("scan");
  }

  export async function submitSelectedOrderBuyOrders() {
    return submitBuyOrdersForSelection("order");
  }
