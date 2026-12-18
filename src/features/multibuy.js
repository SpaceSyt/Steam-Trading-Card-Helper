import { state } from "../state.js";

import { $J, unsafeWindow } from "../globals.js";

import { getBadgeTargetLevel, getBadgeUrlSuffix } from "../utils/badge.js";

import { getSteamId, getProfileUrl, getMarketMinimumPriceCents } from "../utils/steam.js";

import { getMarketHashNameFromLink, getMarketListingUrl } from "../parsers/market-listing.js";

import { MULTIBUY_DATA_KEY, MULTIBUY_DATA_TTL, MULTIBUY_FILL_TIMEOUT } from "../constants.js";

import { scanStatus } from "../status-controllers.js";

import { getActiveCurrencyContext, roundMarketAmount } from "../services/currency.js";

const { log } = scanStatus;

  export function getMultibuyQuantity(mode, badgeLevel, owned, targetLevel = 5) {
    const maxLevel = Math.max(1, Math.floor(Number(targetLevel) || 5));
    switch (mode) {
      case "complete5": return Math.max(0, (maxLevel - badgeLevel) - owned);
      case "buy1":      return 1;
      case "buy5":      return maxLevel;
      default:          return owned < 1 ? 1 : 0;
    }
  }

  export function sameMarketItems(left, right) {
    if (left.length !== right.length) return false;
    const a = [...left].sort();
    const b = [...right].sort();
    return a.every((item, index) => item === b[index]);
  }

  function getMultibuyItems(params) {
    const repeatedItems = params.getAll("items[]");
    if (repeatedItems.length > 0) {
      const quantities = params.getAll("qty[]");
      return repeatedItems.map((name, i) => ({ name, qty: quantities[i] }));
    }

    const indexedItems = [];
    for (const [key, value] of params.entries()) {
      const match = key.match(/^items\[(\d+)\]$/);
      if (match) {
        indexedItems.push({ index: Number(match[1]), name: value, qty: params.get(`qty[${match[1]}]`) });
      }
    }
    indexedItems.sort((a, b) => a.index - b.index);
    return indexedItems;
  }

  export function getFieldContext(field) {
    const attributes = [
      field?.name,
      field?.id,
      field?.className,
      field?.getAttribute?.("placeholder"),
      field?.getAttribute?.("aria-label"),
      field?.getAttribute?.("data-field"),
    ];
    return attributes.filter(Boolean).join(" ").toLowerCase();
  }

  export function findMultibuyFields(row) {
    const steamQuantity = row.querySelector(
      "input.market_multi_quantity, input[name$='_qty'], input[id$='_qty']"
    );
    const steamPrice = row.querySelector(
      "input.market_multi_price, input[name$='_price'], input[id$='_price']"
    );
    if (steamQuantity || steamPrice) {
      return { quantity: steamQuantity, price: steamPrice };
    }

    const fields = [...row.querySelectorAll("input, select")].filter(field => {
      const type = (field.type || "").toLowerCase();
      return !field.disabled && !["hidden", "button", "submit", "checkbox", "radio"].includes(type);
    });
    const quantityPattern = /qty|quantity|count|数量/;
    const pricePattern = /price|cost|currency|buyorder|金额|价格|单价/;
    const quantity = fields.find(field => quantityPattern.test(getFieldContext(field))) || null;

    const priceCandidates = fields.filter(
      field => field !== quantity && (field.tagName || "").toUpperCase() !== "SELECT"
    );
    let price = priceCandidates.find(field => pricePattern.test(getFieldContext(field))) || null;
    if (!price) {
      const nestedPriceFields = [...row.querySelectorAll(
        ".market_multibuy_price input, .market_commodity_buyorder_price input, [class*='price'] input"
      )].filter(field => priceCandidates.includes(field));
      if (nestedPriceFields.length === 1) price = nestedPriceFields[0];
    }
    if (!price && priceCandidates.length === 1) {
      price = priceCandidates[0];
    }

    return { quantity, price };
  }

  export function findMultibuyRow(link) {
    const isSingleItemContainer = node => {
      if (!node?.querySelector("input, select")) return false;
      const listingCount = node.querySelectorAll?.('a[href*="/market/listings/753/"]').length || 0;
      return listingCount <= 1;
    };
    const preferred = link.closest(
      "tr, .market_multibuy_item, .multibuy_item_row, [class*='multibuy'][class*='item']"
    );
    if (isSingleItemContainer(preferred)) return preferred;

    let node = link.parentElement;
    for (let depth = 0; node && node !== document.body && depth < 8; depth++, node = node.parentElement) {
      if (isSingleItemContainer(node)) return node;
    }
    return null;
  }

  export function setMultibuyFieldValue(field, value) {
    if (!field) return false;
    const nextValue = String(value);
    if (field.value === nextValue) return false;
    field.value = nextValue;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "0" }));
    if ($J?.fn?.jquery) $J(field).trigger("blur");
    else field.dispatchEvent(new Event("blur"));
    return true;
  }

  export function openMultibuy(info) {
    const cardsWithHash = info.cards.filter(c => c.marketHashName);
    if (cardsWithHash.length === 0) {
      log(`${info.gameName}: 无可用卡牌数据`, "warn");
      return;
    }

    const mode = state.cfg.buyMode || "complete1";
    const params = new URLSearchParams();
    params.set("appid", "753");

    const qtyByCard = [];
    cardsWithHash.forEach(c => {
      const qty = getMultibuyQuantity(mode, info.level, c.owned, getBadgeTargetLevel(info));
      qtyByCard.push({ card: c, qty });
    });
    const toBuy = qtyByCard.filter(q => q.qty > 0);
    if (toBuy.length === 0) {
      log(`${info.gameName}: 当前模式下无需购买卡牌`, "info");
      return;
    }
    toBuy.forEach(q => {
      params.append("items[]", q.card.marketHashName);
      params.append("qty[]", String(q.qty));
    });

    const profileUrl = getProfileUrl();
    if (profileUrl) {
      params.set("steamdb_return_to", `${profileUrl}/gamecards/${info.appid}/${getBadgeUrlSuffix(info)}`);
    }

    // Multibuy remains on the manual profile even while long-order automatic
    // pricing is enabled in the modal.
    const adjustmentValue = state.cfg.priceAdjustment;
    const bufferCents = Math.round(
      (Number.isFinite(adjustmentValue) ? adjustmentValue : 0) * 100
    );
    const currencyContext = getActiveCurrencyContext();
    if (!currencyContext?.verified || (info.currencyId != null && info.currencyId !== currencyContext.currencyId)) {
      log(`${info.gameName}: 无法确认 Steam 钱包币种，已停止打开批量购买`, "warn");
      return;
    }
    const buyData = {
      account: getSteamId(),
      appid: info.appid,
      isFoil: !!info.isFoil,
      gameName: info.gameName,
      currencyId: currencyContext?.currencyId ?? null,
      bufferCents,
      createdAt: Date.now(),
      items: toBuy.map(q => q.card.marketHashName),
      cards: toBuy.map(q => ({
        marketHashName: q.card.marketHashName,
        lowestCents: (q.card.currencyId == null || q.card.currencyId === currencyContext.currencyId) && q.card.priceSource === "lowest"
          && Number.isFinite(q.card.lowestCents)
          && q.card.lowestCents > 0
          ? q.card.lowestCents
          : null,
        name: q.card.name,
        qty: q.qty,
      })),
    };

    GM_setValue(MULTIBUY_DATA_KEY, JSON.stringify(buyData));

    const multibuyUrl = `https://steamcommunity.com/market/multibuy?${params.toString()}`;
    if (window.open(multibuyUrl, "_blank")) {
      const totalQty = toBuy.reduce((sum, entry) => sum + entry.qty, 0);
      log(`${info.gameName}: 已打开 Steam 购买页 · ${totalQty} 张`, "ok");
    } else {
      log("请允许弹出 Steam 购买页", "warn");
    }
  }

  export function initMultibuyAutoFill() {
    const error = document.querySelector("#responsive_page_template_content > .error_ctn h3");
    if (error) {
      const params = new URLSearchParams(location.search);
      const appid = params.get("appid");
      if (!/^[1-9]\d*$/.test(appid)) return;
      const links = document.createDocumentFragment();
      for (const { name, qty } of getMultibuyItems(params)) {
        if (!name.trim()) continue;
        const row = document.createElement("div");
        const link = document.createElement("a");
        link.href = getMarketListingUrl(name, appid);
        link.target = "_blank";
        link.rel = "noopener";
        link.textContent = name + (/^\d+$/.test(qty) ? ` × ${qty}` : "");
        row.appendChild(link);
        links.appendChild(row);
      }
      error.after(links);
      return;
    }
    const raw = GM_getValue(MULTIBUY_DATA_KEY, null);
    if (!raw) return;
    const clearDraft = () => {
      if (GM_getValue(MULTIBUY_DATA_KEY, null) === raw) GM_setValue(MULTIBUY_DATA_KEY, null);
    };
    let data;
    try {
      data = JSON.parse(raw);
    } catch (_) {
      clearDraft();
      return;
    }

    const currentItems = getMultibuyItems(new URLSearchParams(location.search)).map(item => item.name);
    const storedItems = Array.isArray(data?.items) ? data.items : [];
    const sameItems = sameMarketItems(currentItems, storedItems);
    const age = Date.now() - data?.createdAt;
    const isFresh = age >= 0 && age <= MULTIBUY_DATA_TTL;
    const currencyContext = getActiveCurrencyContext();
    const sameCurrency = currencyContext?.verified
      && Number(data?.currencyId) === currencyContext.currencyId;

    if (!isFresh || !Array.isArray(data?.cards) || !data.cards.length) {
      clearDraft();
      return;
    }
    if (!sameItems || !sameCurrency) return;

    const bufferCents = data.bufferCents || 0;
    const minimumPriceMinor = getMarketMinimumPriceCents(currencyContext);
    if (!(minimumPriceMinor > 0)) return;

    const cardsByHash = new Map(data.cards.map(card => [card.marketHashName, card]));
    const filledCards = new Set();
    const observer = new MutationObserver(tryFill);
    const deadline = setTimeout(() => observer.disconnect(), MULTIBUY_FILL_TIMEOUT);
    function tryFill() {
      if (!data.account || data.account !== getSteamId()) {
        clearTimeout(deadline);
        observer.disconnect();
        return;
      }
      let changed = false;
      const listingLinks = document.querySelectorAll('a[href*="/market/listings/753/"]');
      listingLinks.forEach(listingLink => {
        const marketHashName = getMarketHashNameFromLink(listingLink);
        if (filledCards.has(marketHashName)) return;
        const card = cardsByHash.get(marketHashName);
        if (!card) return;

        const row = findMultibuyRow(listingLink);
        if (!row) return;
        const { quantity, price } = findMultibuyFields(row);
        if (!quantity || !price) return;

        if (card.lowestCents > 0) {
          changed = setMultibuyFieldValue(
            price,
            (
              Math.max(minimumPriceMinor, roundMarketAmount(card.lowestCents + bufferCents, currencyContext))
              / currencyContext.minorUnitFactor
            ).toFixed(currencyContext.decimalDigits)
          ) || changed;
        }
        changed = setMultibuyFieldValue(quantity, card.qty || 0) || changed;
        filledCards.add(marketHashName);
      });

      if (changed && typeof unsafeWindow.UpdateOrderTotal === "function") {
        unsafeWindow.UpdateOrderTotal();
      }

      if (filledCards.size > 0 && !document.getElementById("stch-reset-btn")) {
        const heading = document.querySelector("h2, h1, .market_multibuy_header, .pageheader");
        if (heading) {
          const button = document.createElement("button");
          button.type = "button";
          button.id = "stch-reset-btn";
          button.textContent = "恢复默认价格";
          button.style.cssText = "margin-left:12px;padding:4px 12px;background:#4389b3;color:#fff;border:0;border-radius:3px;cursor:pointer;font-size:13px";
          button.addEventListener("click", () => { clearDraft(); location.reload(); });
          heading.appendChild(button);
        }
      }
      if (filledCards.size === cardsByHash.size) {
        clearTimeout(deadline);
        observer.disconnect();
        clearDraft();
      }
    }
    observer.observe(document.body, { childList: true, subtree: true });
    tryFill();
  }
