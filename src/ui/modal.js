import { getHtmlRequestConcurrency, getOtherRequestConcurrency } from "../utils/concurrency.js";
import { priceControlsHtml, bindPricingControls, moneyInput } from "./pricing-controls.js";
import { getProcessingMode, state } from "../state.js";
import { getWalletForPricing } from "../services/market-wallet.js";
import { RequestQueue } from "../request/queue.js";
import { loadInventoryApps } from "../services/inventory.js";
import { surplusStatus } from "../status-controllers.js";

import {
  saveConfig,
  DEFAULT_CONFIG,
} from "../config.js";

import { TAB_DEFINITIONS } from "../constants.js";

import { CURRENCY_IDS } from "../services/currency.js";

import { startScan, requestStop, skipCurrentBadge } from "../features/scan.js";
import { applyScanModeTheme } from "./scan-controls.js";
import { bindSettingsControls, AUTOMATIC_STRATEGY_SETTING_ROWS } from "./settings.js";

import { recalculateSelectedResults, recalculateSelectedOrderResults } from "../features/recalculate.js";

import { activatePriceHistoryTab, stopPriceHistoryRefresh } from "../features/price-history.js";

import {
  submitSelectedBuyOrders,
  submitSelectedOrderBuyOrders,
  addManualOrderAppid,
} from "../features/orders.js";

import {
  activateActiveBuyOrdersTab,
  hasCurrentActiveBuyOrders,
  initActiveBuyOrdersUi,
  refreshActiveBuyOrders,
} from "../features/active-orders.js";

import { startCraftScan, requestCraftStop, setAllCraftCounts, submitCraftPlan } from "../features/craft.js";

import { startSurplusScan, requestSurplusStop, renderSurplusResults, setAllVisibleSurplusSelection } from "../features/surplus.js";

import { startGrindScan, requestGrindStop, renderGrindResults, setAllVisibleGrindSelection } from "../features/grind.js";

import { submitSelectedProcessingSell, submitSelectedProcessingGems } from "../features/item-actions.js";
import {
  activateItemCollectionTab,
  collectSelectedProcessingItems,
  removeSelectedCollectionItems,
  setAllItemCollectionSelection,
} from "../features/item-collection.js";

import {
  addToBlacklist,
  findExpiredBlacklistEntries,
  lookupGameName,
  removeBlacklistEntries,
  renderBlacklist,
  setBlacklistEntriesFixed,
  updateBlRow,
} from "../features/blacklist.js";

import { renderResults, renderOrderResults, refreshPricingSummaries } from "./render.js";

import { updateAllActionStates, updateSurplusActionState } from "./action-state.js";

import { loadOrderCache } from "../services/order-cache.js";
import { loadItemCollection } from "../services/item-collection.js";

import { applyTabColors, applyTabOrder, enableTabDragReordering } from "./tab-drag.js";
import {
  WINTER_SALE_APPID,
  processingModeIncludesCards,
  processingModeIncludesDecorations,
} from "../services/processing-mode.js";

  let modalEl = null;
  let backdrop;

  export function getOuterHeight(element) {
    if (!element) return 0;
    const style = getComputedStyle(element);
    if (style.display === "none") return 0;
    const rect = element.getBoundingClientRect();
    return rect.height
      + (parseFloat(style.marginTop) || 0)
      + (parseFloat(style.marginBottom) || 0);
  }

  export function initLogResizers(root) {
    root.querySelectorAll(".stch-log-resizer").forEach(resizer => {
      const logPane = document.getElementById(resizer.dataset.log);
      if (!logPane || resizer.dataset.ready === "1") return;
      resizer.dataset.ready = "1";

      const contentPane = resizer.dataset.content
        ? document.getElementById(resizer.dataset.content)
        : null;

      resizer.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.preventDefault();

        const tab = resizer.closest(".stch-tab-content") || root;
        const tabHeight = tab.getBoundingClientRect().height || window.innerHeight;
        const startY = event.clientY;
        const startLogHeight = logPane.getBoundingClientRect().height || 160;
        const minLogHeight = 82;
        const minContentHeight = contentPane ? 82 : 42;
        const reservedHeight = [...tab.children].reduce((sum, child) => {
          if (child === logPane || child === resizer || child === contentPane) return sum;
          return sum + getOuterHeight(child);
        }, 0);
        const maxLogHeight = Math.max(
          minLogHeight,
          tabHeight - reservedHeight - getOuterHeight(resizer) - minContentHeight - 12
        );

        if (contentPane) {
          contentPane.style.flex = "1 1 0";
          contentPane.style.maxHeight = "none";
          contentPane.style.minHeight = `${minContentHeight}px`;
        }
        logPane.style.minHeight = `${minLogHeight}px`;

        const onMove = moveEvent => {
          const delta = moveEvent.clientY - startY;
          const nextHeight = Math.max(
            minLogHeight,
            Math.min(maxLogHeight, startLogHeight - delta)
          );
          logPane.style.flex = `0 0 ${nextHeight}px`;
          logPane.style.height = `${nextHeight}px`;
        };
        const onUp = () => {
          resizer.classList.remove("dragging");
          document.body.classList.remove("stch-log-resizing");
          document.removeEventListener("pointermove", onMove);
          document.removeEventListener("pointerup", onUp);
          document.removeEventListener("pointercancel", onUp);
        };

        resizer.classList.add("dragging");
        document.body.classList.add("stch-log-resizing");
        document.addEventListener("pointermove", onMove);
        document.addEventListener("pointerup", onUp);
        document.addEventListener("pointercancel", onUp);
      });
    });
  }

  export function openModal() {
    if (modalEl) {
      for (const el of [backdrop, modalEl]) {
        if (el.isConnected) continue;
        document.getElementById(el.id)?.remove();
        document.body.appendChild(el);
      }
      modalEl.style.display = "";
      backdrop.style.display = "block";
      if (modalEl.querySelector("#stch-tab-history.active")) activatePriceHistoryTab();
      return;
    }
    if (state.currencyContext?.currencyId) state.orderResults = loadOrderCache();
    else state.loadOrderCache = loadOrderCache;
    loadItemCollection();
    buildModal();
    if (!state.currencyContext?.currencyId) {
      void getWalletForPricing(new RequestQueue()).then(() => renderOrderResults(), () => {});
    }
  }

  export function buildModal(options = {}) {
    const initialTab = options.initialTab || "scan";
    const activeClass = tabName => initialTab === tabName ? "active" : "";
    const currencyStatus = '<span id="stch-currency-status"></span>';
    const buyMode = id => `<label>购买方式<select id="${id}" class="stch-input">
      <option value="complete1">补全单套</option>
      <option value="complete5">补至目标</option>
      <option value="buy1">购买单套</option>
      <option value="buy5">购买五套</option>
    </select></label>`;
    const scanPages = id => `<label>扫描页数 <input id="stch-${id}" class="stch-input" type="number" min="1" max="20" value="${state.cfg.maxBadgePages}"></label>`;
    const progressHtml = prefix => `<div class="stch-progress" id="${prefix}progress-wrap" style="display:none"><div class="stch-progress-bar" id="${prefix}progress-bar" style="width:0"></div><div class="stch-progress-text" id="${prefix}progress-text">0/0</div></div>`;
    const automaticStrategySettingsHtml = (sell = false) => AUTOMATIC_STRATEGY_SETTING_ROWS[Number(sell)].map(rule => `
      <div class="stch-auto-strategy-row">
        <span class="stch-auto-strategy-name">${rule.label}</span>
        ${rule.anchorKey ? `<label>${sell ? "" : "有订单墙时"}
          <select id="stch-${sell ? "sell-" : ""}auto-${rule.id}-wall-anchor" class="stch-input stch-auto-wall-anchor">
            ${(sell ? [["bottom", "出售墙底"], ["previous", "墙底低一档"]] : [["top", "订单墙顶"], ["bottom", "订单墙底"]]).map(([value, label]) => `<option value="${value}" ${state.cfg[rule.anchorKey] === value ? "selected" : ""}>${label}</option>`).join("")}
          </select></label>` : ""}
        ${sell ? "" : `<label>${rule.anchorKey ? "偏移" : "有订单墙时"}
          ${moneyInput("stch-auto-" + rule.id + "-wall-offset", state.cfg[rule.wallOffsetKey])}</label>`}
        <label>${sell ? "偏移" : "无订单墙时"}
          ${moneyInput((sell ? "stch-sell-auto-" : "stch-auto-") + rule.id + "-no-wall-offset", state.cfg[rule.noWallOffsetKey])}</label>
      </div>
    `).join("");
    const tabColorSettingsHtml = TAB_DEFINITIONS.map(({ id, label }) => `
      <label class="stch-tab-color-field">
        <span>${label}</span>
        <input class="stch-input stch-tab-color-input" data-tab-color="${id}"
          type="text" maxlength="7" spellcheck="false" placeholder="#66C0F4"
          value="${state.cfg.tabColors?.[id] || ""}">
      </label>
    `).join("");
    backdrop = document.createElement("div");
    backdrop.id = "stch-backdrop";
    backdrop.style.display = "block";
    backdrop.addEventListener("click", closeModal);
    document.body.appendChild(backdrop);

    const modal = document.createElement("div");
    modal.id = "stch-modal";
    modal.addEventListener("click", e => e.stopPropagation());
    modal.innerHTML = `
      <div class="stch-header">
        <h2>Steam 卡牌助手</h2>
        <button type="button" class="stch-close" aria-label="关闭">✕</button>
      </div>
      <div class="stch-body">
        <div class="stch-tabs">
          <span class="stch-tab ${activeClass("scan")}" data-tab="scan">价格扫描</span>
          <span class="stch-tab" data-tab="orders">订购卡牌</span>
          <span class="stch-tab ${activeClass("active-orders")}" data-tab="active-orders">订购单</span>
          <span class="stch-tab ${activeClass("history")}" data-tab="history">价格走势</span>
          <span class="stch-tab" data-tab="craft">徽章合成</span>
          <span class="stch-tab" data-tab="blacklist">黑名单</span>
          <span class="stch-tab" data-tab="surplus">物品处理</span>
          <span class="stch-tab" data-tab="collection">物品收藏</span>
          <span class="stch-tab stch-tab-right ${activeClass("settings")}" data-tab="settings">设置</span>
        </div>
        <div class="stch-tab-content ${activeClass("scan")}" id="stch-tab-scan">
          <div class="stch-toolbar stch-buy-fields">
            <label>单套上限 ${moneyInput("stch-threshold", state.cfg.threshold, true)}</label>
            ${buyMode("stch-buy-mode")}
            ${scanPages("max-pages")}
            <label>
              <input id="stch-foil-scan-mode" type="checkbox" ${state.cfg.foilScanMode ? "checked" : ""}>
              闪卡
            </label>
            <label>
              <input id="stch-include-drops" type="checkbox" ${state.cfg.includeDrops ? "checked" : ""}>
              包含掉落
            </label>
          </div>
          <div class="stch-toolbar stch-buy-fields">${priceControlsHtml("stch-order-", "stch-")}</div>
          <div class="stch-scan-actions">
            <button type="button" class="stch-btn" id="stch-scan-btn">开始扫描</button>
            <button type="button" class="stch-btn alt" id="stch-skip-btn" hidden>跳过当前</button>
            <div class="stch-bulk-actions" id="stch-bulk-actions">
              <button type="button" class="stch-btn alt" disabled id="stch-recalculate-btn">重新计算</button>
              <button type="button" class="stch-btn" disabled id="stch-submit-orders-btn">提交订购单</button>
            </div>
          </div>
          ${progressHtml("stch-")}
          <div class="stch-summary" id="stch-summary-row" style="display:none">
            <span class="stch-summary-text" id="stch-summary"></span>
            <span class="stch-selected-count" id="stch-selected-count"></span>
          </div>
          <div class="stch-status-text" id="stch-status"></div>
          <div class="stch-game-list" id="stch-list"></div>
          <div class="stch-log-resizer" data-log="stch-log" data-content="stch-list"></div>
          <div id="stch-log"></div>
        </div>
        <div class="stch-tab-content ${activeClass("history")}" id="stch-tab-history">
          <div class="stch-toolbar" id="stch-history-picker">
            <select id="stch-history-source" class="stch-input" aria-label="来源">
              <option value="scan">扫描记录</option>
              <option value="game">游戏 ID</option>
              <option value="manual">市场物品</option>
            </select>
            <select id="stch-history-app" class="stch-input" aria-label="应用"></select>
            <input id="stch-history-game" class="stch-input" inputmode="numeric" placeholder="游戏 ID" hidden>
            <select id="stch-history-kind" class="stch-input" aria-label="物品类别" hidden>
              <option value="card">卡牌</option>
              <option value="emoticon">表情</option>
              <option value="background">背景</option>
            </select>
            <button id="stch-history-search" class="stch-btn alt" type="button" hidden>查询</button>
            <input id="stch-history-manual" class="stch-input" placeholder="市场链接或物品名" hidden>
            <label id="stch-history-all-label" hidden><input id="stch-history-all" type="checkbox">全选</label>
            <button id="stch-history-add" class="stch-btn" type="button" disabled>添加</button>
            <div class="stch-bulk-actions">
              <span id="stch-history-time"></span>
              <button type="button" class="stch-btn alt" id="stch-history-refresh">全部刷新</button>
            </div>
          </div>
          <div id="stch-history-options"></div>
          <div class="stch-status-text" id="stch-history-status" style="display:none"></div>
          <div class="stch-game-list stch-h-list">
            <div class="stch-h-grid stch-h-head stch-row-header"><span>物品</span><span>求购最高 <em>／ 有效</em></span><span>在售最低 <em>／ 有效</em></span><span>销量</span></div>
            <div id="stch-history-list"></div>
          </div>
        </div>
        <div class="stch-tab-content" id="stch-tab-orders">
          <div class="stch-toolbar stch-buy-fields">
            <label>游戏 AppID <input id="stch-order-appid" class="stch-input" type="text" placeholder="1144400"></label>
            ${buyMode("stch-order-buy-mode")}
            <label>
              <input id="stch-order-manual-foil" type="checkbox">
              闪卡
            </label>
            <button type="button" class="stch-btn alt" id="stch-order-add-btn">加入</button>
            <div class="stch-bulk-actions" id="stch-order-bulk-actions">
              <button type="button" class="stch-btn alt" disabled id="stch-order-recalculate-btn">重新计算</button>
              <button type="button" class="stch-btn" disabled id="stch-order-submit-orders-btn">提交订购单</button>
            </div>
          </div>
          <div class="stch-toolbar stch-buy-fields">${priceControlsHtml("stch-order-page-", "stch-order-page-")}</div>
          <div class="stch-summary" id="stch-order-summary-row" style="display:none">
            <span class="stch-summary-text" id="stch-order-summary"></span>
          </div>
          <div class="stch-status-text" id="stch-order-status" style="display:none"></div>
          <div class="stch-game-list stch-order-page-list" id="stch-order-list"></div>
        </div>
        <div class="stch-tab-content ${activeClass("active-orders")}" id="stch-tab-active-orders">
          <div class="stch-toolbar stch-active-orders-toolbar">
            <label>游戏
              <select id="stch-active-orders-game" class="stch-input">
                <option value="all">全部游戏</option>
              </select>
            </label>
            <button type="button" class="stch-btn alt" id="stch-active-orders-refresh">刷新</button>
            <div id="stch-active-order-actions">
              <button type="button" class="stch-btn alt" disabled id="stch-active-orders-query-prices">查价</button>
              <label><input type="checkbox" class="stch-active-order-select-all" id="stch-active-orders-select-all" aria-label="全选当前游戏的订购单">全选</label>
              <button type="button" class="stch-btn alt" id="stch-active-orders-overpriced">选中溢价</button>
              <button type="button" class="stch-btn alt" id="stch-active-orders-underpriced">选中低价</button>
              <button type="button" class="stch-btn alt" disabled id="stch-active-orders-relist">重挂</button>
              <button type="button" class="stch-btn alt stch-btn-danger" disabled id="stch-active-orders-cancel-selected">撤单</button>
            </div>
          </div>
          <div class="stch-summary stch-active-orders-summary-row">
            <span class="stch-summary-text" id="stch-active-orders-summary">尚未读取订购单</span>
            <span class="stch-selected-count" id="stch-active-orders-selected-count"></span>
          </div>
          <div class="stch-status-text" id="stch-active-orders-status" style="display:none"></div>
          <div class="stch-active-orders-list" id="stch-active-orders-list"></div>
          <div class="stch-active-orders-log" id="stch-active-orders-log" style="display:none"></div>
        </div>
        <div class="stch-tab-content" id="stch-tab-craft">
          <div class="stch-toolbar">
            <label>合成模式
              <select id="stch-craft-mode" class="stch-input" style="width:100px">
                <option value="step" ${state.cfg.craftMode === "step" ? "selected" : ""}>逐级升级</option>
                <option value="max" ${state.cfg.craftMode === "max" ? "selected" : ""}>一次升满</option>
              </select>
            </label>
            ${scanPages("craft-max-pages")}
          </div>
          <div class="stch-scan-actions">
            <button type="button" class="stch-btn" id="stch-craft-scan-btn">扫描</button>
            <div id="stch-craft-actions">
              <button type="button" class="stch-btn alt" disabled id="stch-craft-one-btn">各 1 次</button>
              <button type="button" class="stch-btn alt" disabled id="stch-craft-max-btn">全部升满</button>
              <button type="button" class="stch-btn alt" disabled id="stch-craft-clear-btn">清零</button>
              <button type="button" class="stch-btn" disabled id="stch-craft-submit-btn">确认合成</button>
            </div>
          </div>
          ${progressHtml("stch-craft-")}
          <div class="stch-summary" id="stch-craft-summary-row" style="display:none">
            <span class="stch-summary-text" id="stch-craft-summary"></span>
          </div>
          <div class="stch-status-text" id="stch-craft-status"></div>
          <div class="stch-game-list stch-craft-list" id="stch-craft-list"></div>
          <div class="stch-log-resizer" data-log="stch-craft-log" data-content="stch-craft-list"></div>
          <div id="stch-craft-log"></div>
        </div>
        <div class="stch-tab-content" id="stch-tab-blacklist">
          <div class="stch-toolbar">
            <label>游戏 AppID <input id="stch-bl-appid" class="stch-input" type="text" style="width:100px" placeholder="1144400"></label>
            <button type="button" class="stch-btn alt" id="stch-bl-lookup">查询</button>
            <button type="button" class="stch-btn" id="stch-bl-add" hidden>加入黑名单</button>
            <button type="button" class="stch-btn" id="stch-bl-add-fixed" hidden>加入并固定</button>
            <button type="button" class="stch-btn alt stch-btn-danger" id="stch-bl-del-sel" hidden>删除</button>
            <button type="button" class="stch-btn alt" id="stch-bl-fix-sel" hidden>固定</button>
            <button type="button" class="stch-btn alt" id="stch-bl-unfix-sel" hidden>取消固定</button>
            <button type="button" class="stch-btn alt" disabled id="stch-bl-cleanup">清理过期</button>
            <span class="stch-bl-result" id="stch-bl-result"></span>
          </div>
          <div class="stch-toolbar">
            <label>价格上限 ${moneyInput("stch-auto-bl-threshold", state.cfg.autoBlackThreshold, true)}</label>
            <label>有效期 <input id="stch-blacklist-expiry-days" class="stch-input" type="number" min="1" step="1" value="${state.cfg.blacklistExpiryDays}"> 天</label>
            <label>
              <input id="stch-auto-bl-enabled" type="checkbox" ${state.cfg.autoBlackEnabled ? "checked" : ""}>
              自动加入黑名单
            </label>
            <label><input id="stch-early-prediction-auto-blacklist" type="checkbox" ${state.cfg.earlyPredictionAutoBlacklist ? "checked" : ""}> 预计超出上限也加入黑名单</label>
          </div>
          <div class="stch-bl-list" id="stch-bl-list"></div>
          <div class="stch-bl-list" id="stch-bl-list-fixed" style="max-height:100px;margin-top:8px;"></div>
          <div class="stch-bl-count" id="stch-bl-count"></div>
        </div>
        <div class="stch-tab-content" id="stch-tab-surplus">
          <div class="stch-toolbar stch-surplus-main-toolbar">
            <label>应用 <select id="stch-inventory-app" class="stch-input"><option value="753">Steam</option></select></label>
            <label class="stch-community-only">类型
              <select id="stch-surplus-item-mode" class="stch-input">
                <option value="all" ${state.cfg.surplusItemMode === "all" ? "selected" : ""}>全部</option>
                <option value="card" ${state.cfg.surplusItemMode === "card" ? "selected" : ""}>卡牌</option>
                <option value="decoration" ${state.cfg.surplusItemMode === "decoration" ? "selected" : ""}>背景和表情</option>
                <option value="background" ${state.cfg.surplusItemMode === "background" ? "selected" : ""}>背景</option>
                <option value="emoticon" ${state.cfg.surplusItemMode === "emoticon" ? "selected" : ""}>表情</option>
                <option value="event" ${state.cfg.surplusItemMode === "event" ? "selected" : ""}>活动物品</option>
                <option value="booster" ${state.cfg.surplusItemMode === "booster" ? "selected" : ""}>补充包</option>
              </select>
            </label>
            <label class="stch-community-only">
              <input id="stch-surplus-only-marketable" type="checkbox" ${state.cfg.surplusOnlyMarketable ? "checked" : ""}>
              只看可出售
            </label>
            <label class="stch-community-only">
              <input id="stch-surplus-only-recommended" type="checkbox" ${state.cfg.surplusOnlyRecommended ? "checked" : ""}>
              只看建议分解
            </label>
            ${priceControlsHtml("stch-surplus-sell-", "stch-surplus-sell-", true)}
            <label class="stch-community-only"><input id="stch-surplus-include-foil" type="checkbox" ${state.cfg.surplusIncludeFoil ? "checked" : ""}> 包含闪卡</label>
          </div>
          <div class="stch-scan-actions stch-surplus-action-row">
            <button type="button" class="stch-btn" id="stch-surplus-scan-btn">开始检测</button>
            <div id="stch-surplus-action-buttons">
              <button type="button" class="stch-btn alt" disabled id="stch-surplus-select-all-btn">全选</button>
              <button type="button" class="stch-btn alt stch-community-only" disabled id="stch-surplus-collect-btn">收藏</button>
              <button type="button" class="stch-btn alt" disabled id="stch-surplus-sell-btn">出售</button>
              <button type="button" class="stch-btn stch-btn-danger stch-community-only" disabled id="stch-surplus-gem-btn">转化宝石</button>
            </div>
          </div>
          <div class="stch-surplus-mode-panel" id="stch-surplus-processing-panel">
            ${progressHtml("stch-surplus-")}
            <div class="stch-summary" id="stch-surplus-summary-row" style="display:none">
              <span class="stch-summary-text stch-processing-summary" id="stch-surplus-summary"></span>
              <span class="stch-summary-text stch-processing-summary" id="stch-grind-summary"></span>
            </div>
            <div class="stch-status-text" id="stch-surplus-status"></div>
            <div class="stch-game-list stch-inventory-grid" id="stch-processing-list">
              <div class="stch-processing-results" id="stch-surplus-list"></div>
              <div class="stch-processing-results" id="stch-grind-list"></div>
              <div class="stch-inventory-empty" id="stch-processing-empty">尚未检测到物品</div>
            </div>
            <div class="stch-log-resizer" data-log="stch-surplus-log" data-content="stch-processing-list"></div>
            <div id="stch-surplus-log"></div>
          </div>
        </div>
        <div class="stch-tab-content" id="stch-tab-collection">
          <div class="stch-scan-actions stch-collection-actions">
            <span class="stch-summary-text" id="stch-collection-summary" title="出售和分解时跳过收藏"></span>
            <button type="button" class="stch-btn alt" disabled id="stch-collection-select-all">全选</button>
            <button type="button" class="stch-btn alt stch-btn-danger" disabled id="stch-collection-remove">移除</button>
          </div>
          <div class="stch-status-text" id="stch-collection-status" style="display:none"></div>
          <div class="stch-game-list stch-inventory-grid" id="stch-collection-list"></div>
        </div>
        <div class="stch-tab-content ${activeClass("settings")} ${state.cfg.showAdvancedSettings ? "stch-show-advanced" : ""}" id="stch-tab-settings">
          <div class="stch-settings-layout">
            <div class="stch-settings-nav">
              <button class="stch-settings-nav-item active" type="button" data-settings-page="general">常规</button>
              <button class="stch-settings-nav-item" type="button" data-settings-page="personalization">个性化</button>
            </div>
            <div class="stch-settings-main">
              <div class="stch-settings-panel active" data-settings-panel="general">
                <div class="stch-toolbar">
            <label>备用币种
              <select id="stch-currency-fallback" class="stch-input" style="width:138px">
                <option value="">—</option>
                ${Object.entries(CURRENCY_IDS).map(([code, id]) => `<option value="${id}" ${state.cfg.currencyId === id ? "selected" : ""}>${code}</option>`).join("")}
              </select>
            </label>
            <span class="stch-settings-hint">当前使用：${currencyStatus}</span>
          </div>
          <div class="stch-toolbar">
            <label>网页并发 <input id="stch-parallel-order-pricing-concurrency" class="stch-input" type="number" min="1" value="${getHtmlRequestConcurrency(state.cfg)}"></label>
            <label>其他并发 <input id="stch-parallel-other-requests-concurrency" class="stch-input" type="number" min="1" value="${getOtherRequestConcurrency(state.cfg)}"></label>
          </div>
          <div class="stch-toolbar">
            <label>
              <input id="stch-sidebar-disabled" type="checkbox" ${state.cfg.sidebarDisabled ? "checked" : ""}>
              关闭侧栏
            </label>
            <label><input id="stch-experimental-pricing" type="checkbox" ${state.cfg.experimentalPricing ? "checked" : ""}> 实验性买卖定价</label>
          </div>
          <div id="stch-bias-panel" hidden>
            <div class="stch-bias-control">
              <label for="stch-pricing-bias"><span>收益</span><strong id="stch-bias-label"></strong><span>速度</span></label>
              <input id="stch-pricing-bias" type="range" min="-2" max="2" step="1" value="${state.cfg.pricingBias}"
                list="stch-bias-steps" aria-label="定价倾向" aria-describedby="stch-bias-estimates stch-bias-note">
              <datalist id="stch-bias-steps"><option value="-2"></option><option value="-1"></option><option value="0"></option><option value="1"></option><option value="2"></option></datalist>
            </div>
            <output id="stch-bias-estimates" for="stch-pricing-bias"></output>
            <div id="stch-bias-note" class="stch-settings-hint" title="速度按平均等待时间的倒数估算，每张最多计入 60 分钟。">
              智能定价使用默认参数时生效 · 100 种卡人民币回测 · 相对均衡档
            </div>
          </div>
          <div class="stch-settings-section-title stch-advanced-setting">购买价格</div>
          <div class="stch-auto-strategy-settings stch-advanced-setting">
            ${automaticStrategySettingsHtml()}
            <div class="stch-auto-strategy-hint">买单集中在相邻价位时，最高价是墙顶，最低价是墙底。</div>
          </div>
          <div class="stch-settings-section-title stch-advanced-setting">出售价格</div>
          <div class="stch-auto-strategy-settings stch-advanced-setting">
            ${automaticStrategySettingsHtml(true)}
          </div>
          <div class="stch-settings-section-title">卡牌价格扫描</div>
          <div class="stch-toolbar">
            <label>订购缓存保留 <input id="stch-order-cache-days" class="stch-input" type="number" min="0" step="1" value="${state.cfg.orderCacheDays}"> 天</label>
            <label><input id="stch-early-price-prediction" type="checkbox" ${state.cfg.earlyPricePrediction ? "checked" : ""}> 跳过预计超出上限的卡组</label>
            <label title="扫描缺价、没有买单或下单时查价失败，按钱包币种的最低允许价出价">
              <input id="stch-minimum-price-fallback" type="checkbox" ${state.cfg.minimumPriceFallback ? "checked" : ""}>
              缺价时按 Steam 最低价出价
            </label>
            <label><input id="stch-skip-cached-orders" type="checkbox" ${state.cfg.skipCachedOrderResults ? "checked" : ""}> 跳过已缓存卡组</label>
          </div>
          <div class="stch-toolbar stch-advanced-setting">
            <label><input id="stch-show-scan-completion-column" type="checkbox" ${state.cfg.showScanCompletionColumn ? "checked" : ""}> 显示单套补全价</label>
            <label><input id="stch-show-scan-sell-set-column" type="checkbox" ${state.cfg.showScanSellSetColumn ? "checked" : ""}> 显示单套在售价</label>
          </div>
          <div class="stch-settings-section-title stch-advanced-setting">徽章合成</div>
          <div class="stch-toolbar stch-advanced-setting">
            <label>合成间隔 <input id="stch-craft-interval" class="stch-input" type="number" min="200" step="100" value="${state.cfg.craftInterval}"> ms</label>
          </div>
          <div class="stch-settings-section-title">物品处理</div>
          <div class="stch-toolbar">
            <label><input id="stch-surplus-keep-max-level-cards" type="checkbox" ${state.cfg.surplusKeepMaxLevelCards ? "checked" : ""}> 保留满级卡牌</label>
            <label>默认保留 <input id="stch-grind-reserve-copies" class="stch-input" type="number" min="0" step="1" value="${state.cfg.grindReserveCopies}"> 份背景/表情</label>
            <label>
              <input id="stch-grind-include-points-shop" type="checkbox" ${state.cfg.grindIncludePointsShopItems ? "checked" : ""}>
              优先保留点数商店物品
            </label>
          </div>
              </div>
              <div class="stch-settings-panel" data-settings-panel="personalization">
                <div class="stch-settings-section-title">标签颜色</div>
                <div class="stch-tab-color-settings">${tabColorSettingsHtml}</div>
                <div class="stch-tab-color-help">留空恢复默认</div>
                <div class="stch-footer-status" id="stch-personalization-status"></div>
              </div>
            </div>
          </div>
          <div class="stch-settings-page-actions">
            <label class="stch-advanced-toggle"><input id="stch-show-advanced-settings" type="checkbox" ${state.cfg.showAdvancedSettings ? "checked" : ""}> 显示高级设置</label>
            <span class="stch-footer-status" id="stch-settings-action-status"></span>
            <button type="button" class="stch-btn alt" id="stch-settings-export-data">导出数据</button>
            <button type="button" class="stch-btn alt" id="stch-settings-import-data">导入数据</button>
            <input id="stch-settings-import-file" type="file" accept="application/json,.json" hidden>
            <button type="button" class="stch-btn alt" id="stch-settings-clear-cache">清除订购缓存</button>
            <button type="button" class="stch-btn stch-btn-danger" id="stch-settings-reset">恢复默认设置</button>
          </div>
        </div>
      </div>
      <div class="stch-footer">
        <span class="stch-label">V__VERSION__</span>
      </div>
    `;
    document.body.appendChild(modal);
    const tabsContainer = modal.querySelector(".stch-tabs");
    state.cfg.tabOrder = applyTabOrder(tabsContainer, state.cfg.tabOrder);
    state.cfg.tabColors = applyTabColors(tabsContainer, state.cfg.tabColors);
    enableTabDragReordering(tabsContainer, order => {
      state.cfg.tabOrder = order;
      saveConfig(state.cfg);
    });
    modalEl = modal;
    initLogResizers(modal);

    modal.querySelector(".stch-close").addEventListener("click", closeModal);

    const appSelect = document.getElementById("stch-inventory-app");
    let inventoryApps;
    async function populateInventoryApps() {
      if (inventoryApps) return;
      inventoryApps = [];
      try {
        inventoryApps = await loadInventoryApps();
        for (const app of inventoryApps) appSelect.add(new Option(app.name, app.appid));
        appSelect.value = state.processingApp?.appid || "753";
        appSelect.title = state.processingApp?.name || "";
      } catch (error) {
        inventoryApps = null;
        surplusStatus.log(`读取库存应用失败: ${error.message}`, "warn");
      }
    }
    const applySurplusItemMode = () => {
      appSelect.title = state.processingApp?.name || "";
      const panel = document.getElementById("stch-tab-surplus");
      panel.classList.toggle("stch-market-items", !!state.processingApp);
      panel.classList.toggle("stch-boosters", getProcessingMode() === "booster");
      renderSurplusResults();
      renderGrindResults();
      updateSurplusActionState();
    };
    appSelect.addEventListener("change", () => {
      state.processingApp = inventoryApps?.find(app => String(app.appid) === appSelect.value) || null;
      state.surplusResults = [];
      state.grindResults = [];
      state.selectedSurplusResults.clear();
      state.selectedGrindResults.clear();
      document.getElementById("stch-surplus-log").replaceChildren();
      surplusStatus.setStatus("");
      surplusStatus.hideProgress();
      applySurplusItemMode();
    });
    bindSettingsControls(modal, {
      applySurplusItemMode,
      rebuildModal() {
        modal.remove();
        backdrop.remove();
        modalEl = null;
        buildModal({ initialTab: "settings" });
      },
    });
    bindPricingControls(refreshPricingSummaries);

    const activateTab = tabName => {
      if (tabName !== "history") stopPriceHistoryRefresh({ silent: true });
      modal.querySelectorAll(".stch-tab").forEach(tab => {
        tab.classList.toggle("active", tab.dataset.tab === tabName);
      });
      modal.querySelectorAll(".stch-tab-content").forEach(content => {
        content.classList.toggle("active", content.id === `stch-tab-${tabName}`);
      });
      if (tabName === "blacklist") renderBlacklist();
      if (tabName === "orders") {
        const loaded = hasCurrentActiveBuyOrders();
        renderOrderResults();
        if (state.orderResults.length && !loaded && !state.activeOrdersLoading) {
          void refreshActiveBuyOrders().then(renderOrderResults);
        }
      }
      if (tabName === "active-orders") activateActiveBuyOrdersTab();
      if (tabName === "history") activatePriceHistoryTab();
      if (tabName === "surplus") {
        populateInventoryApps();
        applySurplusItemMode();
      }
      if (tabName === "collection") activateItemCollectionTab();
    };
    // Tab switching
    modal.querySelectorAll(".stch-tab[data-tab]").forEach(tab => {
      tab.addEventListener("click", () => {
        activateTab(tab.dataset.tab);
      });
    });

    const bindTask = (id, start, stop) => {
      const button = document.getElementById(id);
      button.addEventListener("click", () => {
        if (button.hasAttribute("data-idle")) stop();
        else start();
      });
    };
    bindTask("stch-scan-btn", startScan, requestStop);
    document.getElementById("stch-skip-btn").addEventListener("click", skipCurrentBadge);
    document.getElementById("stch-recalculate-btn").addEventListener("click", recalculateSelectedResults);
    document.getElementById("stch-submit-orders-btn").addEventListener("click", submitSelectedBuyOrders);
    document.getElementById("stch-order-add-btn").addEventListener("click", () => addManualOrderAppid());
    document.getElementById("stch-order-manual-foil").addEventListener("change", renderOrderResults);
    document.getElementById("stch-order-list").addEventListener("click", event => {
      if (event.target.id !== "stch-winter-add") return;
      event.preventDefault();
      addManualOrderAppid(WINTER_SALE_APPID);
    });
    document.getElementById("stch-order-recalculate-btn").addEventListener("click", recalculateSelectedOrderResults);
    document.getElementById("stch-order-submit-orders-btn").addEventListener("click", async () => {
      await submitSelectedOrderBuyOrders();
      renderOrderResults();
    });
    initActiveBuyOrdersUi();
    bindTask("stch-craft-scan-btn", startCraftScan, requestCraftStop);
    document.getElementById("stch-craft-one-btn").addEventListener("click", () => setAllCraftCounts("one"));
    document.getElementById("stch-craft-max-btn").addEventListener("click", () => setAllCraftCounts("max"));
    document.getElementById("stch-craft-clear-btn").addEventListener("click", () => setAllCraftCounts("clear"));
    document.getElementById("stch-craft-submit-btn").addEventListener("click", submitCraftPlan);
    let processingBatchStopped = false;
    bindTask("stch-surplus-scan-btn", async () => {
      const mode = getProcessingMode();
      if (mode === "market" || mode === "booster") return startGrindScan();
      processingBatchStopped = false;
      const cards = processingModeIncludesCards(mode);
      const decorations = processingModeIncludesDecorations(mode);
      const inventorySnapshot = cards && decorations ? {} : undefined;
      if (inventorySnapshot) {
        state.grindResults = [];
        state.selectedGrindResults = new Set();
        state.grindGemPrice = null;
        renderGrindResults();
      }
      if (cards) await startSurplusScan({ inventorySnapshot });
      if (!processingBatchStopped && decorations) await startGrindScan({ inventorySnapshot, preserveLog: cards });
    }, () => {
      processingBatchStopped = true;
      if (state.surplusScanning) requestSurplusStop();
      else if (state.grindScanning) requestGrindStop();
    });
    document.getElementById("stch-surplus-select-all-btn").addEventListener("click", () => {
      const list = document.getElementById("stch-processing-list");
      const select = !!list?.querySelector(".stch-inv-tile:not([aria-disabled]):not(.selected)");
      setAllVisibleSurplusSelection(select);
      setAllVisibleGrindSelection(select);
      updateAllActionStates();
    });
    document.getElementById("stch-surplus-sell-btn").addEventListener("click", () => {
      submitSelectedProcessingSell();
      updateAllActionStates();
    });
    document.getElementById("stch-surplus-collect-btn").addEventListener("click", () => {
      collectSelectedProcessingItems();
    });
    document.getElementById("stch-surplus-gem-btn").addEventListener("click", () => {
      submitSelectedProcessingGems();
      updateAllActionStates();
    });
    document.getElementById("stch-collection-select-all").addEventListener("click", () => {
      const total = state.itemCollectionItems?.length || 0;
      const selected = state.selectedItemCollection?.size || 0;
      setAllItemCollectionSelection(!(total > 0 && selected === total));
    });
    document.getElementById("stch-collection-remove").addEventListener("click", () => {
      removeSelectedCollectionItems();
    });
    applyScanModeTheme();

    // Game/AppID blacklist tab
    // Source: 0 = 手动 (manual query+add), 1 = 自动 (auto threshold during scan)
    // Fixed:  0 = 普通游戏黑名单,       1 = 固定游戏黑名单 (permanent, ignored by cleanup)
    // Days:   computed from stored Date.now() timestamp, 0 = today

    document.getElementById("stch-bl-lookup").addEventListener("click", () => {
      const appid = document.getElementById("stch-bl-appid").value.trim();
      if (!appid || !/^\d+$/.test(appid)) {
        document.getElementById("stch-bl-result").textContent = "请输入有效的 AppID";
        return;
      }
      document.getElementById("stch-bl-result").textContent = "查询中...";
      lookupGameName(appid).then(name => {
        state.blLookupAppid = appid;
        state.blLookupName = name;
        document.getElementById("stch-bl-result").textContent = name ? `${appid} — ${name}` : "未找到该游戏";
        updateBlRow();
      });
    });

    document.getElementById("stch-bl-add").addEventListener("click", () => {
      if (!state.blLookupAppid || !state.blLookupName) return;
      const result = addToBlacklist(state.blLookupAppid, state.blLookupName, 0, 0);
      if (!result.ok) return;
      document.getElementById("stch-bl-result").textContent = `${state.blLookupName} 已加入黑名单`;
      document.getElementById("stch-bl-appid").value = "";
      state.blLookupAppid = "";
      state.blLookupName = "";
      renderBlacklist();
    });

    document.getElementById("stch-bl-add-fixed").addEventListener("click", () => {
      if (!state.blLookupAppid || !state.blLookupName) return;
      const result = addToBlacklist(state.blLookupAppid, state.blLookupName, 0, 1);
      if (!result.ok) return;
      document.getElementById("stch-bl-result").textContent = `${state.blLookupName} 已加入并固定`;
      document.getElementById("stch-bl-appid").value = "";
      state.blLookupAppid = "";
      state.blLookupName = "";
      renderBlacklist();
    });

    document.getElementById("stch-bl-del-sel").addEventListener("click", () => {
      const list = document.getElementById("stch-bl-list");
      const listFixed = document.getElementById("stch-bl-list-fixed");
      if (!list) return;
      const allCbs = [...list.querySelectorAll(".stch-bl-cb:checked")];
      if (listFixed) allCbs.push(...listFixed.querySelectorAll(".stch-bl-cb:checked"));
      if (allCbs.length === 0) return;
      const result = removeBlacklistEntries(allCbs.map(cb => cb.dataset.appid));
      if (!result.ok) return;
      renderBlacklist();
    });

    document.getElementById("stch-bl-fix-sel").addEventListener("click", () => {
      const list = document.getElementById("stch-bl-list");
      const listFixed = document.getElementById("stch-bl-list-fixed");
      if (!list) return;
      const allCbs = [...list.querySelectorAll(".stch-bl-cb:checked")];
      if (listFixed) allCbs.push(...listFixed.querySelectorAll(".stch-bl-cb:checked"));
      if (allCbs.length === 0) return;
      const result = setBlacklistEntriesFixed(allCbs.map(cb => cb.dataset.appid), true);
      if (!result.ok) return;
      renderBlacklist();
    });

    document.getElementById("stch-bl-unfix-sel").addEventListener("click", () => {
      const list = document.getElementById("stch-bl-list");
      const listFixed = document.getElementById("stch-bl-list-fixed");
      if (!list) return;
      const allCbs = [...list.querySelectorAll(".stch-bl-cb:checked")];
      if (listFixed) allCbs.push(...listFixed.querySelectorAll(".stch-bl-cb:checked"));
      if (allCbs.length === 0) return;
      const result = setBlacklistEntriesFixed(allCbs.map(cb => cb.dataset.appid), false);
      if (!result.ok) return;
      renderBlacklist();
    });

    document.getElementById("stch-bl-cleanup").addEventListener("click", () => {
      const expiryDays = Math.max(
        1,
        Number(state.cfg.blacklistExpiryDays) || DEFAULT_CONFIG.blacklistExpiryDays
      );
      const preview = findExpiredBlacklistEntries(expiryDays);
      if (!preview.ok) {
        renderBlacklist();
        return;
      }
      const expired = preview.appids;
      if (expired.length === 0) {
        document.getElementById("stch-bl-result").textContent = "没有过期项";
        return;
      }
      if (!confirm(`清理 ${expired.length} 项超过 ${expiryDays} 天的黑名单记录？`)) return;
      const result = removeBlacklistEntries(expired);
      if (!result.ok) return;
      document.getElementById("stch-bl-result").textContent = `已清理 ${expired.length} 项`;
      renderBlacklist();
    });

    renderResults();
    activateTab(initialTab);
    updateAllActionStates();
  }

  export function closeModal() {
    stopPriceHistoryRefresh({ silent: true });
    if (backdrop) backdrop.style.display = "none";
    if (modalEl) modalEl.style.display = "none";
  }
