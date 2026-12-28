/**
 * Translation evaluation - Google Sheets backend.
 * Paste into Extensions > Apps Script of the Google Sheet. See README.md.
 *
 * Tabs:
 *   Users                username | name | role | languages | new_password | password_hash | salt | active
 *   Pairs                one row per imported language pair
 *   Bidders              the letter experts see for each bidder. Keep this private.
 *   T_<source>_<target>  translations: qid | source | reference | one column per bidder (found by heading)
 *   R_<source>_<target>  ratings log (append only; the latest row per rater + question + bidder counts)
 *   Scores               written on demand from the "Evaluation" menu
 */
var VERSION = 5;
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
  return json_({ ok: true, data: 'Translation evaluation API is running. Version ' + VERSION });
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
    case 'imports': return imports_();
    case 'addBidder': return addBidder_(req);
    case 'removeBidder': return removeBidder_(req);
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
      vendors: JSON.parse(r[4]), missing: JSON.parse(r[5]), selection: String(r[7] || '')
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
  var cache = CacheService.getScriptCache(), key = 'tot3_' + hmac_(p.pair + '|' + sh.getRange(n, 1, 1, 1).getValues()[0][0]).slice(0, 32) + '_' + n;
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

function anyRatings_() {
  return pairs_().some(function (p) { var sh = ss_().getSheetByName('R_' + p.pair); return sh && sh.getLastRow() > 1; });
}

function letter_(i) {
  var label = '';
  do { label = String.fromCharCode(65 + i % 26) + label; i = Math.floor(i / 26) - 1; } while (i >= 0);
  return label;
}

// Until the first rating, letters are dealt again in a secret order each time a
// bidder is added, so they do not show the order of upload. After that they are
// fixed and a new bidder takes the next letter.
function addLabels_(vendors) {
  var map = readLabels_(), sh = ensureSheet_('Bidders', BIDDER_HEAD);
  var order = function (list) { return list.map(function (v) { return [hmac_('label|' + v), v]; }).sort().map(function (x) { return x[1]; }); };
  var fresh = vendors.filter(function (v, i) { return !map[v] && vendors.indexOf(v) === i; });
  if (anyRatings_()) {
    var next = 0;
    Object.keys(map).forEach(function (v) {
      var n = 0;
      map[v].split('').forEach(function (c) { n = n * 26 + c.charCodeAt(0) - 64; });
      next = Math.max(next, n);
    });
    appendRows_(sh, order(fresh).map(function (v) { map[v] = letter_(next++); return [map[v], v]; }));
    return map;
  }
  var rows = order(Object.keys(map).concat(fresh)).map(function (v, i) { map[v] = letter_(i); return [map[v], v]; });
  if (rows.length) sh.getRange(2, 1, rows.length, 2).setNumberFormat('@').setValues(rows.map(function (r) { return r.map(guard_); }));
  return map;
}

function labels_(vendors) {
  var map = readLabels_();
  if (vendors.every(function (v) { return map[v]; })) return map;
  return withLock_(function () { return addLabels_(vendors); });
}

// Column positions in a T_ tab, read from its headings.
function columns_(p, head) {
  var h = head.map(function (x) { return String(unguard_(x)); }), cols = { reference: h.indexOf('reference', 2), of: {} };
  p.vendors.forEach(function (v) {
    var c = h.indexOf(v, 2);
    if (c < 0) fail_('The tab T_' + p.pair + ' has no column for ' + v + '.');
    cols.of['_' + v] = c;
  });
  return cols;
}

function table_(p) {
  var sh = ss_().getSheetByName('T_' + p.pair);
  var all = sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
  return { cols: columns_(p, all[0]), rows: all.slice(1).map(function (r) { return r.map(unguard_); }) };
}

function reference_(row, cols) { return cols.reference < 0 ? '' : String(row[cols.reference]); }

// Names a bidder without revealing it, so a rating cannot land on another one.
function key_(vendor) { return hmac_('key|' + vendor).slice(0, 16); }

// Bidders of a pair in label order: [{ label, vendor, key, column }].
function labelled_(p, cols) {
  var map = labels_(p.vendors);
  return p.vendors.map(function (v) { return { label: map[v], vendor: v, key: key_(v), column: cols.of['_' + v] }; })
    .sort(function (a, b) { return a.label.length - b.label.length || (a.label < b.label ? -1 : 1); });
}

function load_(user, req) {
  var p = pair_(req.pair);
  if (!covers_(user, p.target)) fail_('This language is not assigned to you.');
  var mine = {}, t = table_(p), bidders = labelled_(p, t.cols);
  latest_(p).forEach(function (x) {
    if (x.rater === user.username) mine[JSON.stringify([x.qid, x.vendor])] = x;
  });
  return {
    pair: p.pair, source: p.source, target: p.target,
    questions: t.rows.map(function (r) {
      var qid = String(r[0]), items = [];
      bidders.forEach(function (b) {
        var text = String(r[b.column]);
        if (!text.trim()) return;
        var m = mine[JSON.stringify([qid, b.vendor])];
        items.push({ slot: b.label, key: b.key, text: text, a: m ? m.a : 0, f: m ? m.f : 0, comment: m ? m.comment : '' });
      });
      return { qid: qid, source: String(r[1]), reference: reference_(r, t.cols), items: items };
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
  var cols = columns_(p, sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0]);
  var bidders = {}, now = new Date().toISOString(), seen = {};
  p.vendors.forEach(function (v) { bidders['_' + key_(v)] = { vendor: v, column: cols.of['_' + v] }; });
  var valid = function (n) { return n === 1 || n === 2 || n === 3 || n === 4 || n === 5; };
  var rows = (req.ratings || []).map(function (x) {
    if (!x.key) fail_('This page is out of date. Reload it and try again.');
    var b = bidders['_' + x.key];
    if (!b || seen[x.key] || !String(row[b.column]).trim()) fail_('Unknown translation.');
    if (!valid(x.a) || !valid(x.f)) fail_('Ratings must be whole numbers from 1 to 5.');
    seen[x.key] = true;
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
  var p = pair_(req.pair), by = {}, names = labels_(p.vendors), t = table_(p);
  latest_(p).forEach(function (x) {
    var k = JSON.stringify([x.qid, x.vendor]);
    (by[k] || (by[k] = [])).push({ rater: x.rater, a: x.a, f: x.f, comment: x.comment });
  });
  return {
    pair: p.pair, source: p.source, target: p.target, vendors: p.vendors,
    labels: p.vendors.map(function (v) { return names[v]; }),
    questions: t.rows.map(function (r) {
      return {
        qid: String(r[0]), source: String(r[1]), reference: reference_(r, t.cols),
        cells: p.vendors.map(function (v) {
          return { text: String(r[t.cols.of['_' + v]]), ratings: by[JSON.stringify([String(r[0]), v])] || [] };
        })
      };
    })
  };
}

function writeColumn_(sh, col, values) {
  var need = col - sh.getMaxColumns();
  if (need > 0) sh.insertColumnsAfter(sh.getMaxColumns(), need);
  sh.getRange(1, col, values.length, 1).setNumberFormat('@').setValues(values.map(function (v) { return [guard_(v)]; }));
}

function pairRow_(id) {
  var at = -1;
  readRows_(ss_().getSheetByName('Pairs')).forEach(function (r, i) { if (String(r[0]) === id) at = i + 2; });
  return at;
}

function updatePair_(p) {
  ss_().getSheetByName('Pairs').getRange(pairRow_(p.pair), 5, 1, 2).setNumberFormat('@').setValues([[JSON.stringify(p.vendors), JSON.stringify(p.missing)]]);
}

// What is already in the Sheet: bidders, and the question ids every new bidder must use.
function imports_() {
  var pairs = pairs_(), by = {}, names = [];
  pairs.forEach(function (p) {
    var t = totals_(p);
    p.vendors.forEach(function (v) {
      if (!by['_' + v]) { by['_' + v] = { bidder: v, pairs: [], rated: false }; names.push(v); }
      by['_' + v].pairs.push(p.pair);
      if (t.v[v]) by['_' + v].rated = true;
    });
  });
  var map = names.length ? labels_(names) : {}, first = pairs[0], ids = [];
  if (first) {
    var sh = ss_().getSheetByName('T_' + first.pair);
    ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map(function (r) { return String(unguard_(r[0])); });
  }
  return {
    selection: first ? first.selection : '', ids: ids,
    bidders: names.sort().map(function (v) { by['_' + v].label = map[v]; return by['_' + v]; })
  };
}

// Adds one bidder's translations for one language pair. rows: [id, source, reference, translation].
function addBidder_(req) {
  var src = String(req.source || '').toLowerCase().trim(), tgt = String(req.target || '').toLowerCase().trim(), id = src + '_' + tgt;
  var name = String(req.bidder || '').replace(/\s+/g, ' ').trim(), rows = req.rows;
  if (!src || !tgt || !rows || !rows.length) fail_('Nothing to import.');
  if (!name || name.length > 100) fail_('Type a bidder name of up to 100 characters.');
  if (name.toLowerCase() === 'reference') fail_('"reference" cannot be used as a bidder name.');
  var byId = {}, blank = 0;
  rows.forEach(function (r) {
    if (r.length !== 4) fail_('Malformed row in ' + id + '.');
    if (byId['_' + r[0]]) fail_('Duplicate question id ' + r[0] + ' in ' + id + '.');
    byId['_' + r[0]] = r;
    if (!String(r[3]).trim()) blank++;
  });
  return withLock_(function () {
    // "acme" and "Acme" are the same bidder: keep the spelling used first.
    Object.keys(readLabels_()).forEach(function (v) { if (v.toLowerCase() === name.toLowerCase()) name = v; });
    var p = pairs_().filter(function (x) { return x.pair === id; })[0], replaced = false;
    if (!p) {
      var old = ss_().getSheetByName('T_' + id);
      if (old) ss_().deleteSheet(old);
      appendRows_(ensureSheet_('T_' + id, ['qid', 'source', 'reference', name]), rows);
      var missing = {};
      if (blank) missing[name] = blank;
      appendRows_(ensureSheet_('Pairs', PAIR_HEAD), [[id, src, tgt, rows.length, JSON.stringify([name]), JSON.stringify(missing), new Date().toISOString(), String(req.selection || 'all questions')]]);
    } else {
      var t = table_(p), sh = ss_().getSheetByName('T_' + id);
      var same = function (a, b) { return String(a).replace(/\s+/g, ' ').trim() === String(b).replace(/\s+/g, ' ').trim(); };
      if (t.rows.length !== rows.length || t.rows.some(function (r) { return !byId['_' + r[0]]; })) fail_('The questions differ from those already imported for ' + id + '.');
      t.rows.forEach(function (r) { if (!same(r[1], byId['_' + r[0]][1])) fail_('The source text of question ' + r[0] + ' differs from the one already imported for ' + id + '.'); });
      replaced = p.vendors.indexOf(name) >= 0;
      if (replaced && latest_(p).some(function (x) { return x.vendor === name; })) fail_(name + ' already has ratings for ' + id + ', so its translations are locked.');
      // Only this bidder's column is written. Other bidders are not touched.
      writeColumn_(sh, replaced ? t.cols.of['_' + name] + 1 : sh.getLastColumn() + 1, [name].concat(t.rows.map(function (r) { return byId['_' + r[0]][3]; })));
      if (t.cols.reference >= 0 && t.rows.some(function (r) { return !reference_(r, t.cols) && byId['_' + r[0]][2]; })) {
        writeColumn_(sh, t.cols.reference + 1, ['reference'].concat(t.rows.map(function (r) { return reference_(r, t.cols) || byId['_' + r[0]][2]; })));
      }
      if (!replaced) p.vendors.push(name);
      delete p.missing[name];
      if (blank) p.missing[name] = blank;
      updatePair_(p);
    }
    addLabels_([name]);
    return { pair: id, bidder: name, questions: rows.length, missing: blank, replaced: replaced };
  });
}

// Undoes an import, for example after a mistyped name. Refused once the bidder has ratings.
function removeBidder_(req) {
  var name = String(req.bidder || '');
  return withLock_(function () {
    var mine = pairs_().filter(function (p) { return p.vendors.indexOf(name) >= 0; });
    if (!mine.length) fail_('Unknown bidder.');
    mine.forEach(function (p) {
      if (latest_(p).some(function (x) { return x.vendor === name; })) fail_(name + ' already has ratings, so it cannot be removed.');
    });
    mine.forEach(function (p) {
      var sh = ss_().getSheetByName('T_' + p.pair);
      if (p.vendors.length === 1) {
        ss_().getSheetByName('Pairs').deleteRow(pairRow_(p.pair));
        ss_().deleteSheet(sh);
        return;
      }
      var col = table_(p).cols.of['_' + name] + 1;
      p.vendors.splice(p.vendors.indexOf(name), 1);
      delete p.missing[name];
      updatePair_(p);
      sh.deleteColumn(col);
    });
    var labels = ss_().getSheetByName('Bidders');
    readRows_(labels).map(function (r, i) { return String(r[1]) === name ? i + 2 : 0; }).filter(Boolean).reverse().forEach(function (r) { labels.deleteRow(r); });
    addLabels_([]);
    return { removed: name, pairs: mine.length };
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
