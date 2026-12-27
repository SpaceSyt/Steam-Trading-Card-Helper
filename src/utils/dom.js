import { pruneSelection, setItemsSelected } from "./selection.js";

  const inventoryTiles = new WeakMap();
  const pendingTiles = new WeakMap();
  let tileObserver;

  function cacheInventoryTile(item, tile) {
    if (item.category === "background") tile.classList.add("stch-inv-wide");
    inventoryTiles.set(item, tile);
  }

  export function getInventoryTile(item) {
    const tile = inventoryTiles.get(item);
    return pendingTiles.has(tile) ? null : tile;
  }

  // Keep names searchable and selections available before loading the full tile.
  function deferTile(item, key, createTile) {
    tileObserver ??= new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !target.isConnected) continue;
        const pending = pendingTiles.get(target);
        if (!pending) continue;
        tileObserver.unobserve(target);
        pendingTiles.delete(target);
        const tile = pending.createTile(pending.item, target.dataset.key);
        if (pending.item.processed) tile.setAttribute("aria-disabled", "true");
        tile.classList.toggle("selected", target.classList.contains("selected"));
        cacheInventoryTile(pending.item, tile);
        target.replaceWith(tile);
      }
    }, { scrollMargin: "400px" });
    const tile = document.createElement("div");
    tile.className = "stch-inv-tile stch-inv-pending";
    tile.dataset.key = key;
    appendInventoryTileText(tile, "div", "stch-inv-name", item.cardName || item.itemName || item.marketHashName);
    pendingTiles.set(tile, { item, createTile });
    return tile;
  }

  export function inventoryTileTitle(item, title) {
    return item.processedQuantity ? title + `\n已处理 ${item.processedQuantity}` : title;
  }

  export function renderInventoryTiles(list, items, selected, getKey, createTile, changed) {
    const previous = inventoryTiles.get(changed);
    if (previous && !pendingTiles.has(previous)) inventoryTiles.delete(changed);
    const defer = items.length > 300 && typeof IntersectionObserver !== "undefined";
    const getTile = item => {
      let tile = inventoryTiles.get(item);
      const key = getKey(item);
      if (!tile) {
        const existing = item === changed ? previous : null;
        tile = defer && !existing ? deferTile(item, key, createTile) : createTile(item, key, existing);
        cacheInventoryTile(item, tile);
      }
      if (item.processed && !tile.hasAttribute("aria-disabled")) tile.setAttribute("aria-disabled", "true");
      if (!tile.parentNode && pendingTiles.has(tile)) tileObserver.observe(tile);
      tile.classList.toggle("selected", selected.has(key));
      return tile;
    };
    if (previous?.parentNode === list && items.includes(changed)) {
      if (changed.processed) selected.delete(getKey(changed));
      const tile = getTile(changed);
      if (previous !== tile) previous.replaceWith(tile);
    } else {
      if (selected.size) pruneSelection(selected, items.filter(item => !item.processed), getKey);
      syncListChildren(list, items.map(getTile));
    }
  }

  export function selectInventoryTiles(items, selection, getKey, selected) {
    const eligible = items.filter(item => !item.processed);
    selection.clear();
    if (selected) setItemsSelected(selection, eligible, getKey, true);
    for (const item of eligible) inventoryTiles.get(item)?.classList.toggle("selected", selected);
  }

  export function syncListChildren(list, nodes) {
    if (list.childNodes.length === nodes.length) {
      let current = list.firstChild;
      for (const node of nodes) {
        if (node !== current) break;
        current = node.nextSibling;
      }
      if (!current) return;
    }
    const retained = new Set(nodes);
    for (let child = list.firstElementChild; child;) {
      const next = child.nextElementSibling;
      if (!retained.has(child)) {
        if (pendingTiles.has(child)) tileObserver.unobserve(child);
        child.remove();
      }
      child = next;
    }
    let next = list.firstChild;
    for (const node of nodes) {
      if (node !== next) list.insertBefore(node, next);
      next = node.nextSibling;
    }
  }

  export function createFrameScheduler(update) {
    let pending = false;
    return () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        update();
      });
    };
  }

  export function createTextSpan(className, text) {
    const span = document.createElement("span");
    span.className = className;
    span.textContent = String(text);
    return span;
  }

  export function createCheckboxHit(checkbox) {
    const hit = document.createElement("span");
    hit.className = "stch-check-hit";
    hit.appendChild(checkbox);
    return hit;
  }

  export function appendEmptyState(root, text) {
    const empty = document.createElement("div");
    empty.className = "stch-inventory-empty";
    empty.textContent = text;
    root.appendChild(empty);
  }

  export function appendInventoryImage(root, imageUrl, label) {
    const image = document.createElement(imageUrl ? "img" : "div");
    if (imageUrl) {
      image.loading = "lazy";
      image.decoding = "async";
      image.src = imageUrl;
      image.alt = label || "";
    } else {
      image.className = "stch-inv-placeholder";
      image.textContent = label || "?";
    }
    root.appendChild(image);
  }

  export function createInventoryTile({
    key,
    selected,
    title,
    imageUrl,
    label,
    volumeZero = false,
    nameColor = "",
    backgroundColor = "",
  }) {
    const tile = document.createElement("div");
    tile.className = "stch-inv-tile";
    tile.dataset.key = key;
    tile.classList.toggle("selected", selected);
    tile.classList.toggle("stch-volume-zero", volumeZero);
    tile.title = title;
    if (nameColor) tile.style.borderColor = nameColor;
    if (backgroundColor) tile.style.backgroundColor = backgroundColor;
    appendInventoryImage(tile, imageUrl, label);
    return tile;
  }

  export function appendInventoryTileText(root, tagName, className, text, title = "") {
    const element = document.createElement(tagName);
    element.className = className;
    element.textContent = text;
    element.title = title;
    root.appendChild(element);
  }

  export function setStatusText(id, text, type = "") {
    const element = document.getElementById(id);
    if (!element) return;
    element.textContent = text || "";
    element.className = `stch-status-text${type ? ` ${type}` : ""}`;
    element.style.display = text ? "" : "none";
  }

  export function getFirstText(root, selectors) {
    for (const selector of selectors) {
      const text = root.querySelector(selector)?.textContent?.trim();
      if (text) return text;
    }
    return "";
  }

  export function getFirstAttr(root, selectors, attr) {
    for (const selector of selectors) {
      const value = root.querySelector(selector)?.getAttribute(attr);
      if (value) return value;
    }
    return "";
  }

  export function normalizeResourceUrl(value) {
    const raw = String(value || "").trim().replace(/^url\(["']?/, "").replace(/["']?\)$/, "");
    if (!raw) return "";
    try {
      return new URL(raw, location.origin).href;
    } catch (_) {
      return raw;
    }
  }

  export function normalizeSteamAvatarUrl(value) {
    const url = normalizeResourceUrl(value);
    if (!url.includes("avatars.fastly.steamstatic.com/")) return url;
    return url.replace(
      /(?:_(?:medium|full))?(\.[a-z0-9]+)(\?.*)?$/i,
      "_full$1$2"
    );
  }

  export function getImageUrlFromElement(element) {
    if (!element) return "";
    const direct = element.getAttribute("src")
      || element.getAttribute("data-src")
      || element.getAttribute("data-original")
      || element.getAttribute("data-fullsrc");
    if (direct) return normalizeSteamAvatarUrl(direct);

    const srcset = element.getAttribute("srcset") || element.getAttribute("data-srcset");
    if (srcset) {
      const candidate = srcset.split(",").map(part => part.trim().split(/\s+/)[0]).filter(Boolean).pop();
      if (candidate) return normalizeSteamAvatarUrl(candidate);
    }

    const bg = element.style?.backgroundImage || "";
    if (bg && bg !== "none") return normalizeSteamAvatarUrl(bg);
    return "";
  }

  export function getFirstImageUrl(root, selectors) {
    for (const selector of selectors) {
      const element = root.querySelector(selector);
      const url = getImageUrlFromElement(element);
      if (url) return url;
      const nested = element?.querySelector?.("img");
      const nestedUrl = getImageUrlFromElement(nested);
      if (nestedUrl) return nestedUrl;
    }
    return "";
  }
