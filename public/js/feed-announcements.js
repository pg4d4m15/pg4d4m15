/**
 * public/js/feed-announcements.js — announcements at the top of the home feed
 *
 * Loads GET /api/announcements/public?context=feed (the same notices the login page shows,
 * up to 5) and renders them into #feed-announcements in public/feed.html.
 *
 * Behaviour
 *  • Never breaks the feed: any failure just means no banner (logged to the console).
 *  • Text is inserted with textContent — announcements are never parsed as HTML.
 *  • Phones: long messages collapse to 3 lines with a "Read more" toggle; every button is
 *    at least 44×44 px; meaning is carried by an icon + label, not by colour alone.
 *  • Flaky mobile networks: 8 s timeout; the list refreshes when the phone comes back
 *    online, when the tab becomes visible again (at most once a minute), and instantly when
 *    an admin posts / edits / hides an announcement (socket event "announcements-changed",
 *    wired in feed.html → FeedAnnouncements.reload()).
 *  • A resident can dismiss a notice; it stays dismissed until an admin edits it
 *    (localStorage wrapped in try/catch — private mode still works).
 *  • Unlike the login page there is no "Create Account" button: feed users already have one.
 */
(function () {
  'use strict';

  var ENDPOINT    = '/api/announcements/public?context=feed';
  var DISMISS_KEY = 'damis.dismissedFeedAnnouncements';
  var TIMEOUT_MS  = 8000;
  var MIN_REFRESH = 60 * 1000;
  var COLLAPSE_AT = 180; // characters — longer messages start collapsed

  var box = document.getElementById('feed-announcements');
  if (!box) return;

  var lastFetch = 0;
  var inFlight  = false;
  var current   = [];

  // Literal class names so the Tailwind CDN picks them up.
  var STYLES = {
    info:    { icon: 'fa-circle-info',          label: 'Notice',
               cls: 'bg-blue-50 border-blue-200 text-blue-900 dark:bg-blue-950/40 dark:border-blue-800 dark:text-blue-100' },
    success: { icon: 'fa-circle-check',         label: 'Good news',
               cls: 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-100' },
    warning: { icon: 'fa-triangle-exclamation', label: 'Important',
               cls: 'bg-amber-50 border-amber-300 text-amber-900 dark:bg-amber-950/40 dark:border-amber-700 dark:text-amber-100' },
    urgent:  { icon: 'fa-circle-exclamation',   label: 'Urgent',
               cls: 'bg-red-50 border-red-300 text-red-900 dark:bg-red-950/40 dark:border-red-700 dark:text-red-100' }
  };

  function dismissKey(a) { return a.id + '@' + (a.updatedAt || ''); }

  function readDismissed() {
    try {
      var v = JSON.parse(localStorage.getItem(DISMISS_KEY) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (e) { return []; }
  }

  function saveDismissed(list) {
    try { localStorage.setItem(DISMISS_KEY, JSON.stringify(list.slice(-50))); } catch (e) { /* ignore */ }
  }

  function el(tag, className, text) {
    var n = document.createElement(tag);
    if (className) n.className = className;
    if (text != null) n.textContent = text;
    return n;
  }

  // Philippine time, as everywhere else in the app.
  function fmtDate(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric' });
    } catch (e) { return d.toDateString(); }
  }

  function buildCard(a) {
    var st   = STYLES[a.type] || STYLES.info;
    var card = el('article', 'rounded-2xl border p-3.5 sm:p-4 ' + st.cls);
    var row  = el('div', 'flex items-start gap-3');

    var icon = el('i', 'fa-solid ' + st.icon + ' mt-0.5 flex-shrink-0');
    icon.setAttribute('aria-hidden', 'true');

    var main = el('div', 'min-w-0 flex-1');
    var meta = fmtDate(a.createdAt);
    main.appendChild(el('p', 'text-[11px] font-bold uppercase tracking-wider opacity-80',
      '📢 Announcement · ' + st.label + (meta ? ' · ' + meta : '')));
    main.appendChild(el('h2', 'text-sm font-extrabold leading-snug break-words mt-0.5', a.title));

    if (a.body) {
      var body = el('p', 'text-sm leading-relaxed mt-1.5 break-words whitespace-pre-line');
      // Web addresses become tappable links (built as DOM nodes — still never parsed as HTML).
      if (window.DamisLinks) window.DamisLinks.append(body, a.body, { inherit: true });
      else body.textContent = a.body;
      main.appendChild(body);

      if (a.body.length > COLLAPSE_AT) {
        body.classList.add('line-clamp-3');
        var more = el('button', 'inline-flex items-center min-h-[44px] text-xs font-bold underline underline-offset-2', 'Read more');
        more.type = 'button';
        more.setAttribute('aria-expanded', 'false');
        more.addEventListener('click', function () {
          var open = more.getAttribute('aria-expanded') === 'true';
          body.classList.toggle('line-clamp-3', open);
          more.setAttribute('aria-expanded', open ? 'false' : 'true');
          more.textContent = open ? 'Read more' : 'Show less';
        });
        main.appendChild(more);
      }
    }

    var close = el('button', 'w-11 h-11 -mt-2.5 -mr-2.5 flex items-center justify-center flex-shrink-0 rounded-full opacity-70 hover:opacity-100 hover:bg-black/5 dark:hover:bg-white/10 transition');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss announcement: ' + a.title);
    var x = el('i', 'fa-solid fa-xmark');
    x.setAttribute('aria-hidden', 'true');
    close.appendChild(x);
    close.addEventListener('click', function () {
      var list = readDismissed();
      list.push(dismissKey(a));
      saveDismissed(list);
      render();
    });

    row.appendChild(icon);
    row.appendChild(main);
    row.appendChild(close);
    card.appendChild(row);
    return card;
  }

  function render() {
    var dismissed = readDismissed();
    var visible = current.filter(function (a) { return dismissed.indexOf(dismissKey(a)) === -1; });

    box.textContent = '';
    if (!visible.length) { box.classList.add('hidden'); return; }

    visible.forEach(function (a) { box.appendChild(buildCard(a)); });
    box.classList.remove('hidden');
  }

  function load() {
    if (inFlight) return;
    inFlight = true;

    var ctrl  = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, TIMEOUT_MS);

    fetch(ENDPOINT, { headers: { Accept: 'application/json' }, cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        current = Array.isArray(data && data.announcements) ? data.announcements : [];
        lastFetch = Date.now();
        render();
      })
      .catch(function (e) {
        console.warn('[feed-announcements] could not load:', e && e.message); // keep whatever is on screen
      })
      .then(function () { clearTimeout(timer); inFlight = false; });
  }

  function maybeRefresh() {
    if (Date.now() - lastFetch > MIN_REFRESH) load();
  }

  document.addEventListener('visibilitychange', function () { if (!document.hidden) maybeRefresh(); });
  window.addEventListener('online', load);

  window.FeedAnnouncements = { reload: load };
  load();
})();
