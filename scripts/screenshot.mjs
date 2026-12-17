// Renders the panel on the mock slip and saves docs/screenshot.png.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { bookBatch, topOfBook } from '../test/e2e/fixtures.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(path.join(root, 'test/e2e/mock-page.html'), 'utf8');
const ctx = await chromium.launchPersistentContext('', {
  headless: true, channel: 'chromium', colorScheme: 'dark', deviceScaleFactor: 2,
  args: ['--headless=new', `--disable-extensions-except=${root}`, `--load-extension=${root}`],
  viewport: { width: 520, height: 420 },
});
const CORS = { 'access-control-allow-origin': 'https://app.novig.us', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': '*' };
await ctx.route('https://app.novig.us/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: html }));
await ctx.route('https://api.novig.us/**', (r) => {
  if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: CORS });
  const u = new URL(r.request().url()); const q = u.searchParams;
  const body = u.pathname.endsWith('/book/batch')
    ? bookBatch((q.get('marketIds') || '').split(','), q.get('currency') || 'CASH')
    : topOfBook(q.get('outcomeId'), q.get('currency') || 'CASH', Number(q.get('minQty') || 0));
  return r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify(body) });
});
const page = await ctx.newPage();
await page.goto('https://app.novig.us/');
await page.waitForSelector('[data-makeline-for]');
await page.waitForTimeout(2500);
await page.evaluate(() => document.querySelector('[data-makeline-for]').shadowRoot.querySelector('[data-act="middle"]').click());
await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(root, 'docs/screenshot.png') });
await page.getByRole('button', { name: 'Take', exact: true }).click();
await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(root, 'docs/screenshot-take.png') });
await ctx.close();
