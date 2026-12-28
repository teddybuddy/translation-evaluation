// Demo mode (?demo): runs the real Code.gs in the browser against an in-memory
// stand-in for Google Sheets, using the made-up files in sample-data/.
var Demo = (function () {
  var backend;

  function fakeGoogle() {
    var sheets = {}, props = {}, cache = {};
    function sheet(name) {
      var d = [];
      return {
        name: name, d: d,
        getLastRow: function () { return d.length; },
        getLastColumn: function () { return d.reduce(function (m, r) { return Math.max(m, r.length); }, 0); },
        getMaxRows: function () { return 1e6; }, getMaxColumns: function () { return 1e3; },
        setFrozenRows: function () {}, deleteRow: function (r) { d.splice(r - 1, 1); },
        deleteColumn: function (c) { d.forEach(function (r) { r.splice(c - 1, 1); }); },
        getRange: function (r, c, h, w) {
          var range = {
            setNumberFormat: function () { return range; },
            setValues: function (v) {
              if (v.length !== h || v.some(function (x) { return x.length !== w; })) throw new Error('Range size mismatch');
              v.forEach(function (row, i) {
                while (d.length < r + i) d.push([]);
                row.forEach(function (x, j) { d[r + i - 1][c + j - 1] = x; });
              });
              return range;
            },
            getValues: function () {
              return Array.from({ length: h }, function (_, i) {
                return Array.from({ length: w }, function (_, j) { var x = (d[r + i - 1] || [])[c + j - 1]; return x === undefined ? '' : x; });
              });
            }
          };
          return range;
        }
      };
    }
    var book = {
      getSheetByName: function (n) { return sheets[n] || null; },
      insertSheet: function (n) { return sheets[n] = sheet(n); },
      deleteSheet: function (s) { delete sheets[s.name]; }
    };
    return {
      sheets: sheets,
      SpreadsheetApp: { getActiveSpreadsheet: function () { return book; }, flush: function () {} },
      PropertiesService: { getScriptProperties: function () { return { getProperty: function (k) { return props[k] || null; }, setProperty: function (k, v) { props[k] = v; } }; } },
      CacheService: { getScriptCache: function () { return { get: function (k) { return k in cache ? cache[k] : null; }, put: function (k, v) { cache[k] = v; }, remove: function (k) { delete cache[k]; } }; } },
      LockService: { getScriptLock: function () { return { tryLock: function () { return true; }, releaseLock: function () {} }; } },
      ContentService: {},
      Utilities: {
        Charset: { UTF_8: 1 },
        getUuid: function () { return crypto.randomUUID(); },
        // Not cryptographic: demo only. Google's real HMAC is used once deployed.
        computeHmacSha256Signature: function (text, key) {
          var s = key + '|' + text, out = [];
          for (var k = 0; k < 8; k++) {
            var h = 2166136261 ^ Math.imul(k + 1, 0x9e3779b1);
            for (var i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
            h = Math.imul(h ^ h >>> 15, 0x85ebca6b); h ^= h >>> 13;
            for (var b = 0; b < 4; b++) out.push((h >> b * 8) << 24 >> 24);
          }
          return out;
        }
      }
    };
  }

  function load(code) {
    var g = fakeGoogle(), names = Object.keys(g);
    var api = new Function(names.join(','), code + '\nreturn { handle: handle_, setup: setup, marks: marks_, writeScores: writeScores };')
      .apply(null, names.map(function (n) { return g[n]; }));
    api.sheets = g.sheets;
    return api;
  }

  async function start() {
    var get = async function (u) { var r = await fetch(u); if (!r.ok) throw new Error('Could not load ' + u); return r; };
    var api = load(await (await get('apps-script/Code.gs')).text());
    api.setup();
    api.sheets.Users.d.splice(1, 1,
      ['admin', 'Demo administrator', 'admin', '*', 'demo', '', '', 'yes'],
      ['expert1', 'Demo expert 1', 'evaluator', 'assamese, hindi, urdu', 'demo', '', '', 'yes'],
      ['expert2', 'Demo expert 2', 'evaluator', '*', 'demo', '', '', 'yes']);
    var fetchFile = async function (path) {
      var file = new File([await (await get('sample-data/' + path)).blob()], path.split('/').pop());
      file.path = path;
      return file;
    };
    var bidders = await Promise.all(['alphatrans', 'betalingo', 'gammatext'].map(async function (v) {
      return { name: v, files: await Promise.all(['english_assamese', 'hindi_assamese', 'english_hindi', 'english_urdu'].map(function (p) { return fetchFile('vendor_outputs/' + v + '/vendor_' + p + '.csv'); })) };
    }));
    var texts = ['source/source_english.csv', 'source/source_hindi.csv', 'reference/reference_assamese.csv', 'reference/reference_urdu.csv'];
    var found = await Importer.scan(await Promise.all(texts.map(fetchFile)), bidders);
    var admin = api.handle({ action: 'login', username: 'admin', password: 'demo' }).token;
    for (var pair of Importer.build(found).pairs) {
      pair.vendors.forEach(function (v) {
        api.handle({ action: 'addBidder', token: admin, source: pair.source, target: pair.target, bidder: v, rows: Importer.rowsFor(pair, v) });
      });
    }
    // One expert has already finished, so the dashboard has something to show.
    var ex = api.handle({ action: 'login', username: 'expert2', password: 'demo' }).token;
    api.handle({ action: 'detail', token: admin, pair: 'english_hindi' });
    api.handle({ action: 'pairs', token: ex }).forEach(function (p) {
      var quality = {};
      api.handle({ action: 'detail', token: admin, pair: p.pair }).questions.forEach(function (q) {
        q.cells.forEach(function (c, i) { quality[q.qid + '|' + c.text] = [5, 4, 3][i]; });
      });
      api.handle({ action: 'load', token: ex, pair: p.pair }).questions.forEach(function (q, n) {
        api.handle({ action: 'save', token: ex, pair: p.pair, qid: q.qid, ratings: q.items.map(function (t) {
          var s = quality[q.qid + '|' + t.text];
          return { key: t.key, a: s, f: n ? s : Math.max(1, s - 1), comment: '' };
        }) });
      });
    });
    return api;
  }

  return {
    load: load,
    call: async function (req) {
      backend = backend || start();
      return JSON.parse(JSON.stringify((await backend).handle(JSON.parse(JSON.stringify(req)))));
    }
  };
})();
