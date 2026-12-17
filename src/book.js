/*
 * Keeps the latest order books seen on the page and answers questions about
 * one outcome: best resting bid, take price and queue position.
 *
 * Novig book JSON (GET /nbx/v1/markets/book/batch) is an array of
 *   { market: { id, outcomes: [{ id, index }] },
 *     ladders: { [outcomeId]: { bids: [order], asks: [order] } } }
 * where each order is one resting order { id, price (0-1), qty, timestamp }.
 * qty is in cents of payout: qty 100 is one $1 contract.
 *
 * Every Novig order is a bid. A bid on the other outcome at q is a take price
 * of 1 - q for this outcome.
 */
(function (root) {
  'use strict';

  const EPS = 1e-9;
  const CLEAR_LIFECYCLE = new Set(['GOLIVE', 'CLOSE', 'GRADE']);

  function createStore() {
    // key `${marketId}|${currency}` -> { market, ladders, at }
    const books = new Map();
    // outcomeId -> marketId
    const outcomeMarket = new Map();
    // key `${outcomeId}|${currency}` -> { price, at }
    const topOfBook = new Map();
    // Order ids the user placed in this tab; left out of queue counts.
    const ownOrderIds = new Set();
    // outcomeId -> currency the slip asked top-of-book for most recently
    const slipCurrency = new Map();

    function ingestBooks(json, currency) {
      if (!Array.isArray(json)) return 0;
      let n = 0;
      for (const b of json) {
        if (!b || !b.market || !b.market.id || !b.ladders) continue;
        const cur = currency || guessCurrency(b) || 'CASH';
        books.set(b.market.id + '|' + cur, { market: b.market, ladders: b.ladders, at: Date.now() });
        for (const o of b.market.outcomes || []) outcomeMarket.set(o.id, b.market.id);
        for (const id of Object.keys(b.ladders)) outcomeMarket.set(id, b.market.id);
        n++;
      }
      return n;
    }

    /*
     * v3 API (novig.com app). A book is { seq, orders: { [outcomeId]:
     * [{ orderId, price, qty }] } }, each list sorted best price first and
     * oldest first within a price. The live socket sends a snapshot, then
     * deltas { seq, deltas: [{ kind: add|update|remove, ... }] }.
     */
    const v3 = new Map(); // marketId -> { seq, orders: Map(orderId -> order), pos, stale }
    const v3Outcomes = new Map(); // marketId -> Set(outcomeId)

    function rememberV3Outcome(marketId, outcomeId) {
      if (!marketId || !outcomeId) return;
      let set = v3Outcomes.get(marketId);
      if (!set) {
        set = new Set();
        v3Outcomes.set(marketId, set);
      }
      set.add(outcomeId);
      outcomeMarket.set(outcomeId, marketId);
    }

    function ingestV3Market(json) {
      const m = json && (json.market || json);
      const id = m && (m.marketId || m.id);
      if (!id || !Array.isArray(m.outcomes)) return false;
      const ids = m.outcomes.map((o) => o && (o.outcomeId || o.id)).filter(Boolean);
      if (!ids.length) return false;
      for (const o of ids) rememberV3Outcome(id, o);
      if (v3.has(id)) publishV3(id);
      return true;
    }

    /** Extract outcomeId <-> marketId mappings from GraphQL or order-slip outcome responses. */
    function ingestOutcomeMetadata(json) {
      let found = 0;
      const touched = new Set();
      const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          for (const item of node) visit(item);
          return;
        }
        const mid = node.marketId || (node.market && (node.market.marketId || node.market.id));
        const oid = node.outcomeId || (node.market && node.id);
        if (mid && oid && typeof mid === 'string' && typeof oid === 'string') {
          rememberV3Outcome(mid, oid);
          touched.add(mid);
          found++;
        }
        if ((node.marketId || node.id) && Array.isArray(node.outcomes)) {
          const m = node.marketId || node.id;
          for (const o of node.outcomes) {
            const id = o && (o.outcomeId || o.id);
            if (id && typeof id === 'string') {
              rememberV3Outcome(m, id);
              touched.add(m);
              found++;
            }
          }
        }
        for (const k of Object.keys(node)) {
          const v = node[k];
          if (v && typeof v === 'object') visit(v);
        }
      };
      visit(json);
      for (const mid of touched) if (v3.has(mid)) publishV3(mid);
      return found > 0;
    }

    function ingestV3Book(marketId, json, opts) {
      const b = json && (json.book && json.book.orders ? json.book : json);
      if (!marketId || !b || !b.orders || typeof b.orders !== 'object') return false;
      const cur = v3.get(marketId);
      const seq = Number(b.seq) || 0;
      const authoritative = !!(opts && opts.authoritative);
      // Authoritative WS snapshots always replace; REST polls ignore older seq unless stale.
      if (!authoritative && cur && !cur.stale && seq && cur.seq && seq < cur.seq) return false;
      const orders = new Map();
      let pos = 0;
      for (const outcomeId of Object.keys(b.orders)) {
        rememberV3Outcome(marketId, outcomeId);
        for (const o of b.orders[outcomeId] || []) {
          if (!o || o.orderId == null) continue;
          orders.set(String(o.orderId), { outcomeId, price: Number(o.price), qty: Number(o.qty), pos: pos++ });
        }
      }
      v3.set(marketId, { seq, orders, pos, stale: false });
      publishV3(marketId);
      return true;
    }

    function applyV3Delta(marketId, d) {
      if (!marketId || !d || !Array.isArray(d.deltas)) return false;
      let cur = v3.get(marketId);
      const seq = Number(d.seq);
      if (!cur) {
        if (seq !== 1) return false;
        cur = { seq: 0, orders: new Map(), pos: 0, stale: false };
        v3.set(marketId, cur);
      }
      if (seq <= cur.seq) return false; // stale
      if (seq !== cur.seq + 1) {
        // Gap: the app asks for a new snapshot, which we will also see.
        cur.stale = true;
        return false;
      }
      cur.seq = seq;
      for (const x of d.deltas) {
        const id = x && x.orderId != null ? String(x.orderId) : null;
        if (!id) continue;
        if (x.kind === 'add') {
          rememberV3Outcome(marketId, x.outcomeId);
          cur.orders.set(id, { outcomeId: x.outcomeId, price: Number(x.price), qty: Number(x.qty), pos: cur.pos++ });
        } else if (x.kind === 'update') {
          const o = cur.orders.get(id);
          if (o) o.qty = Number(x.remaining != null ? x.remaining : x.qty);
        } else if (x.kind === 'remove') {
          cur.orders.delete(id);
        }
      }
      publishV3(marketId);
      return true;
    }

    function applyV3Lifecycle(marketId, lc) {
      if (!marketId || !lc || !Array.isArray(lc.deltas)) return false;
      const shouldClear = lc.deltas.some((d) => d && CLEAR_LIFECYCLE.has(d.kind));
      if (!shouldClear) return false;
      const cur = v3.get(marketId);
      if (!cur) return false;
      cur.orders.clear();
      cur.pos = 0;
      publishV3(marketId);
      return true;
    }

    /** Handle one message from the order-book socket. Returns books updated. */
    function ingestV3Socket(msg) {
      if (!msg || typeof msg !== 'object') return 0;
      let n = 0;
      if (msg.snapshot && typeof msg.snapshot === 'object') {
        for (const id of Object.keys(msg.snapshot)) {
          const s = msg.snapshot[id];
          if (s && s.book && ingestV3Book(id, s.book, { authoritative: true })) n++;
        }
      }
      if (msg.delta && typeof msg.delta === 'object') {
        for (const id of Object.keys(msg.delta)) {
          const s = msg.delta[id];
          if (s && s.lifecycle && applyV3Lifecycle(id, s.lifecycle)) n++;
          if (s && s.book && applyV3Delta(id, s.book)) n++;
        }
      }
      return n;
    }

    // Turn v3 state into the common { market, ladders } form used by view().
    function publishV3(marketId) {
      const st = v3.get(marketId);
      const ladders = {};
      const known = v3Outcomes.get(marketId);
      if (known) for (const id of known) ladders[id] = { bids: [], asks: [] };
      const sorted = Array.from(st.orders.entries()).sort((a, b) => a[1].pos - b[1].pos);
      for (const [id, o] of sorted) {
        if (!o.outcomeId || !(o.qty > 0) || !(o.price > 0)) continue;
        rememberV3Outcome(marketId, o.outcomeId);
        (ladders[o.outcomeId] = ladders[o.outcomeId] || { bids: [], asks: [] }).bids.push({
          id,
          price: o.price,
          qty: o.qty,
          timestamp: null,
          status: 'OPEN',
        });
      }
      const ids = v3Outcomes.get(marketId) ? Array.from(v3Outcomes.get(marketId)) : Object.keys(ladders);
      const outcomes = ids.map((id, index) => ({ id, index }));
      books.set(marketId + '|CASH', { market: { id: marketId, outcomes }, ladders, at: Date.now(), v3: true });
      for (const o of outcomes) outcomeMarket.set(o.id, marketId);
    }

    function ingestTopOfBook(outcomeId, currency, json, minQty) {
      if (!outcomeId) return;
      const cur = currency || 'CASH';
      slipCurrency.set(outcomeId, cur);
      const price = json && json.price != null && isFinite(Number(json.price)) ? Number(json.price) : null;
      topOfBook.set(outcomeId + '|' + cur, { price, id: json && json.id, minQty: minQty || 0, at: Date.now() });
    }

    function addOwnOrder(id) {
      if (id) ownOrderIds.add(String(id));
    }

    function currencyFor(outcomeId, preferred) {
      if (preferred === 'CASH' || preferred === 'COIN') return preferred;
      return slipCurrency.get(outcomeId) || 'CASH';
    }

    /** Everything the widget needs for one outcome, or null if no book yet. */
    function view(outcomeId, opts) {
      const o = opts || {};
      const currency = currencyFor(outcomeId, o.currency);
      const marketId = outcomeMarket.get(outcomeId);
      let book = marketId && books.get(marketId + '|' + currency);
      // v3 books are CASH-only; fall back if currency was set to COIN without a COIN book.
      if (!book && marketId && currency === 'COIN') {
        const cash = books.get(marketId + '|CASH');
        if (cash && cash.v3) book = cash;
      }
      const tob = topOfBook.get(outcomeId + '|' + currency);
      if (!book && !tob) return null;

      const bids = book ? restingBids(book, outcomeId) : [];
      const ask = book ? takePrice(book, outcomeId) : null;
      const minQty = o.minQty == null ? 0 : o.minQty;

      // Best resting bid of at least minQty, from the book when we have one
      // (it is the freshest, especially on the live stream). Novig's own
      // top-of-book answer is only a fallback, and only if it asked with the
      // same minimum and is not one of our orders.
      let best = book ? bestBidWithMin(bids, minQty / 100) : null;
      if (best == null && tob && tob.price != null && tob.minQty === minQty &&
          !(tob.id != null && ownOrderIds.has(String(tob.id)))) best = tob.price;

      return {
        currency,
        marketId,
        bids,
        bestBid: best,
        ask,
        bookAge: book ? Date.now() - book.at : null,
        hasBook: !!book,
      };
    }

    function restingBids(book, outcomeId) {
      const out = [];
      const ladder = book.ladders[outcomeId];
      for (const ord of (ladder && ladder.bids) || []) {
        if (!ord || typeof ord.price !== 'number' || !(ord.qty > 0)) continue;
        if (ord.status && ord.status !== 'OPEN') continue;
        if (ord.id != null && ownOrderIds.has(String(ord.id))) continue;
        out.push({
          id: ord.id,
          price: ord.price,
          qty: ord.qty / 100,
          ts: ord.timestamp ? Date.parse(ord.timestamp) : 0,
        });
      }
      // Asks on this outcome would be bids on the other one. Novig does not
      // send them in practice; they are ignored here.
      return out;
    }

    function takePrice(book, outcomeId) {
      const outcomes = book.market.outcomes || Object.keys(book.ladders).map((id) => ({ id }));
      // Only two-outcome markets map other-side bids to a take price.
      if (outcomes.length !== 2) return null;
      const other = outcomes.find((x) => x.id !== outcomeId);
      if (!other) return null;
      const ladder = book.ladders[other.id];
      let best = null;
      for (const ord of (ladder && ladder.bids) || []) {
        if (!ord || typeof ord.price !== 'number' || !(ord.qty > 0)) continue;
        if (ord.status && ord.status !== 'OPEN') continue;
        if (ord.id != null && ownOrderIds.has(String(ord.id))) continue;
        if (best == null || ord.price > best) best = ord.price;
      }
      return best == null ? null : Number((1 - best).toFixed(6));
    }

    return {
      ingestBooks,
      ingestTopOfBook,
      addOwnOrder,
      view,
      ingestV3Market,
      ingestOutcomeMetadata,
      ingestV3Book,
      ingestV3Socket,
      _books: books,
    };
  }

  function bestBidWithMin(bids, minContracts) {
    const levels = new Map();
    for (const b of bids) {
      const k = b.price.toFixed(6);
      levels.set(k, (levels.get(k) || 0) + b.qty);
    }
    let best = null;
    for (const [k, qty] of levels) {
      const p = Number(k);
      if (qty + EPS >= minContracts && (best == null || p > best)) best = p;
    }
    if (best == null) for (const b of bids) if (best == null || b.price > best) best = b.price;
    return best;
  }

  function guessCurrency(b) {
    for (const id of Object.keys(b.ladders || {})) {
      const l = b.ladders[id];
      const o = (l.bids && l.bids[0]) || (l.asks && l.asks[0]);
      if (o && o.currency) return o.currency;
    }
    return null;
  }

  const api = { createStore, bestBidWithMin };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MakelineBook = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
