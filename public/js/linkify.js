/**
 * public/js/linkify.js — clickable links for user-written text
 *
 *   DamisLinks.html(text, fmt?)   → safe HTML string
 *       Escapes `text` and wraps every web address in <a>. `fmt(chunk)` (optional) formats the
 *       text BETWEEN links and must return safe HTML — mentions.js uses it to highlight @mentions.
 *       Default fmt just escapes.
 *   DamisLinks.append(node, text, {inherit:true}) → fills a DOM node with text nodes + <a> elements
 *       (no innerHTML at all — used by the announcement banners, which never parse HTML).
 *
 * What counts as a link
 *   Only addresses that start with http://, https:// or www.  — so "index.html", "e.g." or
 *   "sir.maria" are never turned into links by accident. "www." links open as https://.
 *   Anything that is not http/https after parsing (javascript:, data:, ...) is left as plain text.
 *   A full stop, comma, "?" or closing bracket right after the address is not part of the link.
 *
 * Links open in a new tab with rel="noopener noreferrer nofollow ugc" (user-written content).
 * Long addresses wrap instead of stretching the page, so phones never scroll sideways.
 * No lookbehind regex on purpose — it breaks older iOS Safari.
 */
(function () {
  'use strict';

  var css = [
    '.dm-link{color:#0070e0;text-decoration:underline;text-underline-offset:2px;overflow-wrap:anywhere;word-break:break-word}',
    'a.dm-link:hover,a.dm-link:focus-visible{color:#005bb8;text-decoration-thickness:2px}',
    '.dm-link.dm-link-inherit,a.dm-link.dm-link-inherit:hover{color:inherit;font-weight:700}',   // coloured banners: keep the banner text colour
    'html.dark .dm-link{color:#7cc0ff}',
    'html.dark .dm-link.dm-link-inherit{color:inherit}',
    'html.dark a.dm-link:hover,html.dark a.dm-link:focus-visible{color:#a8d6ff}'
  ].join('\n');
  var styleEl = document.createElement('style');
  styleEl.textContent = css;
  (document.head || document.documentElement).appendChild(styleEl);

  var URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'\u00a0]+/gi;
  var CLOSERS = { ')': '(', ']': '[', '}': '{' };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function count(str, ch) { return str.split(ch).length - 1; }

  // Drop sentence punctuation / unmatched closing brackets from the end of a matched address.
  function trimTail(url) {
    var tail = '';
    for (;;) {
      var last = url.charAt(url.length - 1);
      if (!last) break;
      if (/[.,;:!?'"\u2019\u201d\u2026*_~]/.test(last)) { tail = last + tail; url = url.slice(0, -1); continue; }
      if (CLOSERS[last] && count(url, last) > count(url, CLOSERS[last])) { tail = last + tail; url = url.slice(0, -1); continue; }
      break;
    }
    return { url: url, tail: tail };
  }

  // A usable http(s) href for the matched text, or null.
  function toHref(url) {
    var candidate = /^www\./i.test(url) ? 'https://' + url : url;
    try {
      var u = new URL(candidate);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (!u.hostname || u.hostname.indexOf('.') === -1) return null;   // "http://localhost" / "http://x" are not links here
      return u.href;
    } catch (e) { return null; }
  }

  /** → [{ text }, { text, href }, ...] in reading order. */
  function split(text) {
    var s = String(text == null ? '' : text);
    var out = [];
    var last = 0;
    var m;
    URL_RE.lastIndex = 0;
    while ((m = URL_RE.exec(s))) {
      var start = m.index;
      // "www." glued to a word ("awww.x.com", "me@www.x.com") is not the start of an address.
      if (/^www\./i.test(m[0]) && start > 0 && /[A-Za-z0-9_@.\/-]/.test(s.charAt(start - 1))) continue;
      var t = trimTail(m[0]);
      var href = toHref(t.url);
      if (!href) continue;
      if (start > last) out.push({ text: s.slice(last, start) });
      out.push({ text: t.url, href: href });
      last = start + t.url.length;           // the trimmed tail stays in the next text chunk
      URL_RE.lastIndex = last;
    }
    if (last < s.length) out.push({ text: s.slice(last) });
    return out;
  }

  function html(text, fmt) {
    var format = typeof fmt === 'function' ? fmt : esc;
    return split(text).map(function (p) {
      if (!p.href) return format(p.text);
      return '<a class="dm-link" href="' + esc(p.href) + '" target="_blank" rel="noopener noreferrer nofollow ugc">' +
             esc(p.text) + '</a>';
    }).join('');
  }

  function append(node, text, opts) {
    var inherit = !!(opts && opts.inherit);
    split(text).forEach(function (p) {
      if (!p.href) { node.appendChild(document.createTextNode(p.text)); return; }
      var a = document.createElement('a');
      a.className = 'dm-link' + (inherit ? ' dm-link-inherit' : '');
      a.href = p.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer nofollow ugc';
      a.textContent = p.text;
      node.appendChild(a);
    });
    return node;
  }

  window.DamisLinks = { split: split, html: html, append: append, esc: esc };
})();
