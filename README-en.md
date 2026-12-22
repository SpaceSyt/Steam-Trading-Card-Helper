# Steam Trading Card Helper

[简体中文](README.md) | English

Steam Trading Card Helper is a Tampermonkey userscript for scanning card prices, placing buy orders, crafting badges, processing inventory items and comparing trade offers.

> [!IMPORTANT]
> **v2.8.2** fixes a bug that prevented the helper panel from opening after the Inventory or Badges page redrew its navigation.
>
> **v2.8.1** speeds up price scans and inventory display and simplifies the interface and sidebar. Price history now lets you switch between short-term trading suggestions and long-term sales history. Item processing scans regular and foil cards together. Check **Foils** to show foil cards without rescanning.
>
> For high-volume cards, selling with **Follow** cuts estimated average wait time by 74% and increases net proceeds by 3% compared with listing at the lowest ask. Buying with **Aggressive** costs 25% less than buying at the lowest ask and cuts estimated average wait time by 72% compared with placing an order at the highest bid.

## Features

| Page | What you can do |
| --- | --- |
| Price scan | Check regular or foil cards, remaining drops, owned copies and badge costs |
| Buy cards | Load cached sets or add a game by AppID, refresh prices and place orders in bulk |
| Buy orders | Filter by game, compare bids with suggested prices, cancel or relist orders |
| Price history | Compare market quotes, effective prices and Steam sales history |
| Craft badges | Upgrade one level at a time or craft multiple levels at once |
| Blacklist | Add games manually or by price, pin entries and clear expired records |
| Item processing | Sell Steam items, turn them into gems, filter Winter Sale items or list items from other games in bulk |
| Favorites | Protect Steam item types from sales and gem conversion |
| Settings | Adjust pricing, concurrency, caching and appearance, or import and export data |

## Installation and access

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. Install the [English](https://raw.githubusercontent.com/SpaceSyt/Steam-Trading-Card-Helper/master/steam-trading-card-helper-en.user.js) or [Chinese](https://raw.githubusercontent.com/SpaceSyt/Steam-Trading-Card-Helper/master/steam-trading-card-helper.user.js) version.
3. Sign in to Steam, open your [badges](https://steamcommunity.com/my/badges/) or [inventory](https://steamcommunity.com/my/inventory/) and click **Steam Trading Card Helper**.

On a regular badge page, click **View foil badge** to open its foil counterpart.

On Steam trade offer pages, the script estimates both sides at the lowest asking prices, including fees. It shows the difference once all items have prices.

## Scanning and buying

1. In **Price scan**, choose the set price limit, purchase mode and buy price. Click **Start scan**. By default, the scan covers one page of regular cards. Change **Pages to scan** in either **Price scan** or **Craft badges** to update both. Check **Include drops** for games with drops remaining or **Foil** to scan foil cards.
2. Click a row to open the badge page. If a price is missing, the amount shows as `-`. Select the row and click **Recalculate** to try again.
3. For one game, click **Buy** in its row to review quantities and prices on Steam's multibuy page. It uses the scanned lowest ask plus your manual buy offset.
4. For multiple games, select the sets and click **Place buy orders**. Review quantities, unit prices and the total commitment before confirming. The script deducts quantities covered by existing orders or pending orders from this session.

In **Buy cards**, click **Add** in the **Winter Sale 2026** row to fetch prices and select the set. For foils, check **Foil** first. Purchase mode and buy price stay in sync with **Price scan**.

Scan results appear in **Buy cards** for 3 days by default. You can also add a game by AppID. Enable **Skip cached sets** to avoid repeat lookups. Drag across rows or tiles to select multiple entries in scans, orders, the blacklist, crafting lists and item grids.

### Purchase mode

| Mode | Quantity per card |
| --- | --- |
| Complete one set | One copy of each missing card |
| Complete to target | The number of levels left to reach the target, minus copies already owned |
| Buy one set | One copy of each card regardless of inventory |
| Buy five sets | Five copies of each regular card or one of each foil, regardless of inventory |

Regular badges target level 5 and foil badges target level 1. Uncapped event badges default to five more levels. In **Price scan** or **Buy cards**, edit the number after the slash in the **Level** column. Press Enter or click away to save. At level 3 with a target of 10 and two copies owned, **Complete to target** buys five more copies. Fixed set purchases ignore the target.

### Buy price

Choose a price in **Price scan** or **Buy cards**. Both tabs share the same selection.

| Option | Default bid |
| --- | --- |
| Lowest ask | The scanned lowest ask plus your buy offset. Useful when trading is slow and you want a faster purchase |
| Highest bid | The highest bid available when preparing the order, plus your buy offset |
| Conservative | The bottom of the buy wall, or the effective highest bid minus 0.02 without a wall |
| Balanced | The top of the buy wall, or the effective highest bid minus 0.01 without a wall |
| Aggressive | The effective highest bid plus 0.01, with or without a wall |

A buy wall is a cluster of bids at adjacent prices. Its top and bottom are the highest and lowest prices in that cluster. Conservative, Balanced and Aggressive filter out isolated high bids and stay below the lowest ask when one exists. All bids must respect the wallet's minimum price and price increment.

To change strategy defaults, enable **Show advanced settings** under **Settings → General**.

**Bid the Steam minimum if unpriced** is on by default. The script can bid the wallet minimum if the scan lacks the selected price or Steam reports no bids. Failed requests, parsing errors and currency mismatches do not trigger this fallback.

### Estimates and filters

| Estimate | Calculation |
| --- | --- |
| Cost to complete | One copy of each missing card |
| Full set price | One copy of every card |
| Target estimate | Copies needed to reach the target level after subtracting your inventory. The first copy uses the lowest ask. Additional copies use the higher of the lowest ask and the recent median sale price |

Totals include only selected games. Changing the buy price does not request new quotes. Totals use scanned prices plus the buy offset or the strategy's no-wall offset. Check the order preview for actual bids. The recent median also helps estimate missing prices but cannot be selected as a buy or sell price.

The **Target estimate** color reflects the least traded card in the set. Green means at least two recent sales, yellow means one and red means none. Gray indicates unknown volume, missing prices or an estimate.

Settings let you skip sets likely to exceed your limit and automatically blacklist games above a separate price limit. Pinned entries survive expiry cleanup.

## Buy orders and price history

- In **Buy orders**, select orders and click **Fetch prices** to see the lowest asks and suggested bids. **Select overpriced** picks bids above the suggestion. **Select underpriced** picks bids below it.
- **Relist** cancels the original orders first, then bids for the remaining quantities at the prices shown in the preview. The replacement orders may fail. To cancel without reordering, use **Cancel orders**.
- In **Price history**, select an app from scan results or enter a game ID, then choose cards, emoticons or backgrounds. You can also paste a market link. Switch between regular and foil cards in the same row. Drag the handle to reorder items or click the row to open the market listing.
- A blue price next to a quote excludes isolated orders. Short periods show suggested bids, asks and net proceeds. Long periods show the last sale, the most recent date of the period low and the price range. Historical prices use Steam’s median for each time bucket. Trading activity sets the default period. Your choice is saved per item.

## Craft badges

The scan skips blacklisted games. **One level at a time** submits each level separately and stops if the result is unclear. **Craft maximum** submits multiple levels in one request per game. Enter individual counts or set all counts to one, the maximum or zero, then click **Confirm crafting**.

## Item processing

Choose an app and click **Scan items**. For Steam items, **Better as gems** is on by default. To sell in bulk, uncheck it and select **Marketable**.

- **Winter Sale items** — Choose **Steam** under **App** and **Event items** under **Type** to scan this Winter Sale's cards, backgrounds and emoticons. Unchecking **Foils** hides and deselects foil cards.
- **Reserve cards for max level** is on by default. Regular cards are reserved for the levels left to reach level 5. Foils and uncapped sale cards only reserve one of each card until the badge reaches level 1. Turn this setting off to release all card reserves.
- **Backgrounds and emoticons** default to one reserved copy per item. The scan skips Points Shop items by default. Enable **Keep Points Shop items first** to count these copies toward your reserve and keep them first.
- **Favorites** — Click **Favorite** to exclude those item types from sales and gem conversion. Remove them from **Favorites** when you want to process them again.
- **Other apps** show only marketable items for bulk pricing and listing. Gem conversion applies only to Steam items.

### Sell price

| Option | Default listing price |
| --- | --- |
| Lowest ask | The lowest ask plus your sell offset |
| Highest bid | The highest bid without an offset. If there are no bids, use the lowest ask. Skip items with neither quote |
| Follow | The effective lowest ask minus 0.01 after filtering out unusually low listings with little volume |
| Conservative | The bottom of the nearest sell wall, adjusted for recent volume to avoid long queues. Without a wall, use the effective lowest ask |

Follow and Conservative account for recent median prices, the spread and fees. Two adjacent listing prices can yield identical proceeds. Check both the buyer's price and your net proceeds before confirming.

### Selling or turning items into gems

The script estimates gem value from the net proceeds of a Sack of Gems. It recommends selling when net sale proceeds are higher and gem conversion otherwise. It also recommends gems for unmarketable items and items with no market price. It flags failed lookups and missing gem counts, gem prices or fee information separately.

After confirmation, the script submits items one at a time. Accepted listings and gem conversions turn gray. Scanning again on the same page skips submitted quantities, including listings awaiting mobile confirmation. If only part of a group succeeds, you can still process the rest. **Gem conversion cannot be undone.**

## Concurrency and caching

| Setting | Default | Used for |
| --- | --- | --- |
| Parallel page requests | 10 concurrent requests | Card and badge scans, order books, price refreshes and item scans |
| Other parallel requests | 16 concurrent requests | Gem values and other item lookups |

Both settings accept 1–32 requests. Set either to 1 to run those requests one at a time. Your browser may queue some requests. If requests fail repeatedly or return `429`, lower concurrency or pause before retrying. Orders, cancellations, sales, gem conversions and crafting run one at a time.

Price lookups start on the Steam Market listing page and fall back to `priceoverview` when needed. All `priceoverview` requests on the same page share a limit of 20 per minute. Each queue spaces these requests at least 500 ms apart by default. Pricing can reuse highest bids and order books less than 5 seconds old. The buy orders list can display cached lowest asks and typical prices for up to 10 minutes.

## Appearance and data

- Drag tabs to reorder them. Change their colors under **Settings → Appearance**. Drag the edge of the log to resize it.
- The sidebar shows your account and a reference price for a Sack of Gems. Refresh it manually or hide it in settings.
- Import or export JSON at the bottom of **Settings**. Backups include settings, caches, watched items, favorites and interface state. They exclude your Steam login session. If an import fails, the script tries to restore your data.
- To delete saved sets, click **Clear order cache**.

## Usage notes

Prices, orders and inventories can change at any time. The figures at the top use six Winter Sale market snapshots. Wait times are estimates based on queue lengths and trading volume over the preceding three hours. If an order is unconfirmed, check your Steam buy orders and market history before retrying.

## Development

The Chinese and English editions have the same features. Default builds include trade offer compatibility styles for Steam Economy Enhancer and Augmented Steam, plus a badge page layout fix for Augmented Steam. Standalone omits these styles and does not auto-update from the default build URLs.

Run `npm ci` before your first build.

| Edition | Build command | File |
| --- | --- | --- |
| Chinese | `npm run build` | `steam-trading-card-helper.user.js` |
| English | `npm run build:en` | `steam-trading-card-helper-en.user.js` |
| Chinese Standalone | `npm run build:plus:standalone` | `build/steam-trading-card-helper-standalone.user.js` |
| English Standalone | `npm run build:plus:standalone:en` | `build/steam-trading-card-helper-standalone-en.user.js` |

Run `npm run check` to test the core features, trade offers and translations, then build and verify all variants. To test trade offers or translations separately, run `npm run test:plus` or `npm run test:locales`, respectively.

## Disclaimer

This script is not an official Valve or Steam product. Users assume the risks associated with transactions, item processing, account restrictions, and market fluctuations.

## License

[MIT](LICENSE)
