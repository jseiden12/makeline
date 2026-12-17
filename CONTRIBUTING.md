# Contributing

Thanks for helping. Bug reports and pull requests are welcome.

## Running the tests

```sh
npm install
npx playwright install chromium   # first time only, for the end-to-end tests
npm test                          # unit tests (node --test)
npm run test:e2e                  # loads the extension into Chromium against a mock Novig slip
```

Please run both before opening a pull request, and add a unit test for any
change to the price or queue math in `src/odds.js` or `src/book.js`.

## When Novig changes

Makeline depends on details of the Novig web app that can change without
notice. Most breakages come from one of two places:

- **Page structure.** If the controls stop appearing, or appear in the wrong
  place, the price box selector (`order-odds-input-<outcomeId>`), the amount
  box selector, or the Make-mode check in `src/content.js` probably needs
  updating.
- **API.** If the best price, take price or place in line stop showing, the
  order-book URLs or response shape probably changed. Update the URL pattern in
  `src/page-hook.js` and the parsing in `src/book.js`.

When you update for a change like this, update the mock page and fixtures in
`test/e2e/` to match, so the end-to-end test covers the new structure.

## Scope

Makeline only fills in the price. Changes that make it submit orders, make its
own network requests, or read account data or tokens will not be accepted.
