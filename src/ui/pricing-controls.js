import { state } from "../state.js";
import { AUTOMATIC_PRICE_STRATEGY_CONFIG, BUY_PRICE_SOURCES, SELL_PRICE_SOURCES, createAutomaticPricingDraft, getActiveOrderPricingProfile, saveConfig } from "../config.js";

export function moneyInput(id, value = "", limit = false) {
  return `<span class="stch-money"><span class="stch-currency-symbol"></span><input id="${id}" class="stch-input" type="number" ${limit ? 'min="0" step="0.5"' : 'step="0.01"'} value="${value}"></span>`;
}

const priceLabels = {
  lowest: "在售最低", highest: "求购最高",
  follow: "跟价", conservative: "保守", balanced: "平衡", aggressive: "抢单",
};
const controlGroups = [
  [["stch-order-", "stch-"], ["stch-order-page-", "stch-order-page-"]],
  [["stch-surplus-sell-", "stch-surplus-sell-"]],
];

export function getOrderPriceSourceLabel(priceSource) {
  return priceLabels[priceSource] || priceLabels.lowest;
}

// CNY replay, 80 snapshots of 100 cards. Each pair is savings (or net proceeds)
// and inverse mean wait vs neutral. Cap each estimated wait at one hour.
const buyEstimates = {
  conservative: [[0.98, -1.65], [0.26, -0.04], [0, 0], [-0.96, 5.52], [-1.86, 13.14]],
  balanced: [[0.86, -1.69], [0.29, -0.05], [0, 0], [-0.93, 15.76], [-1.77, 139.2]],
  aggressive: [[0.68, -39.94], [0.14, -4.71], [0, 0], [0, 0.07], [-0.07, 0.51]],
};
const sellEstimates = {
  conservative: [[1.97, -24.14], [0.56, -4.75], [0, 0], [-0.61, 224.78], [-0.86, 251.14]],
  follow: [[1.99, -64.25], [0.33, -16.88], [0, 0], [-0.04, 1.54], [-0.16, 4.14]],
};

export function renderPricingBias() {
  const panel = document.getElementById("stch-bias-panel");
  const cfg = state.cfg;
  panel.hidden = !cfg.experimentalPricing;
  if (panel.hidden) return;
  const index = cfg.pricingBias + 2;
  const label = ["收益优先", "偏收益", "均衡", "偏速度", "速度优先"][index];
  document.getElementById("stch-bias-label").textContent = label;
  document.getElementById("stch-pricing-bias").setAttribute("aria-valuetext", label);
  const buy = cfg.automaticPricingEnabled ? cfg.automaticPriceStrategy : "balanced";
  const sell = cfg.surplusSellPriceSource === "conservative" ? "conservative" : "follow";
  const [saving, buySpeed] = buyEstimates[buy][index];
  const [net, sellSpeed] = sellEstimates[sell][index];
  const pct = n => (n > 0 ? "+" : "") + n + "%";
  const row = (mode, amount, speed) => `<b>${mode}</b><span>${amount}</span><span>速度 ${pct(speed)}</span>`;
  document.getElementById("stch-bias-estimates").innerHTML =
    row(`买入 · ${priceLabels[buy]}`, `省钱 ${pct(saving)}`, buySpeed)
    + row(`卖出 · ${priceLabels[sell]}`, `净收 ${pct(net)}`, sellSpeed);
}

export function priceControlsHtml(pricePrefix, prefix, sell = false) {
  return `<label>${sell ? "出售" : "购买"}价格
    <select id="${pricePrefix}price-source" class="stch-input"></select></label>
    ${sell ? "" : `<label id="${prefix}price-wall-adjustment-label">有墙调整 ${moneyInput(prefix + "price-wall-adjustment")}</label>`}
    <label id="${prefix}price-adjustment-label"><span id="${prefix}price-adjustment-text"></span>${moneyInput(prefix + "price-adjustment")}</label>`;
}

export function bindPricingControls(refreshBuySummaries) {
  controlGroups.forEach((controls, side) => {
    const sell = !!side;
    const draftKey = sell ? "sellAutomaticPricingDraft" : "automaticPricingDraft";
    const inputs = controls.map(([pricePrefix, prefix]) => ({
      source: document.getElementById(`${pricePrefix}price-source`),
      adjustment: document.getElementById(`${prefix}price-adjustment`),
      label: document.getElementById(`${prefix}price-adjustment-text`),
      wall: document.getElementById(`${prefix}price-wall-adjustment`),
    }));
    const render = except => {
      const { automatic, priceSource, strategyRule, adjustment: offset } =
        getActiveOrderPricingProfile(state.cfg, state[draftKey], sell);
      if (!automatic) state[draftKey] = null;
      else if (state[draftKey]?.strategy !== priceSource) {
        state[draftKey] = createAutomaticPricingDraft(state.cfg, priceSource, sell);
      }
      for (const { source, adjustment, label, wall } of inputs) {
        source.value = priceSource;
        adjustment.closest("label").hidden = sell && priceSource === "highest";
        if (adjustment !== except) adjustment.value = automatic ? strategyRule.noWallOffsetMinor / 100 : offset;
        label.textContent = sell ? "售价调整" : automatic ? "无墙调整" : "买价调整";
        if (sell) continue;
        if (wall !== except) wall.value = (strategyRule?.wallOffsetMinor || 0) / 100;
        wall.closest("label").hidden = !automatic;
      }
    };
    const choices = sell ? SELL_PRICE_SOURCES : BUY_PRICE_SOURCES;
    for (const { source, adjustment, wall } of inputs) {
      source.replaceChildren(...choices.map(value => new Option(priceLabels[value], value)));
      source.addEventListener("change", () => {
        if (sell) {
          state.cfg.surplusSellPriceSource = source.value;
        } else {
          const automatic = Object.hasOwn(AUTOMATIC_PRICE_STRATEGY_CONFIG, source.value);
          state.cfg.automaticPricingEnabled = automatic;
          state.cfg[automatic ? "automaticPriceStrategy" : "orderPriceSource"] = source.value;
        }
        state[draftKey] = null;
        saveConfig(state.cfg);
        render();
        renderPricingBias();
        if (!sell) refreshBuySummaries();
      });
      for (const input of [wall, adjustment].filter(Boolean)) {
        const sync = normalize => {
          const value = parseFloat(input.value) || 0;
          if (state[draftKey]) {
            state[draftKey][input === wall ? "wallOffsetMinor" : "noWallOffsetMinor"] = Math.round(value * 100);
          } else if (input !== wall) {
            state.cfg[sell ? "surplusSellPriceAdjustment" : "priceAdjustment"] = value;
            saveConfig(state.cfg);
          }
          render(normalize ? null : input);
          if (!sell) refreshBuySummaries();
        };
        input.addEventListener("input", () => sync(false));
        input.addEventListener("change", () => sync(true));
      }
    }
    render();
  });
}
