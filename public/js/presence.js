/* public/js/presence.js — Messenger-style "Active now / Active 5m ago" helpers (feed, messages, admin).
 * Server events: socket 'presence:update' {userId, online, lastSeenAt}. Times are UTC ISO, shown in Philippine time. */
(function (w) {
  'use strict';
  var TZ = 'Asia/Manila';

  /** "Active now" | "Active 5m ago" | "Active 3h ago" | "Active yesterday" | "Active Nov 12" | "Offline" */
  function label(online, lastSeenAt) {
    if (online) return 'Active now';
    if (!lastSeenAt) return 'Offline';
    var t = Date.parse(lastSeenAt); if (isNaN(t)) return 'Offline';
    var m = Math.floor((Date.now() - t) / 60000);
    if (m < 1) return 'Active just now';
    if (m < 60) return 'Active ' + m + 'm ago';
    var h = Math.floor(m / 60);
    if (h < 24) return 'Active ' + h + 'h ago';
    var d = Math.floor(h / 24);
    if (d === 1) return 'Active yesterday';
    if (d < 7) return 'Active ' + d + 'd ago';
    return 'Active ' + new Date(t).toLocaleDateString('en-PH', { timeZone: TZ, month: 'short', day: 'numeric' });
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  /** Re-render every [data-presence-id] label from its stored state (called on a timer so "5m ago" keeps moving). */
  var state = {}; // userId -> {online, lastSeenAt}
  function refresh(root) {
    (root || document).querySelectorAll('[data-presence-id]').forEach(function (el) {
      var s = state[el.getAttribute('data-presence-id')]; if (!s) return;
      el.textContent = label(s.online, s.lastSeenAt);
      el.setAttribute('data-online', s.online ? '1' : '0');
    });
    (root || document).querySelectorAll('[data-presence-dot]').forEach(function (el) {
      var s = state[el.getAttribute('data-presence-dot')];
      el.classList.toggle('hidden', !(s && s.online));
    });
  }
  function set(id, online, lastSeenAt) { state[id] = { online: !!online, lastSeenAt: lastSeenAt || null }; }
  setInterval(function () { if (!document.hidden) refresh(); }, 30000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });

  /** Feed strip: friends / DM partners, online first. Needs a container element + the page's socket. */
  function mountStrip(socket, box, opts) {
    opts = opts || {};
    var users = [];
    function chip(u) {
      var online = state[u.id] && state[u.id].online;
      var av = u.avatar || ('https://ui-avatars.com/api/?name=' + encodeURIComponent(u.firstName + ' ' + u.lastName) + '&background=1a8cff&color=fff&size=96');
      return '<a href="/profile.html?u=' + encodeURIComponent(u.username) + '" class="flex-shrink-0 w-[76px] min-h-[88px] flex flex-col items-center gap-1 px-1 py-2 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-brand-400" style="scroll-snap-align:start">' +
        '<span class="relative"><img src="' + esc(av) + '" alt="" class="w-11 h-11 rounded-full object-cover" onerror="this.style.visibility=\'hidden\'"/>' +
        '<span data-presence-dot="' + esc(u.id) + '" class="' + (online ? '' : 'hidden ') + 'absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-green-500 border-2 border-white dark:border-slate-900"></span></span>' +
        '<span class="text-[11px] font-semibold text-slate-700 dark:text-slate-200 max-w-full truncate">' + esc(u.firstName) + '</span>' +
        '<span data-presence-id="' + esc(u.id) + '" class="text-[10px] leading-tight text-center text-slate-400 data-[online=\'1\']:text-green-600">' + esc(label(online, u.lastSeenAt)) + '</span></a>';
    }
    function render(showActive) {
      var online = users.filter(function (u) { return state[u.id] && state[u.id].online; }).length;
      box.innerHTML =
        '<div class="flex items-center justify-between gap-2 mb-1">' +
          '<h3 class="font-display font-semibold text-slate-800 dark:text-slate-100 text-sm"><span class="inline-block w-2 h-2 rounded-full bg-green-500 mr-1.5"></span>Active now <span class="text-slate-400 font-normal">(' + online + ')</span></h3>' +
          '<label class="flex items-center gap-1.5 text-[11px] text-slate-500 cursor-pointer min-h-[44px] select-none"><input id="presence-share" type="checkbox" class="w-4 h-4 accent-brand-600" ' + (showActive ? 'checked' : '') + '/> Show my status</label>' +
        '</div>' +
        (users.length
          ? '<div class="flex gap-1 overflow-x-auto pb-1" style="scroll-snap-type:x proximity;-webkit-overflow-scrolling:touch">' + users.map(chip).join('') + '</div>'
          : '<p class="text-xs text-slate-400 py-2">Add friends or start a chat to see when they are active.</p>');
      var cb = box.querySelector('#presence-share');
      if (cb) cb.addEventListener('change', function () {
        fetch('/api/presence/setting', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ showActiveStatus: cb.checked }) })
          .catch(function () { cb.checked = !cb.checked; });
      });
    }
    function load() {
      return fetch('/api/presence/friends', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); }).then(function (d) {
        users = d.users || [];
        users.forEach(function (u) { set(u.id, u.online, u.lastSeenAt); });
        render(d.showActiveStatus !== false);
        box.classList.remove('hidden');
      }).catch(function (e) { console.warn('[presence] load failed', e); });
    }
    socket.on('presence:update', function (p) {
      set(p.userId, p.online, p.lastSeenAt);
      if (!users.some(function (u) { return u.id === p.userId; })) return;
      users.sort(function (a, b) { var sa = state[a.id], sb = state[b.id]; return ((sb && sb.online) | 0) - ((sa && sa.online) | 0); });
      var cb = box.querySelector('#presence-share');
      render(cb ? cb.checked : true);
    });
    socket.on('connect', load);          // phone woke up / reconnected → resync (events were missed while offline)
    document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });
    return load();
  }

  w.Presence = { label: label, set: set, refresh: refresh, mountStrip: mountStrip, state: state };
})(window);
