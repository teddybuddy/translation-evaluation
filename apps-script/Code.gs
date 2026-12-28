/**
 * Translation evaluation - Google Sheets backend.
 * Paste into Extensions > Apps Script of the Google Sheet. See README.md.
 *
 * Tabs:
 *   Users                username | name | role | languages | new_password | password_hash | salt | active
 *   Pairs                one row per imported language pair
 *   Bidders              the letter experts see for each bidder. Keep this private.
 *   T_<source>_<target>  translations: qid | source | one column per bidder | reference
 *   R_<source>_<target>  ratings log (append only; the latest row per rater + question + bidder counts)
 *   Scores               written on demand from the "Evaluation" menu
 */
var SESSION_HOURS = 12;
var USER_HEAD = ['username', 'name', 'role', 'languages', 'new_password', 'password_hash', 'salt', 'active'];
var PAIR_HEAD = ['pair', 'source', 'target', 'questions', 'vendors', 'missing', 'imported_at', 'selection'];
var BIDDER_HEAD = ['label', 'bidder'];
var RATING_HEAD = ['timestamp', 'rater', 'qid', 'bidder', 'adequacy', 'fluency', 'comment'];

/* ---------- entry points ---------- */

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Evaluation')
    .addItem('1. Set up this sheet', 'setup')
    .addItem('Refresh Scores tab', 'writeScores')
    .addToUi();
}

function doGet() {
  return json_({ ok: true, data: 'Translation evaluation API is running.' });
}

function doPost(e) {
  try {
    return json_({ ok: true, data: handle_(JSON.parse(e.postData.contents)) });
  } catch (err) {
    return json_({ ok: false, code: err.code || 'error', error: String(err.message || err) });
  }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function setup() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SECRET')) {
    props.setProperty('SECRET', Utilities.getUuid() + Utilities.getUuid());
  }
  var users = ensureSheet_('Users', USER_HEAD);
  ensureSheet_('Pairs', PAIR_HEAD);
  if (users.getLastRow() < 2) {
    appendRows_(users, [['admin', 'Administrator', 'admin', '*', Utilities.getUuid().slice(0, 13), '', '', 'yes']]);
  }
}

function handle_(req) {
  if (req.action === 'login') return login_(req);
  var user = auth_(req.token);
  switch (req.action) {
    case 'pairs': return pairsFor_(user);
    case 'load': return load_(user, req);
    case 'save': return save_(user, req);
  }
  if (user.role !== 'admin') fail_('Administrators only.');
  switch (req.action) {
    case 'dashboard': return dashboard_();
    case 'detail': return detail_(req);
    case 'import': return import_(req);
  }
  fail_('Unknown action.');
}

/* ---------- sheet helpers ---------- */

function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }

function fail_(msg, code) {
  var e = new Error(msg);
  if (code) e.code = code;
  throw e;
}

function ensureSheet_(name, head) {
  var sh = ss_().getSheetByName(name);
  if (sh) return sh;
  sh = ss_().insertSheet(name);
  appendRows_(sh, [head]);
  sh.setFrozenRows(1);
  return sh;
}

// Text beginning with = + - @ or ' could be read as a formula. A zero-width
// space keeps it as plain text; it is removed again on reading.
function guard_(v) {
  return typeof v === 'string' && /^[=+\-@'\u200B]/.test(v) ? '\u200B' + v : v;
}
function unguard_(v) {
  return typeof v === 'string' && v.charAt(0) === '\u200B' ? v.slice(1) : v;
}

function appendRows_(sh, rows) {
  if (!rows.length) return;
  var start = sh.getLastRow() + 1, width = rows[0].length;
  var needRows = start + rows.length - 1 - sh.getMaxRows();
  if (needRows > 0) sh.insertRowsAfter(sh.getMaxRows(), needRows);
  var needCols = width - sh.getMaxColumns();
  if (needCols > 0) sh.insertColumnsAfter(sh.getMaxColumns(), needCols);
  sh.getRange(start, 1, rows.length, width)
    .setNumberFormat('@')
    .setValues(rows.map(function (r) { return r.map(guard_); }));
}

function readRows_(sh) {
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
    .map(function (r) { return r.map(unguard_); });
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) fail_('The server is busy. Please try again.');
  try {
    var out = fn();
    SpreadsheetApp.flush();
    return out;
  } finally {
    lock.releaseLock();
  }
}

/* ---------- login ---------- */

function secret_() {
  var s = PropertiesService.getScriptProperties().getProperty('SECRET');
  if (!s) fail_('Run "Set up this sheet" from the Evaluation menu first.');
  return s;
}

function hmac_(text) {
  return Utilities.computeHmacSha256Signature(text, secret_(), Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}

function hashPassword_(password, salt) {
  var h = salt + '|' + password;
  for (var i = 0; i < 50; i++) h = hmac_(h);
  return h;
}

function users_() {
  return readRows_(ss_().getSheetByName('Users')).map(function (r, i) {
    return {
      row: i + 2,
      username: String(r[0]).trim().toLowerCase(),
      name: String(r[1] || r[0]),
      role: String(r[2]).trim().toLowerCase() === 'admin' ? 'admin' : 'evaluator',
      languages: String(r[3]).toLowerCase().split(/[,;]/).map(function (s) { return s.trim(); }).filter(String),
      newPassword: String(r[4]),
      hash: String(r[5]),
      salt: String(r[6]),
      active: !/^(no|n|false|0)$/i.test(String(r[7]).trim())
    };
  }).filter(function (u) { return u.username; });
}

// Passwords typed into new_password are hashed, then cleared, at the next login.
function hashPending_(list) {
  if (!list.some(function (u) { return u.newPassword; })) return list;
  return withLock_(function () {
    var sh = ss_().getSheetByName('Users');
    var fresh = users_();
    fresh.forEach(function (u) {
      if (!u.newPassword) return;
      u.salt = Utilities.getUuid();
      u.hash = hashPassword_(u.newPassword, u.salt);
      u.newPassword = '';
      sh.getRange(u.row, 5, 1, 3).setNumberFormat('@').setValues([['', u.hash, u.salt]]);
    });
    return fresh;
  });
}

function login_(req) {
  var name = String(req.username || '').trim().toLowerCase();
  var cache = CacheService.getScriptCache(), key = 'fail_' + hmac_(name).slice(0, 32);
  var fails = Number(cache.get(key) || 0);
  if (fails >= 10) fail_('Too many failed attempts. Try again in 10 minutes.');
  var u = hashPending_(users_()).filter(function (x) { return x.username === name; })[0];
  if (!u || !u.active || !u.hash || hashPassword_(String(req.password || ''), u.salt) !== u.hash) {
    cache.put(key, String(fails + 1), 600);
    fail_('Wrong username or password.');
  }
  cache.remove(key);
  var exp = Date.now() + SESSION_HOURS * 3600000;
  return {
    token: exp + '.' + encodeURIComponent(u.username) + '.' + sign_(exp, u),
    user: { username: u.username, name: u.name, role: u.role }
  };
}

function sign_(exp, u) { return hmac_('session|' + exp + '|' + u.username + '|' + u.hash); }

function auth_(token) {
  var m = /^(\d+)\.(.+)\.([0-9a-f]{64})$/.exec(String(token || ''));
  if (m && Number(m[1]) > Date.now()) {
    var name = decodeURIComponent(m[2]);
    var u = users_().filter(function (x) { return x.username === name; })[0];
    if (u && u.active && u.hash && sign_(m[1], u) === m[3]) return u;
  }
  fail_('Your session has ended. Please log in again.', 'auth');
}

function covers_(user, target) {
  return user.languages.indexOf('*') >= 0 || user.languages.indexOf(target) >= 0;
}

/* ---------- pairs and ratings ---------- */

function pairs_() {
  return readRows_(ss_().getSheetByName('Pairs')).map(function (r) {
    return {
      pair: String(r[0]), source: String(r[1]), target: String(r[2]), questions: Number(r[3]),
      vendors: JSON.parse(r[4]), missing: JSON.parse(r[5])
    };
  });
}

function pair_(id) {
  var p = pairs_().filter(function (x) { return x.pair === id; })[0];
  if (!p) fail_('Unknown language pair.');
  return p;
}

function expected_(p, vendor) { return p.questions - (p.missing[vendor] || 0); }

// Latest rating per rater + question + bidder.
function latest_(p) {
  var map = {};
  readRows_(ss_().getSheetByName('R_' + p.pair)).forEach(function (r) {
    map[JSON.stringify([String(r[1]), String(r[2]), String(r[3])])] = {
      at: String(r[0]), rater: String(r[1]), qid: String(r[2]), vendor: String(r[3]),
      a: Number(r[4]), f: Number(r[5]), comment: String(r[6])
    };
  });
  return Object.keys(map).map(function (k) { return map[k]; });
}

// Totals per pair, cached. The log only grows, so its length identifies its state.
function totals_(p) {
  var sh = ss_().getSheetByName('R_' + p.pair);
  var n = sh ? sh.getLastRow() : 0;
  if (n < 2) return { v: {}, r: {}, last: {} };
  var cache = CacheService.getScriptCache(), key = 'tot2_' + hmac_(p.pair).slice(0, 32) + '_' + n;
  var hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  var t = { v: {}, r: {}, last: {} };
  latest_(p).forEach(function (x) {
    var v = t.v[x.vendor] || (t.v[x.vendor] = [0, 0]);
    v[0] += x.a + x.f;
    v[1] += 2;
    var r = t.r[x.rater] || (t.r[x.rater] = {});
    r[x.vendor] = (r[x.vendor] || 0) + 1;
    if (!(t.last[x.rater] > x.at)) t.last[x.rater] = x.at;
  });
  cache.put(key, JSON.stringify(t), 600);
  return t;
}

/** Marks from whole-number totals, so no rounding can move a score across a slab. */
function marks_(sum, count) {
  if (!count) return null;
  if (2 * sum >= 9 * count) return 15; // average >= 4.5
  if (sum >= 4 * count) return 10;     // average >= 4.0
  if (2 * sum >= 7 * count) return 5;  // average >= 3.5
  return 0;
}

/* ---------- evaluators ---------- */

function pairsFor_(user) {
  return pairs_().filter(function (p) { return covers_(user, p.target); }).map(function (p) {
    var mine = totals_(p).r[user.username] || {}, done = 0, total = 0;
    p.vendors.forEach(function (v) { done += mine[v] || 0; total += expected_(p, v); });
    return { pair: p.pair, source: p.source, target: p.target, questions: p.questions, done: done, total: total };
  });
}

// Fixed letter for each bidder: { bidder: 'A' }. New bidders are added in an
// order based on the secret, so letters do not follow the alphabet.
function readLabels_() {
  var map = {};
  readRows_(ss_().getSheetByName('Bidders')).forEach(function (r) { map[String(r[1])] = String(r[0]); });
  return map;
}

function addLabels_(vendors) {
  var map = readLabels_(), n = Object.keys(map).length;
  var fresh = vendors.filter(function (v) { return !map[v]; }).map(function (v) { return [hmac_('label|' + v), v]; }).sort();
  appendRows_(ensureSheet_('Bidders', BIDDER_HEAD), fresh.map(function (x) {
    var i = n++, label = '';
    do { label = String.fromCharCode(65 + i % 26) + label; i = Math.floor(i / 26) - 1; } while (i >= 0);
    map[x[1]] = label;
    return [label, x[1]];
  }));
  return map;
}

function labels_(vendors) {
  var map = readLabels_();
  if (vendors.every(function (v) { return map[v]; })) return map;
  return withLock_(function () { return addLabels_(vendors); });
}

// Bidders of a pair in label order: [{ label, vendor, column }].
function labelled_(p) {
  var map = labels_(p.vendors);
  return p.vendors.map(function (v, i) { return { label: map[v], vendor: v, column: i + 2 }; })
    .sort(function (a, b) { return a.label.length - b.label.length || (a.label < b.label ? -1 : 1); });
}

function load_(user, req) {
  var p = pair_(req.pair);
  if (!covers_(user, p.target)) fail_('This language is not assigned to you.');
  var mine = {}, bidders = labelled_(p);
  latest_(p).forEach(function (x) {
    if (x.rater === user.username) mine[JSON.stringify([x.qid, x.vendor])] = x;
  });
  return {
    pair: p.pair, source: p.source, target: p.target,
    questions: readRows_(ss_().getSheetByName('T_' + p.pair)).map(function (r) {
      var qid = String(r[0]), items = [];
      bidders.forEach(function (b) {
        var text = String(r[b.column]);
        if (!text.trim()) return;
        var m = mine[JSON.stringify([qid, b.vendor])];
        items.push({ slot: b.label, text: text, a: m ? m.a : 0, f: m ? m.f : 0, comment: m ? m.comment : '' });
      });
      return { qid: qid, source: String(r[1]), reference: String(r[p.vendors.length + 2] || ''), items: items };
    })
  };
}

function save_(user, req) {
  var p = pair_(req.pair), qid = String(req.qid);
  if (!covers_(user, p.target)) fail_('This language is not assigned to you.');
  // Reads the id column and one row only: the tab can hold several megabytes of text.
  var sh = ss_().getSheetByName('T_' + p.pair), at = -1;
  sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().forEach(function (r, i) { if (String(unguard_(r[0])) === qid) at = i; });
  if (at < 0) fail_('Unknown question.');
  var row = sh.getRange(at + 2, 1, 1, sh.getLastColumn()).getValues()[0].map(unguard_);
  var bidders = {}, now = new Date().toISOString(), seen = {};
  labelled_(p).forEach(function (b) { bidders['_' + b.label] = b; });
  var valid = function (n) { return n === 1 || n === 2 || n === 3 || n === 4 || n === 5; };
  var rows = (req.ratings || []).map(function (x) {
    var b = bidders['_' + x.slot];
    if (!b || seen[x.slot] || !String(row[b.column]).trim()) fail_('Unknown translation.');
    if (!valid(x.a) || !valid(x.f)) fail_('Ratings must be whole numbers from 1 to 5.');
    seen[x.slot] = true;
    return [now, user.username, qid, b.vendor, x.a, x.f, String(x.comment || '').slice(0, 2000)];
  });
  if (rows.length) {
    withLock_(function () { appendRows_(ensureSheet_('R_' + p.pair, RATING_HEAD), rows); });
  }
  return { saved: rows.length };
}

/* ---------- administrators ---------- */

function dashboard_() {
  var raters = users_().filter(function (u) { return u.active && u.role === 'evaluator'; });
  var vendors = [], languages = {}, cells = {}, progress = [];
  var pairs = pairs_();
  pairs.forEach(function (p) {
    var t = totals_(p);
    var assigned = raters.filter(function (u) { return covers_(u, p.target); });
    var lang = languages[p.target] || (languages[p.target] = { language: p.target, raters: assigned.length, questions: 0 });
    lang.questions += p.questions;
    p.vendors.forEach(function (v) {
      if (vendors.indexOf(v) < 0) vendors.push(v);
      var row = cells[v] || (cells[v] = {});
      var c = row[p.target] || (row[p.target] = { sum: 0, count: 0, done: 0, expected: 0, missing: 0, parts: {} });
      var s = t.v[v] || [0, 0];
      c.sum += s[0];
      c.count += s[1];
      c.parts[p.source] = s[1] ? s[0] / s[1] : null;
      c.missing += p.missing[v] || 0;
      c.expected += expected_(p, v) * assigned.length;
      assigned.forEach(function (u) { c.done += (t.r[u.username] || {})[v] || 0; });
    });
    assigned.forEach(function (u) {
      var done = 0, total = 0, mine = t.r[u.username] || {};
      p.vendors.forEach(function (v) { done += mine[v] || 0; total += expected_(p, v); });
      progress.push({ username: u.username, rater: u.name, last: t.last[u.username] || '', pair: p.pair, source: p.source, target: p.target, done: done, total: total });
    });
  });
  vendors.sort();
  var names = vendors.length ? labels_(vendors) : {};
  var langs = Object.keys(languages).sort().map(function (k) { return languages[k]; });
  return {
    generated: new Date().toISOString(),
    pairs: pairs.map(function (p) { return { pair: p.pair, source: p.source, target: p.target }; }),
    languages: langs,
    progress: progress,
    bidders: vendors.map(function (v) {
      var total = 0;
      var out = langs.map(function (l) {
        var c = cells[v][l.language];
        if (!c) return null;
        var m = marks_(c.sum, c.count);
        total += m || 0;
        return {
          average: c.count ? c.sum / c.count : null, marks: m, done: c.done, expected: c.expected,
          missing: c.missing, parts: c.parts, complete: c.expected > 0 && c.done >= c.expected
        };
      });
      return { bidder: v, label: names[v], total: total, cells: out };
    })
  };
}

function detail_(req) {
  var p = pair_(req.pair), by = {}, names = labels_(p.vendors);
  latest_(p).forEach(function (x) {
    var k = JSON.stringify([x.qid, x.vendor]);
    (by[k] || (by[k] = [])).push({ rater: x.rater, a: x.a, f: x.f, comment: x.comment });
  });
  return {
    pair: p.pair, source: p.source, target: p.target, vendors: p.vendors,
    labels: p.vendors.map(function (v) { return names[v]; }),
    questions: readRows_(ss_().getSheetByName('T_' + p.pair)).map(function (r) {
      return {
        qid: String(r[0]), source: String(r[1]), reference: String(r[p.vendors.length + 2] || ''),
        cells: p.vendors.map(function (v, i) {
          return { text: String(r[2 + i]), ratings: by[JSON.stringify([String(r[0]), v])] || [] };
        })
      };
    })
  };
}

function import_(req) {
  var src = String(req.source).toLowerCase().trim(), tgt = String(req.target).toLowerCase().trim();
  var vendors = req.vendors, rows = req.rows, id = src + '_' + tgt;
  if (!src || !tgt || !vendors || !vendors.length || !rows || !rows.length) fail_('Nothing to import.');
  var ids = {}, missing = {};
  rows.forEach(function (r) {
    if (r.length !== vendors.length + 3) fail_('Malformed row in ' + id + '.');
    if (ids['q' + r[0]]) fail_('Duplicate question id ' + r[0] + ' in ' + id + '.');
    ids['q' + r[0]] = true;
    vendors.forEach(function (v, i) { if (!String(r[i + 2]).trim()) missing[v] = (missing[v] || 0) + 1; });
  });
  return withLock_(function () {
    var ratings = ss_().getSheetByName('R_' + id);
    if (ratings && ratings.getLastRow() > 1) {
      fail_('Ratings already exist for ' + id + ', so its translations are locked. Delete the tab R_' + id + ' first to start again.');
    }
    addLabels_(vendors);
    var old = ss_().getSheetByName('T_' + id);
    if (old) ss_().deleteSheet(old);
    appendRows_(ensureSheet_('T_' + id, ['qid', 'source'].concat(vendors, ['reference'])), rows);
    var sh = ensureSheet_('Pairs', PAIR_HEAD);
    readRows_(sh).forEach(function (r, i) { if (String(r[0]) === id) sh.deleteRow(i + 2); });
    appendRows_(sh, [[id, src, tgt, rows.length, JSON.stringify(vendors), JSON.stringify(missing), new Date().toISOString(), String(req.selection || 'all questions')]]);
    return { pair: id, questions: rows.length, vendors: vendors.length, missing: missing };
  });
}

function writeScores() {
  var d = dashboard_(), rows = [['bidder', 'language', 'average (unrounded)', 'marks', 'rated', 'expected', 'missing translations', 'status']];
  d.bidders.forEach(function (b) {
    b.cells.forEach(function (c, i) {
      if (c) {
        rows.push([b.bidder, d.languages[i].language, c.average === null ? '' : c.average, c.marks === null ? '' : c.marks,
          c.done, c.expected, c.missing, c.complete ? 'final' : 'provisional']);
      }
    });
  });
  var sh = ss_().getSheetByName('Scores');
  if (sh) ss_().deleteSheet(sh);
  sh = ensureSheet_('Scores', rows[0]);
  rows = rows.slice(1);
  appendRows_(sh, rows);
  // Keep the figures numeric so they can be used in formulas.
  if (rows.length) sh.getRange(2, 3, rows.length, 5).setNumberFormat('General').setValues(rows.map(function (r) { return r.slice(2, 7); }));
}
