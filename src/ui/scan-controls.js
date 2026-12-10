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
  if (buyMode) {
    if (enabled) {
      if (!buyMode.dataset.normalValue && buyMode.value !== "complete1") {
        buyMode.dataset.normalValue = buyMode.value;
      }
      buyMode.value = "complete1";
      buyMode.disabled = true;
    } else {
      buyMode.disabled = false;
      buyMode.value = buyMode.dataset.normalValue || state.cfg.buyMode || DEFAULT_CONFIG.buyMode;
      delete buyMode.dataset.normalValue;
    }
  }
  buyModeLabel?.classList.toggle("stch-control-disabled", enabled);
}

