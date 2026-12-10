import test from "node:test";
import assert from "node:assert/strict";

import { getSurplusReservePolicy } from "../../src/services/surplus-policy.js";
import { findFullyReservedGroups } from "../../src/services/badge-pages.js";

test("ordinary and foil badges reserve every set still needed for max level", () => {
  assert.equal(getSurplusReservePolicy({ level: 2 }).reservePerCard, 3);
  assert.equal(getSurplusReservePolicy({ level: 5 }).reservePerCard, 0);
  assert.equal(getSurplusReservePolicy({ level: 0, isFoil: true }).reservePerCard, 1);
  assert.equal(getSurplusReservePolicy({ level: 1, isFoil: true }).reservePerCard, 0);
});

test("unlimited badges keep one set until the first level and are never hidden", () => {
  const uncrafted = getSurplusReservePolicy({ level: 0, isUnlimitedLevelBadge: true });
  assert.equal(uncrafted.eligible, true);
  assert.equal(uncrafted.reservePerCard, 1);

  const crafted = getSurplusReservePolicy({ level: 1, isUnlimitedLevelBadge: true });
  assert.equal(crafted.eligible, true);
  assert.equal(crafted.reservePerCard, 0);
});

test("a badge list can rule out reserved groups but never substitutes for an actionable detail page", async t => {
  const profile = "https://steamcommunity.com/id/fixture";
  const groups = Array.from({ length: 11 }, (_, index) => ({
    appid: String(index), gameName: "Game", isFoil: index === 5 || index === 6,
    cardsByHash: new Map([["card", { totalCount: index === 2 ? 4 : 1, assets: [{ pendingQuantity: index === 10 ? 1 : 0 }] }]]),
  }));
  function row(index, { level, empty, hasDescription = level != null, foil, badgeName = "Game", owner = profile }) {
    const elements = {
      "a.badge_row_overlay": { getAttribute: () => `${owner}/gamecards/${index}/${foil ? "?border=1" : ""}` },
      ".badge_title": { textContent: badgeName },
      ".badge_info_description": hasDescription ? { querySelector: () => ({ textContent: level }) } : null,
      ".badge_empty .badge_empty_circle": empty ? {} : null,
    };
    elements[".badge_current"] = { querySelector: key => elements[key] };
    return { querySelector: key => elements[key] };
  }
  const rows = [
    row(0, { empty: true }), row(1, { level: "Level 2, 200 XP" }),
    row(2, { level: "Level 2, 200 XP" }), row(3, { level: "Level 5, 500 XP" }),
    row(4, { empty: true, badgeName: "Steam Awards" }), row(5, { empty: true, foil: true }),
    row(6, { empty: true }), row(7, { level: "100 XP" }),
    row(8, { empty: true, level: "Level 1, 100 XP" }), row(9, { empty: true, owner: profile + "2" }),
    row(10, { empty: true }),
  ];
  t.after(() => { delete globalThis.DOMParser; });
  globalThis.DOMParser = class {
    parseFromString() { return { querySelectorAll: () => rows, querySelector: () => null }; }
  };
  let requests = 0;
  const queue = { fetch: async () => { requests++; return { text: "" }; } };
  const reserved = await findFullyReservedGroups(groups, profile, queue);
  assert.deepEqual([...reserved].map(group => group.appid), ["0", "1", "5"]);
  assert.equal((await findFullyReservedGroups(groups.slice(0, 2), profile, queue)).size, 0);
  assert.equal(requests, 1);
});
