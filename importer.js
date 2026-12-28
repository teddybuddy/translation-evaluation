// Reads bidder CSV files in the browser and lines them up question by question.
var Importer = (function () {
  function decode(buf) {
    var b = new Uint8Array(buf);
    if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder('utf-16le').decode(buf);
    if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder('utf-16be').decode(buf);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch (e) {
      throw new Error('not saved as Unicode. In Excel choose "CSV UTF-8" and save again.');
    }
  }

  function parse(text) {
    var first = text.split(/\r?\n/, 1)[0], sep = ',';
    [';', '\t'].forEach(function (s) { if (first.split(s).length > first.split(sep).length) sep = s; });
    var rows = [], row = [], cell = '', quoted = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (c === '"' && cell === '') quoted = true;
      else if (c === sep) { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row); row = []; cell = '';
      } else cell += c;
    }
    if (quoted) throw new Error('has an unclosed quotation mark.');
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(function (r) { return r.some(function (x) { return x.trim(); }); });
  }

  // codefork_english_hindi.csv -> { prefix: codefork, source: english, target: hindi }
  function fromName(name) {
    var m = /^(?:(.*?)[_\-\s]+)?(english|hindi|eng|hin|en|hi)[_\-\s]+(?:to[_\-\s]+)?(.+)$/i.exec(name.replace(/\.csv$/i, '').trim());
    if (!m) return null;
    var full = function (s) {
      s = s.toLowerCase().replace(/[_\-\s]+/g, ' ').trim();
      return { en: 'english', eng: 'english', hi: 'hindi', hin: 'hindi' }[s] || s;
    };
    return { prefix: m[1] || '', source: full(m[2]), target: full(m[3]) };
  }

  function columns(head, source, target) {
    var h = head.map(function (x) { return x.toLowerCase().replace(/[^\p{L}\p{N}#]+/gu, ' ').trim(); });
    var find = function (re, lang) {
      var i = h.findIndex(function (x) { return re.test(x); });
      return i >= 0 || !lang ? i : h.findIndex(function (x) { return x.split(' ').join('').indexOf(lang.replace(/ /g, '')) >= 0; });
    };
    var c = {
      id: find(/^(id|qid|#|no|index|(s|sr|sl|serial) ?(no|number)|(q|question|sentence|source|segment) ?(id|no|number))$/),
      source: find(/^(source|src|input|original|question|sentence)( ?(text|sentence|segment))?$/, source),
      target: find(/^(target|tgt|output|translation|translated|hypothesis|mt)( ?(text|sentence|output|segment))?$/, target)
    };
    if (c.source < 0 || c.target < 0 || c.source === c.target) {
      throw new Error('needs a header row with "source" and "translation" columns. Found: ' + head.join(', '));
    }
    return c;
  }

  function same(a, b) {
    var n = function (s) { return s.normalize('NFC').replace(/\s+/g, ' ').trim(); };
    return n(a) === n(b);
  }

  // files: File objects from a folder picker. Returns { pairs, errors, warnings }.
  async function read(files) {
    var errors = [], warnings = [], parsed = [];
    var list = files.filter(function (f) { return /\.csv$/i.test(f.name); });
    if (!list.length) errors.push('No .csv files were found in that folder.');
    var folderOf = function (f) { return (f.webkitRelativePath || f.path || '').split('/').slice(-2, -1)[0] || ''; };
    var folders = new Set(list.map(function (f) { return (f.webkitRelativePath || f.path || '').split('/').slice(0, -1).join('/'); }));
    for (var f of list) {
      try {
        var n = fromName(f.name);
        if (!n) throw new Error('name should look like bidder_english_tamil.csv.');
        if (n.source === n.target) throw new Error('has the same source and target language.');
        // One flat folder: the bidder is in the file name. Otherwise it is the folder name.
        var vendor = (folders.size === 1 && n.prefix) || folderOf(f) || n.prefix;
        if (!vendor) throw new Error('has no bidder folder or bidder name.');
        var rows = parse(decode(await f.arrayBuffer())), c = columns(rows[0] || [], n.source, n.target), seen = new Set();
        var data = rows.slice(1).map(function (r, i) {
          var id = c.id >= 0 ? (r[c.id] || '').trim() : String(i + 1);
          if (!id) throw new Error('has no id on data row ' + (i + 1) + '.');
          if (seen.has(id)) throw new Error('repeats question id ' + id + '.');
          seen.add(id);
          return { id: id, source: r[c.source] || '', target: r[c.target] || '' };
        });
        if (!data.length) throw new Error('has no data rows.');
        parsed.push({ vendor: vendor, source: n.source, target: n.target, data: data });
      } catch (e) {
        errors.push((f.webkitRelativePath || f.path || f.name) + ' ' + e.message);
      }
    }
    var vendorsAll = [...new Set(parsed.map(function (p) { return p.vendor; }))].sort();
    var groups = new Map();
    parsed.forEach(function (p) {
      var k = p.source + '_' + p.target;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(p);
    });
    var pairs = [...groups].sort(function (a, b) { return a[0] < b[0] ? -1 : 1; }).map(function (g) {
      var k = g[0], items = g[1].sort(function (a, b) { return a.vendor < b.vendor ? -1 : 1; });
      var vendors = items.map(function (p) { return p.vendor; }), rows = new Map(), missing = 0;
      if (new Set(vendors).size !== vendors.length) errors.push(k + ': a bidder has more than one file for this pair.');
      items.forEach(function (p, i) {
        var differs = [];
        p.data.forEach(function (d) {
          var r = rows.get(d.id);
          if (!r) rows.set(d.id, r = [d.id, d.source].concat(vendors.map(function () { return ''; })));
          else if (!same(r[1], d.source)) differs.push(d.id);
          r[i + 2] = d.target;
        });
        if (differs.length) errors.push(k + ': ' + p.vendor + ' has different source text from ' + vendors[0] + ' for ' + differs.length + ' question(s), first id ' + differs[0] + '. Rows may be out of order.');
      });
      rows.forEach(function (r) { r.slice(2).forEach(function (t) { if (!t.trim()) missing++; }); });
      if (missing) warnings.push(k + ': ' + missing + ' blank or missing translation(s).');
      vendorsAll.forEach(function (v) { if (vendors.indexOf(v) < 0) warnings.push(k + ': no file from ' + v + '.'); });
      return { pair: k, source: items[0].source, target: items[0].target, vendors: vendors, rows: [...rows.values()], missing: missing };
    });
    return { pairs: pairs, vendors: vendorsAll, errors: errors, warnings: warnings };
  }

  // Same seed + same ids = same sample, for every bidder and every language.
  function sample(rows, n, seed) {
    if (!n || n >= rows.length) return rows;
    var rank = function (s) {
      var h = 2166136261;
      for (var i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
      h = Math.imul(h ^ h >>> 16, 0x85ebca6b);
      h = Math.imul(h ^ h >>> 13, 0xc2b2ae35);
      return (h ^ h >>> 16) >>> 0;
    };
    var keep = new Set(rows.map(function (r) { return [rank(seed + '|' + r[0]), r[0]]; })
      .sort(function (a, b) { return a[0] - b[0]; }).slice(0, n).map(function (x) { return x[1]; }));
    return rows.filter(function (r) { return keep.has(r[0]); });
  }

  return { read: read, sample: sample, parse: parse, fromName: fromName };
})();
