'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../../src/book.js');

const order = (id, outcomeId, price, qty, ts) => ({
  id, outcomeId, marketId: 'm1', price, qty, originalQty: qty, isBid: true,
  status: 'OPEN', currency: 'CASH', timestamp: ts || '2026-12-17T10:00:00Z',
});

const BOOK = [
  {
    market: {
      id: 'm1',
      outcomes: [{ id: 'oA', index: 0 }, { id: 'oB', index: 1 }],
    },
    ladders: {
      oA: {
        bids: [
          order('a1', 'oA', 0.38, 10000),
          order('a2', 'oA', 0.38, 4000, '2026-12-17T10:05:00Z'),
          order('a3', 'oA', 0.375, 20000),
          order('a4', 'oA', 0.37, 50000),
          order('a5', 'oA', 0.385, 3000),
        ],
        asks: [],
      },
      oB: { bids: [order('b1', 'oB', 0.6, 8000), order('b2', 'oB', 0.59, 30000)], asks: [] },
    },
  },
];

test('view: take price, best bid with $50 minimum, sizes in contracts', () => {
  const s = createStore();
  assert.equal(s.ingestBooks(BOOK, 'CASH'), 1);
  const v = s.view('oA', { minQty: 5000 });
  assert.equal(v.ask, 0.4);
  assert.equal(v.bestBid, 0.38); // 0.385 has only $30 of payout
  assert.equal(v.bids.length, 5);
  assert.equal(v.bids.find((b) => b.id === 'a1').qty, 100);
  assert.equal(s.view('oA', { minQty: 0 }).bestBid, 0.385);
  assert.equal(s.view('oB', {}).ask, 0.615);
});

test('top-of-book is a fallback when there is no book', () => {
  const s = createStore();
  s.ingestTopOfBook('oA', 'CASH', { id: 'a2', price: '0.379' }, 0);
  assert.equal(s.view('oA', {}).bestBid, 0.379);
  // A different minimum in the popup ignores Novig's answer.
  assert.equal(s.view('oA', { minQty: 5000 }).bestBid, null);
  // Once a book arrives, the book wins.
  s.ingestBooks(BOOK, 'CASH');
  assert.equal(s.view('oA', {}).bestBid, 0.385);
  // Our own order is never Novig's best for us.
  const t = createStore();
  t.addOwnOrder('a2');
  t.ingestTopOfBook('oA', 'CASH', { id: 'a2', price: 0.379 }, 0);
  assert.equal(t.view('oA', {}).bestBid, null);
});

test('currency is kept apart and own orders are left out', () => {
  const s = createStore();
  s.ingestBooks(BOOK, 'COIN');
  assert.equal(s.view('oA', { currency: 'CASH' }), null);
  assert.ok(s.view('oA', { currency: 'COIN' }));
  s.addOwnOrder('a5');
  assert.equal(s.view('oA', { currency: 'COIN' }).bids.length, 4);
});

test('bad input is ignored', () => {
  const s = createStore();
  assert.equal(s.ingestBooks(null), 0);
  assert.equal(s.ingestBooks([{}, { market: {} }]), 0);
  assert.equal(s.view('nope', {}), null);
});

test('v3 REST book (novig.com app): take price, best bid, queue order', () => {
  const s = createStore();
  s.ingestV3Market({ marketId: 'M1', outcomes: [{ outcomeId: 'oA' }, { outcomeId: 'oB' }] });
  s.ingestV3Book('M1', {
    seq: 5,
    orders: {
      oA: [{ orderId: 'x1', price: '0.385', qty: 3000 }, { orderId: 'x2', price: '0.38', qty: 10000 }],
      oB: [{ orderId: 'y1', price: '0.6', qty: 8000 }],
    },
  });
  const v = s.view('oA', {});
  assert.equal(v.bestBid, 0.385);
  assert.equal(v.ask, 0.4);
  assert.equal(v.bids.length, 2);
  assert.equal(v.bids[1].qty, 100);
});

test('v3 book with no market metadata still finds the take price', () => {
  const s = createStore();
  s.ingestV3Book('M1', { seq: 1, orders: { oA: [{ orderId: 'x1', price: 0.38, qty: 100 }], oB: [{ orderId: 'y1', price: 0.6, qty: 100 }] } });
  assert.equal(s.view('oA', {}).ask, 0.4);
});

test('v3 socket: snapshot then deltas in sequence; stale and gapped deltas ignored', () => {
  const s = createStore();
  s.ingestV3Market({ marketId: 'M1', outcomes: [{ outcomeId: 'oA' }, { outcomeId: 'oB' }] });
  assert.equal(s.ingestV3Socket({ nonce: 1, subscribed: {}, snapshot: { M1: { eventId: 'E', book: { seq: 17, orders: {
    oA: [{ orderId: 'x1', price: '0.55', qty: 12000 }], oB: [{ orderId: 'x2', price: '0.43', qty: 5000 }] } } } } }), 1);
  assert.equal(s.view('oA', {}).bestBid, 0.55);
  assert.equal(s.view('oA', {}).ask, 0.57);
  s.ingestV3Socket({ delta: { M1: { book: { seq: 18, deltas: [
    { kind: 'add', orderId: 'x3', outcomeId: 'oA', price: '0.56', qty: 5000 },
    { kind: 'update', orderId: 'x1', remaining: 7000 },
    { kind: 'remove', orderId: 'x2' },
  ] } } } });
  let v = s.view('oA', {});
  assert.equal(v.bestBid, 0.56);
  assert.equal(v.ask, null); // no oB orders left
  assert.equal(v.bids.find((b) => b.id === 'x1').qty, 70);
  // Stale (seq 18 again) and gapped (seq 20) deltas change nothing.
  s.ingestV3Socket({ delta: { M1: { book: { seq: 18, deltas: [{ kind: 'remove', orderId: 'x3' }] } } } });
  s.ingestV3Socket({ delta: { M1: { book: { seq: 20, deltas: [{ kind: 'remove', orderId: 'x3' }] } } } });
  assert.equal(s.view('oA', {}).bestBid, 0.56);
  // Queue: a new order at 0.55 waits behind x3 (better) and x1 (same price, earlier).
  const O = require('../../src/odds.js');
  assert.equal(O.queueAhead(s.view('oA', {}).bids, 0.55).position, 3);
});

test('v3 socket: seq 1 delta without snapshot, lifecycle clear, authoritative seq reset', () => {
  const s = createStore();
  // Outcome metadata from GraphQL (e.g. when v3:market was cached) maps both sides even if one has 0 bids.
  assert.equal(s.ingestOutcomeMetadata({ data: { outcome: [{ id: 'oA', market: { id: 'M1', outcomes: [{ id: 'oA' }, { id: 'oB' }] } }] } }), true);
  // Delta with seq === 1 initializes book even with no prior snapshot.
  assert.equal(s.ingestV3Socket({ delta: { M1: { book: { seq: 1, deltas: [
    { kind: 'add', orderId: 'y1', outcomeId: 'oB', price: '0.60', qty: 5000 },
  ] } } } }), 1);
  // oA has 0 bids, but view('oA') still works and shows the take price from oB.
  let v = s.view('oA', {});
  assert.ok(v);
  assert.equal(v.bestBid, null);
  assert.equal(v.ask, 0.4);
  // Lifecycle GOLIVE clears all resting orders.
  assert.equal(s.ingestV3Socket({ delta: { M1: { lifecycle: { seq: 2, deltas: [{ kind: 'GOLIVE' }] } } } }), 1);
  assert.equal(s.view('oA', {}).ask, null);
  // Authoritative WS snapshot with reset seq (1) replaces state.
  assert.equal(s.ingestV3Socket({ snapshot: { M1: { book: { seq: 1, orders: {
    oA: [{ orderId: 'z1', price: '0.42', qty: 2000 }],
  } } } } }), 1);
  assert.equal(s.view('oA', {}).bestBid, 0.42);
});
