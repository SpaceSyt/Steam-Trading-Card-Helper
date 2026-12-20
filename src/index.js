"use strict";
import addStyles from "./ui/style.css";
import { state } from "./state.js";
import { initializeCurrencyContext } from "./services/currency.js";
import { observeEntryBtn } from "./ui/entry.js";
import { injectSidebar } from "./sidebar/sidebar.js";
import { initMultibuyAutoFill } from "./features/multibuy.js";

const initWhenReady = callback => {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", callback, { once: true });
  } else {
    callback();
  }
};

initWhenReady(() => {
  state.currencyContext = initializeCurrencyContext({ configuredCurrencyId: state.cfg.currencyId });
  if (window.location.pathname.startsWith("/market/multibuy")) {
    initMultibuyAutoFill();
  } else {
    addStyles();
    observeEntryBtn();
    if (!state.cfg.sidebarDisabled) injectSidebar();
  }
});
