/*
 * Makeline content script.
 *
 * 1. Adds price controls under the price box of a Novig Make order.
 * 2. Shows American odds next to Novig's percentage prices.
 *
 * Novig's price box is not an <input>: it is a focusable Pressable that reads
 * keystrokes from a keydown listener on `document` and routes them to the
 * currently selected order-slip input atom. So to set a price this script
 * selects the box (click + focus) and replays the keys a person would type.
 * It never presses the place-order button.
 */
(function () {
  'use strict';
  if (window.__makelineContent) return;
  window.__makelineContent = true;

  const O = globalThis.MakelineOdds;
  const store = globalThis.MakelineBook.createStore();

  const RULES = O.NOVIG_RULES || { tick: 0.001, min: 0.001, max: 0.999 };
  const EPS = 1e-9;
  const ODDS_PREFIX = 'order-odds-input-';
  const AMOUNT_PREFIX = 'order-amount-input-';
  const ODDS_SEL = '[data-testid^="' + ODDS_PREFIX + '"]';
  const AMOUNT_SEL = '[data-testid^="' + AMOUNT_PREFIX + '"]';
  const HOST_ATTR = 'data-makeline-for';
  const BADGE_ATTR = 'data-ml-am';
  const KEY_DELAY_MS = 12;

  const settings = { enabled: true, showAmerican: true, showFees: true, typeAmerican: true, currency: 'auto', minQty: 0 };
  // Novig's published taker fee: coefficient × P × (1 − P) per contract.
  // Maker fills pay no fee.
  const FEE_PREGAME = 0.03;
  const FEE_LIVE = 0.06; // live (in-game) and futures
  // Display format seen in Make mode: 'percent' | 'american' | 'decimal'.
  // Never poisoned by Take mode (novig.com shows American/Decimal in Take mode
  // while Make mode always uses PreciseProbability percent input).
  let makeFormat = null;
  // Track which Novig slip input the user last interacted with, so typing into
  // the Amount box is never hijacked as odds.
  let lastSlipInput = null; // { kind: 'odds' | 'amount', id: string }
  const widgets = new Map(); // outcomeId -> widget

  /* ---------- settings ---------- */

  function loadSettings() {
    try {
      chrome.storage.sync.get(settings, (s) => {
        Object.assign(settings, s || {});
        scan();
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'sync') return;
        for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
        scan();
      });
    } catch (e) {
      // The extension was reloaded under the page; keep the defaults.
    }
  }

  // What the popup's status line reports: page seen, price box seen, mode.
  let lastSlipWrite = 0;
  let lastSlipKey = '';
  function noteSlip(found, mode) {
    const now = Date.now();
    const key = found + '|' + mode;
    if (key === lastSlipKey && now - lastSlipWrite < 10000) return;
    lastSlipKey = key;
    lastSlipWrite = now;
    try {
      chrome.storage.local.set({ pageSeenAt: now, host: location.host, slipFound: found, slipMode: mode });
    } catch (e) {}
  }

  let lastStatusWrite = 0;
  function noteBookSeen() {
    const now = Date.now();
    if (now - lastStatusWrite < 10000) return;
    lastStatusWrite = now;
    try {
      chrome.storage.local.set({ lastBookAt: now });
    } catch (e) {}
  }

  /* ---------- track which Novig input is selected ---------- */

  function trackSlipTarget(target) {
    if (!target || !target.closest) return;
    const odds = target.closest(ODDS_SEL);
    if (odds) {
      lastSlipInput = { kind: 'odds', id: outcomeIdOf(odds) };
      return;
    }
    const amt = target.closest(AMOUNT_SEL);
    if (amt) {
      lastSlipInput = { kind: 'amount', id: amt.getAttribute('data-testid').slice(AMOUNT_PREFIX.length) };
    }
  }
  document.addEventListener('pointerdown', (e) => trackSlipTarget(e.target), true);
  document.addEventListener('focusin', (e) => trackSlipTarget(e.target), true);

  /* ---------- data from the page hook ---------- */

  document.addEventListener('makeline:data', (ev) => {
    let msg, body, url;
    try {
      msg = JSON.parse(ev.detail);
      body = JSON.parse(msg.body);
      url = new URL(msg.url);
    } catch (e) {
      return;
    }
    const q = url.searchParams;
    if (msg.kind === 'v3:ws') {
      if (store.ingestV3Socket(body)) noteBookSeen();
    } else if (msg.kind === 'v3:book') {
      if (store.ingestV3Book(msg.id, body)) noteBookSeen();
    } else if (msg.kind === 'v3:market') {
      store.ingestV3Market(body);
    } else if (msg.kind === 'v1:outcomes' || msg.kind === 'graphql') {
      store.ingestOutcomeMetadata(body);
    } else if (msg.kind === 'markets/book/batch') {
      if (store.ingestBooks(body, q.get('currency'))) noteBookSeen();
    } else if (msg.kind === 'markets/top-of-book') {
      store.ingestTopOfBook(q.get('outcomeId'), q.get('currency'), body, Number(q.get('minQty') || 0));
    } else if (msg.kind === 'orders') {
      const list = Array.isArray(body) ? body : (body && Array.isArray(body.orders) ? body.orders : [body]);
      for (const o of list) {
        if (o) store.addOwnOrder(o.id || o.orderId || (o.order && (o.order.id || o.order.orderId)) || (o.data && o.data.id));
      }
    }
    refreshAll();
  });

  /* ---------- reading the price box ---------- */

  function outcomeIdOf(el) {
    return el.getAttribute('data-testid').slice(ODDS_PREFIX.length);
  }

  function isMakeMode(el) {
    // Novig makes the price box focusable (tabIndex 0) only in Make mode.
    return el.isConnected && el.getAttribute('tabindex') === '0' && el.getAttribute('aria-disabled') !== 'true';
  }

  function readShown(el) {
    const text = (el.textContent || '').replace(/\s+/g, '');
    let m = text.match(/(?:^|[^\d.])(\d{1,2}(?:\.\d+)?)%/);
    if (m) {
      const prob = parseFloat(m[1]) / 100;
      return prob > 0 && prob < 1 ? { prob, format: 'percent' } : null;
    }
    m = text.match(/(?:^|[^\d])([+-])(\d{3,5})(?!\d)/);
    if (m) {
      const prob = O.americanToProb((m[1] === '-' ? -1 : 1) * parseInt(m[2], 10));
      if (prob != null) return { prob, format: 'american' };
    }
    m = text.match(/(?:^|[^\d.])(\d{1,4}\.\d{1,2})(?![\d%])/);
    if (m && parseFloat(m[1]) > 1) return { prob: 1 / parseFloat(m[1]), format: 'decimal' };
    return null;
  }

  // Format for Make-mode keystrokes. Never let Take mode poison it: novig.com
  // always uses PreciseProbability (percent) in Make mode even when Take shows
  // American or Decimal odds. Default to 'percent' if the box is currently empty.
  function makeFormatOf(shown) {
    if (shown) makeFormat = shown.format;
    return makeFormat || 'percent';
  }

  function label(p, format) {
    if (p == null) return '—';
    if (format === 'american') return O.formatAmerican(O.probToAmerican(p));
    if (format === 'decimal') return (1 / p).toFixed(2);
    return O.formatPercent(p, RULES.tick);
  }

  function both(p, format) {
    if (p == null) return '—';
    if (format === 'american') return label(p, 'american') + ' (' + label(p, 'percent') + ')';
    return label(p, format || 'percent') + ' (' + label(p, 'american') + ')';
  }

  function money(n, currency) {
    if (currency === 'COIN') return Math.round(n).toLocaleString() + ' coins';
    return n.toLocaleString(undefined, { style: 'currency', currency: 'USD' });
  }

  /* ---------- writing the price box ---------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function keysFor(p, format) {
    if (format === 'american') {
      const a = O.probToAmerican(p);
      return String(Math.abs(a)).split('').concat(a < 0 ? '-' : '+');
    }
    if (format === 'decimal') return (1 / p).toFixed(2).split('');
    return String(Math.round(p * 1000)).split('');
  }

  function keyCodeFor(k) {
    if (k === 'Backspace') return { code: 'Backspace', keyCode: 8 };
    if (k === '.') return { code: 'Period', keyCode: 190 };
    if (k === '+') return { code: 'Equal', keyCode: 187 };
    if (k === '-') return { code: 'Minus', keyCode: 189 };
    if (/^[0-9]$/.test(k)) return { code: 'Digit' + k, keyCode: 48 + Number(k) };
    return { code: '', keyCode: 0 };
  }

  // Ask for a price. Requests made while keys are still being typed are
  // queued; only the newest one is applied next.
  function requestPrice(w, p) {
    if (p == null || !w.el) return;
    w.want = O.snap(p, RULES);
    if (!w.running) runQueue(w);
  }

  async function runQueue(w) {
    w.running = true;
    const input = w.$('[data-field="american"]');
    const keepFocus = w.root.activeElement === input;
    try {
      while (w.want != null) {
        const p = w.want;
        w.want = null;
        w.inflight = p;
        const ok = await typePrice(w, p);
        w.inflight = null;
        if (!ok) {
          w.want = null;
          break;
        }
      }
    } finally {
      w.running = false;
      w.inflight = null;
      if (keepFocus && w.host.isConnected) input.focus({ preventScroll: true });
      render(w);
    }
  }

  let nextSetReqId = 1;
  const pendingSetReqs = new Map();
  document.addEventListener('makeline:set-price-done', (ev) => {
    try {
      const msg = JSON.parse(ev.detail);
      const resolve = pendingSetReqs.get(msg.reqId);
      if (resolve) {
        pendingSetReqs.delete(msg.reqId);
        resolve(!!msg.ok);
      }
    } catch (e) {}
  });

  function tryDirectSetPrice(outcomeId, keys) {
    return new Promise((resolve) => {
      const reqId = nextSetReqId++;
      const timer = setTimeout(() => {
        pendingSetReqs.delete(reqId);
        resolve(false);
      }, 150);
      pendingSetReqs.set(reqId, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      document.dispatchEvent(
        new CustomEvent('makeline:set-price', { detail: JSON.stringify({ reqId, outcomeId, keys }) })
      );
    });
  }

  async function typePrice(w, p) {
    const el = w.el;
    if (!el || !isMakeMode(el)) {
      note(w, 'Switch the order slip to Make first.');
      return false;
    }
    const format = makeFormatOf(readShown(el));
    const digits = keysFor(p, format);

    // Fast path (novig.com): call Novig's own deleteChar/appendChar handle in MAIN world.
    if (await tryDirectSetPrice(w.outcomeId, digits)) {
      lastSlipInput = { kind: 'odds', id: w.outcomeId };
      await sleep(30);
      return true;
    }

    // Fallback (app.novig.us / keyboard-driven slip): click + focus + replay keys.
    el.click();
    el.focus({ preventScroll: true });
    lastSlipInput = { kind: 'odds', id: w.outcomeId };
    await sleep(30);

    const stillSafe = () => {
      if (!isMakeMode(el)) return false;
      const a = document.activeElement;
      if (a && a !== el && a !== document.body && a !== document.documentElement && a !== w.host) return false;
      return true;
    };
    if (!stillSafe()) {
      note(w, 'Couldn\u2019t select Novig\u2019s price box. Tap it, then try again.');
      return false;
    }

    const keys = Array(8).fill('Backspace').concat(digits);
    for (const k of keys) {
      // Stop if the slip changed under us, so keys never go to another box.
      if (!stillSafe()) {
        note(w, 'Stopped: the order slip changed while setting the price.');
        return false;
      }
      const extra = keyCodeFor(k);
      const init = {
        key: k,
        code: extra.code,
        keyCode: extra.keyCode,
        which: extra.keyCode,
        bubbles: true,
        cancelable: true,
        composed: true,
      };
      el.dispatchEvent(new KeyboardEvent('keydown', init));
      el.dispatchEvent(new KeyboardEvent('keyup', init));
      await sleep(KEY_DELAY_MS);
    }
    await sleep(30);
    return true;
  }

  function note(w, text) {
    w.note = text;
    w.noteUntil = Date.now() + 5000;
    render(w);
  }

  /* ---------- widget ---------- */

  const CSS = `
    :host { all: initial; display: block; box-sizing: border-box; width: 100%; flex-basis: 100%; margin: 8px 0 2px; }
    .wrap { --bg:#151920; --bd:#2a303b; --btn:#212733; --btn-bd:#343b48; --fg:#e8ebf0; --accent:#4b8df8; --field:#0d1015;
      font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-variant-numeric: tabular-nums; color: var(--fg); background: var(--bg);
      border: 1px solid var(--bd); border-radius: 12px; padding: 8px; display: grid; gap: 6px; }
    @media (prefers-color-scheme: light) {
      .wrap { --bg:#f4f6f9; --bd:#d9dee6; --btn:#fff; --btn-bd:#cfd5de; --fg:#12161c; --field:#fff; }
    }
    .row { display: flex; align-items: center; gap: 6px; }
    button { font: inherit; font-weight: 600; color: inherit; background: var(--btn);
      border: 1px solid var(--btn-bd); border-radius: 8px; padding: 5px 8px; cursor: pointer;
      transition: border-color .12s, background-color .12s, transform .06s; white-space: nowrap; }
    button:hover:not(:disabled) { border-color: var(--accent); }
    button:active:not(:disabled) { transform: translateY(1px); }
    button:disabled { opacity: .38; cursor: default; }
    button.arrow { width: 30px; padding: 5px 0; flex: none; }
    button.set { flex: none; }
    .targets button { flex: 1; display: grid; gap: 1px; line-height: 1.2; }
    .targets small { font-weight: 500; opacity: .7; font-size: 11px; }
    input { font: inherit; font-weight: 600; flex: 1; min-width: 56px; color: inherit; background: var(--field);
      border: 1px solid var(--btn-bd); border-radius: 8px; padding: 5px 8px; }
    input[aria-invalid="true"] { border-color: #e5484d; }
    input:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    .muted { opacity: .72; }
    .info { display: grid; gap: 2px; padding: 0 2px; }
    .warn { color: #f5a524; }
    .note { color: #f5a524; }
    .take .make-only { display: none !important; }
    .take.wrap { padding: 6px 9px; }
    [hidden] { display: none !important; }
  `;

  function createWidget(outcomeId) {
    const host = document.createElement('div');
    host.setAttribute(HOST_ATTR, outcomeId);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${CSS}</style>
      <div class="wrap" role="group" aria-label="Make price helper">
        <div class="row make-only">
          <button class="arrow" data-act="down" aria-label="Lower price one step">▼</button>
          <button class="arrow" data-act="up" aria-label="Raise price one step">▲</button>
          <input data-field="american" placeholder="Type odds, e.g. +130" aria-label="Price in American odds or percent. Press Enter to apply."
            autocomplete="off" spellcheck="false">
          <button class="set" data-act="apply" title="Type the matching price into Novig's price box">Set</button>
        </div>
        <div class="row targets make-only">
          <button data-act="match"><span>Match best</span><small data-sub="match">—</small></button>
          <button data-act="beat"><span>Beat best</span><small data-sub="beat">—</small></button>
          <button data-act="middle"><span>Middle</span><small data-sub="middle">—</small></button>
        </div>
        <div class="info">
          <div class="muted make-only" data-field="best"></div>
          <div class="make-only" data-field="queue" aria-live="polite"></div>
          <div class="muted" data-field="fee" hidden></div>
          <div class="note" data-field="note" hidden></div>
        </div>
      </div>`;

    // Keep keystrokes in our box away from Novig's document keydown listener,
    // which would otherwise type them into the order.
    for (const t of ['keydown', 'keyup', 'keypress']) host.addEventListener(t, (e) => e.stopPropagation());

    const w = {
      outcomeId,
      host,
      root,
      el: null,
      targets: {},
      want: null,
      inflight: null,
      typed: '',
      typedTimer: null,
      running: false,
      $: (s) => root.querySelector(s),
    };

    const stepBy = (dir) => {
      const base = w.want != null ? w.want : w.inflight != null ? w.inflight : currentPrice(w);
      const format = makeFormatOf(w.el && readShown(w.el));
      if (base == null) return;
      const next = O.stepIn(base, dir, format, RULES);
      if (next != null) requestPrice(w, next);
    };

    const input = w.$('[data-field="american"]');

    root.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn || btn.disabled || !w.el) return;
      const act = btn.dataset.act;
      if (act === 'up') stepBy(1);
      else if (act === 'down') stepBy(-1);
      else if (act === 'apply') applyTyped(w, input);
      else if (w.targets[act] != null) requestPrice(w, w.targets[act]);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        applyTyped(w, input);
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        stepBy(e.key === 'ArrowUp' ? 1 : -1);
      } else if (e.key === 'Escape') {
        input.value = '';
        input.removeAttribute('aria-invalid');
        updateApplyPreview(w, input);
      }
    });
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid');
      updateApplyPreview(w, input);
    });
    return w;
  }

  function updateApplyPreview(w, input) {
    const btn = w.$('[data-act="apply"]');
    if (!btn) return;
    const raw = (input.value || '').trim();
    if (!raw) {
      btn.textContent = 'Set';
      return;
    }
    const parsed = O.parseUserPrice(raw);
    if (!parsed) {
      btn.textContent = 'Set';
      return;
    }
    const p = parsed.kind === 'american' ? O.nearestAllowedForAmerican(parsed.american, RULES) : O.snap(parsed.prob, RULES);
    btn.textContent = p != null ? 'Set ' + label(p, 'percent') : 'Set';
  }

  function applyTyped(w, input) {
    const parsed = O.parseUserPrice(input.value);
    if (!parsed) {
      input.setAttribute('aria-invalid', 'true');
      note(w, 'Type American odds like +130 or -150, or a percent like 43.5%.');
      return;
    }
    const p = parsed.kind === 'american' ? O.nearestAllowedForAmerican(parsed.american, RULES) : O.snap(parsed.prob, RULES);
    if (p == null) return;
    input.value = '';
    updateApplyPreview(w, input);
    requestPrice(w, p);
  }

  function currentPrice(w) {
    const shown = w.el && readShown(w.el);
    if (w.mode === 'make') makeFormatOf(shown);
    return shown ? O.snap(shown.prob, RULES) : null;
  }

  function cssEscape(s) {
    return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&');
  }

  function placeWidget(w, el) {
    w.el = el;
    if (w.anchor && w.anchor.isConnected && w.anchor.contains(el) && w.host.previousElementSibling === w.anchor) return;
    // Start from the block holding this outcome's price and amount boxes.
    let anchor = el.parentElement;
    for (let a = el.parentElement, i = 0; a && i < 8; a = a.parentElement, i++) {
      if (a.querySelector('[data-testid="order-amount-input-' + cssEscape(w.outcomeId) + '"]')) {
        anchor = a;
        break;
      }
    }
    // Insert after it. If the layout puts us beside the price box (a row),
    // climb one level and try again, so the panel ends up below.
    for (let i = 0; i < 6 && anchor && anchor.parentElement && anchor !== document.body; i++) {
      anchor.parentElement.insertBefore(w.host, anchor.nextSibling);
      if (w.host.getBoundingClientRect().top >= el.getBoundingClientRect().bottom - 1) break;
      anchor = anchor.parentElement;
    }
    w.anchor = w.host.previousElementSibling;
  }

  function readStake(outcomeId) {
    const a = document.querySelector('[data-testid="order-amount-input-' + cssEscape(outcomeId) + '"]');
    if (!a) return null;
    const m = (a.textContent || '').replace(/[,\s]/g, '').match(/(\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : null;
  }

  function render(w) {
    if (!w.el || w.running) return; // don't read the box mid-typing
    const $ = w.$;
    const shown = readShown(w.el);
    const cur = shown ? O.snap(shown.prob, RULES) : null;
    const view = store.view(w.outcomeId, { currency: settings.currency, minQty: settings.minQty });
    const take = w.mode === 'take';
    $('.wrap').classList.toggle('take', take);
    const currency = view ? view.currency : null;

    if (take) {
      w.host.style.display = renderFee($('[data-field="fee"]'), cur, w.outcomeId, currency, true) ? '' : 'none';
      return;
    }
    const format = makeFormatOf(shown);
    w.host.style.display = '';

    $('[data-act="up"]').disabled = cur == null || O.stepIn(cur, 1, format, RULES) == null;
    $('[data-act="down"]').disabled = cur == null || O.stepIn(cur, -1, format, RULES) == null;
    $('[data-act="up"]').title = 'Raise your price one step';
    $('[data-act="down"]').title = 'Lower your price one step';

    const noteEl = $('[data-field="note"]');
    const showNote = (w.note && Date.now() < w.noteUntil) || !!w.typed;
    noteEl.hidden = !showNote;
    noteEl.textContent = w.typed ? typedPreview(w.typed) : showNote ? w.note : '';

    const bestEl = $('[data-field="best"]');
    const queueEl = $('[data-field="queue"]');
    const feeEl = $('[data-field="fee"]');

    if (!view) {
      w.targets = {};
      for (const a of ['match', 'beat', 'middle']) setBtn(w, a, null, '', format);
      bestEl.textContent = 'Waiting for the order book…';
      queueEl.textContent = '';
      renderFee(feeEl, cur, w.outcomeId, null, false);
      return;
    }

    const t = O.safeTargets(view.bestBid, view.ask, format, RULES, (p) => label(p, format));
    w.targets = t;
    setBtn(w, 'match', t.match, 'Join the best price other makers are offering', format);
    setBtn(w, 'beat', t.beat, 'Go one step ahead of the best price, to be first in line', format);
    setBtn(w, 'middle', t.middle, 'Halfway between the best price and the take price', format);

    const am = (p) => (p == null ? '—' : label(p, 'american'));
    bestEl.textContent =
      'Best bid ' + am(view.bestBid) + ' · Take ' + am(view.ask) + (view.currency === 'COIN' ? ' · Coins' : '');
    bestEl.title = 'Best bid ' + both(view.bestBid, format) + ' · Take ' + both(view.ask, format);

    queueEl.classList.remove('warn');
    if (cur == null) {
      queueEl.textContent = 'Set a price to see your place in line.';
    } else if (view.ask != null && cur >= view.ask - EPS) {
      queueEl.classList.add('warn');
      queueEl.textContent = 'At ' + label(cur, 'american') + ' you meet the take price, so this order would fill right away.';
    } else if (!view.hasBook) {
      queueEl.textContent = 'Place in line shows once the order book loads.';
    } else {
      const q = O.queueAhead(view.bids, cur);
      queueEl.textContent =
        'At ' + am(cur) + ': #' + q.position + ' in line · ' + money(q.dollars, view.currency) + ' ahead' +
        (q.ordersAhead ? ' (' + q.ordersAhead + (q.ordersAhead === 1 ? ' order)' : ' orders)') : ' (front of line)');
    }
    const crosses = cur != null && view.ask != null && cur >= view.ask - EPS;
    renderFee(feeEl, cur, w.outcomeId, view.currency, crosses);
  }

  // Fee line. Taker trades pay Novig's fee; maker fills are free.
  // Returns true when something is shown.
  function renderFee(feeEl, cur, outcomeId, currency, taker) {
    const show = settings.showFees && cur != null && currency !== 'COIN';
    feeEl.hidden = !show;
    if (!show) return false;
    if (!taker) {
      feeEl.textContent = 'No fee if this fills as a Make order.';
      return true;
    }
    const stake = readStake(outcomeId);
    const part = (rate, name) => {
      const est = O.feeEstimate(cur, stake, rate);
      return name + ' ' + O.formatAmerican(O.probToAmerican(est.effProb)) + (est.fee != null ? ' (fee ' + money(est.fee, 'CASH') + ')' : '');
    };
    feeEl.textContent = 'After fees: ' + part(FEE_PREGAME, 'pregame') + ' · ' + part(FEE_LIVE, 'live/futures');
    feeEl.title = 'Novig taker fee: 0.03 × P × (1 − P) per contract pregame, 0.06 live and futures. Maker fills pay no fee.';
    return true;
  }

  function setBtn(w, act, p, why, format) {
    const btn = w.$('[data-act="' + act + '"]');
    btn.disabled = p == null;
    w.$('[data-sub="' + act + '"]').textContent = p == null ? '—' : label(p, 'american');
    btn.title = p == null ? (why ? why + ' (not available right now)' : '') : why + ': ' + both(p, format);
  }

  /* ---------- American odds next to percentages ---------- */

  const PCT_RE = /^\s*(\d{1,2}\.\d)\s*%\s*$/;
  let badgeStyle = null;

  function ensureBadgeStyle() {
    if (badgeStyle && badgeStyle.isConnected) return;
    badgeStyle = document.createElement('style');
    badgeStyle.textContent =
      '[' + BADGE_ATTR + ']::after{content:attr(' + BADGE_ATTR + ');margin-left:.35em;font-size:.8em;' +
      'font-weight:600;opacity:.7;white-space:nowrap;font-variant-numeric:tabular-nums}';
    (document.head || document.documentElement).appendChild(badgeStyle);
  }

  function badges() {
    if (!document.body) return;
    const on = settings.showAmerican;
    const marked = new Set(document.querySelectorAll('[' + BADGE_ATTR + ']'));
    if (on) {
      ensureBadgeStyle();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.nodeValue.length < 12 && n.nodeValue.indexOf('%') !== -1 ? 1 : 3),
      });
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const el = n.parentElement;
        if (!el || el.childElementCount || el.closest('[' + HOST_ATTR + '],input,textarea,[contenteditable]')) continue;
        const m = (el.textContent || '').match(PCT_RE);
        if (!m) continue;
        const p = parseFloat(m[1]) / 100;
        const a = p > 0 && p < 1 ? O.formatAmerican(O.probToAmerican(p)) : null;
        if (!a) continue;
        if (el.getAttribute(BADGE_ATTR) !== a) el.setAttribute(BADGE_ATTR, a);
        marked.delete(el);
      }
    }
    for (const el of marked) el.removeAttribute(BADGE_ATTR);
  }

  /* ---------- typing American odds into Novig's own price box ---------- */

  // When the slip shows percents, Novig reads "277" as 27.7%. With this on,
  // Makeline catches what you type into the price box first and reads it as
  // American odds (+277 -> 26.5%). Numbers under 100 are still percents.
  const TYPE_COMMIT_MS = 700;

  function parseTyped(buf) {
    const m = buf.match(/^([+-]?)(\d+(?:\.\d*)?)$/);
    if (!m) return null;
    const num = parseFloat(m[2]);
    if (!(num > 0)) return null;
    if (num >= 100) {
      if (m[2].indexOf('.') !== -1) return null;
      const american = m[1] === '-' ? -num : num;
      const p = O.nearestAllowedForAmerican(american, RULES);
      return p == null ? null : { p, text: O.formatAmerican(american) };
    }
    if (m[1] === '-') return null;
    return { p: O.snap(num / 100, RULES), text: m[2] + '%' };
  }

  function typedPreview(buf) {
    const r = parseTyped(buf);
    return r
      ? 'Typed ' + r.text + ' \u2192 ' + label(r.p, 'percent') + ' (' + label(r.p, 'american') + '). Enter to set now.'
      : 'Typed ' + buf + '\u2026';
  }

  function widgetForKeys() {
    const a = document.activeElement;
    if (a && a.closest) {
      if (a.closest(AMOUNT_SEL)) return null;
      const odds = a.closest(ODDS_SEL);
      if (odds) return widgets.get(outcomeIdOf(odds)) || null;
    }
    if (a && a !== document.body && a !== document.documentElement) return null;
    // Never hijack typing if the user last selected the Amount box.
    if (lastSlipInput && lastSlipInput.kind === 'amount') return null;
    if (lastSlipInput && lastSlipInput.kind === 'odds') {
      const w = widgets.get(lastSlipInput.id);
      if (w && w.mode === 'make' && w.el && w.el.isConnected) return w;
    }
    const make = Array.from(widgets.values()).filter((w) => w.mode === 'make' && w.el && w.el.isConnected);
    return make.length === 1 ? make[0] : null;
  }

  function commitTyped(w) {
    clearTimeout(w.typedTimer);
    const buf = w.typed;
    w.typed = '';
    const r = buf && parseTyped(buf);
    if (r) requestPrice(w, r.p);
    else if (buf) note(w, 'Couldn\u2019t read "' + buf + '". Type American odds like 130 or -150, or a percent like 43.5.');
    render(w);
  }

  window.addEventListener(
    'keydown',
    (e) => {
      // Only real keystrokes; our own replayed keys are synthetic.
      if (!e.isTrusted || !settings.enabled || !settings.typeAmerican) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const w = widgetForKeys();
      if (!w || w.mode !== 'make' || w.running || !isMakeMode(w.el)) return;
      if (makeFormatOf(readShown(w.el)) !== 'percent') return;
      const k = e.key;
      let handled = true;
      if (/^[0-9]$/.test(k) || (k === '.' && w.typed && w.typed.indexOf('.') === -1)) {
        if (w.typed.replace(/[^0-9]/g, '').length < 5) w.typed += k;
      } else if ((k === '+' || k === '-') && !w.typed) {
        w.typed = k;
      } else if (k === 'Backspace' && w.typed) {
        w.typed = w.typed.slice(0, -1);
      } else if (k === 'Enter' && w.typed) {
        e.preventDefault();
        e.stopImmediatePropagation();
        commitTyped(w);
        return;
      } else if (k === 'Escape' && w.typed) {
        w.typed = '';
      } else {
        handled = false;
      }
      if (!handled) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      clearTimeout(w.typedTimer);
      if (w.typed) w.typedTimer = setTimeout(() => commitTyped(w), TYPE_COMMIT_MS);
      render(w);
    },
    true
  );

  /* ---------- scanning ---------- */

  function scan() {
    const seen = new Set();
    if (settings.enabled || settings.showFees) {
      for (const el of document.querySelectorAll(ODDS_SEL)) {
        const id = outcomeIdOf(el);
        if (!id || !el.isConnected || seen.has(id)) continue;
        const mode = isMakeMode(el) ? 'make' : 'take';
        if (mode === 'take' ? !settings.showFees : !settings.enabled) continue;
        seen.add(id);
        let w = widgets.get(id);
        if (!w) {
          w = createWidget(id);
          widgets.set(id, w);
        }
        w.mode = mode;
        if (!w.running) placeWidget(w, el);
        render(w);
      }
    }
    const boxes = document.querySelectorAll(ODDS_SEL);
    noteSlip(boxes.length > 0, boxes.length ? (Array.from(boxes).some(isMakeMode) ? 'make' : 'take') : '');
    for (const [id, w] of widgets) {
      if (!seen.has(id) && !w.running) {
        w.host.remove();
        widgets.delete(id);
      }
    }
    badges();
  }

  function refreshAll() {
    for (const w of widgets.values()) if (w.el && w.el.isConnected) render(w);
  }

  let pending = false;
  let lastScan = 0;
  const mo = new MutationObserver(() => {
    if (pending) return;
    pending = true;
    // At most ~6 scans a second, however busy the page is.
    const wait = Math.max(0, 160 - (Date.now() - lastScan));
    setTimeout(() => {
      requestAnimationFrame(() => {
        pending = false;
        lastScan = Date.now();
        scan();
      });
    }, wait);
  });

  function start() {
    mo.observe(document.body || document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['tabindex', 'aria-disabled', 'data-testid'],
    });
    setInterval(scan, 1000);
    scan();
  }

  loadSettings();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
