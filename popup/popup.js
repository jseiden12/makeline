'use strict';

const DEFAULTS = { enabled: true, showAmerican: true, showFees: true, typeAmerican: true, currency: 'auto', minQty: 0 };
const $ = (id) => document.getElementById(id);

chrome.storage.sync.get(DEFAULTS, (s) => {
  $('enabled').checked = !!s.enabled;
  $('showAmerican').checked = !!s.showAmerican;
  $('showFees').checked = !!s.showFees;
  $('typeAmerican').checked = !!s.typeAmerican;
  $('currency').value = s.currency;
  $('minDollars').value = Math.round(s.minQty / 100);
});

$('enabled').addEventListener('change', (e) => chrome.storage.sync.set({ enabled: e.target.checked }));
$('showAmerican').addEventListener('change', (e) => chrome.storage.sync.set({ showAmerican: e.target.checked }));
$('typeAmerican').addEventListener('change', (e) => chrome.storage.sync.set({ typeAmerican: e.target.checked }));
$('showFees').addEventListener('change', (e) => chrome.storage.sync.set({ showFees: e.target.checked }));
$('currency').addEventListener('change', (e) => chrome.storage.sync.set({ currency: e.target.value }));
$('minDollars').addEventListener('change', (e) => {
  const dollars = Math.max(0, Math.round(Number(e.target.value) || 0));
  e.target.value = dollars;
  // Novig sizes are in cents of payout.
  chrome.storage.sync.set({ minQty: dollars * 100 });
});

const ago = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? s + 's ago' : Math.round(s / 60) + ' min ago';
};

chrome.storage.local.get({ lastBookAt: 0, pageSeenAt: 0, host: '', slipFound: false, slipMode: '' }, (st) => {
  const lines = [];
  if (!st.pageSeenAt) {
    lines.push('Not running on a Novig page yet. Open or reload novig.com (or novig.us) after installing.');
  } else {
    lines.push('Running on ' + st.host + ' (' + ago(st.pageSeenAt) + ').');
    if (!st.slipFound) lines.push('No order slip open. Pick a price to open one.');
    else if (st.slipMode === 'take') lines.push('Slip found in Take mode. Switch to Make for the price controls.');
    else lines.push('Slip found in Make mode.');
  }
  lines.push(st.lastBookAt ? 'Order book seen ' + ago(st.lastBookAt) + '.' : 'No order book seen yet.');
  $('status').textContent = lines.join(' ');
});
