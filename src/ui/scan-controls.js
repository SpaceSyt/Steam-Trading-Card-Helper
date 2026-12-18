import { state } from "../state.js";
import { DEFAULT_CONFIG } from "../config.js";

export function applyScanModeTheme() {
  const enabled = !!state.cfg.foilScanMode;
  document.getElementById("stch-tab-scan")?.classList.toggle("stch-foil-mode", enabled);
  const foilLabel = document.getElementById("stch-foil-mode-label");
  const foilInput = document.getElementById("stch-foil-scan-mode");
  const buyMode = document.getElementById("stch-buy-mode");
  const buyModeLabel = document.getElementById("stch-buy-mode-label");
  foilLabel?.classList.toggle("active", enabled);
  foilLabel?.classList.toggle("disabled", state.scanning);
  if (foilInput) foilInput.disabled = !!state.scanning;
  const mode = state.cfg.buyMode || DEFAULT_CONFIG.buyMode;
  const orderMode = document.getElementById("stch-order-buy-mode");
  if (orderMode) orderMode.value = mode;
  if (buyMode) {
    buyMode.value = enabled ? "complete1" : mode;
    buyMode.disabled = enabled;
  }
  buyModeLabel?.classList.toggle("stch-control-disabled", enabled);
}

