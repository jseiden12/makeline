# Makeline

Makeline is an unofficial Chrome extension that makes it easier to set the price of a
**Make** (limit) order on [Novig](https://novig.com). It adds a small panel under the
price box in the bet slip, and shows American odds and fees next to Novig's percentage
prices. Makeline only fills in the price. It never places, changes or
cancels orders: you review and submit every order yourself.

## What it does

| Make mode | Take mode |
| --- | --- |
| ![Makeline panel under a Make order](docs/screenshot.png) | ![Fee line on a Take order](docs/screenshot-take.png) |

<sub>Screenshots are from the mock Novig slip used by the end-to-end tests.</sub>

When the bet slip is in Make mode, the panel under each outcome's price box gives you:

- **Step arrows.** ▲ and ▼ move your price one step up or down: one tick (0.1%) when the
  slip shows percents. When it shows American odds, a step goes to the next price you can
  actually type, because Novig turns typed odds back into a 0.1% price and some ticks share
  the same odds. The Up and Down arrow keys do the same while the odds box has focus.
- **American odds box.** Type `+130`, `130`, or `-150` and press Enter or click **Set**
  (the button previews the exact percentage, e.g. `Set 43.5%`). Novig prices move in 0.1%
  steps, so not every American price exists; Makeline picks the allowed price whose
  odds are closest to what you typed and physically types it into Novig's price box.
  Percents such as `43.5%` work too. Escape clears the box.
- **Type American odds right into Novig's price box.** When the slip shows percents, type
  `277` in Novig's own price box and Makeline sets +277 (26.5%) instead of 27.7%. `-150`
  works too. Numbers under 100 are still percents (`45` → 45%). It applies about 0.7 seconds
  after you stop typing, or right away when you press Enter. You can turn it off in the popup.
- **Match best.** Sets your price to the best price other makers are offering, so you
  join them in line.
- **Beat best.** Sets your price to the next price above the best whose displayed odds
  are different, so you are first in line. When the slip shows American odds near even
  money, that can be more than one tick. It is disabled if it would reach the take price.
- **Middle.** Sets your price halfway between the best price and the take price, rounded
  down to a tick, and always below the take price.
- **Place in line and money ahead.** For your current price, the panel shows your position
  in line, the dollars of orders ahead of you and how many orders that is. It also shows the
  best price and the take price in American odds. The Match, Beat and Middle buttons show
  their price in American odds too.
- **Take price warning.** If your price meets or passes the take price, the panel warns you
  that the order would fill right away instead of resting in the book, and shows the taker
  fee you would pay.

Everywhere on the site:

- **American odds next to prices.** Every price Novig shows as a percentage (such as
  `39.0%`) gets its American odds beside it (`+156`).
- **Fees on the slip.** In Take mode, a line under the price box shows your odds after
  Novig's taker fee, for pregame and for live/futures markets, and the fee in dollars once
  you enter an amount. In Make mode it notes that maker fills pay no fee.

Fees follow Novig's published schedule: a taker pays coefficient × P × (1 − P) per contract,
where the coefficient is 0.03 pregame and 0.06 for live and futures trades. Maker fills
pay no fee. Makeline rounds the fee up to the cent; Novig's own rounding may differ by a
cent. Coin (free-to-play) orders show no fee line.

The toolbar popup has these settings: the Make panel on or off, American odds next to
prices on or off, the fee line on or off, which order book to use (match the slip, cash or
coins), and an optional minimum size for "best" (default $0). Its status line shows whether
Makeline is running on the page, whether it found the order slip and in which mode, and
when it last saw an order book.

## Install

Makeline is not in the Chrome Web Store. To load it from source:

1. Download this repository (Code → Download ZIP, then unzip it) or clone it with `git clone`.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the folder that contains `manifest.json`.
5. Open or reload [novig.com](https://novig.com) (novig.us redirects there), pick a
   market, and switch the slip to Make. The panel appears under the price box. If it
   doesn't, click the Makeline toolbar icon: the status line says whether it is running on
   the page, found the order slip, and has seen an order book.

To update, pull or download the new version and click the reload icon on Makeline's card in
`chrome://extensions`, then reload the Novig tab.

Other Chromium browsers that support Manifest V3 and loading unpacked extensions (Edge,
Brave) should work the same way, but are not tested.

## How it works

**Reading the order book.** The Novig web app already fetches the order book for the
markets you view. `src/page-hook.js` runs in the page's own JavaScript world (a `MAIN`
world content script) and reads this data as the app receives it, all from `api.novig.us`:

- The live order-book WebSocket (`wss://api.novig.us/nbx/v3/ws`): a full snapshot per
  market, then numbered updates (add, update, remove an order). Makeline applies them in
  sequence and ignores stale or out-of-order updates until the app gets a new snapshot.
  It only listens to incoming messages; it never sends on the socket.
- `GET /nbx/v3/catalog/markets/{id}/book` and `/markets/{id}`: the order book and the
  market's outcomes, which the app polls when the live stream is off.
- `GET /nbx/v1/markets/top-of-book`: the best price the slip shows, used only until a book
  arrives.
- `POST /nbx/v1/orders`: only the response, to learn the IDs of orders you place, so they
  can be left out of your place in line.
- The older app's `GET /nbx/v1/markets/book/batch` is still read, in case you get that
  version.

It passes this data to the extension's content script. It does not change any request,
response or message, does not make requests of its own, and does not read request
headers, cookies or tokens.

**Setting the price.** Novig's price box is not an `<input>`: it is a focusable element that
listens for keystrokes. So `src/content.js` focuses the box and replays the keys a person
would type (Backspace to clear, then the digits) in whatever format the slip shows:
percent, American or decimal. Novig then validates the price as it would if you typed it.
Before each key, Makeline checks that the same price box is still focused and in Make
mode, and stops if not, so keys never land in another box. Makeline never clicks the
place order button.

Novig rounds typed American odds to the nearest 0.1% price, so Match, Beat, Middle and the
arrows only offer prices that survive that round trip, and never one that reaches the take
price after rounding.

**American odds badges.** These are drawn with a CSS `::after` on a data attribute, so
Makeline never inserts elements into text the Novig app manages.

**Queue math.** Novig matches orders by price-time priority. A new Make order at price *p*
waits behind every order priced above *p* and every order already resting at *p*. So:

- Place in line = (number of resting orders at or above *p*) + 1.
- Money ahead = Σ price × size over those orders.

Book sizes are in cents of payout: a size of 100 is one contract that pays $1, so an order
at 40% with size 5,000 is 50 contracts and $20.00 of money ahead.

"Best" is the highest resting bid in the book, like Novig's own best price. To skip tiny
orders when matching or beating, set a minimum in the popup; every order still counts
toward your place in line.

In a two-outcome market every order is a bid on one side, so a bid on the other outcome at
*q* means you can take this outcome now at 1 − *q*. That is the take price.

**Files.**

| File | Purpose |
| --- | --- |
| `src/page-hook.js` | Reads order-book responses in the page and forwards them. |
| `src/book.js` | Stores the latest books; works out best price, take price and resting orders. |
| `src/odds.js` | Price math: American odds, ticks, Match/Beat/Middle targets, queue position. No DOM access. |
| `src/content.js` | Finds the price box, draws the panel and fee line, types prices into the box, and adds American odds badges. |
| `popup/` | Settings popup. |

## Privacy

- Makeline makes no network requests and has no analytics or tracking.
- Its only permission is `storage`, used to keep your popup settings and the time it last
  saw an order book.
- It only runs on Novig's sites: `novig.com` and `novig.us` (and their subdomains).
- Order-book data stays in the tab's memory and is not saved.

## Development

There is no build step; the files in this repository are the extension.

```sh
npm install
npm test            # unit tests for the price and book math (node --test)
npm run test:e2e    # Playwright: loads the real extension into Chromium against a mock Novig slip
```

The end-to-end test needs a Playwright Chromium build (`npx playwright install chromium`).

Other scripts:

- `scripts/package.sh` builds `dist/makeline-<version>.zip` from `manifest.json`, `src/`,
  `popup/` and `icons/`, using the version in `manifest.json`.
- `scripts/make-icons.py` redraws the icons in `icons/` (needs Pillow).

See [CONTRIBUTING.md](CONTRIBUTING.md) for more.

## Limitations

- Makeline depends on how the Novig web app is built today: element test IDs, the
  keystroke-driven price box and the order-book API. Novig can change any of these at any
  time, and Makeline may stop working until it is updated.
- The take price, the take price warning and Middle only work in two-outcome markets.
  Step arrows, the odds box, Match best, Beat best and place in line work in any market.
- Your own resting orders are left out of your place in line only if you placed them in the
  same tab since it was last loaded. Orders placed earlier, or in another tab or device,
  are counted as orders ahead of you.
- Place in line is based on the last order book the app fetched (Novig polls about every
  5 seconds), so it can lag behind the live book.
- Makeline can't tell whether a market is pregame or live, so the fee line shows both.
- The fee line reads your amount from the slip and treats it as the dollars you risk.

## Disclaimer

Makeline is an independent project. It is not affiliated with, endorsed by or supported by
Novig. Use it at your own risk: check the price in the slip before you place any order. Nothing
in this project is financial or betting advice.

## License

[MIT](LICENSE)
