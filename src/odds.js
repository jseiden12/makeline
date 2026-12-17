/*
 * Pure price/odds math. No DOM access, so it is shared by the content script
 * and the Node tests.
 *
 * Prices are probabilities between 0 and 1 (0.39 means 39%).
 *
 * Novig's tick grid (`NOVIG_TICKS`):
 *   - 0.1% to 5.0%  (0.001..0.050): 0.1% steps (0.001)
 *   - 5.0% to 95.0% (0.050..0.950): 0.5% steps (0.005, i.e. .0 or .5)
 *   - 95.0% to 99.9% (0.950..0.999): 0.1% steps (0.001)
 */
(function (root) {
  'use strict';

  const EPS = 1e-9;

  // Build Novig's exact tick table (matches Novig's Ticks.ALL).
  const NOVIG_TICKS = (() => {
    const out = [];
    for (let i = 1; i <= 50; i++) out.push(Number((i / 1000).toFixed(3)));
    for (let i = 55; i <= 950; i += 5) out.push(Number((i / 1000).toFixed(3)));
    for (let i = 951; i <= 999; i++) out.push(Number((i / 1000).toFixed(3)));
    return out;
  })();

  const NOVIG_RULES = { tick: 0.001, min: 0.001, max: 0.999, grid: NOVIG_TICKS };

  function lowerBound(arr, x) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] < x - EPS) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Probability (0–1) to American odds, rounded to a whole number. */
  function probToAmerican(p) {
    if (!(p > 0 && p < 1)) return null;
    const raw = p >= 0.5 ? (-100 * p) / (1 - p) : (100 * (1 - p)) / p;
    const rounded = Math.round(raw);
    // +100 and -100 are the same price, so show the conventional +100.
    return rounded === -100 ? 100 : rounded;
  }

  /** American odds to probability (0–1). Returns null for invalid input. */
  function americanToProb(a) {
    if (typeof a !== 'number' || !isFinite(a)) return null;
    if (a >= 100) return 100 / (a + 100);
    if (a <= -100) return -a / (-a + 100);
    return null; // -99..+99 are not valid American odds
  }

  function formatAmerican(a) {
    if (a == null) return '';
    return a > 0 ? '+' + a : String(a);
  }

  /** Decimals needed to print a tick exactly (0.001 -> 1 for percents). */
  function percentDecimals(tick) {
    const pct = tick * 100;
    for (let d = 0; d <= 4; d++) {
      if (Math.abs(Math.round(pct * 10 ** d) - pct * 10 ** d) < 1e-6) return d;
    }
    return 2;
  }

  function formatPercent(p, tick) {
    return (p * 100).toFixed(percentDecimals(tick)) + '%';
  }

  /** Snap p to the tick grid (Novig's grid if rules.grid is set) and clamp to [min, max]. */
  function snap(p, rules) {
    if (rules && Array.isArray(rules.grid) && rules.grid.length) {
      const g = rules.grid;
      if (p <= g[0] + EPS) return g[0];
      if (p >= g[g.length - 1] - EPS) return g[g.length - 1];
      const i = lowerBound(g, p);
      if (i < g.length && Math.abs(g[i] - p) <= EPS) return g[i];
      const lo = g[i - 1];
      const hi = g[i];
      // Match Novig's Ticks.round: ties round down.
      return p - lo <= hi - p + EPS ? lo : hi;
    }
    const { tick, min, max } = rules;
    let v = Math.round(p / tick + EPS) * tick;
    v = Math.min(max, Math.max(min, v));
    return Number(v.toFixed(8));
  }

  /** Floor p to the greatest allowed tick <= p, or null if below min. */
  function floorTick(p, rules) {
    if (rules && Array.isArray(rules.grid) && rules.grid.length) {
      const g = rules.grid;
      if (p < g[0] - EPS) return null;
      const i = lowerBound(g, p);
      if (i < g.length && Math.abs(g[i] - p) <= EPS) return g[i];
      return i > 0 ? g[i - 1] : null;
    }
    const v = Math.floor(p / rules.tick + EPS) * rules.tick;
    return v < rules.min - EPS ? null : snap(v, rules);
  }

  /** Move a price by n ticks (n can be negative). */
  function step(p, n, rules) {
    if (rules && Array.isArray(rules.grid) && rules.grid.length) {
      const g = rules.grid;
      const s = snap(p, rules);
      const idx = lowerBound(g, s);
      const nextIdx = Math.min(g.length - 1, Math.max(0, idx + n));
      return g[nextIdx];
    }
    return snap(snap(p, rules) + n * rules.tick, rules);
  }

  /**
   * Parse what the user typed. These are understood:
   *   "+130", "-150", "130" (whole numbers of 100 or more are American odds)
   *   "39%", "39.5 %", "0.395", "44.1"
   * Returns { prob, kind } or null.
   */
  function parseUserPrice(text) {
    if (text == null) return null;
    const s = String(text).trim().replace(/\s+/g, '');
    if (!s) return null;
    let m = s.match(/^([+-]?)(\d+(?:\.\d+)?)%$/);
    if (m) {
      if (m[1] === '-') return null;
      const v = parseFloat(m[2]) / 100;
      return v > 0 && v < 1 ? { prob: v, kind: 'percent' } : null;
    }
    m = s.match(/^([+-])?(\d+(?:\.\d+)?)$/);
    if (!m) return null;
    const sign = m[1] || '';
    const num = parseFloat(m[2]);
    if (sign === '' && num > 0 && num < 1) return { prob: num, kind: 'decimal' };
    if (num >= 100) {
      const american = sign === '-' ? -num : num;
      const prob = americanToProb(american);
      return prob == null ? null : { prob, american, kind: 'american' };
    }
    if (sign === '' && num >= 1 && num < 100) return { prob: num / 100, kind: 'percent' };
    return null;
  }

  /**
   * Allowed price whose American odds are nearest to the odds typed in.
   * When two grid prices show the same odds, the closer probability wins.
   */
  function nearestAllowedForAmerican(american, rules) {
    const p = americanToProb(american);
    if (p == null) return null;
    const lo = floorTick(p, rules) || snap(p, rules);
    const hi = step(lo, 1, rules);
    const dist = (q) => Math.abs(americanDistance(probToAmerican(q), american));
    if (dist(hi) !== dist(lo)) return dist(hi) < dist(lo) ? hi : lo;
    // Both show the same odds: take the closer probability, as Novig rounds.
    return Math.abs(hi - p) < Math.abs(lo - p) ? hi : lo;
  }

  // Distance on the American scale, which jumps from -100 to +100.
  function americanDistance(a, b) {
    const lin = (x) => (x >= 100 ? x - 100 : x + 100);
    return lin(a) - lin(b);
  }

  /*
   * Order-book helpers.
   *
   * A book side is a list of resting orders that buy the chosen outcome:
   *   [{ price: 0.39, qty: 120 }, ...]   (qty is in contracts; $1 each at settle)
   * A Make order to buy at price p waits behind every order priced above p,
   * and behind the orders already resting at p.
   */
  function bestBid(bids) {
    let best = null;
    for (const o of bids || []) if (o.qty > 0 && (best == null || o.price > best)) best = o.price;
    return best;
  }

  function queueAhead(bids, price) {
    let orders = 0;
    let contracts = 0;
    let dollars = 0;
    let levels = new Set();
    for (const o of bids || []) {
      if (!(o.qty > 0)) continue;
      if (o.price > price + EPS || Math.abs(o.price - price) <= EPS) {
        orders += o.count || 1;
        contracts += o.qty;
        dollars += o.qty * o.price;
        levels.add(o.price.toFixed(6));
      }
    }
    return { position: orders + 1, ordersAhead: orders, contracts, dollars, levels: levels.size };
  }

  /**
   * One-click price targets.
   *   match:  join the best resting bid.
   *   beat:   one tick better than the best bid, without crossing the ask.
   *   middle: midpoint of best bid and take price, rounded toward the bid.
   * `ask` is the price you would pay to take now (null if there is none).
   */
  function targets(bid, ask, rules, label) {
    const out = { match: null, beat: null, middle: null };
    if (bid != null) {
      out.match = snap(bid, rules);
      let beat = pennyJump(out.match, rules, label);
      if (ask != null && beat >= ask - EPS) beat = null; // would cross: becomes a take
      out.beat = beat;
    }
    if (bid != null && ask != null) {
      const m = floorTick((bid + ask) / 2, rules);
      out.middle = m != null && m < ask - EPS ? m : null;
    }
    return out;
  }

  /**
   * The next price up whose shown odds differ from p's (Novig's "penny jump").
   * With percent display that is one tick; with American odds near even money
   * it can be several ticks, because neighbours round to the same odds.
   */
  function pennyJump(p, rules, label) {
    const show = label || ((q) => q.toFixed(6));
    const start = show(p);
    let q = snap(p, rules);
    for (let i = 0; i < 1000; i++) {
      const next = step(q, 1, rules);
      if (next === q) return null; // at max
      q = next;
      if (show(q) !== start) return q;
    }
    return null;
  }

  /*
   * Format-aware helpers. Novig turns typed keys back into a price: in
   * American mode "+182" becomes round(100/282, 0.001) = 0.355, so not every
   * tick can be reached. `resolve` gives the price Novig will actually set
   * when we type the keys for p in the given display format.
   */
  function resolve(p, format, rules) {
    if (p == null) return null;
    if (format === 'american') return snap(americanToProb(probToAmerican(snap(p, rules))), rules);
    if (format === 'decimal') return snap(1 / Number((1 / snap(p, rules)).toFixed(2)), rules);
    return snap(p, rules);
  }

  /** Next reachable price above (dir 1) or below (dir -1) cur, or null. */
  function stepIn(cur, dir, format, rules) {
    let q = snap(cur, rules);
    for (let i = 0; i < 2000; i++) {
      const n = step(q, dir, rules);
      if (n === q) return null;
      q = n;
      const r = resolve(q, format, rules);
      if (dir > 0 ? r > cur + EPS : r < cur - EPS) return r;
    }
    return null;
  }

  /**
   * targets() for a display format: every price is one Novig will really set,
   * and none of them meets the take price (that would fill as a Take).
   */
  function safeTargets(bid, ask, format, rules, label) {
    const raw = targets(bid, ask, rules, label);
    const out = {};
    for (const k of Object.keys(raw)) {
      const r = raw[k] == null ? null : resolve(raw[k], format, rules);
      out[k] = r != null && (ask == null || r < ask - EPS) ? r : null;
    }
    // Beat must really be ahead of the best bid after rounding.
    if (out.beat != null && bid != null && out.beat <= bid + EPS) out.beat = null;
    return out;
  }

  /**
   * Optional fee estimate, using the usual exchange fee shape
   * rate × contracts × p × (1 − p). `stake` is dollars at risk.
   * Returns { fee, effProb } or null when there is no rate.
   */
  function feeEstimate(p, stake, rate) {
    if (!(rate > 0) || !(p > 0 && p < 1)) return null;
    const perContract = rate * p * (1 - p);
    const effProb = p + perContract; // what one $1 contract really costs
    const fee = stake > 0 ? Math.ceil((stake / p) * perContract * 100 - 1e-9) / 100 : null;
    return { fee, effProb: Math.min(effProb, 0.9999) };
  }

  const api = {
    NOVIG_TICKS,
    NOVIG_RULES,
    resolve,
    stepIn,
    safeTargets,
    feeEstimate,
    pennyJump,
    probToAmerican,
    americanToProb,
    formatAmerican,
    formatPercent,
    percentDecimals,
    snap,
    floorTick,
    step,
    parseUserPrice,
    nearestAllowedForAmerican,
    bestBid,
    queueAhead,
    targets,
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MakelineOdds = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
