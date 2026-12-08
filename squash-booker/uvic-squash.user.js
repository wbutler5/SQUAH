// ==UserScript==
// @name         UVic Squash Quick Book
// @description  Day grid of CARSA squash courts with tap-to-book, on the real UVic booking page.
// @version      0.1.0
// @match        https://activeliving.uvic.ca/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * HOW THIS WORKS (read this first)
 * --------------------------------
 * This script runs INSIDE your own Safari tab on activeliving.uvic.ca.
 * It never sees your password and never touches the login or Duo pages.
 *
 *  1. On the squash booking page it reads the site's own court tabs and slot
 *     rows, and draws them as one grid (courts = columns, times = rows).
 *  2. When you tap a cell and then Confirm, it clicks the site's own
 *     "Book Now" button for that court and time. That is the only automated
 *     click it ever makes.
 *  3. If your session has expired, UVic sends you to its normal login page.
 *     The script saves what you picked in localStorage first. After you log
 *     in (Face ID autofill + Duo, both by you), UVic returns you to the
 *     booking page and the script finishes the booking you already confirmed.
 *
 * Everything the script depends on in UVic's HTML is in SELECTORS below, so
 * if UVic changes their page you only fix one place.
 */

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------

  // The "Squash Courts Fall & Winter Reservations" product on UVic's booking site.
  // Found in the id of its link on https://activeliving.uvic.ca/booking
  const SQUASH_PRODUCT_ID = 'de70c833-75e0-4986-9441-135cba7d14f5';
  const SQUASH_URL = `https://activeliving.uvic.ca/booking/${SQUASH_PRODUCT_ID}`;

  // A pending booking older than this is ignored, so a forgotten tap never
  // books a court hours later.
  const PENDING_MAX_AGE_MS = 10 * 60 * 1000;
  const PENDING_KEY = 'uvicSquash.pendingBooking';

  // While the page is open, re-read the courts this often.
  const AUTO_REFRESH_MS = 60 * 1000;

  // These match Innosoft Fusion, the booking software UVic uses.
  // They were confirmed on another Fusion site (U of T); check them against
  // UVic the first time you run this (see README, "If the grid is empty").
  const SELECTORS = {
    dateButton: 'button.single-date-select-button',
    courtTab: '[role="tab"]',
    slotRow: '.booking-slot-item',
    slotTime: 'strong',
    bookButton: 'button',
    upcomingBookings: '#divMyBookings-large',
  };

  // ---------------------------------------------------------------------------
  // Pure helpers (no DOM). These are unit tested in test/helpers.test.js.
  // ---------------------------------------------------------------------------

  /** "7:15 - 8:00 PM" -> "19:15". Returns null if the label isn't a time range. */
  function parseStartTime(label) {
    const m = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?\s*(?:-|–|—|to)\s*(\d{1,2})(?::\d{2})?\s*(AM|PM)$/i.exec(
      String(label).trim()
    );
    if (!m) return null;
    const hour = Number(m[1]);
    let period = (m[3] || m[5]).toUpperCase();
    // "11:30 - 12:15 PM": only the end has PM, and the start is before noon.
    if (!m[3] && hour % 12 > Number(m[4]) % 12) period = period === 'AM' ? 'PM' : 'AM';
    const h24 = (hour % 12) + (period === 'PM' ? 12 : 0);
    return `${String(h24).padStart(2, '0')}:${m[2] || '00'}`;
  }

  /** "19:15" -> "7:15 PM", for display. */
  function formatTime(hhmm) {
    const [h, min] = hhmm.split(':').map(Number);
    const period = h >= 12 ? 'PM' : 'AM';
    return `${h % 12 || 12}:${String(min).padStart(2, '0')} ${period}`;
  }

  /**
   * Reads the spot count out of a slot row's text.
   * "2 spots available" -> 2, "1 spot available" -> 1, "Booked"/"Full" -> 0.
   * Spots: 2 = empty court, 1 = someone's partner holds it, 0 = unavailable.
   */
  function parseSpots(text) {
    const m = /(\d+)\s*spots?\b/i.exec(text);
    if (m) return Number(m[1]);
    if (/no spots|full|booked|unavailable/i.test(text)) return 0;
    return null; // unknown: shown as "?" in the grid
  }

  /**
   * Turns a flat list of slots into the grid the UI draws.
   * slots: [{ court, time, spots, canBook }]
   * returns { courts: [...], times: [...], cell(court, time) }
   */
  function buildGrid(slots) {
    const courts = [...new Set(slots.map((s) => s.court))];
    const times = [...new Set(slots.map((s) => s.time))].sort();
    const byKey = new Map(slots.map((s) => [`${s.court}|${s.time}`, s]));
    return { courts, times, cell: (court, time) => byKey.get(`${court}|${time}`) || null };
  }

  /** A pending booking is only resumed if it's recent and well formed. */
  function isPendingUsable(pending, now) {
    return Boolean(
      pending &&
        pending.date &&
        pending.court &&
        pending.time &&
        typeof pending.createdAt === 'number' &&
        now - pending.createdAt < PENDING_MAX_AGE_MS
    );
  }

  // Let Node's test runner import the helpers. In Safari, `module` is undefined
  // and this is skipped.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { parseStartTime, formatTime, parseSpots, buildGrid, isPendingUsable, PENDING_MAX_AGE_MS };
    return;
  }

  // ---------------------------------------------------------------------------
  // Small DOM utilities
  // ---------------------------------------------------------------------------

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const isVisible = (el) => Boolean(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Polls until check() returns something truthy, or throws after timeoutMs. */
  async function waitFor(check, timeoutMs = 15000, what = 'the page') {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const result = check();
      if (result) return result;
      await sleep(100);
    }
    throw new Error(`Timed out waiting for ${what}.`);
  }

  // ---------------------------------------------------------------------------
  // Reading UVic's page
  // ---------------------------------------------------------------------------

  const isSquashPage = () => location.pathname.toLowerCase().startsWith(`/booking/${SQUASH_PRODUCT_ID}`);
  const isSignInPage = () => /\/account\/signin/i.test(location.pathname);

  /** Visible date buttons, as { iso: '2026-12-08', label, el }. */
  function readDates() {
    return $$(SELECTORS.dateButton)
      .filter(isVisible)
      .map((el) => {
        const y = el.dataset.year;
        const m = String(el.dataset.month).padStart(2, '0');
        const d = String(el.dataset.day).padStart(2, '0');
        return { iso: `${y}-${m}-${d}`, label: el.textContent.trim().replace(/\s+/g, ' '), el };
      })
      .filter((d, i, all) => all.findIndex((x) => x.iso === d.iso) === i);
  }

  const readCourtTabs = () =>
    $$(SELECTORS.courtTab)
      .filter(isVisible)
      .map((el) => ({ name: el.textContent.trim(), el }))
      .filter((t) => /court/i.test(t.name));

  const visibleRows = () => $$(SELECTORS.slotRow).filter(isVisible);

  /** Finds the site's own Book button inside a slot row, if it's bookable. */
  function bookButtonIn(row) {
    return $$(SELECTORS.bookButton, row).find(
      (b) => /^\s*book(\s+now)?\s*$/i.test(b.textContent) && !b.disabled && !b.classList.contains('disabled')
    );
  }

  /** Clicks a control and waits until the old slot rows are replaced by new ones. */
  async function clickAndWaitForNewRows(el, what) {
    const oldRow = visibleRows()[0];
    el.click();
    if (oldRow) await waitFor(() => !oldRow.isConnected || !isVisible(oldRow), 15000, what);
    await waitFor(() => visibleRows().length > 0, 15000, what);
  }

  async function selectDate(iso) {
    const date = readDates().find((d) => d.iso === iso);
    if (!date) throw new Error(`${iso} isn't open for booking yet (max 72 hours ahead).`);
    if (date.el.getAttribute('aria-current') !== 'date') await clickAndWaitForNewRows(date.el, `slots for ${iso}`);
  }

  async function selectCourt(name) {
    const tab = readCourtTabs().find((t) => t.name === name);
    if (!tab) throw new Error(`Couldn't find the tab for ${name}.`);
    if (tab.el.getAttribute('aria-selected') !== 'true') await clickAndWaitForNewRows(tab.el, `slots for ${name}`);
  }

  /** Reads every court for one date by clicking through the court tabs. */
  async function readDay(iso) {
    await selectDate(iso);
    const slots = [];
    for (const { name } of readCourtTabs()) {
      await selectCourt(name);
      for (const row of visibleRows()) {
        const time = parseStartTime($(SELECTORS.slotTime, row)?.textContent || '');
        if (!time) continue;
        slots.push({ court: name, time, spots: parseSpots(row.textContent), canBook: Boolean(bookButtonIn(row)) });
      }
    }
    return slots;
  }

  /** Reads your upcoming bookings from the /booking page, without leaving this page. */
  async function readUpcomingBookings() {
    const res = await fetch('/booking', { credentials: 'same-origin' });
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const box = $(SELECTORS.upcomingBookings, doc);
    if (!box) return [];
    return Array.from(box.children)
      .map((el) => el.textContent.trim().replace(/\s+/g, ' '))
      .filter((t) => t && !/no upcoming bookings/i.test(t));
  }

  // ---------------------------------------------------------------------------
  // Booking: the only automated action
  // ---------------------------------------------------------------------------

  /**
   * Waits for UVic's answer to the Book click. Fusion posts to /booking/reserve
   * and replies with JSON like { Success: true } or { Success: false, ErrorCode: 100 }
   * (100 = UVic wants a CAPTCHA). We listen to XMLHttpRequest, which jQuery uses.
   */
  function listenForReserveResponse(timeoutMs = 20000) {
    return new Promise((resolve) => {
      const originalOpen = XMLHttpRequest.prototype.open;
      const timer = setTimeout(() => done({ outcome: 'unknown' }), timeoutMs);
      function done(result) {
        clearTimeout(timer);
        XMLHttpRequest.prototype.open = originalOpen;
        resolve(result);
      }
      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        if (/\/booking\/reserve/i.test(url)) {
          this.addEventListener('load', () => {
            // Session expired: the server answers with a redirect to sign-in or a 401.
            if (this.status === 401 || /\/account\/signin/i.test(this.responseURL)) {
              done({ outcome: 'signin' });
              return;
            }
            try {
              const json = JSON.parse(this.responseText);
              if (json.Success) done({ outcome: 'booked' });
              else if (json.ErrorCode === 100) done({ outcome: 'captcha' });
              else done({ outcome: 'rejected', message: json.Message || json.ErrorMessage });
            } catch {
              done({ outcome: 'unknown' });
            }
          });
        }
        return originalOpen.call(this, method, url, ...rest);
      };
    });
  }

  async function book({ date, court, time }) {
    await selectDate(date);
    await selectCourt(court);
    const row = visibleRows().find((r) => parseStartTime($(SELECTORS.slotTime, r)?.textContent || '') === time);
    const button = row && bookButtonIn(row);
    if (!button) throw new Error(`${court} at ${formatTime(time)} is no longer available.`);
    const answer = listenForReserveResponse();
    button.click();
    return answer;
  }

  // ---------------------------------------------------------------------------
  // Pending booking (survives the trip through UVic login + Duo)
  // ---------------------------------------------------------------------------

  const savePending = (p) => localStorage.setItem(PENDING_KEY, JSON.stringify({ ...p, createdAt: Date.now() }));
  const clearPending = () => localStorage.removeItem(PENDING_KEY);
  function loadPending() {
    try {
      return JSON.parse(localStorage.getItem(PENDING_KEY));
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  const CSS = `
    #uvsq { position: fixed; inset: 0; z-index: 99999; background: #f6f7f9; color: #111;
      font: 15px/1.35 -apple-system, system-ui, sans-serif; overflow: auto; padding: 12px 10px 120px; }
    #uvsq h1 { font-size: 20px; margin: 4px 0 10px; display: flex; justify-content: space-between; align-items: center; }
    #uvsq button { font: inherit; border: 0; border-radius: 10px; padding: 8px 12px; background: #e3e6eb; color: #111; }
    #uvsq .dates { display: flex; gap: 6px; overflow-x: auto; margin-bottom: 10px; }
    #uvsq .dates button.on { background: #005493; color: #fff; }
    #uvsq table { border-collapse: separate; border-spacing: 4px; width: 100%; }
    #uvsq th { font-size: 12px; font-weight: 600; color: #555; }
    #uvsq td { text-align: center; border-radius: 8px; padding: 10px 0; font-weight: 600; }
    #uvsq td.s2 { background: #c9f0d3; } #uvsq td.s1 { background: #fff0b3; }
    #uvsq td.s0 { background: #eee; color: #aaa; } #uvsq td.picked { outline: 3px solid #005493; }
    #uvsq .bar { position: fixed; left: 0; right: 0; bottom: 0; background: #fff; padding: 12px 14px 28px;
      box-shadow: 0 -2px 12px rgba(0,0,0,.12); display: flex; gap: 10px; align-items: center; }
    #uvsq .bar .confirm { background: #005493; color: #fff; flex: 0 0 auto; padding: 12px 20px; }
    #uvsq .msg { padding: 10px 12px; border-radius: 10px; margin: 8px 0; }
    #uvsq .ok { background: #c9f0d3; } #uvsq .err { background: #ffd6d6; } #uvsq .info { background: #dde9f7; }
    #uvsq .panel { background: #fff; border-radius: 12px; padding: 10px 12px; margin-top: 14px; }
    #uvsq .panel h2 { font-size: 15px; margin: 0 0 6px; }
    #uvsq .legend { font-size: 12px; color: #555; margin: 6px 4px; }
  `;

  const state = { date: null, slots: [], picked: null, message: null, loading: false, upcoming: [] };
  let root;

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    node.append(...children.flat().filter((c) => c != null));
    return node;
  }

  function render() {
    const grid = buildGrid(state.slots);
    root.replaceChildren(
      el('h1', {}, 'Squash courts', el('button', { onclick: refresh }, state.loading ? 'Loading…' : 'Refresh')),
      state.updatedAt && el('div', { class: 'legend' }, `Updated ${state.updatedAt.toLocaleTimeString()} · refreshes every minute`),
      el(
        'div',
        { class: 'dates' },
        readDates().map((d) =>
          el('button', { class: d.iso === state.date ? 'on' : '', onclick: () => changeDate(d.iso) }, d.label)
        )
      ),
      state.message && el('div', { class: `msg ${state.message.kind}` }, state.message.text),
      el(
        'table',
        {},
        el('tr', {}, el('th'), grid.courts.map((c) => el('th', {}, c.replace(/squash\s*/i, '')))),
        grid.times.map((t) =>
          el(
            'tr',
            {},
            el('th', {}, formatTime(t)),
            grid.courts.map((c) => {
              const s = grid.cell(c, t);
              const spots = s ? s.spots : 0;
              const picked = state.picked && state.picked.court === c && state.picked.time === t;
              const cls = `s${spots === null ? 1 : Math.min(spots, 2)}${picked ? ' picked' : ''}`;
              const canTap = s && s.canBook;
              return el(
                'td',
                { class: cls, onclick: canTap ? () => pick(c, t) : null },
                s ? (spots === null ? '?' : String(spots)) : '–'
              );
            })
          )
        )
      ),
      el('div', { class: 'legend' }, '2 = empty court · 1 = partner already booked · 0 = taken'),
      el(
        'div',
        { class: 'panel' },
        el('h2', {}, 'My bookings'),
        state.upcoming.length ? state.upcoming.map((b) => el('div', {}, b)) : el('div', {}, 'None upcoming.')
      ),
      state.picked &&
        el(
          'div',
          { class: 'bar' },
          el('div', { style: 'flex:1' }, `${state.picked.court}, ${state.date}, ${formatTime(state.picked.time)}`),
          el('button', { onclick: () => ((state.picked = null), render()) }, 'Cancel'),
          el('button', { class: 'confirm', onclick: confirm }, 'Confirm')
        )
    );
  }

  function pick(court, time) {
    state.picked = { court, time };
    state.message = null;
    render();
  }

  async function changeDate(iso) {
    state.date = iso;
    state.picked = null;
    await refresh();
  }

  async function refresh() {
    state.loading = true;
    render();
    try {
      state.date = state.date || readDates()[0]?.iso;
      if (!state.date) throw new Error('No dates found. See README, "If the grid is empty".');
      state.slots = await readDay(state.date);
      state.upcoming = await readUpcomingBookings().catch(() => state.upcoming);
      state.updatedAt = new Date();
    } catch (e) {
      state.message = { kind: 'err', text: e.message };
    }
    state.loading = false;
    render();
  }

  async function confirm() {
    const request = { date: state.date, ...state.picked };
    // Saved before booking, so that if UVic bounces us to login we can resume.
    savePending(request);
    state.message = { kind: 'info', text: 'Booking…' };
    state.picked = null;
    render();
    await finishBooking(request);
  }

  async function finishBooking(request) {
    try {
      const { outcome, message } = await book(request);
      if (outcome === 'booked') {
        clearPending();
        state.message = { kind: 'ok', text: `Booked ${request.court}, ${request.date} at ${formatTime(request.time)}.` };
      } else if (outcome === 'signin') {
        // Keep the pending booking and go to UVic's real login page.
        // UVic sends you back here afterwards, and start() resumes the booking.
        location.href = `/account/signin?returnUrl=${encodeURIComponent(new URL(SQUASH_URL).pathname)}`;
        return;
      } else if (outcome === 'captcha') {
        // We never solve CAPTCHAs. Hide our overlay so you can do it on UVic's page.
        clearPending();
        root.style.display = 'none';
        return;
      } else {
        clearPending();
        state.message = {
          kind: 'err',
          text: message || 'UVic did not confirm the booking. Check "My bookings" before trying again.',
        };
      }
    } catch (e) {
      clearPending();
      state.message = { kind: 'err', text: e.message };
    }
    await refresh();
  }

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  async function start() {
    const pending = loadPending();

    // On UVic's sign-in page: only show a reminder. Never touch the form.
    if (isSignInPage()) {
      if (isPendingUsable(pending, Date.now())) {
        const note = el('div', { class: 'msg info' });
        note.textContent = `Sign in to finish booking ${pending.court} at ${formatTime(pending.time)}.`;
        note.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;padding:12px;background:#dde9f7;font:15px system-ui';
        document.body.append(note);
      }
      return;
    }

    if (!isSquashPage()) return;

    document.head.append(el('style', {}, CSS));
    root = el('div', { id: 'uvsq' });
    document.body.append(root);

    await waitFor(() => readDates().length > 0, 15000, 'the date picker').catch(() => {});

    if (isPendingUsable(pending, Date.now())) {
      // Back from login + Duo: finish the booking you already confirmed.
      state.date = pending.date;
      state.message = { kind: 'info', text: `Signed in. Finishing your booking for ${pending.court}…` };
      render();
      await finishBooking(pending);
    } else {
      clearPending();
      await refresh();
    }

    // Auto-refresh, but only while you're looking at it and not mid-booking.
    setInterval(() => {
      if (document.visibilityState === 'visible' && !state.loading && !state.picked && root.style.display !== 'none') {
        refresh();
      }
    }, AUTO_REFRESH_MS);

    // Coming back to an already-open tab (e.g. from the home-screen shortcut): refresh right away.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !state.loading && !state.picked) refresh();
    });
  }

  start();
})();
