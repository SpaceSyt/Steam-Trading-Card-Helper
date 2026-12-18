import { state } from "../state.js";

import { createTextSpan, createCheckboxHit, createFrameScheduler } from "../utils/dom.js";

import { getProfileUrl, getMarketMinimumPriceCents } from "../utils/steam.js";

import { formatMoney } from "../utils/format.js";

import { getBadgeTargetLevel, getBadgeUrlSuffix } from "../utils/badge.js";

import { getMinCardVolume, getResultKey, getSelectedOrderResults, getSelectedResults } from "../services/result-info.js";

import { pruneOrderCache, upsertOrderResult, getOrderCacheAgeDays } from "../services/order-cache.js";

import { getMultibuyQuantity, openMultibuy } from "../features/multibuy.js";
import { getPendingOrderExpectedQuantity } from "../services/market-orders.js";

import { updateBulkActionState, updateOrderActionState } from "./action-state.js";

import { getActiveOrderPricingProfile } from "../config.js";
import { calculateResultPricingTotals } from "../services/pricing-estimate.js";
import { enableCheckboxDragSelection } from "./checkbox-drag.js";

  const pendingSelectionUpdates = new Set();
  const flushSelectionUpdates = createFrameScheduler(() => {
    if (pendingSelectionUpdates.has("order")) {
      updateOrderSummary({ prune: false });
      updateOrderActionState();
    }
    if (pendingSelectionUpdates.has("scan")) {
      updateSummary();
      updateBulkActionState();
    }
    pendingSelectionUpdates.clear();
  });

  function scheduleSelectionUpdate(source) {
    pendingSelectionUpdates.add(source);
    flushSelectionUpdates();
  }

  function enableResultDragSelection(list) {
    enableCheckboxDragSelection(list, {
      checkboxSelector: ".stch-result-cb",
      activationSelector: ".stch-result-cb, .stch-check-hit, .stch-check",
      excludeSelector: "[id$='select-all']",
    });
  }

  export function setSummary(html) {
    const el = document.getElementById("stch-summary");
    if (el) el.innerHTML = html;
  }

  export function setSummaryVisibility(visible) {
    const row = document.getElementById("stch-summary-row");
    if (row) row.style.display = visible ? "" : "none";
  }

  function renderHeader(list, order = false) {
    const sortKey = order ? "orderSortKey" : "sortKey";
    const sortAsc = order ? "orderSortAsc" : "sortAsc";
    const columns = [
      ["appid", "游戏ID"], ["name", "游戏名"], ["level", "等级"], ["cards", "卡牌"],
      ["cost", "单套补全"], ["full", "单套在售"], ["lv5", "满级估算"], ["drops", "掉落"],
    ];
    if (order) columns.push(["cached", "天数"]);
    const hdr = document.createElement("div");
    hdr.className = "stch-game-row stch-row-header";
    hdr.innerHTML = columns.map(([key, label]) => {
      const arrow = state[sortKey] === key ? (state[sortAsc] ? " ▲" : " ▼") : "";
      const help = key === "lv5" ? ` <span class="stch-sort-help" title="绿色:近期成交>1，参考性较强&#10;黄色:近期成交=1，参考性不强&#10;红色:近期成交=0，参考性较弱&#10;灰色:信息不全；缺价时显示 -">?</span>` : "";
      return `<span class="stch-${key === "cached" ? "order-cache-age" : key} stch-sortable" data-sort="${key}">${label}<span class="stch-sort-arrow">${arrow}</span>${help}</span>`;
    }).join("") + `
      <span class="stch-buy">手动购买</span>
      <label class="stch-check"><span class="stch-check-hit"><input id="stch-${order ? "order" : "result"}-select-all" class="stch-result-cb" type="checkbox" title="全选"></span></label>
    `;
    hdr.addEventListener("click", event => {
      const key = event.target.closest("[data-sort]")?.dataset.sort;
      if (!key) return;
      state[sortAsc] = state[sortKey] !== key || !state[sortAsc];
      state[sortKey] = key;
      if (order) renderOrderResults();
      else renderResults();
    });
    const selectAll = hdr.querySelector("input");
    selectAll.addEventListener("change", () => {
      const results = order ? state.orderResults : state.results;
      const selected = order ? state.selectedOrderResults : state.selectedResults;
      if (selectAll.checked) results.forEach(info => selected.add(getResultKey(info)));
      else selected.clear();
      for (const box of hdr.parentElement.querySelectorAll(".stch-result-cb")) box.checked = selectAll.checked;
      scheduleSelectionUpdate(order ? "order" : "scan");
    });
    list.appendChild(hdr);
  }

  function getSortedGameResults(results, sortKey, sortAsc) {
    if (!sortKey) return results;
    const sortValue = info => {
      switch (sortKey) {
        case "appid": return Number(info.appid);
        case "name": return info.gameName || "";
        case "cards": return ownedCards(info);
        case "cost": return info.hasIncompletePricing ? null : info.cheapestSetCostCents;
        case "full": return info.hasIncompletePricing ? null : info.fullSetCostCents;
        case "lv5": return info.hasIncompletePricing ? null : info.level5CostCents;
        case "drops": return info.dropsRemaining;
        case "cached": return -(info.cachedAt || 0);
        default: return info.level;
      }
    };
    return results.map(info => ({ info, value: sortValue(info) }))
      .sort(({ value: a }, { value: b }) => {
        if (a == null || b == null) return Number(a == null) - Number(b == null);
        const cmp = typeof a === "string" ? a.localeCompare(b, "zh") : a - b;
        return sortAsc ? cmp : -cmp;
      })
      .map(entry => entry.info);
  }

  function ownedCards(info) {
    return info.cards.reduce((sum, card) => sum + Math.min(card.owned, 1), 0);
  }

  export function renderResults() {
    const list = document.getElementById("stch-list");
    if (!list) return;
    enableResultDragSelection(list);
    list.innerHTML = "";
    if (state.results.length === 0) {
      updateBulkActionState();
      updateResultColumns();
      return;
    }
    const fragment = document.createDocumentFragment();
    renderHeader(fragment);
    const sorted = getSortedGameResults(state.results, state.sortKey, state.sortAsc);
    sorted.forEach(info => renderDataRow(fragment, info));
    list.appendChild(fragment);
    updateBulkActionState();
    updateResultColumns();
  }

  export function renderOrderResults() {
    const list = document.getElementById("stch-order-list");
    if (!list || !document.getElementById("stch-tab-orders")?.classList.contains("active")) return;
    enableResultDragSelection(list);
    pruneOrderCache(true);
    list.innerHTML = "";
    const fragment = document.createDocumentFragment();
    if (state.orderResults.length === 0) {
      const row = document.createElement("div");
      row.className = "stch-game-row";
      const text = createTextSpan("", "订购缓存为空");
      text.style.color = "#8f98a0";
      row.appendChild(text);
      fragment.appendChild(row);
      list.appendChild(fragment);
      setOrderSummaryVisibility(false);
      updateOrderActionState();
      updateResultColumns(true);
      return;
    }
    renderHeader(fragment, true);
    const activeOrderQuantities = new Map(state.activeBuyOrderGroups
      .filter(group => group.appid === "753")
      .map(group => [group.marketHashName, group.remainingQuantity]));
    getSortedGameResults(state.orderResults, state.orderSortKey, state.orderSortAsc)
      .forEach(info => renderDataRow(fragment, info, activeOrderQuantities));
    list.appendChild(fragment);
    updateOrderSummary({ prune: false });
    setOrderSummaryVisibility(true);
    updateOrderActionState();
    updateResultColumns(true);
  }

  function renderDataRow(list, info, activeOrderQuantities) {
    const selected = activeOrderQuantities ? state.selectedOrderResults : state.selectedResults;
    const row = document.createElement("div");
    row.className = "stch-game-row";
    row.dataset.appid = info.appid;
    row.dataset.foil = info.isFoil ? 1 : 0;
    const targetLevel = getBadgeTargetLevel(info);
    if (activeOrderQuantities) {
      let requiresOrder = false;
      const fullyCovered = info.cards.every(card => {
        const targetQuantity = getMultibuyQuantity(
          state.cfg.buyMode || "complete1",
          info.level,
          card.owned,
          targetLevel
        );
        if (targetQuantity <= 0) return true;
        requiresOrder = true;
        if (!card.marketHashName) return false;
        const pendingQuantity = state.pendingOrderQuantities.size
          ? getPendingOrderExpectedQuantity(card.marketHashName)
          : 0;
        return Math.max(
          activeOrderQuantities.get(card.marketHashName) || 0,
          pendingQuantity
        ) >= targetQuantity;
      });
      if (requiresOrder && fullyCovered) row.classList.add("stch-order-covered");
    }
    const minVol = info.minVolume === undefined
      ? getMinCardVolume(info.cardPrices?.length ? info.cardPrices : info.cards, info.cards.length)
      : info.minVolume;
    const lv5Color = info.hasIncompletePricing || info.hasEstimated || minVol === null ? "color:#888" : minVol > 1 ? "color:#4caf50" : minVol === 1 ? "color:#c9a02c" : "";
    const lv5Title = info.hasIncompletePricing
      ? "价格请求不完整"
      : minVol === null
      ? "近期成交量未知"
      : info.hasEstimated
      ? "信息不全，采用估计"
      : minVol > 1
        ? "近期成交>1，参考性较强"
        : minVol === 1
          ? "近期成交=1，参考性不强"
          : "近期成交=0，参考性较弱";
    row.appendChild(createTextSpan("stch-appid", `${info.appid}${info.isFoil ? "(箔)" : ""}`));
    row.appendChild(createTextSpan("stch-name", info.gameName || "(未知)"));
    row.appendChild(createTextSpan("stch-level", `Lv${info.level}/${targetLevel}`));
    row.appendChild(createTextSpan("stch-cards", `${ownedCards(info)}/${info.totalInSet}`));
    const displayedCompletion = info.hasIncompletePricing ? "-" : formatMoney(info.cheapestSetCostCents);
    const displayedFull = info.hasIncompletePricing ? "-" : formatMoney(info.fullSetCostCents);
    const displayedLevel = info.hasIncompletePricing ? "-" : formatMoney(info.level5CostCents);
    row.appendChild(createTextSpan("stch-cost", displayedCompletion));
    row.appendChild(createTextSpan("stch-full", displayedFull));
    const lv5 = createTextSpan("stch-lv5", displayedLevel);
    lv5.style.cssText = lv5Color;
    lv5.title = lv5Title;
    row.appendChild(lv5);
    row.appendChild(createTextSpan("stch-drops", info.dropsRemaining));
    if (activeOrderQuantities) {
      const age = createTextSpan("stch-order-cache-age", String(getOrderCacheAgeDays(info.cachedAt)));
      age.title = info.cachedAt ? new Date(info.cachedAt).toLocaleString() : "";
      row.appendChild(age);
    }

    const buyCell = document.createElement("span");
    buyCell.className = "stch-buy";
    const buyLink = document.createElement("a");
    buyLink.href = "javascript:void(0)";
    buyLink.className = "stch-buy-link";
    buyLink.textContent = "购买";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "stch-result-cb";
    const key = getResultKey(info);
    checkbox.checked = selected.has(key);
    checkbox.setAttribute("aria-label", `选择 ${info.gameName || info.appid}`);
    buyCell.appendChild(buyLink);
    row.appendChild(buyCell);
    const checkboxCell = document.createElement("label");
    checkboxCell.className = "stch-check";
    checkboxCell.appendChild(createCheckboxHit(checkbox));
    row.appendChild(checkboxCell);

    buyLink.addEventListener("click", (e) => {
      e.stopPropagation();
      openMultibuy(info);
    });
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) selected.add(key);
      else selected.delete(key);
      scheduleSelectionUpdate(activeOrderQuantities ? "order" : "scan");
    });
    row.addEventListener("click", (e) => {
      if (e.target.closest(".stch-buy-link, .stch-check")) return;
      const pUrl = getProfileUrl();
      if (pUrl) window.open(`${pUrl}/gamecards/${info.appid}/${getBadgeUrlSuffix(info)}`, "_blank");
    });
    list.appendChild(row);
  }

  export function renderGameRow(info) {
    const list = document.getElementById("stch-list");
    if (list.children.length === 0) renderHeader(list);
    renderDataRow(list, info);
    const checkpoint = state.results.length % 10 === 0;
    upsertOrderResult(info, { persist: checkpoint });
    if (checkpoint) renderOrderResults();
    updateBulkActionState();
    updateResultColumns();
  }

  function getSelectedPricingTotals(results) {
    const totals = { completion: 0, full: 0, level: 0 };
    if (!results.length) return totals;
    const profile = getActiveOrderPricingProfile(
      state.cfg,
      state.automaticPricingDraft
    );
    const adjustmentCents = profile.automatic
      ? Math.round(Number(profile.strategyRule?.noWallOffsetMinor) || 0)
      : Math.round((Number(profile.adjustment) || 0) * 100);
    const pricing = {
      adjustmentMinor: adjustmentCents,
      minimumPriceMinor: getMarketMinimumPriceCents(),
      incrementMinor: state.currencyContext?.incrementMinor,
    };
    for (const result of results) {
      const value = calculateResultPricingTotals(result, pricing);
      if (value.completionCents == null || value.fullCents == null || value.levelCents == null) {
        return null;
      }
      totals.completion += value.completionCents;
      totals.full += value.fullCents;
      totals.level += value.levelCents;
    }
    return totals;
  }

  function getPricingTotalText(totals, key) {
    return totals ? formatMoney(totals[key]) : "-";
  }

  export function updateSummary() {
    const summary = document.getElementById("stch-summary");
    if (!summary) return;
    const count = state.results.length;
    const totals = getSelectedPricingTotals(getSelectedResults());
    summary.innerHTML = `
      共 <b>${count}</b> 款游戏 · 所选补全 <b>${getPricingTotalText(totals, "completion")}</b>，全套总价 <b>${getPricingTotalText(totals, "full")}</b>，满级总价 <b>${getPricingTotalText(totals, "level")}</b>
    `;
  }

  export function setOrderSummaryVisibility(visible) {
    const row = document.getElementById("stch-order-summary-row");
    if (row) row.style.display = visible ? "" : "none";
  }

  export function updateOrderSummary(options = {}) {
    const summary = document.getElementById("stch-order-summary");
    if (!summary) return;
    if (options.prune !== false) pruneOrderCache(true);
    const count = state.orderResults.length;
    const selectedResults = getSelectedOrderResults();
    const selectedCount = selectedResults.length;
    const totals = getSelectedPricingTotals(selectedResults);
    summary.innerHTML = `
      缓存 <b>${count}</b> 个 · 已选择 <b>${selectedCount}</b> 个 · 补全总价 <b>${getPricingTotalText(totals, "completion")}</b>，全套总价 <b>${getPricingTotalText(totals, "full")}</b>，满级总价 <b>${getPricingTotalText(totals, "level")}</b>
    `;
  }

  export function updateResultColumns(order = false) {
    const showDrops = (order || state.cfg.includeDrops)
      && (order ? state.orderResults : state.results).some(info => Number(info.dropsRemaining) > 0);
    const list = document.getElementById(order ? "stch-order-list" : "stch-list");
    list?.classList.toggle("stch-show-drops", showDrops);
    list?.classList.toggle("stch-show-completion", state.cfg.showScanCompletionColumn !== false);
    list?.classList.toggle("stch-show-sell-set", state.cfg.showScanSellSetColumn !== false);
  }

  export function refreshPricingSummaries() {
    updateSummary();
    if (pruneOrderCache(true)) renderOrderResults();
    else updateOrderSummary({ prune: false });
  }
