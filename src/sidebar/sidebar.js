import { SIDEBAR_PINNED_KEY, SIDEBAR_GEM_PRICE_KEY } from "../constants.js";
import { state } from "../state.js";

import { formatInt, formatMoney } from "../utils/format.js";

import { getGemSackSellerNetCents, getGemBreakEvenBuyerPrice } from "../utils/market-fees.js";

import { loadSidebarProfileInfo } from "./profile.js";

import {
  loadSidebarGemInfo,
  loadSidebarGemPrice,
  resetSessionGemPrice,
} from "./gems.js";

import { isPriceOverviewProbeBlocked, updateAllActionStates } from "../ui/action-state.js";

  const sidebarData = {
    profile: null,
    gems: null,
    gemPrice: null,
    error: "",
  };

  const field = name => document.getElementById("stch-sidebar-" + name);

  function setSidebarText(id, text, title = "") {
    const el = field(id);
    el.textContent = text;
    el.title = title || text;
  }

  function renderSidebar() {
    if (!document.getElementById("stch-sidebar")) return;
    const profile = sidebarData.profile || {};
    const gems = sidebarData.gems || {};
    const gemPrice = sidebarData.gemPrice || {};
    const avatar = field("avatar");
    if (profile.avatar && avatar.getAttribute("src") !== profile.avatar) avatar.src = profile.avatar;
    const hasRemainingXp = Number.isFinite(Number(profile.remainingXp))
      && Number.isFinite(Number(profile.stepXp))
      && Number(profile.stepXp) > 0;
    setSidebarText("name", profile.name || "Steam 用户");
    setSidebarText("level", profile.level ? `Lv ${formatInt(profile.level)}` : "—");
    setSidebarText("xp", profile.totalXp ? formatInt(profile.totalXp) : "—");
    setSidebarText(
      "next",
      hasRemainingXp
        ? `${formatInt(profile.remainingXp)} / ${formatInt(profile.stepXp)}`
        : "—"
    );

    const percent = profile.stepXp ? 100 * profile.earnedThisLevel / profile.stepXp : 0;
    field("progress-bar").style.width = `${Math.min(100, Math.max(0, percent))}%`;

    setSidebarText("gems", formatInt(gems.totalGems));
    setSidebarText("sacks", gems.sackCount ? `含 ${formatInt(gems.sackCount)} 袋` : "");

    const change = field("change");
    const delta = gemPrice.priceCents - gemPrice.previousPriceCents;
    change.textContent = gemPrice.priceCents && gemPrice.previousPriceCents
      ? (delta > 0 ? "+" : delta === 0 ? "±" : "") + formatMoney(delta)
      : "";
    change.className = delta > 0 ? "rise" : delta < 0 ? "fall" : "";
    const gemSackNetCents = gemPrice.priceCents
      ? getGemSackSellerNetCents(gemPrice.priceCents)
      : 0;
    const priceTitle = gemPrice.priceCents
      ? `${gemPrice.source}${gemPrice.volume ? `，成交量 ${formatInt(gemPrice.volume)}` : ""}，税后到手约 ${formatMoney(gemSackNetCents)}`
      : "暂无宝石袋市场价格";
    setSidebarText("gem-price", gemPrice.priceCents ? formatMoney(gemPrice.priceCents) : "—", priceTitle);

    const breakEven10 = gemPrice.priceCents
      ? getGemBreakEvenBuyerPrice(10, gemPrice.priceCents)
      : 0;
    const breakEvenTitle = breakEven10
      ? `按每袋税后 ${formatMoney(gemSackNetCents)} 折算，卖出所得相当于 10 宝石时的买家支付价`
      : "暂无宝石袋市场价格";
    setSidebarText(
      "grind-threshold",
      breakEven10 ? `${formatMoney(breakEven10)} / 10 宝石` : "—",
      breakEvenTitle
    );

    field("status").textContent = state.sidebarPriceRefreshing ? "正在刷新…" : sidebarData.error;
  }

  export async function refreshSidebarData({ forceGemPrice = false, pricesOnly = false } = {}) {
    if (pricesOnly && !sidebarData.gems) return;
    if (isPriceOverviewProbeBlocked()) return;
    if (forceGemPrice) resetSessionGemPrice();
    state.sidebarPriceRefreshing = true;
    sidebarData.error = "";
    renderSidebar();
    updateAllActionStates();
    try {
      const [gemsResult, priceResult] = await Promise.allSettled([
        pricesOnly ? sidebarData.gems : loadSidebarProfileInfo().then(profile => {
          sidebarData.profile = profile;
          renderSidebar();
          return loadSidebarGemInfo(profile.steamId);
        }),
        loadSidebarGemPrice(),
      ]);
      if (gemsResult.status === "fulfilled") {
        sidebarData.gems = gemsResult.value;
      } else {
        sidebarData.error = gemsResult.reason?.message || "库存宝石读取失败";
      }
      if (priceResult.status === "fulfilled") {
        const currentPriceCents = Number(priceResult.value?.priceCents) || 0;
        const currencyId = Number(
          priceResult.value?.currencyId
          || state?.currencyContext?.currencyId
          || 0
        );
        const savedGemPrice = GM_getValue(SIDEBAR_GEM_PRICE_KEY, null);
        const savedCurrencyId = typeof savedGemPrice === "object"
          ? Number(savedGemPrice?.currencyId || 23)
          : 23;
        const previousPriceCents = Number(
          savedCurrencyId === currencyId && typeof savedGemPrice === "object"
            ? savedGemPrice?.priceCents
            : savedCurrencyId === currencyId
              ? savedGemPrice
              : 0
        ) || 0;
        sidebarData.gemPrice = {
          ...priceResult.value,
          previousPriceCents,
        };
        if (currencyId && currentPriceCents > 0) {
          GM_setValue(SIDEBAR_GEM_PRICE_KEY, {
            schemaVersion: 2,
            currencyId,
            priceCents: currentPriceCents,
            observedAt: Date.now(),
          });
        }
      } else if (!sidebarData.error) {
        sidebarData.error = priceResult.reason?.message || "宝石价格读取失败";
      }
    } catch (error) {
      sidebarData.error = error?.message || "侧栏信息读取失败";
    } finally {
      state.sidebarPriceRefreshing = false;
      renderSidebar();
      updateAllActionStates();
    }
  }

  export function setSidebarEnabled(enabled) {
    if (!enabled) {
      document.getElementById("stch-sidebar")?.remove();
      return;
    }
    injectSidebar();
  }

  export function injectSidebar() {
    if (document.getElementById("stch-sidebar")) return;

    const sidebar = document.createElement("aside");
    sidebar.id = "stch-sidebar";
    sidebar.innerHTML = `
      <div class="stch-sidebar-panel">
        <div class="stch-sidebar-head">
          <img id="stch-sidebar-avatar" alt="">
          <div class="stch-sidebar-title">
            <div id="stch-sidebar-name"></div>
            <div id="stch-sidebar-level"></div>
          </div>
          <button id="stch-sidebar-pin" class="stch-btn alt" type="button"></button>
        </div>
        <div class="stch-sidebar-body">
          <div>经验<span id="stch-sidebar-xp"></span></div>
          <div>升级还需<span id="stch-sidebar-next"></span></div>
          <div class="stch-sidebar-progress"><div id="stch-sidebar-progress-bar"></div></div>
          <div>宝石总数<span><small id="stch-sidebar-sacks"></small><span id="stch-sidebar-gems"></span></span></div>
          <div>宝石袋价格<span><small id="stch-sidebar-change"></small><span id="stch-sidebar-gem-price"></span></span></div>
          <div>分解临界点<span id="stch-sidebar-grind-threshold"></span></div>
        </div>
        <div class="stch-sidebar-actions">
          <span id="stch-sidebar-status" role="status"></span>
          <button id="stch-sidebar-refresh" class="stch-btn alt" type="button">刷新</button>
        </div>
      </div>
      <button id="stch-sidebar-handle" type="button" aria-label="侧栏"></button>
    `;
    document.body.appendChild(sidebar);

    const pin = field("pin");
    const handle = field("handle");
    const setPinned = pinned => {
      sidebar.classList.toggle("pinned", pinned);
      pin.textContent = pinned ? "收起" : "固定";
      handle.setAttribute("aria-pressed", String(pinned));
    };
    setPinned(!!GM_getValue(SIDEBAR_PINNED_KEY, false));
    pin.onclick = handle.onclick = () => {
      const pinned = !sidebar.classList.contains("pinned");
      setPinned(pinned);
      GM_setValue(SIDEBAR_PINNED_KEY, pinned);
    };
    field("refresh").onclick = () => refreshSidebarData({ forceGemPrice: true });

    const loadOnView = () => {
      if (!sidebarData.gems && !sidebarData.error) void refreshSidebarData();
    };
    sidebar.addEventListener("pointerenter", loadOnView);
    sidebar.addEventListener("focusin", loadOnView);
    renderSidebar();
  }
