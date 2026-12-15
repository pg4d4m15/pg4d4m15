/**
 * utils/mentions.js — "@" mentions for feed posts and incident reports
 *
 * What it does
 *   • Feed posts  — "@username" notifies that resident. Admins can also use the group
 *                   mentions @everyone, @boys and @girls (see GROUP_ROLES below).
 *   • Comments    — same rules as posts: "@username" notifies that resident; admins can use
 *                   @everyone / @boys / @girls too. Comments are not moderated, so the
 *                   notification goes out the moment the comment is saved (see notifyCommentMentions).
 *   • Incidents   — "@username" in the description records WHICH residents are involved,
 *                   so admins see them as chips. The mentioned resident is NOT notified:
 *                   an incident report can be about theft / harassment, and telling the
 *                   person it names (and who reported them) before an admin has triaged
 *                   it invites retaliation. See saveIncidentMentions().
 *
 * How a mention is stored
 *   The post text keeps the plain token ("@juan4821"). Names are resolved at display time,
 *   so a resident who later edits their name is still shown correctly. Who was notified is
 *   recorded in post_mentions (tables are created in utils/db.js):
 *     • INSERT OR IGNORE makes notifications idempotent — approving a post twice, or
 *       editing it, never notifies the same person twice;
 *     • the home feed also shows posts that mention the viewer (see getFeedPosts), so an
 *       @everyone post from an admin reaches residents who don't follow that admin.
 *
 * When people are notified
 *   Only once the post is APPROVED. Resident posts start as 'pending' (moderation), so
 *   notifyPostMentions() is called from three places: right after an admin/auto-approved
 *   post is created, after an edit, and from the post-approved hook registered below
 *   (fires from moderatePost() / updatePostStatus() in utils/db.js — admin approval,
 *   AI review and auto-moderation all go through those).
 *
 * Notes for future-me
 *   • Statements are prepared inside functions, never at load — `db` is a proxy that can
 *     point at a read-only archive snapshot for one request.
 *   • Usernames are generated as <firstname><4 digits>, so a mention never contains spaces.
 *     The composer (public/js/mentions.js) searches by NAME and inserts the username.
 */

const log = require('./logger');
const { db, createNotification, setPostApprovedHook } = require('./db');

// ── Settings ───────────────────────────────────────────────────────────────
/** Roles allowed to use @everyone / @boys / @girls. Residents can only mention people. */
const GROUP_ROLES = ['admin', 'superadmin'];
const GROUPS = {
  everyone: { label: 'Everyone', description: 'All residents' },
  boys:     { label: 'Boys',     description: 'All male residents' },
  girls:    { label: 'Girls',    description: 'All female residents' },
};
const GROUP_NAMES = new Set(Object.keys(GROUPS));
const MAX_USER_MENTIONS_PER_POST = 20;
const MAX_INCIDENT_MENTIONS = 10;
const MAX_TOKENS_SCANNED = 60;
const SUGGEST_LIMIT = 8;

// "@name" not glued to a preceding word/@/dot (so e-mail addresses are ignored).
const TOKEN_RE = /(^|[^A-Za-z0-9_.@])@([A-Za-z0-9_.]{2,30})/g;

let _io = null;
/** server.js hands over the Socket.io instance so deferred notifications (after moderation) can push live. */
function setIo(io) { _io = io; }

// ── Helpers ────────────────────────────────────────────────────────────────

/** Unique, lower-cased mention tokens found in `text` (groups and usernames alike). */
function extractTokens(text) {
  const out = [];
  const seen = new Set();
  const s = String(text || '');
  if (!s.includes('@')) return out;
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(s)) && out.length < MAX_TOKENS_SCANNED) {
    const t = m[2].replace(/\.+$/, '').toLowerCase(); // "…@juan4821." at the end of a sentence
    if (t.length >= 2 && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out;
}

function canMentionGroups(role) { return GROUP_ROLES.includes(role); }

function fullName(u) { return `${u.first_name || ''} ${u.last_name || ''}`.trim(); }

function likeEscape(s) { return String(s).replace(/[\\%_]/g, '\\$&'); }

/** Active, approved accounts matching these usernames. `residentsOnly` leaves admins out. */
function resolveUsers(usernames, { residentsOnly = false } = {}) {
  if (!usernames.length) return [];
  const marks = usernames.map(() => '?').join(',');
  return db.prepare(`
    SELECT id, username, first_name, last_name, role
      FROM users
     WHERE lower(username) IN (${marks})
       AND account_status = 'approved' AND is_active = 1
       ${residentsOnly ? "AND role = 'user'" : ''}
  `).all(...usernames);
}

const RESIDENT_WHERE = "account_status = 'approved' AND is_active = 1 AND role = 'user'";
const MALE_SQL   = "lower(trim(COALESCE(sex,''))) IN ('male','m')";
const FEMALE_SQL = "lower(trim(COALESCE(sex,''))) IN ('female','f')";

function groupWhere(name) {
  if (name === 'boys')  return `${RESIDENT_WHERE} AND ${MALE_SQL}`;
  if (name === 'girls') return `${RESIDENT_WHERE} AND ${FEMALE_SQL}`;
  return RESIDENT_WHERE; // everyone
}

function groupMemberIds(name) {
  return db.prepare(`SELECT id FROM users WHERE ${groupWhere(name)}`).all().map(r => r.id);
}

function groupCount(name) {
  return db.prepare(`SELECT COUNT(*) AS c FROM users WHERE ${groupWhere(name)}`).get().c;
}

// ── Display: what the client needs to highlight a post's mentions ───────────

/**
 * Adds `post.mentions = { groups: [...], users: [{ username, name }] }` to each post
 * (only the mentions that are real, so "@random" in a post stays plain text).
 * Never throws — a failure here must not break the feed; the posts just show plain text.
 * @param {object|object[]} posts  formatted posts (see formatPost in utils/db.js)
 * @returns the same argument
 */
function attachMentions(posts) {
  const list = (Array.isArray(posts) ? posts : [posts]).filter(Boolean);
  try {
    const perPost = new Map();
    const allNames = new Set();
    const authorIds = new Set();
    for (const p of list) {
      const tokens = extractTokens(p.content);
      if (!tokens.length) continue;
      perPost.set(p, tokens);
      tokens.forEach(t => { if (!GROUP_NAMES.has(t)) allNames.add(t); else authorIds.add(p.userId); });
    }
    if (!perPost.size) { list.forEach(p => { p.mentions = { groups: [], users: [] }; }); return posts; }

    const byName = new Map(resolveUsers([...allNames].slice(0, 300)).map(u => [u.username.toLowerCase(), u]));
    const roleById = new Map();
    if (authorIds.size) {
      const ids = [...authorIds];
      db.prepare(`SELECT id, role FROM users WHERE id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids).forEach(r => roleById.set(r.id, r.role));
    }
    for (const p of list) {
      const tokens = perPost.get(p) || [];
      const groups = canMentionGroups(roleById.get(p.userId)) ? tokens.filter(t => GROUP_NAMES.has(t)) : [];
      const users = tokens.filter(t => !GROUP_NAMES.has(t) && byName.has(t))
        .map(t => ({ username: byName.get(t).username, name: fullName(byName.get(t)) }));
      p.mentions = { groups, users };
    }
  } catch (err) {
    log.warn(`[mentions] attachMentions failed: ${err.message}`);
    list.forEach(p => { if (!p.mentions) p.mentions = { groups: [], users: [] }; });
  }
  return posts;
}

/**
 * Same as attachMentions, for comments (a tree: each comment may carry `replies`).
 * Adds `comment.mentions = { groups, users }` to every comment and reply. Never throws.
 * Comment rows use snake_case (`content`, `user_id`) — see getComments() in utils/db.js.
 * @param {object|object[]} comments
 * @returns the same argument
 */
function attachCommentMentions(comments) {
  const flat = [];
  const walk = (c) => { if (!c) return; flat.push(c); (c.replies || []).forEach(walk); };
  (Array.isArray(comments) ? comments : [comments]).forEach(walk);
  const empty = () => ({ groups: [], users: [] });
  try {
    const perComment = new Map();
    const allNames = new Set();
    const authorIds = new Set();
    for (const c of flat) {
      const tokens = extractTokens(c.content);
      if (!tokens.length) continue;
      perComment.set(c, tokens);
      tokens.forEach(t => { if (!GROUP_NAMES.has(t)) allNames.add(t); else authorIds.add(c.user_id); });
    }
    if (!perComment.size) { flat.forEach(c => { c.mentions = empty(); }); return comments; }

    const byName = new Map(resolveUsers([...allNames].slice(0, 300)).map(u => [u.username.toLowerCase(), u]));
    const roleById = new Map();
    if (authorIds.size) {
      const ids = [...authorIds];
      db.prepare(`SELECT id, role FROM users WHERE id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids).forEach(r => roleById.set(r.id, r.role));
    }
    for (const c of flat) {
      const tokens = perComment.get(c) || [];
      const groups = canMentionGroups(roleById.get(c.user_id)) ? tokens.filter(t => GROUP_NAMES.has(t)) : [];
      const users = tokens.filter(t => !GROUP_NAMES.has(t) && byName.has(t))
        .map(t => ({ username: byName.get(t).username, name: fullName(byName.get(t)) }));
      c.mentions = { groups, users };
    }
  } catch (err) {
    log.warn(`[mentions] attachCommentMentions failed: ${err.message}`);
    flat.forEach(c => { if (!c.mentions) c.mentions = empty(); });
  }
  return comments;
}

/**
 * Group tokens (@everyone / @boys / @girls) in `text` that `role` is NOT allowed to use.
 * The server ignores them silently, so the routes use this to tell the person why nobody
 * was notified. Empty array when the role may use groups or no group was typed.
 */
function blockedGroupMentions(text, role) {
  if (canMentionGroups(role)) return [];
  return extractTokens(text).filter(t => GROUP_NAMES.has(t));
}

function blockedGroupMessage(tokens) {
  if (!tokens.length) return '';
  const list = tokens.map(t => '@' + t).join(', ');
  return `${list} can only be used by admins, so nobody was notified by it. People you mention by name are still notified.`;
}

// ── Notifications ──────────────────────────────────────────────────────────

/**
 * Notify everyone mentioned in an APPROVED post who has not been notified yet.
 * Safe to call repeatedly (approval, edits): post_mentions makes it idempotent.
 * @returns {number} how many people were newly notified
 */
function notifyPostMentions({ postId, io = _io }) {
  try {
    const post = db.prepare(`
      SELECT p.id, p.user_id, p.content, p.status, u.role, u.first_name, u.last_name
        FROM posts p JOIN users u ON u.id = p.user_id
       WHERE p.id = ?
    `).get(postId);
    if (!post || (post.status && post.status !== 'approved')) return 0;

    const tokens = extractTokens(post.content);
    if (!tokens.length) return 0;

    // userId → 'direct' | group name. A direct mention wins over a group one.
    const recipients = new Map();
    if (canMentionGroups(post.role)) {
      for (const g of tokens.filter(t => GROUP_NAMES.has(t))) {
        for (const id of groupMemberIds(g)) if (!recipients.has(id)) recipients.set(id, g);
      }
    }
    const names = tokens.filter(t => !GROUP_NAMES.has(t)).slice(0, MAX_USER_MENTIONS_PER_POST);
    for (const u of resolveUsers(names)) recipients.set(u.id, 'direct');
    recipients.delete(post.user_id); // never notify yourself
    if (!recipients.size) return 0;

    const insert = db.prepare('INSERT OR IGNORE INTO post_mentions (post_id, user_id, kind) VALUES (?, ?, ?)');
    const fresh = [];
    db.transaction(() => {
      for (const [userId, kind] of recipients) {
        if (insert.run(postId, userId, kind).changes === 1) fresh.push([userId, kind]);
      }
    })();

    const author = fullName(post) || 'Someone';
    for (const [userId, kind] of fresh) {
      try {
        const message = kind === 'direct'
          ? 'mentioned you in a post'
          : `mentioned ${kind === 'everyone' ? 'everyone' : GROUPS[kind].label.toLowerCase()} in a post`;
        createNotification({ userId, type: 'mention', actorId: post.user_id, targetId: post.id, message });
        if (io) io.to(`user:${userId}`).emit('new-notification', {
          userId, type: 'mention', postId: post.id, message: `${author} ${message}`,
        });
      } catch (err) {
        log.warn(`[mentions] notify failed for ${userId}: ${err.message}`); // one bad row must not stop the rest
      }
    }
    if (fresh.length) log.info(`[mentions] post ${postId}: notified ${fresh.length} resident(s)`);
    return fresh.length;
  } catch (err) {
    log.error(`[mentions] notifyPostMentions failed for post ${postId}: ${err.message}`);
    return 0;
  }
}

// A post that gets approved later (admin, AI review, auto-moderation) notifies at that moment.
setPostApprovedHook((postId) => notifyPostMentions({ postId }));

/**
 * Notify the people mentioned in a freshly saved comment (or reply).
 * Comments are not moderated and cannot be edited, so this runs once, right after saving.
 *  • groups (@everyone / @boys / @girls) only count when the commenter is an admin;
 *  • the commenter is never notified, and neither is the post's author — they already get
 *    the "commented on your post" notification, a second one would just be noise;
 *  • posts that are not approved are skipped (the notification link would not open).
 * @param {{ comment: object, post: object, actorId: string, actorRole: string, actorName: string, io?: object }} args
 *        comment = the row returned by addComment(); post = getPostById() result (camelCase)
 * @returns {number} how many people were notified
 */
function notifyCommentMentions({ comment, post, actorId, actorRole, actorName, io = _io }) {
  try {
    if (!comment || !post || (post.status && post.status !== 'approved')) return 0;
    const tokens = extractTokens(comment.content);
    if (!tokens.length) return 0;

    const recipients = new Map(); // userId → 'direct' | group name (a direct mention wins)
    if (canMentionGroups(actorRole)) {
      for (const g of tokens.filter(t => GROUP_NAMES.has(t))) {
        for (const id of groupMemberIds(g)) if (!recipients.has(id)) recipients.set(id, g);
      }
    }
    const names = tokens.filter(t => !GROUP_NAMES.has(t)).slice(0, MAX_USER_MENTIONS_PER_POST);
    for (const u of resolveUsers(names)) recipients.set(u.id, 'direct');
    recipients.delete(actorId);
    if (post.userId !== actorId) recipients.delete(post.userId); // already told "commented on your post"
    if (!recipients.size) return 0;

    const who = actorName || 'Someone';
    let sent = 0;
    for (const [userId, kind] of recipients) {
      try {
        const message = kind === 'direct'
          ? 'mentioned you in a comment'
          : `mentioned ${kind === 'everyone' ? 'everyone' : GROUPS[kind].label.toLowerCase()} in a comment`;
        createNotification({ userId, type: 'mention', actorId, targetId: post.id, message });
        if (io) io.to(`user:${userId}`).emit('new-notification', {
          userId, type: 'mention', postId: post.id, message: `${who} ${message}`,
        });
        sent++;
      } catch (err) {
        log.warn(`[mentions] comment notify failed for ${userId}: ${err.message}`); // one bad row must not stop the rest
      }
    }
    if (sent) log.info(`[mentions] comment ${comment.id} on post ${post.id}: notified ${sent} resident(s)`);
    return sent;
  } catch (err) {
    log.error(`[mentions] notifyCommentMentions failed: ${err.message}`);
    return 0;
  }
}

// ── Incident reports ───────────────────────────────────────────────────────

/**
 * Record which residents an incident report mentions. Residents only (no groups, no admins).
 * Deliberately does NOT notify them — see the file header.
 * @returns {{username:string, name:string}[]}
 */
function saveIncidentMentions(incidentId, text) {
  try {
    const names = extractTokens(text).filter(t => !GROUP_NAMES.has(t)).slice(0, MAX_INCIDENT_MENTIONS);
    const users = resolveUsers(names, { residentsOnly: true });
    if (!users.length) return [];
    const insert = db.prepare('INSERT OR IGNORE INTO incident_mentions (incident_id, user_id) VALUES (?, ?)');
    db.transaction(() => { users.forEach(u => insert.run(incidentId, u.id)); })();
    return users.map(u => ({ username: u.username, name: fullName(u) }));
  } catch (err) {
    log.error(`[mentions] saveIncidentMentions failed for incident ${incidentId}: ${err.message}`);
    return [];
  }
}

// ── Composer suggestions ───────────────────────────────────────────────────

/**
 * What the "@" picker lists.
 * @param {string} q       text typed after "@" (may be empty)
 * @param {object} viewer  req.user
 * @param {'post'|'incident'} scope  groups are offered for posts by admins only
 */
function suggest({ q, viewer, scope = 'post' }) {
  const query = String(q || '').replace(/^@/, '').trim().toLowerCase().slice(0, 40);
  const out = { groups: [], users: [] };

  if (scope === 'post' && canMentionGroups(viewer.role)) {
    for (const [name, g] of Object.entries(GROUPS)) {
      if (!query || name.startsWith(query)) {
        out.groups.push({ name, label: g.label, description: g.description, count: groupCount(name) });
      }
    }
  }

  const prefix = `${likeEscape(query)}%`;
  out.users = db.prepare(`
    SELECT username, first_name, last_name, avatar
      FROM users
     WHERE ${RESIDENT_WHERE} AND id != ?
       AND (? = '' OR lower(username) LIKE ? ESCAPE '\\'
                   OR lower(first_name) LIKE ? ESCAPE '\\'
                   OR lower(last_name)  LIKE ? ESCAPE '\\'
                   OR lower(first_name || ' ' || last_name) LIKE ? ESCAPE '\\')
     ORDER BY (lower(first_name) LIKE ? ESCAPE '\\') DESC, first_name COLLATE NOCASE, last_name COLLATE NOCASE
     LIMIT ?
  `).all(viewer.id, query, prefix, prefix, prefix, prefix, prefix, SUGGEST_LIMIT).map(u => ({
    username: u.username,
    name: fullName(u),
    avatar: u.avatar || '',
  }));
  return out;
}

module.exports = {
  GROUPS, GROUP_ROLES,
  setIo, extractTokens, canMentionGroups,
  attachMentions, attachCommentMentions, notifyPostMentions, notifyCommentMentions,
  saveIncidentMentions, suggest, blockedGroupMentions, blockedGroupMessage,
};
