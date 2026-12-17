// Fixture order books for the e2e harness.
//
// CASH book (the one every expectation is computed from):
//   oA bids: 0.385 x 3000 (a5, below minQty), 0.380 x 10000 (a1, 10:00),
//            0.380 x 4000 (a2, 10:05), 0.375 x 20000 (a3), 0.370 x 50000 (a4)
//   oB bids: 0.600 x 8000, 0.590 x 30000  -> oA take price = 1 - 0.600 = 0.400
//   top-of-book(oA, minQty 5000) = a1 @ 0.380
//
// The COIN book is deliberately different, so an extension that mixes up the
// two currencies gives wrong numbers instead of passing by accident.
// Set E2E_COIN_BOOK=same to serve the CASH ladders for COIN too.

const MARKET = {
  id: 'm1',
  description: 'Gonzaga Winner',
  outcomes: [
    { id: 'oA', index: 0, description: 'Gonzaga', marketId: 'm1' },
    { id: 'oB', index: 1, description: 'Michigan St', marketId: 'm1' },
  ],
};

function order(id, outcomeId, price, qty, timestamp, currency) {
  return {
    id,
    price,
    qty,
    originalQty: qty,
    timestamp,
    status: 'OPEN',
    outcomeId,
    marketId: 'm1',
    isBid: true,
    currency,
  };
}

function cashLadders(currency) {
  return {
    oA: {
      bids: [
        order('a1', 'oA', 0.38, 10000, '2026-12-17T10:00:00Z', currency),
        order('a2', 'oA', 0.38, 4000, '2026-12-17T10:05:00Z', currency),
        order('a3', 'oA', 0.375, 20000, '2026-12-17T10:01:00Z', currency),
        order('a4', 'oA', 0.37, 50000, '2026-12-17T10:02:00Z', currency),
        order('a5', 'oA', 0.385, 3000, '2026-12-17T10:06:00Z', currency),
      ],
      asks: [],
    },
    oB: {
      bids: [
        order('b1', 'oB', 0.6, 8000, '2026-12-17T10:00:00Z', currency),
        order('b2', 'oB', 0.59, 30000, '2026-12-17T10:03:00Z', currency),
      ],
      asks: [],
    },
  };
}

function coinLadders() {
  return {
    oA: {
      bids: [
        order('c1', 'oA', 0.3, 90000, '2026-12-17T09:00:00Z', 'COIN'),
        order('c2', 'oA', 0.29, 90000, '2026-12-17T09:01:00Z', 'COIN'),
      ],
      asks: [],
    },
    oB: {
      bids: [order('d1', 'oB', 0.65, 90000, '2026-12-17T09:00:00Z', 'COIN')],
      asks: [],
    },
  };
}

export function bookFor(currency) {
  const same = process.env.E2E_COIN_BOOK === 'same';
  const ladders = currency === 'COIN' && !same ? coinLadders() : cashLadders(currency);
  return { market: MARKET, ladders };
}

/** Response body for GET /nbx/v1/markets/book/batch?marketIds=...&currency=... */
export function bookBatch(marketIds, currency) {
  return marketIds.filter((id) => id === 'm1').map(() => bookFor(currency));
}

/** Response body for GET /nbx/v1/markets/top-of-book?outcomeId=...&currency=...&minQty=... */
export function topOfBook(outcomeId, currency, minQty) {
  const book = bookFor(currency);
  const ladder = book.ladders[outcomeId];
  if (!ladder) return null;
  const best = ladder.bids
    .filter((o) => o.qty >= minQty)
    .sort((a, b) => b.price - a.price || a.timestamp.localeCompare(b.timestamp))[0];
  if (!best) return null;
  return {
    id: best.id,
    created_at: best.timestamp,
    price: best.price,
    status: best.status,
    currency: best.currency,
  };
}
