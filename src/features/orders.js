import { getMarketListingUrl, readMarketPage } from "../parsers/market-listing.js";
import { fetchActiveBuyOrderSnapshot, fetchHighestBuyPrice, fetchMarketOrderDepth, getCurrencyMarketKey, getOrderCurrencyContext, getOrderWalletRules, getPendingOrderExpectedQuantity, isNoBuyOrdersError } from "../services/market-orders.js";
import { createCurrencyContext, roundMarketAmount } from "../services/currency.js";
import { getOrderPriceSourceLabel } from "../ui/pricing-controls.js";
import { showConfirmation } from "../ui/confirmation.js";

import { state } from "../state.js";

import { RequestQueue } from "../request/queue.js";

import { formatMoney } from "../utils/format.js";

import { getSessionId, getSteamId } from "../utils/steam.js";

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
    const currencyContext = ui.billing?.currencyContext || await getOrderWalletRules(ui.queue);
    const minimumCents = ui.billing?.minimumPriceMinor ?? 3 * currencyContext.marketMinimumMinor;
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

  export function buyOrderItemLink(appid, hash, label) {
    const link = document.createElement("a");
    link.href = getMarketListingUrl(hash, appid) + "?buy=1";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = label;
    return link;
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
        row.appendChild(buyOrderItemLink(753, item.marketHashName, `${item.gameName} · ${item.cardName}`));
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

    const walletCurrency = unsafeWindow.g_rgWalletInfo?.wallet_currency;
    if (walletCurrency != null && Number(walletCurrency) !== getOrderCurrencyContext().currencyId) {
      throw new Error("钱包币种已改变，请重新查价");
    }
    return sessionId;
  }

  const marketActionsUrl = "https://steamcommunity.com/market/actions";

  // Steam selects the write currency from the billing country. Refuse to send a wallet quote in another currency.
  const billingCountries = [
    "", "AF AG AI AM AN AO AQ AR AS AW AZ BB BD BF BH BI BJ BM BN BO BS BT BV BW BY BZ CC CD CF CG CI CK CM CV CX DJ DM DO DZ EC EG EH ER ET FJ FK FM GA GD GE GH GL GM GN GQ GT GU GW GY HM HN HT IO IQ IS JM JO KE KG KH KI KM KN KY LA LB LC LK LR LS LY MA MD MG MH ML MM MN MO MP MR MS MU MV MW MZ NA NE NF NG NI NP NR NU OM PA PG PK PM PN PR PS PW PY RW SB SC SD SH SL SN SO SR ST SV SY SZ TC TD TF TG TJ TK TL TM TN TO TR TT TV TZ UG UM US UZ VC VE VG VI VU WF WS YE YT ZM ZW",
    "GB GG GS IM JE", "AD AL AT AX BA BE BG CY CZ DE DK EE ES FI FO FR GF GI GP GR HR HU IE IT LT LU LV MC ME MK MQ MT NC NL PF PT RE RO RS SE SI SJ SK SM VA",
    "CH LI", "RU", "PL", "BR", "JP", "NO", "ID", "MY", "PH", "SG", "TH", "VN", "KR", "", "UA", "MX",
    "CA", "AU", "NZ", "CN XC", "IN", "CL", "PE", "CO", "ZA", "HK", "TW", "SA", "AE", "", "", "IL", "", "KZ", "KW", "QA", "CR", "UY",
  ];

  export async function getBuyOrderBilling() {
    const account = getSteamId();
    const session = getBuyOrderSession();
    if (!account) throw new Error("Steam 会话或币种已改变");
    const response = await window.fetch(marketActionsUrl + "?q=QueryUserBillingInfo&qp=%5B%5D", {
      credentials: "include", cache: "no-store", headers: { "x-valve-request-type": "queryAction" },
    });
    if (!response.ok) throw new Error(`无法读取 Steam 账单信息 (HTTP ${response.status})`);
    const { data } = await response.json();
    const currencyId = getOrderCurrencyContext().currencyId;
    if (data?.success !== true || !/^[A-Z]{2}$/.test(data.country_code)
      || Number(data.wallet_info?.wallet_currency) !== currencyId
      || !billingCountries[currencyId]?.split(" ").includes(data.country_code)) {
      throw new Error("无法确认 Steam 账单币种");
    }
    const wallet = data.wallet_info;
    const minimumPriceMinor = 3 * Number(wallet.wallet_market_minimum || 1);
    if (!Number.isSafeInteger(minimumPriceMinor) || minimumPriceMinor <= 0) throw new Error("无法确认当前币种的 Steam 市场最低价");
    const currencyContext = createCurrencyContext({ ...wallet, wallet_market_minimum: minimumPriceMinor / 3 });
    const tax = data.tax_rate;
    const nativeOnly = data.require_billing_info !== false ? "请在 Steam 商品页核对账单地址后下单"
      : tax?.tradefee_addtax && Number(tax.tradefee_taxrate) !== 0 ? "此订单需另计交易税，请在 Steam 商品页核对总额后下单" : "";
    if (account !== getSteamId() || session !== getBuyOrderSession(account)) throw new Error("Steam 会话或币种已改变");
    return { account, session, currencyId, currencyContext, minimumPriceMinor, nativeOnly, verifiedItems: new Set() };
  }

  export async function verifyBuyOrderItem(appid, marketHashName, billing) {
    if (billing.nativeOnly) throw new Error(billing.nativeOnly);
    const url = getMarketListingUrl(marketHashName, appid);
    if (billing.verifiedItems.has(url)) return;
    const response = await window.fetch(url + "?l=english", { credentials: "include", cache: "no-store" });
    if (!response.ok) throw new Error(`无法读取 Steam 商品页 (HTTP ${response.status})`);
    const { user, loaders, queries } = readMarketPage(await response.text());
    if (user?.logged_in !== true || user.steamid !== billing.account || getBuyOrderSession(billing.account) !== billing.session) {
      throw new Error("Steam 会话或币种已改变");
    }
    let listing = loaders?.at(-1);
    if (typeof listing === "string") {
      try { listing = JSON.parse(listing); } catch { listing = null; }
    }
    let found = listing?.success === true && Number(listing.appid) === appid && Array.isArray(listing.buckets)
      && listing.buckets.some(bucket => bucket?.bucket_id === marketHashName);
    if (listing?.success === false && listing.eResult === 10) {
      const dataFor = type => queries.find(({ queryKey: key, state }) => state?.status === "success" && Array.isArray(key)
        && key[0] === "market" && key[1] === type && key[2] === appid && key[3] === marketHashName)?.state.data;
      const description = dataFor("description");
      found = Number(description?.appid) === appid && description.market_hash_name === marketHashName
        && dataFor("orderbook")?.eCurrency === billing.currencyId;
    }
    if (!found) throw new Error("无法确认 Steam 商品规格");
    billing.verifiedItems.add(url);
  }

  function unconfirmedBuyOrder(message) {
    return Object.assign(new Error(message), { orderUnconfirmed: true });
  }

  function buyOrderRejection(data) {
    if (data?.bBelowMinimum) return "买价低于 Steam 市场最低价";
    switch (data?.eResult) {
      case 11: return "Steam 当前不允许创建此买单";
      case 25: return data.limits ? "已达到 Steam 买单限额" : "Steam 拒绝了此买单";
      case 29:
      case 30: return "此商品已有买单";
      case 78: return "买价超过 Steam 允许的最高单价";
      default: return "";
    }
  }

  export async function createLongTermBuyOrder(item, ui = {}, billing) {
    const statusFn = ui.setStatus || setStatus;
    const logFn = ui.log || log;
    const appid = Number(item.marketAppid ?? 753);
    if (!Number.isSafeInteger(appid) || appid < 1 || !item.marketHashName
      || !Number.isSafeInteger(item.quantity) || item.quantity < 1
      || !Number.isSafeInteger(item.totalPriceCents) || item.totalPriceCents < 1 || item.totalPriceCents % item.quantity) {
      throw new Error("无效的订单数量或价格");
    }
    if (item.currencyId !== getOrderCurrencyContext().currencyId) throw new Error("钱包币种已改变，请重新查价");
    billing ??= await getBuyOrderBilling();
    if (item.currencyId !== billing.currencyId) throw new Error("钱包币种已改变，请重新查价");
    if (item.totalPriceCents / item.quantity < billing.minimumPriceMinor) throw new Error(`每件最低买价为 ${formatMoney(billing.minimumPriceMinor)}`);
    await verifyBuyOrderItem(appid, item.marketHashName, billing);
    const order = { appid, market_hash_name: item.marketHashName, eCurrency: billing.currencyId,
      price_total: item.totalPriceCents, quantity: item.quantity, tradefee_tax: 0, bSaveAddress: false };
    for (let attempt = 0; attempt < 41; attempt++) {
      if (getBuyOrderSession(billing.account) !== billing.session || getOrderCurrencyContext().currencyId !== billing.currencyId) {
        throw new Error("Steam 会话或币种已改变");
      }
      let data;
      try {
        const response = await window.fetch(marketActionsUrl, {
          method: "POST", credentials: "include", redirect: "manual",
          headers: { "Content-Type": "application/json; charset=utf-8", "x-valve-request-type": "mutationAction" },
          body: JSON.stringify({ m: "CreateBuyOrder", mp: [order] }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        ({ data } = await response.json());
      } catch (error) {
        throw unconfirmedBuyOrder(`订单回执未确认：${describeOrderError(error)}`);
      }
      if (data?.eResult === 1 && typeof data.buy_orderid === "string" && /^[1-9]\d*$/.test(data.buy_orderid)) return data;
      const rejected = buyOrderRejection(data);
      if (rejected) throw new Error(`${rejected} (EResult ${data.eResult})`);
      const id = data?.confirmation_id;
      if (data?.eResult !== 22 || typeof id !== "string" || !/^[1-9]\d*$/.test(id)
        || (order.confirmation_id && order.confirmation_id !== id)) {
        throw unconfirmedBuyOrder(`Steam 订购未确认 (EResult ${data?.eResult ?? "?"})`);
      }
      order.confirmation_id = id;
      if (attempt === 0) {
        logFn(`  ${item.cardName}: 等待 Steam 确认`, "warn");
        statusFn(`请在 Steam 中确认: ${item.cardName}`);
      }
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    throw unconfirmedBuyOrder("等待 Steam 确认超时");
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
    let failed = 0;
    let finalStatus = null;
    try {
      const account = getSteamId();
      const sessionId = getSessionId();
      statusFn("读取现有订购单");
      const activeOrders = await loadActiveBuyOrders(queue);
      const billing = await getBuyOrderBilling();
      const planData = await buildBuyOrderPlan(selected, activeOrders, { ...ui, billing });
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

      if (billing.nativeOnly) throw new Error(billing.nativeOnly);
      for (let index = 0; index < planData.plan.length; index++) {
        const item = planData.plan[index];
        if (getBuyOrderSession(account) !== sessionId) throw new Error("Steam 会话或币种已改变");
        statusFn(`提交订购单 ${index + 1}/${planData.plan.length}: ${item.cardName}`);
        try {
          const result = await createLongTermBuyOrder(item, ui, billing);
          submitted++;
          state.pendingOrderQuantities.set(getCurrencyMarketKey(item.marketHashName), {
            expectedQuantity: item.reservedQuantity + item.quantity,
            createdAt: Date.now(),
          });
          logFn(
            `  ✓ ${item.gameName} · ${item.cardName}: ${item.quantity} 张 @ ` +
            `${formatMoney(item.unitPriceCents)}，订单 ${result.buy_orderid}`,
            "ok"
          );
        } catch (error) {
          if (error?.orderUnconfirmed) {
            finalStatus = `${item.gameName} · ${item.cardName}：${describeOrderError(error)}。本批已停止，请核对买单与市场历史`;
            logFn(finalStatus, "warn");
            return;
          }
          failed++;
          logFn(
            `  ✗ ${item.gameName} · ${item.cardName}: ${describeOrderError(error)}`,
            "err"
          );
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      finalStatus = `长期订购单提交结束: 成功 ${submitted}, 失败 ${failed}`;
      logFn(finalStatus, failed ? "warn" : "ok");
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
