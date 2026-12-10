const { pathname } = window.location;
if (/^\/(?:id\/[^/]+|profiles\/\d+|my)\/gamecards\/\d+\/?$/.test(pathname)) {
  const url = new URL(window.location.href);
  if (url.searchParams.get("border") !== "1") {
    const addFoilLink = () => {
      const current = document.querySelector(".gamecard_details .badge_current");
      if (!current || document.getElementById("stch-foil-badge")) return;
      url.searchParams.set("border", "1");
      const link = document.createElement("a");
      link.id = "stch-foil-badge";
      link.className = "btn_grey_grey btn_small";
      link.style.marginInlineStart = "12px";
      link.href = url.href;
      const label = document.createElement("span");
      label.textContent = "切换至闪卡徽章";
      link.append(label);
      current.after(link);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addFoilLink, { once: true });
    else addFoilLink();
  }
} else {
  void import("./index.js");
}
