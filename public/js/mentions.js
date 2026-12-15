/**
 * public/js/mentions.js — "@" mentions: the picker while typing + highlighting when reading
 *
 *   DamisMentions.attach(textarea, { scope: 'post' | 'incident' })
 *       Type "@" (or "@ju…") and a list of residents appears under the box — like Messenger.
 *       Admins also get @everyone / @boys / @girls in 'post' scope (the server decides who
 *       gets groups, see utils/mentions.js). Picking someone inserts "@username " — usernames
 *       are what the server stores; people are SEARCHED by name here.
 *
 *   <textarea data-mentions="post">  (comment / reply boxes that are created on the fly)
 *       The picker is attached the first time the box gets focus — no extra JS per box.
 *
 *   DamisMentions.renderText(content, post.mentions)  →  safe HTML string
 *       Escapes the text, turns valid mentions into highlighted names/links, and (with
 *       /js/linkify.js loaded) turns web addresses into clickable links.
 *       Unknown "@words" stay plain text. Works for posts AND comments (same shape).
 *
 * Phones
 *   • The list sits right under the box (or above it when the on-screen keyboard leaves no
 *     room below), rows are at least 44px tall, and it scrolls inside itself.
 *   • Picking an item uses click (works for touch and mouse); mousedown is cancelled so the
 *     keyboard does not close and the box keeps focus.
 *   • Slow / dropped network: requests time out after 6s and the list just closes — typing
 *     is never blocked.
 * Keyboard: ↑ ↓ move, Enter / Tab pick, Esc closes.
 * All text from the server is inserted with textContent (never as HTML).
 */
(function () {
  'use strict';

  var ENDPOINT   = '/api/mentions/suggest';
  var DEBOUNCE   = 180;
  var TIMEOUT_MS = 6000;

  // ── styles (self-contained: works on any page, light + dark) ──────────────
  var css = [
    '.dm-mention{color:#0070e0;font-weight:600;background:rgba(26,140,255,.10);border-radius:6px;padding:0 3px;text-decoration:none;word-break:break-word}',
    'a.dm-mention:hover,a.dm-mention:focus-visible{background:rgba(26,140,255,.22);text-decoration:underline}',
    '.dm-mention-group{color:#b45309;background:rgba(245,158,11,.16)}',
    'html.dark .dm-mention{color:#7cc0ff;background:rgba(77,166,255,.18)}',
    'html.dark .dm-mention-group{color:#fbbf24;background:rgba(245,158,11,.2)}',
    '.dm-menu{position:absolute;z-index:70;max-height:min(264px,40dvh);overflow-y:auto;overscroll-behavior:contain;background:#fff;border:1px solid #e2e8f0;border-radius:12px;box-shadow:0 10px 32px rgba(15,23,42,.18);padding:4px}',
    'html.dark .dm-menu{background:#1e293b;border-color:#334155}',
    '.dm-menu[hidden]{display:none}',
    '.dm-item{display:flex;align-items:center;gap:10px;width:100%;min-height:44px;padding:6px 10px;border:0;border-radius:8px;background:none;text-align:left;cursor:pointer;font:inherit;color:#1e293b}',
    'html.dark .dm-item{color:#e2e8f0}',
    '.dm-item[aria-selected="true"],.dm-item:hover{background:#eef6ff}',
    'html.dark .dm-item[aria-selected="true"],html.dark .dm-item:hover{background:#334155}',
    '.dm-av{width:32px;height:32px;border-radius:50%;flex:0 0 32px;object-fit:cover;background:#e2e8f0;color:#475569;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700}',
    '.dm-av-group{background:#fef3c7;color:#b45309}',
    '.dm-t{min-width:0;display:flex;flex-direction:column;line-height:1.25}',
    '.dm-t b{font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dm-t span{font-size:12px;color:#64748b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    'html.dark .dm-t span{color:#94a3b8}',
    '.dm-empty{padding:10px 12px;font-size:13px;color:#64748b}'
  ].join('\n');
  var styleEl = document.createElement('style');
  styleEl.textContent = css;
  (document.head || document.documentElement).appendChild(styleEl);

  // ── helpers ───────────────────────────────────────────────────────────────
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function initials(name) {
    var p = String(name || '?').trim().split(/\s+/);
    return ((p[0] || '?').charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : '')).toUpperCase();
  }

  // ── reading: highlight mentions in already-saved text ─────────────────────
  var TOKEN_RE = /(^|[^A-Za-z0-9_.@])@([A-Za-z0-9_.]{2,30})/g;

  // `html` is already escaped; only the @mentions are turned into markup here.
  function highlightMentions(html, mentions) {
    if (!mentions || html.indexOf('@') === -1) return html;
    var users = {};
    (mentions.users || []).forEach(function (u) { users[String(u.username).toLowerCase()] = u; });
    var groups = {};
    (mentions.groups || []).forEach(function (g) { groups[String(g).toLowerCase()] = true; });

    return html.replace(TOKEN_RE, function (all, lead, raw) {
      var trail = (raw.match(/\.+$/) || [''])[0];            // sentence-ending dot is not part of the name
      var key = raw.slice(0, raw.length - trail.length).toLowerCase();
      if (groups[key]) {
        return lead + '<span class="dm-mention dm-mention-group">@' + key + '</span>' + trail;
      }
      if (users[key]) {
        return lead + '<a class="dm-mention" href="/profile.html?u=' + encodeURIComponent(users[key].username) +
               '">@' + esc(users[key].name) + '</a>' + trail;
      }
      return all;
    });
  }

  function renderText(content, mentions) {
    var text = String(content == null ? '' : content);
    var links = window.DamisLinks;
    // Web addresses are split out FIRST so an "@" inside a link (e.g. facebook.com/@page) is never read as a mention.
    if (links && typeof links.html === 'function') {
      return links.html(text, function (chunk) { return highlightMentions(esc(chunk), mentions); });
    }
    return highlightMentions(esc(text), mentions);
  }

  // ── writing: the picker ───────────────────────────────────────────────────
  var uid = 0;

  function attach(ta, opts) {
    if (!ta || ta.__dmMentions) return null;
    ta.__dmMentions = true;
    var scope = (opts && opts.scope) === 'incident' ? 'incident' : 'post';
    var anchorHost = !!(opts && opts.anchor === 'host');   // comment boxes: line the list up with the whole rounded box
    var id = 'dm-menu-' + (++uid);

    var host = ta.parentElement;
    if (host && getComputedStyle(host).position === 'static') host.style.position = 'relative';

    var menu = document.createElement('div');
    menu.className = 'dm-menu';
    menu.id = id;
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', 'Mention suggestions');
    menu.hidden = true;
    host.appendChild(menu);

    ta.setAttribute('aria-autocomplete', 'list');
    ta.setAttribute('aria-controls', id);

    var items = [];          // [{ kind:'group'|'user', token, el }]
    var active = 0;
    var range = null;        // { start, end } of the "@query" being typed
    var timer = null;
    var ctrl = null;
    var seq = 0;

    function close() {
      menu.hidden = true;
      menu.textContent = '';
      items = [];
      range = null;
      clearTimeout(timer);
      if (ctrl) { try { ctrl.abort(); } catch (e) { /* ignore */ } ctrl = null; }
      seq++;                 // late responses are ignored
      ta.removeAttribute('aria-activedescendant');
      ta.setAttribute('aria-expanded', 'false');
    }

    // The "@query" right before the caret, or null. Allows ONE space so "@juan dela" works.
    function currentToken() {
      if (ta.selectionStart !== ta.selectionEnd) return null;
      var pos = ta.selectionStart;
      var before = ta.value.slice(0, pos);
      var m = /(^|[\s(])@(?:([^\s@]{1,30}(?: [^\s@]{1,20})?))?$/.exec(before);
      if (!m) return null;
      var q = m[2] || '';
      return { q: q, start: pos - q.length - 1, end: pos };
    }

    function place() {
      // Under the box by default; above it when the keyboard leaves too little room below.
      var vv = window.visualViewport;
      var box = anchorHost ? host : ta;
      var r = box.getBoundingClientRect();
      var viewH = vv ? vv.height : window.innerHeight;
      var top = vv ? vv.offsetTop : 0;
      var below = top + viewH - r.bottom;
      var above = r.top - top;
      if (anchorHost) {
        menu.style.left = '0px';
        menu.style.width = host.clientWidth + 'px';
      } else {
        menu.style.left = ta.offsetLeft + 'px';
        menu.style.width = ta.offsetWidth + 'px';
      }
      if (below < 190 && above > below) {
        menu.style.top = 'auto';
        menu.style.bottom = anchorHost
          ? (host.clientHeight + 4) + 'px'
          : (host.clientHeight - ta.offsetTop + 4) + 'px';
      } else {
        menu.style.bottom = 'auto';
        menu.style.top = anchorHost
          ? (host.clientHeight + 4) + 'px'
          : (ta.offsetTop + ta.offsetHeight + 4) + 'px';
      }
    }

    function setActive(i) {
      if (!items.length) return;
      active = (i + items.length) % items.length;
      items.forEach(function (it, n) { it.el.setAttribute('aria-selected', n === active ? 'true' : 'false'); });
      var el = items[active].el;
      ta.setAttribute('aria-activedescendant', el.id);
      if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    }

    function row(kind, token, title, sub, avatar) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'dm-item';
      b.id = id + '-' + items.length;
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', 'false');

      var av;
      if (kind === 'group') {
        av = document.createElement('span');
        av.className = 'dm-av dm-av-group';
        av.textContent = '@';
      } else if (avatar) {
        av = document.createElement('img');
        av.className = 'dm-av';
        av.alt = '';
        av.loading = 'lazy';
        av.src = avatar;
        av.addEventListener('error', function () {
          var f = document.createElement('span');
          f.className = 'dm-av';
          f.textContent = initials(title);
          if (av.parentNode) av.parentNode.replaceChild(f, av);
        });
      } else {
        av = document.createElement('span');
        av.className = 'dm-av';
        av.textContent = initials(title);
      }

      var t = document.createElement('span');
      t.className = 'dm-t';
      var b1 = document.createElement('b'); b1.textContent = title;
      var s1 = document.createElement('span'); s1.textContent = sub;
      t.appendChild(b1); t.appendChild(s1);
      b.appendChild(av); b.appendChild(t);
      b.addEventListener('click', function () { pick(token); });
      menu.appendChild(b);
      items.push({ kind: kind, token: token, el: b });
    }

    function render(data) {
      menu.textContent = '';
      items = [];
      (data.groups || []).forEach(function (g) {
        row('group', g.name, '@' + g.name, g.description + (g.count != null ? ' · ' + g.count : ''), '');
      });
      (data.users || []).forEach(function (u) {
        row('user', u.username, u.name, '@' + u.username, u.avatar);
      });
      if (!items.length) { close(); return; }   // nothing matches — get out of the way
      menu.hidden = false;
      ta.setAttribute('aria-expanded', 'true');
      place();
      setActive(0);
      if (menu.scrollIntoView) menu.scrollIntoView({ block: 'nearest' });
    }

    function search(q) {
      var mySeq = ++seq;
      if (ctrl) { try { ctrl.abort(); } catch (e) { /* ignore */ } }
      ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var t = setTimeout(function () { if (ctrl) ctrl.abort(); }, TIMEOUT_MS);
      fetch(ENDPOINT + '?scope=' + scope + '&q=' + encodeURIComponent(q), {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined
      }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (data) {
        if (mySeq !== seq) return;               // user kept typing — a newer request owns the list
        if (!currentToken()) return;             // caret moved away meanwhile
        render(data);
      }).catch(function (e) {
        if (mySeq === seq && e && e.name !== 'AbortError') console.warn('[mentions] suggestions unavailable:', e.message);
        if (mySeq === seq) close();
      }).then(function () { clearTimeout(t); });
    }

    function pick(token) {
      if (!range) return;
      var insert = '@' + token + ' ';
      var next = ta.value.slice(0, range.start) + insert + ta.value.slice(range.end);
      if (ta.maxLength > 0 && next.length > ta.maxLength) { close(); return; }   // no room — keep the text as typed
      ta.value = next;
      var caret = range.start + insert.length;
      close();
      ta.focus();
      ta.setSelectionRange(caret, caret);
      ta.dispatchEvent(new Event('input', { bubbles: true }));   // keeps auto-resize / counters in sync
    }

    function onInput() {
      var tok = currentToken();
      if (!tok) { if (!menu.hidden || range) close(); return; }
      range = { start: tok.start, end: tok.end };
      clearTimeout(timer);
      timer = setTimeout(function () { search(tok.q); }, DEBOUNCE);
    }

    ta.addEventListener('input', onInput);
    ta.addEventListener('click', onInput);
    ta.addEventListener('keyup', function (e) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') onInput();
    });
    ta.addEventListener('keydown', function (e) {
      if (menu.hidden || !items.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(items[active].token); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    ta.addEventListener('blur', function () { setTimeout(close, 180); });
    menu.addEventListener('mousedown', function (e) { e.preventDefault(); });   // keep focus + keyboard
    window.addEventListener('resize', function () { if (!menu.hidden) place(); });
    if (window.visualViewport) window.visualViewport.addEventListener('resize', function () { if (!menu.hidden) place(); });

    return { close: close };
  }

  // Comment / reply boxes are created on the fly: <textarea data-mentions="post"> gets the picker on first focus.
  document.addEventListener('focusin', function (e) {
    var t = e.target;
    if (t && t.tagName === 'TEXTAREA' && t.hasAttribute('data-mentions') && !t.__dmMentions) {
      attach(t, { scope: t.getAttribute('data-mentions') === 'incident' ? 'incident' : 'post', anchor: 'host' });
    }
  }, true);

  window.DamisMentions = { attach: attach, renderText: renderText };
})();
