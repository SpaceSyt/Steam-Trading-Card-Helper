# Steam Trading Card Helper

[Install English](https://raw.githubusercontent.com/SpaceSyt/Steam-Trading-Card-Helper/master/steam-trading-card-helper-en.user.js) · [安装中文版](https://raw.githubusercontent.com/SpaceSyt/Steam-Trading-Card-Helper/master/steam-trading-card-helper.user.js) · [中文说明](README.md) · [Steam guide with screenshots (v2.8.0)](https://steamcommunity.com/sharedfiles/filedetails/?id=3751681067)

See **what it costs to finish one set or reach a target badge level** on Steam Community. Batch orders account for your existing bids. When you clear out your inventory, the helper reserves cards for crafting and compares selling the extras after fees with turning them into gems.

| Goal | Start here |
| --- | --- |
| [Buy missing cards and craft badges](#buying-cards-and-crafting-badges) | **Price scan** compares the cost of missing cards with a full set. Use **Buy cards** to look up a game by AppID. |
| [Check my bids and pick a price](#buy-orders-and-price-history) | **Buy orders** lets you select bids above or below the suggested price. **Price history** compares live quotes with past sales. |
| [Sell items or turn them into gems](#clearing-out-your-inventory) | **Item processing** compares net proceeds. **Favorites** protects items you want to keep. |

## First scan

1. Install [Tampermonkey](https://www.tampermonkey.net/) and choose a language at the top of this page. In Chrome, enable [Allow User Scripts](https://www.tampermonkey.net/faq.php?locale=en#Q209) in the extension details.
2. Sign in to Steam in your browser. Open or refresh your [badges](https://steamcommunity.com/my/badges/) or [inventory](https://steamcommunity.com/my/inventory/) and click **Steam Trading Card Helper**. The script uses your Steam session and needs no separate password.
3. In **Price scan**, choose a **Set limit** and click **Start scan**. The default scan covers the first page of regular cards. Scanning and checking prices never place orders.

**The limit applies to a full set.** In the [Steam guide](https://steamcommunity.com/sharedfiles/filedetails/?id=3751681067), the player has 7 of 9 cards. The two missing cards cost ¥2.14, but the set costs ¥9.06. A ¥5 limit skips it. Set the limit to ¥10 and choose **Complete one set** to buy just the missing pair.

<details>
<summary>Why is a game missing?</summary>

- As of **v2.8.3**, scans include regular sets showing `0/8` on your badges page. Check **Include drops** if the game still has drops remaining. Look for complete sets under **Craft badges**.
- Check **Pages to scan**, your blacklist, the set limit and **Skip cached sets**. If Steam shows no card progress, enter the AppID under **Buy cards** to look up the set directly.
- Check **Foil** to scan foil sets. If a price shows as `-`, select the row and click **Recalculate**.

</details>

## Buying cards and crafting badges

Click **Add** on the **Winter Sale 2026** row in **Buy cards** to check event prices directly. For other games, enter an AppID or select sets from your scan.

**Complete one set** buys one copy of each missing card. **Complete to target** counts how many more copies you need for each level. The targets are level 5 for regular badges and level 1 for foils. Uncapped event badges default to five more levels. Edit the number after the slash to change the event target.

Going from level 3 to 10 takes seven sets. If you own two copies of a card, you need five more. If an open bid covers three, the batch order requests just two. [Quantity rules](src/features/multibuy.js) · [Order coverage](src/features/orders.js)

**Buy one set** and **Buy five sets** ignore inventory. For foils, both buy one set.

- **One game** — Click **Buy** in the row to review quantities on Steam’s multibuy page. Prefilled prices use the scanned lowest ask plus your manual offset.
- **Multiple games** — Select sets and click **Place buy orders**. The preview accounts for active orders and pending submissions from this session. Check quantities, unit prices and the total before confirming. If a submission is unclear, check your [Steam orders and market history](https://steamcommunity.com/market/) before retrying.
- **Crafting** — Scan complete sets under **Craft badges**. Choose **One level at a time** or **Craft maximum** and review each count before confirming. The scan skips blacklisted games.

**Target estimate** shows the cost of reaching your chosen level. Its color reflects the least traded card in the set. Green means at least two recent sales, yellow one and red none. Gray indicates an estimate or incomplete data. [Cost estimates](src/services/pricing-estimate.js)

## Buy orders and price history

Select bids in **Buy orders** and click **Fetch prices** to compare them with suggested bids. **Relist** cancels the original order first, then bids for the remaining quantity at the preview price. The replacement order can fail.

In **Price history**, pick a game from scan results, enter an AppID or paste a market link. Track regular cards, foils, emoticons, backgrounds and gem sacks. Drag the handle to reorder items or click a row to open the market listing.

- **Short term** — Compare the highest bid, lowest ask and volume. Blue prices exclude isolated orders. Check suggested bids, listing prices and net proceeds alongside them.
- **Long term** — Check the last sale, the range and when the price last hit the period low. The [history calculation](src/services/market-history.js) uses Steam’s median price for each time interval. The Winter Sale countdown shows when market trading ends.

### Choosing a price

| Goal | Buy | Sell |
| --- | --- | --- |
| Take the current quote | **Lowest ask** for a scarce card you want now | **Highest bid** falls back to the lowest ask if there are no bids. It skips items with neither quote. |
| Move up the queue | **Aggressive** adds 0.01 to the effective highest bid by default | **Follow** subtracts 0.01 from the effective lowest ask by default |
| Wait for a better price | **Conservative** uses the bottom of a buy wall. **Balanced** uses the top. | **Conservative** considers nearby sell walls and recent volume |

A [wall](test/fixtures-public/market/orderbook-wall-gems.json) is a concentration of orders at neighboring prices. Automatic bids filter isolated high bids and stay below the lowest ask when one exists. Adjacent listing prices can yield the same proceeds, so check the net amount. [Pricing rules](src/services/order-wall.js) · [Fee calculation](src/utils/market-fees.js)

**Bid the Steam minimum if unpriced** is on by default. A missing quote or confirmed absence of bids can trigger the wallet minimum. Failed requests, parsing errors and currency mismatches cannot.

<details>
<summary>Follow and Aggressive compared across six Winter Sale snapshots</summary>

[View the 56 price and queue observations (CSV)](test/fixtures-public/market/winter-sale-2026.csv) from six snapshots of high-volume cards on December 18, 2026. These estimates use the default strategies at the time. No actual fills were timed.

| Measure | Baseline | Strategy | Change |
| --- | ---: | ---: | ---: |
| Average sell wait | Lowest ask 72.5 s | Follow 18.9 s | 74% shorter |
| Total net proceeds | Lowest ask ¥241.22 | Follow ¥247.89 | 2.8% higher |
| Total bid value | Lowest ask ¥56.80 | Aggressive ¥42.60 | 25% lower |
| Average buy wait | Highest bid 70.4 s | Aggressive 19.8 s | 72% shorter |

Each snapshot models selling 46 cards and bidding for one of each type. Divide the last three hours of sales by 10,800 to estimate sales per second. Divide queue position by that rate. A single bid sits one place behind the orders ahead. A batch of N listings adds (N + 1) / 2 places on average. Sell averages are weighted by quantity. Cancellations, new orders and changes in volume affect actual waits. These figures do not describe rare foils.

</details>

## Clearing out your inventory

Choose an app in **Item processing** and click **Scan items**. Steam items default to **Better as gems**. To list items in bulk, clear that filter and check **Marketable**.

- **What stays** — By default, the helper keeps enough regular cards for level 5. Foils and uncapped event cards are reserved only for level 1, even with a higher purchase target. It keeps one copy of each background and emoticon. Click **Favorite** to protect matching items from sale and gem conversion. [Reserve rules](src/services/surplus-policy.js)
- **Sell or convert** — Gem value comes from the net sale price of a [Sack of Gems](https://steamcommunity.com/market/listings/753/753-Sack%20of%20Gems). The helper recommends selling when that nets more. It distinguishes failed lookups from a market with no listings. [Recommendation rules](src/services/item-recommendation.js)
- **Events and other games** — Choose **Event items** for Winter Sale cards, backgrounds and emoticons. Clearing **Foils** hides and deselects foil cards without rescanning. Other apps support bulk pricing and listing only.

**Gem conversion is irreversible.** Items turn gray when Steam accepts the action, including listings awaiting mobile confirmation.

On Steam **trade offer** pages, the helper values both sides at the lowest asks including fees and shows the difference once all prices are available.

<details>
<summary>Cache, request limits and backups</summary>

**Buy cards** keeps scan results for three days by default. Web and other requests default to 10 and 16 concurrent reads respectively, adjustable from 1 to 32. If Steam returns `429`, pause or reduce concurrency. Orders, cancellations, listings, gem conversions and crafting requests run sequentially.

Export or import JSON at the bottom of Settings. Backups include preferences, caches, tracked items, favorites and layout, excluding your Steam login session.

</details>

<details>
<summary>Local builds and Standalone</summary>

Run `npm ci` to install dependencies and `npm run check` to test and build all variants. Both languages have the same features. Default builds include compatibility styles for Steam Economy Enhancer and Augmented Steam. Standalone omits those styles and does not update from the default URLs.

| Build | Chinese | English |
| --- | --- | --- |
| Default | `npm run build` | `npm run build:en` |
| Standalone (in `build/`) | `npm run build:plus:standalone` | `npm run build:plus:standalone:en` |

</details>

Independent project, unaffiliated with Valve. Consider trading, account restriction and price risks before use. [MIT](LICENSE)
