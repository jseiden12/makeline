#!/usr/bin/env node
// End-to-end tests for the Makeline extension against a mock Novig page.
//
//   npm run test:e2e                 # all cases
//   node test/e2e/run.mjs match      # only cases whose name contains "match"
//
// Env:
//   EXT_DIR=path        extension root (default: the folder holding package.json)
//   E2E_COIN_BOOK=same  serve the CASH ladders for COIN too (see fixtures.mjs)
//   E2E_TIMEOUT=ms      per-wait timeout (default 8000)
//
// Extensions only load in Playwright's *full* Chromium build. With plain
// `headless: true` Playwright launches chromium-headless-shell, which ignores
// --load-extension without an error, so we pass `channel: 'chromium'` (new
// headless mode in the full build).

import { chromium } from 'playwright';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bookBatch, bookFor, topOfBook } from './fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = resolve(process.env.EXT_DIR || resolve(HERE, '../..'));
const MOCK_HTML = readFileSync(resolve(HERE, 'mock-page.html'), 'utf8');
const TIMEOUT = Number(process.env.E2E_TIMEOUT || 8000);
const FILTER = process.argv.slice(2);
const OID = 'oA';
const HOST = `[data-makeline-for="${OID}"]`;

// ---------------------------------------------------------------------------
// Browser + routes
// ---------------------------------------------------------------------------

async function launch({ withExtension }) {
  const args = ['--headless=new'];
  if (withExtension) args.push(`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`);
  const ctx = await chromium.launchPersistentContext('', {
    headless: true,
    channel: 'chromium',
    args,
    viewport: { width: 1000, height: 700 },
  });
  await installRoutes(ctx);
  return ctx;
}

const corsFor = (req) => ({
  'access-control-allow-origin': req.headers()['origin'] || 'https://app.novig.us',
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': '*',
});

// v3 book snapshot ({ seq, orders: { outcomeId: [{ orderId, price, qty }] } })
// built from the CASH fixture, best price first, oldest first within a price.
function v3BookSnapshot() {
  const { ladders } = bookFor('CASH');
  const orders = {};
  for (const [oid, l] of Object.entries(ladders)) {
    orders[oid] = [...l.bids]
      .sort((a, b) => b.price - a.price || a.timestamp.localeCompare(b.timestamp))
      .map((o) => ({ orderId: o.id, price: String(o.price), qty: o.qty }));
  }
  return { seq: 17, orders };
}

async function installRoutes(ctx) {
  // The novig.com app: same mock page, v3 data paths.
  await ctx.route('https://novig.com/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/') return route.fulfill({ status: 404, body: 'not found' });
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: MOCK_HTML });
  });
  await ctx.routeWebSocket('wss://api.novig.us/nbx/v3/ws', (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (!msg.subscribe) return;
      ws.send(JSON.stringify({ nonce: msg.nonce, subscribed: { markets: { m1: 'book' } },
        snapshot: { m1: { eventId: 'e1', book: v3BookSnapshot(), lifecycle: { seq: 1, status: 'OPEN' } } } }));
      setTimeout(() => {
        ws.send(JSON.stringify({ delta: { m1: { eventId: 'e1', book: { seq: 18, deltas: [
          { kind: 'add', orderId: 'n1', outcomeId: 'oA', price: '0.395', qty: 6000 },
        ] } } } }));
      }, 1500);
    });
  });
  await ctx.route('https://app.novig.us/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/' && url.pathname !== '/index.html') {
      return route.fulfill({ status: 404, body: 'not found' });
    }
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: MOCK_HTML });
  });
  await ctx.route('https://api.novig.us/**', (route) => {
    const req = route.request();
    const CORS = corsFor(req);
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    const q = url.searchParams;
    const json = (body) =>
      route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/nbx/v3/catalog/markets/m1') {
      return json({ marketId: 'm1', eventId: 'e1', description: 'Gonzaga Winner', status: 'OPEN',
        outcomes: [{ outcomeId: 'oA', name: 'Gonzaga' }, { outcomeId: 'oB', name: 'Michigan St' }] });
    }
    if (url.pathname === '/nbx/v1/markets/book/batch') {
      return json(bookBatch((q.get('marketIds') || '').split(','), q.get('currency') || 'CASH'));
    }
    if (url.pathname === '/nbx/v1/markets/top-of-book') {
      return json(topOfBook(q.get('outcomeId'), q.get('currency') || 'CASH', Number(q.get('minQty') || 0)));
    }
    return route.fulfill({ status: 404, headers: CORS, body: '{}' });
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

class Fail extends Error {}
const fail = (msg) => { throw new Fail(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(fn, check, { timeout = TIMEOUT, interval = 100 } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    last = await fn();
    if (check(last)) return { ok: true, value: last };
    if (Date.now() > end) return { ok: false, value: last };
    await sleep(interval);
  }
}

async function openMock(ctx, query = '', origin = 'https://app.novig.us/') {
  const page = await ctx.newPage();
  page.__logs = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') page.__logs.push(`[${m.type()}] ${m.text()}`); });
  page.on('pageerror', (e) => page.__logs.push(`[pageerror] ${e.message}`));
  await page.goto(`${origin}${query}`);
  const r = await poll(() => page.evaluate(() => window.__mock && window.__mock.polls), (n) => n >= 2);
  if (!r.ok) fail('mock page never received two book responses');
  return page;
}

const mock = (page, expr, ...args) => page.evaluate(({ expr, args }) => window.__mock[expr](...args), { expr, args });
const getRaw = (page) => mock(page, 'getRaw', OID);
const getPrice = (page) => mock(page, 'getPrice', OID);
const trustedKeys = (page) => page.evaluate(() => window.__mock.keyLog.filter((k) => k.trusted).length);
const fieldText = (page, f) => page.locator(`${HOST} [data-field="${f}"]`).first().textContent({ timeout: TIMEOUT });

async function waitForHost(page) {
  const r = await poll(
    () => page.evaluate((sel) => {
      const h = document.querySelector(sel);
      return h ? (h.shadowRoot ? 'open' : 'no-open-shadow') : 'missing';
    }, HOST),
    (s) => s === 'open',
  );
  if (!r.ok) fail(`extension host ${HOST}: ${r.value} after ${TIMEOUT}ms`);
  // Wait for the extension to show book data (a digit in the "best" field).
  await poll(() => fieldText(page, 'best').catch(() => ''), (t) => /\d/.test(t || ''), { timeout: TIMEOUT });
}

async function click(page, act) {
  await page.locator(`${HOST} [data-act="${act}"]`).first().click({ timeout: TIMEOUT });
}

async function expectPrice(page, price, raw, label = '') {
  const r = await poll(
    async () => ({ price: await getPrice(page), raw: await getRaw(page) }),
    (v) => v.price != null && Math.abs(v.price - price) < 1e-9 && (raw == null || v.raw === raw),
    { timeout: 3000 },
  );
  if (!r.ok) {
    fail(`${label}expected price ${price.toFixed(3)}${raw != null ? ` (raw "${raw}")` : ''}, ` +
      `got ${r.value.price == null ? 'null' : r.value.price.toFixed(3)} (raw "${r.value.raw}")`);
  }
}

async function americanBox(page) {
  return page.locator(`${HOST} input[data-field="american"]`).first();
}

async function typeAmerican(page, text, { enter = true } = {}) {
  const box = await americanBox(page);
  await box.click({ timeout: TIMEOUT });
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(text, { delay: 20 });
  if (enter) await page.keyboard.press('Enter');
}

// Typing in the extension's American box must not reach Novig's document
// keydown listener. Playwright keys are trusted, the extension's own synthetic
// keys are not, so any trusted entry in the mock's key log is a leak.
async function leakCheck(page) {
  const rawBefore = await getRaw(page);
  const trustedBefore = await trustedKeys(page);
  await typeAmerican(page, '-1.5', { enter: false });
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await sleep(150);
  const rawAfter = await getRaw(page);
  const trustedAfter = await trustedKeys(page);
  const leaked = await page.evaluate((n) => window.__mock.keyLog.filter((k) => k.trusted).slice(n), trustedBefore);
  // Leave the box empty and blur it without pressing Enter.
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await page.locator('h2').first().click();
  const rawFinal = await getRaw(page);
  if (trustedAfter !== trustedBefore || rawAfter !== rawBefore || rawFinal !== rawBefore) {
    fail(`American box keys leaked into Novig: raw "${rawBefore}" -> "${rawAfter}" -> "${rawFinal}", ` +
      `leaked keys ${JSON.stringify(leaked.map((k) => k.key))}`);
  }
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

const mockCases = [
  ['mock: placeholder shows penny jump (probability)', async (ctx) => {
    const p = await openMock(ctx);
    const r = await poll(() => mock(p, 'getDisplay', OID), (t) => t === '38.6%');
    if (!r.ok) fail(`display "${r.value}"`);
  }],
  ['mock: placeholder shows penny jump (american)', async (ctx) => {
    const p = await openMock(ctx, '?fmt=american');
    const r = await poll(() => mock(p, 'getDisplay', OID), (t) => t === '+159');
    if (!r.ok) fail(`display "${r.value}"`);
  }],
  ['mock: probability typing (leading zero, max 3 digits, backspace)', async (ctx) => {
    const p = await openMock(ctx);
    await p.locator(`[data-testid="order-odds-input-${OID}"]`).click();
    await p.keyboard.type('03905');
    if ((await getRaw(p)) !== '390') fail(`raw "${await getRaw(p)}"`);
    if ((await getPrice(p)) !== 0.39) fail(`price ${await getPrice(p)}`);
    if ((await mock(p, 'getDisplay', OID)) !== '39.0%') fail(`display "${await mock(p, 'getDisplay', OID)}"`);
    await p.keyboard.press('Backspace');
    if ((await getRaw(p)) !== '39') fail(`after backspace raw "${await getRaw(p)}"`);
  }],
  ['mock: american typing (auto +, sign keys, rounding)', async (ctx) => {
    const p = await openMock(ctx, '?fmt=american');
    await p.locator(`[data-testid="order-odds-input-${OID}"]`).focus();
    await p.keyboard.type('163');
    if ((await getRaw(p)) !== '+163' || (await getPrice(p)) !== 0.38) fail(`raw "${await getRaw(p)}" price ${await getPrice(p)}`);
    await p.keyboard.type('-');
    if ((await getRaw(p)) !== '-163' || (await getPrice(p)) !== 0.62) fail(`raw "${await getRaw(p)}" price ${await getPrice(p)}`);
    await p.keyboard.type('+');
    await p.keyboard.type('99999');
    if ((await getRaw(p)) !== '+16399') fail(`max 5 digits: raw "${await getRaw(p)}"`);
    await mock(p, 'setRaw', OID, '+130');
    if ((await getPrice(p)) !== 0.435) fail(`+130 price ${await getPrice(p)}`);
    await mock(p, 'setRaw', OID, '+99');
    if ((await getPrice(p)) !== null) fail('+99 should be invalid');
  }],
  ['mock: untrusted synthetic keydown on document is accepted', async (ctx) => {
    const p = await openMock(ctx);
    await p.locator(`[data-testid="order-odds-input-${OID}"]`).focus();
    await p.evaluate(() => { for (const key of '381') document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
    if ((await getPrice(p)) !== 0.381) fail(`price ${await getPrice(p)}`);
  }],
  ['mock: take mode shows take price and ignores keys', async (ctx) => {
    const p = await openMock(ctx);
    await p.getByRole('button', { name: 'Take', exact: true }).click();
    const odds = p.locator(`[data-testid="order-odds-input-${OID}"]`);
    if ((await odds.getAttribute('tabindex')) !== '-1') fail('tabindex should be -1');
    const r = await poll(() => odds.textContent(), (t) => t === '40.0%');
    if (!r.ok) fail(`take display "${r.value}"`);
    await odds.focus();
    await p.keyboard.type('5');
    if ((await getRaw(p)) !== '') fail('keys applied in take mode');
  }],
  ['mock: API routes (top-of-book, COIN differs, fetch transport)', async (ctx) => {
    const p = await openMock(ctx, '?transport=fetch');
    const r = await p.evaluate(async () => {
      const j = (u) => fetch(u).then((x) => x.json());
      const api = 'https://api.novig.us/nbx/v1/markets';
      return {
        top: await j(`${api}/top-of-book?outcomeId=oA&currency=CASH&minQty=5000`),
        cash: await j(`${api}/book/batch?marketIds=m1&currency=CASH`),
        coin: await j(`${api}/book/batch?marketIds=m1&currency=COIN`),
      };
    });
    if (r.top.id !== 'a1' || r.top.price !== 0.38) fail(`top-of-book ${JSON.stringify(r.top)}`);
    if (r.cash[0].ladders.oA.bids.length !== 5) fail('CASH book wrong');
    if (process.env.E2E_COIN_BOOK !== 'same' && r.coin[0].ladders.oA.bids[0].price === 0.38) fail('COIN book should differ');
  }],
];

const extCases = [
  ['ext: host with open shadow root and all controls in Make mode', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    const missing = await p.evaluate((sel) => {
      const sr = document.querySelector(sel).shadowRoot;
      const want = ['[data-act="down"]', '[data-act="up"]', '[data-act="match"]', '[data-act="beat"]',
        '[data-act="middle"]', 'input[data-field="american"]', '[data-field="queue"]', '[data-field="best"]'];
      return want.filter((s) => !sr.querySelector(s));
    }, HOST);
    if (missing.length) fail(`missing in shadow root: ${missing.join(', ')}`);
    if (!(await p.locator(HOST).isVisible())) fail('host is not visible');
    await leakCheck(p);
  }],
  ['ext: match -> 0.385 (best resting bid)', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    await click(p, 'match');
    await expectPrice(p, 0.385, '385');
    await leakCheck(p);
  }],
  ['ext: beat -> 0.390', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    await click(p, 'beat');
    await expectPrice(p, 0.39, '390');
    await leakCheck(p);
  }],
  ['ext: middle -> 0.390', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    await click(p, 'middle');
    await expectPrice(p, 0.39, '390');
    await leakCheck(p);
  }],
  ['ext: up/down from 0.390 -> 0.395 -> 0.390 -> 0.385', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    await click(p, 'middle');
    await expectPrice(p, 0.39, '390', 'middle: ');
    await click(p, 'up');
    await expectPrice(p, 0.395, '395', 'up: ');
    await click(p, 'down');
    await expectPrice(p, 0.39, '390', 'down: ');
    await click(p, 'down');
    await expectPrice(p, 0.385, '385', 'down again: ');
    await leakCheck(p);
  }],
  ['ext: American box +130 -> 0.435, -150 -> 0.600', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    await typeAmerican(p, '+130');
    await expectPrice(p, 0.435, '435', '+130: ');
    await typeAmerican(p, '-150');
    await expectPrice(p, 0.6, '600', '-150: ');
    await leakCheck(p);
  }],
  ['ext: queue at 0.380 shows #4 and $64.75 ahead', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    await typeAmerican(p, '38.0%');
    await expectPrice(p, 0.38, '380');
    const r = await poll(() => fieldText(p, 'queue'), (t) => /#\s*4\b/.test(t || '') && /64\.75|\$65\b/.test(t || ''), { timeout: 3000 });
    if (!r.ok) fail(`queue text "${r.value}"`);
    await leakCheck(p);
  }],
  ['ext: best field shows book data', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    const t = await fieldText(p, 'best');
    if (!/\d/.test(t || '')) fail(`best text "${t}"`);
    // Informational: should mention 38.0 / 38.5 / 40.0 (or American equivalents).
    if (!/38(\.0)?%|38\.5|40(\.0)?%|\+163|\+150|\+160/.test(t)) console.log(`        note: best text is "${t}"`);
    await leakCheck(p);
  }],
  ['ext: Take mode shows only the fee line, Make brings controls back', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    await p.getByRole('button', { name: 'Take', exact: true }).click();
    const takeState = () => p.evaluate((sel) => {
      const h = document.querySelector(sel);
      if (!h) return null;
      const r = h.shadowRoot;
      const vis = (x) => !!x && x.getClientRects().length > 0 && getComputedStyle(x).display !== 'none';
      return { match: vis(r.querySelector('[data-act="match"]')), fee: vis(r.querySelector('[data-field="fee"]')) ? r.querySelector('[data-field="fee"]').textContent : '' };
    }, HOST);
    // Take price 40.0%: pregame fee 0.03*0.4*0.6 -> 40.72% (+146); live 41.44% (+141).
    let r = await poll(takeState, (v) => v && !v.match && /After fees/.test(v.fee) && /\+146/.test(v.fee) && /\+141/.test(v.fee), { timeout: 3000 });
    if (!r.ok) fail('Take mode state wrong: ' + JSON.stringify(r.value));
    await p.getByRole('button', { name: 'Make', exact: true }).click();
    r = await poll(takeState, (v) => v && v.match && /No fee/.test(v.fee), { timeout: 3000 });
    if (!r.ok) fail('Make controls not back: ' + JSON.stringify(r.value));
    await click(p, 'match');
    await expectPrice(p, 0.385, '385', 'match after re-show: ');
    await leakCheck(p);
  }],
  ['ext: American odds badge next to percent prices', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    const r = await poll(() => p.evaluate(() => [...document.querySelectorAll('[data-ml-am]')].map((e) => e.textContent.trim() + ' ' + e.getAttribute('data-ml-am'))), (v) => v.some((x) => /^38\.6% \+159$/.test(x)), { timeout: 3000 });
    if (!r.ok) fail('no badge: ' + JSON.stringify(r.value));
  }],
  ['ext: American format match -> raw "+160" (= 0.385)', async (ctx) => {
    const p = await openMock(ctx, '?fmt=american');
    await waitForHost(p);
    await click(p, 'match');
    await expectPrice(p, 0.385, '+160');
    await leakCheck(p);
  }],
  ['ext: American format box +130 -> 0.435', async (ctx) => {
    const p = await openMock(ctx, '?fmt=american');
    await waitForHost(p);
    await typeAmerican(p, '+130');
    await expectPrice(p, 0.435, null);
    await leakCheck(p);
  }],
  ['ext: fetch transport, match -> 0.385', async (ctx) => {
    const p = await openMock(ctx, '?transport=fetch');
    await waitForHost(p);
    await click(p, 'match');
    await expectPrice(p, 0.385, '385');
    await leakCheck(p);
  }],
  ['ext: typing 277 in the Novig price box sets +277 (26.5%), -150 + Enter sets 60%, 45 sets 45%', async (ctx) => {
    const p = await openMock(ctx);
    await waitForHost(p);
    const box = p.locator('[data-testid="order-odds-input-oA"]');
    await box.click();
    await p.keyboard.type('277');
    await expectPrice(p, 0.265, '265', '277: ');
    await box.click();
    await p.keyboard.type('-150');
    await p.keyboard.press('Enter');
    await expectPrice(p, 0.6, '600', '-150: ');
    await box.click();
    await p.keyboard.type('45');
    await expectPrice(p, 0.45, '450', '45: ');
    await leakCheck(p);
  }],
  ['ext: novig.com + v3 WebSocket book: snapshot, then a live delta moves best', async (ctx) => {
    const p = await openMock(ctx, '?api=v3', 'https://novig.com/');
    await waitForHost(p);
    // Snapshot gives the take price (oB best 0.600 -> 40.0%); the delta sent
    // ~1.5s after subscribe adds an oA bid at 0.395, which becomes best.
    // (openMock already waited for both messages.)
    const r = await poll(() => fieldText(p, 'best'), (t) => /Best bid \+153/.test(t || '') && /Take \+150/.test(t || ''), { timeout: 5000 });
    if (!r.ok) fail(`best after snapshot + delta "${r.value}"`);
    await click(p, 'match');
    await expectPrice(p, 0.395, '395');
    const q = await poll(() => fieldText(p, 'queue'), (t) => /#\s*2\b/.test(t || ''), { timeout: 3000 });
    if (!q.ok) fail(`queue text "${q.value}"`);
    await leakCheck(p);
  }],
  ['ext: novig.com: type 44.1 -> Set 44.0%, 130 -> 43.5%, up/down (0.5% grid), and React fiber writer', async (ctx) => {
    const p = await openMock(ctx, '?api=v3', 'https://novig.com/');
    await waitForHost(p);
    // Attach a mock React fiber with ref.current.{appendChar, deleteChar} just like real novig.com,
    // and verify Makeline writes directly through the fiber handle without needing synthetic keys.
    await p.evaluate((oid) => {
      const el = document.querySelector(`[data-testid="order-odds-input-${oid}"]`);
      const handle = {
        deleteChar() {
          const raw = window.__mock.getRaw(oid) || '';
          window.__mock.setRaw(oid, raw.slice(0, -1));
        },
        appendChar(ch) {
          const raw = window.__mock.getRaw(oid) || '';
          if (raw.length < 3 && /^[0-9]$/.test(ch)) window.__mock.setRaw(oid, raw === '0' ? ch : raw + ch);
        },
      };
      el.__reactFiber$mock = { return: { return: { ref: { current: handle } } } };
    }, OID);
    const box = await americanBox(p);
    await box.click();
    await p.keyboard.type('44.1', { delay: 15 });
    const setBtn = p.locator(`${HOST} [data-act="apply"]`).first();
    const label = await setBtn.textContent();
    if (!/44\.0%/.test(label || '')) fail(`Set button preview "${label}"`);
    await setBtn.click();
    await expectPrice(p, 0.44, '440', 'Set 44.1 -> 44.0: ');
    // Step up/down moves by 0.5% in 5%-95% range: 44.0% -> 44.5% -> 44.0%.
    await click(p, 'up');
    await expectPrice(p, 0.445, '445', 'up: ');
    await click(p, 'down');
    await expectPrice(p, 0.44, '440', 'down: ');
    // Type 130 -> Set 43.5% -> 435.
    await box.click();
    await p.keyboard.type('130', { delay: 15 });
    await setBtn.click();
    await expectPrice(p, 0.435, '435', 'Set 130: ');
    // Match best -> 39.5% and queue shows #2 in line and money ahead.
    await click(p, 'match');
    await expectPrice(p, 0.395, '395', 'match: ');
    const q = await poll(() => fieldText(p, 'queue'), (t) => /#2 in line.*\$/.test(t || ''), { timeout: 3000 });
    if (!q.ok) fail(`queue text "${q.value}"`);
  }],
];

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const selected = (name) => !FILTER.length || FILTER.some((f) => name.includes(f));
let passed = 0, failed = 0, skipped = 0;

async function runGroup(cases, ctx) {
  for (const [name, fn] of cases) {
    if (!selected(name)) continue;
    const t0 = Date.now();
    const pagesBefore = new Set(ctx.pages());
    try {
      await fn(ctx);
      passed++;
      console.log(`PASS  ${name} (${Date.now() - t0}ms)`);
    } catch (err) {
      failed++;
      console.log(`FAIL  ${name} (${Date.now() - t0}ms)`);
      console.log(`        ${err instanceof Fail ? err.message : err.stack || err}`);
      for (const pg of ctx.pages()) {
        if (pagesBefore.has(pg) || !pg.__logs) continue;
        const keys = await pg.evaluate(() => window.__mock && window.__mock.keyLog.slice(-12)).catch(() => null);
        if (keys && keys.length) console.log(`        mock key log: ${keys.map((k) => `${k.key}${k.trusted ? '' : '*'}`).join(' ')}  (* = synthetic)`);
        for (const l of pg.__logs.slice(-10)) console.log(`        ${l}`);
      }
    } finally {
      for (const pg of ctx.pages()) if (!pagesBefore.has(pg)) await pg.close().catch(() => {});
    }
  }
}

async function main() {
  console.log(`extension: ${EXT}`);
  const mockCtx = await launch({ withExtension: false });
  try { await runGroup(mockCases, mockCtx); } finally { await mockCtx.close(); }

  const wanted = extCases.filter(([n]) => selected(n));
  if (wanted.length) {
    if (!existsSync(resolve(EXT, 'manifest.json'))) {
      for (const [name] of wanted) { skipped++; console.log(`SKIP  ${name} (no manifest.json in ${EXT})`); }
    } else {
      const ctx = await launch({ withExtension: true });
      try {
        // Confirm Chromium actually loaded the extension before blaming it.
        let sw = ctx.serviceWorkers();
        if (!sw.length) await ctx.waitForEvent('serviceworker', { timeout: 2000 }).catch(() => {});
        sw = ctx.serviceWorkers();
        console.log(`extension service workers: ${sw.length ? sw.map((w) => w.url()).join(', ') : 'none (fine if the manifest has no background)'}`);
        await runGroup(extCases, ctx);
      } finally {
        await ctx.close();
      }
    }
  }

  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed || skipped ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
