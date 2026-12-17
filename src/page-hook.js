/*
 * Runs in the page's own JavaScript world at document_start.
 *
 * Reads, without changing, the order-book data the Novig app already
 * receives, and passes it to the content script:
 *   - REST responses (XMLHttpRequest and fetch) from api.novig.us
 *   - messages on the app's order-book WebSocket (wss://api.novig.us/nbx/v3/ws)
 * It sends nothing anywhere, never writes to the socket, and never reads
 * request headers, tokens or cookies.
 */
(function () {
  'use strict';
  if (window.__makelineHooked) return;
  window.__makelineHooked = true;

  const EVENT = 'makeline:data';
  const API_HOST = 'api.novig.us';

  // [kind, pattern on the URL path]
  const ROUTES = [
    ['v3:book', /^\/(?:nbx\/v3\/catalog|v3\/public\/catalog)\/markets\/([^/]+)\/book\/?$/],
    ['v3:market', /^\/(?:nbx\/v3\/catalog|v3\/public\/catalog)\/markets\/([^/]+)\/?$/],
    ['v1:outcomes', /^\/nbx\/v1\/order-slip\/outcomes\/?$/],
    ['graphql', /^\/v1\/graphql\/?$/],
    ['markets/book/batch', /^\/nbx\/v1\/markets\/book\/batch\/?$/],
    ['markets/top-of-book', /^\/nbx\/v1\/markets\/top-of-book\/?$/],
    ['orders', /^\/nbx\/v1\/orders(?:\/(?:batch|penny-jump))?\/?$/],
  ];
  const QUICK = /api\.novig\.us\/(nbx|v3|v1\/graphql)/;

  function emit(payload) {
    document.dispatchEvent(new CustomEvent(EVENT, { detail: JSON.stringify(payload) }));
  }

  function relay(url, method, status, text) {
    if (status < 200 || status >= 300 || !text) return;
    let m;
    try {
      m = new URL(url, location.href);
    } catch (e) {
      return;
    }
    if (m.hostname !== API_HOST) return;
    for (const [kind, re] of ROUTES) {
      const hit = m.pathname.match(re);
      if (!hit) continue;
      if (kind === 'orders') {
        // Only new orders, to learn their ids; never cancels or edits.
        if (method !== 'POST') return;
      } else if (kind === 'graphql') {
        if (method !== 'POST') return;
        // Only relay GraphQL responses that carry outcome/market mappings.
        if (text.indexOf('"outcome"') === -1 && text.indexOf('"outcomes"') === -1) return;
      } else if (method !== 'GET') {
        return;
      }
      emit({ kind, url: m.href, method, id: hit[1] || null, body: text });
      return;
    }
  }

  /* XMLHttpRequest: the app's axios client uses this in the browser. */
  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  const origSend = XHR.send;
  XHR.open = function (method, url) {
    try {
      this.__mlMethod = String(method || 'GET').toUpperCase();
      this.__mlUrl = String(url);
    } catch (e) {}
    return origOpen.apply(this, arguments);
  };
  XHR.send = function () {
    if (this.__mlUrl && QUICK.test(this.__mlUrl)) {
      this.addEventListener('load', function () {
        try {
          const rt = this.responseType;
          let text = null;
          if (rt === '' || rt === 'text') text = this.responseText;
          else if (rt === 'json' && this.response != null) text = JSON.stringify(this.response);
          relay(this.responseURL || this.__mlUrl, this.__mlMethod, this.status, text);
        } catch (e) {}
      });
    }
    return origSend.apply(this, arguments);
  };

  /* fetch, in case the app switches. */
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
        if (url && QUICK.test(url)) {
          const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
          p.then((res) => {
            res
              .clone()
              .text()
              .then((t) => relay(res.url || url, method, res.status, t))
              .catch(() => {});
          }).catch(() => {});
        }
      } catch (e) {}
      return p;
    };
  }

  /* The order-book WebSocket: listen to incoming messages only. */
  const OrigWS = window.WebSocket;
  if (typeof OrigWS === 'function') {
    const Wrapped = function WebSocket(url, protocols) {
      const ws = arguments.length > 1 ? new OrigWS(url, protocols) : new OrigWS(url);
      try {
        const u = new URL(String(url), location.href);
        if (u.hostname === API_HOST && /\/nbx\/v3\/ws\/?$/.test(u.pathname)) {
          ws.addEventListener('message', (e) => {
            // Relay frames that carry book data or market lifecycle clears.
            if (typeof e.data === 'string' && (e.data.indexOf('"book"') !== -1 || e.data.indexOf('"lifecycle"') !== -1)) {
              emit({ kind: 'v3:ws', url: u.origin + u.pathname, method: 'WS', body: e.data });
            }
          });
        }
      } catch (e) {}
      return ws;
    };
    Wrapped.prototype = OrigWS.prototype;
    for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
      try {
        Object.defineProperty(Wrapped, k, { value: OrigWS[k] });
      } catch (e) {}
    }
    window.WebSocket = Wrapped;
  }

  /*
   * Direct React-fiber price writer for Novig's order-odds-input-* box.
   * Novig's Make price box exposes { appendChar, deleteChar } on its forwardRef
   * handle (Ge.current). Calling those directly from the MAIN world updates
   * Novig's Jotai price atom cleanly even if document.activeElement or
   * React Navigation's useIsFocused() would ignore synthetic KeyboardEvents.
   * Never clicks the place-order button.
   */
  function findInputHandle(el) {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (!key) return null;
    let f = el[key];
    let onPressIn = null;
    for (let i = 0; f && i < 20; i++, f = f.return) {
      if (!onPressIn && f.memoizedProps && typeof f.memoizedProps.onPressIn === 'function') {
        onPressIn = f.memoizedProps.onPressIn;
      }
      const ref = f.ref;
      const cur = ref && typeof ref === 'object' ? ref.current : null;
      if (cur && typeof cur.appendChar === 'function' && typeof cur.deleteChar === 'function') {
        return { handle: cur, onPressIn };
      }
    }
    return null;
  }

  document.addEventListener('makeline:set-price', (ev) => {
    let req;
    try {
      req = JSON.parse(ev.detail);
    } catch (e) {
      return;
    }
    const { reqId, outcomeId, keys } = req || {};
    let ok = false;
    try {
      const esc = window.CSS && CSS.escape ? CSS.escape(outcomeId) : String(outcomeId).replace(/["\\]/g, '\\$&');
      const el = document.querySelector('[data-testid="order-odds-input-' + esc + '"]');
      if (el && el.getAttribute('tabindex') === '0' && el.getAttribute('aria-disabled') !== 'true') {
        const found = findInputHandle(el);
        if (found) {
          for (let i = 0; i < 8; i++) found.handle.deleteChar();
          for (const k of keys || []) found.handle.appendChar(k);
          ok = true;
        }
      }
    } catch (e) {
      ok = false;
    }
    document.dispatchEvent(new CustomEvent('makeline:set-price-done', { detail: JSON.stringify({ reqId, ok }) }));
  });
})();
