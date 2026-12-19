import {
  formatMinorAmount,
  formatMoney,
  getCurrencyStatus,
  parseCurrencyAmount,
} from "../services/currency.js";

export {
  formatMinorAmount,
  formatMoney,
  getCurrencyStatus,
  parseCurrencyAmount,
};

  export function selectionText(count, prefix = "") {
    return count ? prefix + `已选 ${count} 项` : "";
  }

  export function formatInt(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number.toLocaleString("zh-CN") : "—";
  }

  export function parseIntLoose(value) {
    const number = parseInt(String(value || "").replace(/[^\d]/g, ""), 10);
    return Number.isFinite(number) ? number : 0;
  }

  export function decodeHtmlEntities(value) {
    const textarea = document.createElement("textarea");
    textarea.innerHTML = String(value || "");
    return textarea.value;
  }
