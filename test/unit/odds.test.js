'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const O = require('../../src/odds.js');

const R = { tick: 0.001, min: 0.001, max: 0.999 };

test('probability <-> American', () => {
  assert.equal(O.probToAmerican(0.6), -150);
  assert.equal(O.probToAmerican(0.43), 133);
  assert.equal(O.probToAmerican(0.75), -300);
  assert.equal(O.probToAmerican(0.5), 100);
  assert.equal(O.probToAmerican(0.39), 156);
  assert.equal(O.probToAmerican(0.38), 163);
  assert.equal(O.americanToProb(130), 100 / 230);
  assert.equal(O.americanToProb(-150), 0.6);
  assert.equal(O.americanToProb(50), null);
  assert.equal(O.formatAmerican(130), '+130');
  assert.equal(O.formatAmerican(-150), '-150');
});

test('snap and step stay on the 0.1% grid and in bounds', () => {
  assert.equal(O.snap(0.43478, R), 0.435);
  assert.equal(O.snap(0.0001, R), 0.001);
  assert.equal(O.snap(1, R), 0.999);
  assert.equal(O.step(0.39, 1, R), 0.391);
  assert.equal(O.step(0.39, -1, R), 0.389);
  assert.equal(O.step(0.999, 1, R), 0.999);
  assert.equal(O.step(0.001, -1, R), 0.001);
  assert.equal(O.formatPercent(0.39, 0.001), '39.0%');
});

test('parseUserPrice', () => {
  assert.deepEqual(O.parseUserPrice('+130'), { prob: 100 / 230, american: 130, kind: 'american' });
  assert.equal(O.parseUserPrice('130').kind, 'american');
  assert.equal(O.parseUserPrice('-150').prob, 0.6);
  assert.deepEqual(O.parseUserPrice('43.5%'), { prob: 0.435, kind: 'percent' });
  assert.deepEqual(O.parseUserPrice('43.5'), { prob: 0.435, kind: 'percent' });
  assert.deepEqual(O.parseUserPrice('0.4'), { prob: 0.4, kind: 'decimal' });
  assert.equal(O.parseUserPrice('+50'), null);
  assert.equal(O.parseUserPrice('abc'), null);
  assert.equal(O.parseUserPrice(''), null);
});

test('nearest allowed price for American odds', () => {
  assert.equal(O.nearestAllowedForAmerican(130, R), 0.435);
  assert.equal(O.nearestAllowedForAmerican(-150, R), 0.6);
  assert.equal(O.nearestAllowedForAmerican(156, R), 0.391); // 39.06% rounds up, like Novig
  // Every result's American odds are as close as any grid neighbour's.
  for (const a of [101, 105, 120, 199, 250, 1000, -101, -110, -200, -999]) {
    const p = O.nearestAllowedForAmerican(a, R);
    const d = (q) => Math.abs(O.probToAmerican(q) - a);
    assert.ok(d(p) <= d(O.step(p, 1, R)) && d(p) <= d(O.step(p, -1, R)), `a=${a} p=${p}`);
  }
});

test('queueAhead counts better prices and the same price', () => {
  const bids = [
    { price: 0.385, qty: 30 },
    { price: 0.38, qty: 100 },
    { price: 0.38, qty: 40 },
    { price: 0.375, qty: 200 },
  ];
  const q = O.queueAhead(bids, 0.38);
  assert.equal(q.position, 4);
  assert.equal(q.ordersAhead, 3);
  assert.equal(Number(q.dollars.toFixed(2)), 64.75);
  assert.equal(O.queueAhead(bids, 0.39).position, 1);
});

test('targets: match, beat (penny jump), middle', () => {
  const t = O.targets(0.38, 0.4, R);
  assert.deepEqual(t, { match: 0.38, beat: 0.381, middle: 0.39 });
  // Beat would cross the take price.
  assert.equal(O.targets(0.399, 0.4, R).beat, null);
  // No bid: nothing to match.
  assert.deepEqual(O.targets(null, 0.4, R), { match: null, beat: null, middle: null });
  // American display: step until the shown odds change.
  const amer = (p) => O.formatAmerican(O.probToAmerican(p));
  const b = O.targets(0.2, null, R, amer).beat;
  assert.notEqual(amer(b), amer(0.2));
  assert.equal(amer(O.step(b, -1, R)), amer(0.2));
});

test('resolve: what Novig sets from typed keys in each format', () => {
  assert.equal(O.resolve(0.354, 'percent', R), 0.354);
  // "+182" is typed for 0.354, and Novig reads it back as 0.355.
  assert.equal(O.resolve(0.354, 'american', R), 0.355);
  assert.equal(O.resolve(0.38, 'american', R), 0.38);
});

test('safeTargets never meets the take price after rounding (American)', () => {
  const amer = (p) => O.formatAmerican(O.probToAmerican(p));
  for (let b = 300; b < 700; b++) {
    for (const gap of [1, 2, 3, 5, 10]) {
      const bid = b / 1000, ask = (b + gap) / 1000;
      const t = O.safeTargets(bid, ask, 'american', R, amer);
      for (const k of ['match', 'beat', 'middle']) {
        if (t[k] != null) assert.ok(t[k] < ask - 1e-9, `${k} bid=${bid} ask=${ask} -> ${t[k]}`);
        if (t[k] != null) assert.equal(O.resolve(t[k], 'american', R), t[k]);
      }
      if (t.beat != null) assert.ok(t.beat > bid);
    }
  }
});

test('stepIn always moves, in every format', () => {
  for (const f of ['percent', 'american', 'decimal']) {
    for (let i = 10; i < 990; i += 7) {
      const cur = O.resolve(i / 1000, f, R);
      const up = O.stepIn(cur, 1, f, R);
      const down = O.stepIn(cur, -1, f, R);
      if (up != null) assert.ok(up > cur && O.resolve(up, f, R) === up, `${f} up from ${cur}`);
      if (down != null) assert.ok(down < cur, `${f} down from ${cur}`);
    }
  }
  assert.equal(O.stepIn(0.5, 1, 'percent', R), 0.501);
});

test('feeEstimate', () => {
  assert.equal(O.feeEstimate(0.5, 50, 0), null);
  const f = O.feeEstimate(0.5, 50, 0.03); // 100 contracts at 50%
  assert.equal(f.fee, 0.75);
  assert.equal(f.effProb, 0.5075);
});

test('NOVIG_RULES: 0.5% steps in 5%..95% and 0.1% steps outside', () => {
  const R = O.NOVIG_RULES;
  assert.equal(O.snap(0.441, R), 0.44);
  assert.equal(O.snap(0.443, R), 0.445);
  assert.equal(O.snap(0.032, R), 0.032);
  assert.equal(O.snap(0.973, R), 0.973);
  assert.equal(O.step(0.44, 1, R), 0.445);
  assert.equal(O.step(0.44, -1, R), 0.435);
  assert.equal(O.step(0.05, -1, R), 0.049);
  assert.equal(O.step(0.05, 1, R), 0.055);
  assert.equal(O.step(0.95, 1, R), 0.951);
  assert.equal(O.step(0.95, -1, R), 0.945);
});
