// Reads source, reference and bidder CSV files in the browser and lines them up by question id.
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

  // Target languages, with other spellings seen in file names.
  var LANGUAGES = {
    assamese: '', bengali: 'bangla', gujarati: 'gujrati', hindi: '', kannada: '', konkani: 'kokani', malayalam: '',
    manipuri: 'manipuri_meitei|meitei|meetei', marathi: '', odia: 'oriya', punjabi: '', tamil: '', telugu: 'telgu', urdu: ''
  };
  function language(s) {
    return Object.keys(LANGUAGES).find(function (k) { return k === s || LANGUAGES[k].split('|').indexOf(s) >= 0; });
  }

  // source_english.csv, reference_tamil.csv, vendor_english_tamil.csv, Acme_English_Tamil_source_english.csv
  function fromName(name) {
    var n = name.toLowerCase().replace(/\.csv$/, '').trim().replace(/[\s_\-]+/g, '_'), m;
    if ((m = /^source_(english|hindi)$/.exec(n))) return { kind: 'source', source: m[1] };
    if ((m = /^reference_(.+)$/.exec(n)) && language(m[1])) return { kind: 'reference', target: language(m[1]) };
    m = /^(?:.*?_)?(english|hindi)_(?:to_)?(.+?)(?:_source_(english|hindi))?$/.exec(n);
    if (!m || !language(m[2]) || language(m[2]) === m[1] || (m[3] && m[3] !== m[1])) return null;
    return { kind: 'bidder', source: m[1], target: language(m[2]) };
  }

  // One question with its options. Returns { id: { question, options, text } } as a Map.
  function questions(text) {
    var rows = parse(text), head = (rows[0] || []).map(function (x) { return x.toLowerCase().replace(/[\s_\-]+/g, '_').trim(); });
    var id = head.indexOf('id'), q = head.indexOf('question');
    var opts = head.map(function (h, i) { return [h, i]; }).filter(function (x) { return /^option_[a-z]$/.test(x[0]); }).sort();
    if (id < 0 || q < 0) throw new Error('is not a question file. It needs the columns id, question, option_a to option_d, but starts with: ' + text.slice(0, 80));
    var out = new Map();
    rows.slice(1).forEach(function (r, i) {
      var k = (r[id] || '').trim();
      if (!k) throw new Error('has no id on data row ' + (i + 1) + '.');
      if (out.has(k)) throw new Error('repeats question id ' + k + '.');
      var question = (r[q] || '').trim(), options = opts.map(function (o) { return (r[o[1]] || '').trim(); });
      var any = question || options.some(String);
      out.set(k, {
        question: question, options: options,
        text: !any ? '' : question + (options.some(String) ? '\n\n' + options.map(function (o, j) { return '(' + opts[j][0].slice(-1).toUpperCase() + ') ' + o; }).join('\n') : '')
      });
    });
    if (!out.size) throw new Error('has no questions.');
    return out;
  }

  function pathOf(f) { return f.webkitRelativePath || f.path || f.name; }

  // Reads the files once. texts: source and reference files. bidders: [{ name, files }], one per chosen folder.
  async function scan(texts, bidders) {
    var s = { source: {}, reference: {}, owners: bidders, files: [], ignored: [], errors: [] };
    var csv = function (f) { return /\.csv$/i.test(f.name); };
    for (var f of texts.filter(csv)) {
      var n = fromName(f.name);
      if (!n || n.kind === 'bidder') { s.ignored.push(pathOf(f)); continue; }
      var key = n.source || n.target;
      if (s[n.kind][key]) { s.errors.push('There is more than one ' + n.kind + ' file for ' + key + '.'); continue; }
      try { s[n.kind][key] = questions(decode(await f.arrayBuffer())); } catch (e) { s.errors.push(pathOf(f) + ' ' + e.message); }
    }
    for (var i = 0; i < bidders.length; i++) {
      for (f of bidders[i].files.filter(csv)) {
        n = fromName(f.name);
        if (!n || n.kind !== 'bidder') { s.ignored.push(pathOf(f)); continue; }
        var item = { path: pathOf(f), owner: i, folder: pathOf(f).split('/').slice(1, -1).join('/'), source: n.source, target: n.target };
        try { item.data = questions(decode(await f.arrayBuffer())); } catch (e) { item.error = e.message; }
        s.files.push(item);
      }
    }
    return s;
  }

  function folderKey(x) { return x.owner + '\n' + x.folder; }
  function clean(name) { return name.replace(/\s+/g, ' ').trim(); }

  // Lines everything up by question id. off: Set of folderKey values the administrator has unticked.
  function build(s, off) {
    var errors = s.errors.slice(), warnings = [], folders = new Map(), used = new Map(), clash = new Map(), bidders = new Set();
    // Names are read here, so they can be corrected without reading the files again.
    s.owners.forEach(function (o, i) {
      var name = clean(o.name), root = o.files.length ? pathOf(o.files[0]).split('/')[0] : '';
      if (!name) errors.push('Type the bidder name for the folder "' + root + '".');
      else if (s.owners.some(function (x, j) { return j < i && clean(x.name).toLowerCase() === name.toLowerCase(); })) errors.push('The bidder name "' + name + '" is used twice.');
      if (!s.files.some(function (x) { return x.owner === i; })) errors.push((name || root) + ': no translation files were found. Names should look like vendor_english_tamil.csv.');
    });
    s.files.forEach(function (x) {
      x.bidder = clean(s.owners[x.owner].name);
      var k = folderKey(x), d = folders.get(k);
      if (!d) folders.set(k, d = { key: k, bidder: x.bidder, folder: x.folder, files: 0, bad: 0, on: !off || !off.has(k) });
      d.files++;
      if (x.error) d.bad++;
      bidders.add(x.bidder);
      if (!d.on) return;
      if (x.error) (d.errors || (d.errors = [])).push(x.path + ' ' + x.error);
      var u = JSON.stringify([x.source, x.target, x.bidder]);
      if (!used.has(u)) used.set(u, []);
      used.get(u).push(x);
    });
    folders.forEach(function (d) {
      if (d.errors) errors.push((d.errors.length > 1 ? d.bidder + ', ' + (d.folder || 'top folder') + ': ' + d.errors.length + ' files cannot be read. The first is ' : '') + d.errors[0]);
    });
    bidders = [...bidders].sort();
    bidders.forEach(function (b) {
      if (![...folders.values()].some(function (d) { return d.bidder === b && d.on; })) warnings.push(b + ' is left out because none of its folders is ticked.');
    });
    used.forEach(function (list) {
      if (list.length < 2) return;
      var where = [...new Set(list.map(function (x) { return x.folder || 'top folder'; }))];
      var k = list[0].bidder + (where.length > 1 ? ' has the same language files in more than one folder: ' + where.join(', ') + '. Untick the ones not to use.' : ' has two files for the same language pair in one folder: ' + list.map(function (x) { return x.path.split('/').pop(); }).join(', ') + '. Remove one.');
      clash.set(k, (clash.get(k) || 0) + 1);
    });
    clash.forEach(function (n, k) { errors.push(k + ' (' + n + ' language pair' + (n > 1 ? 's' : '') + ')'); });

    var active = bidders.filter(function (b) { return [...folders.values()].some(function (d) { return d.bidder === b && d.on; }); });
    var names = [...new Set([...used.values()].map(function (l) { return l[0].source + '_' + l[0].target; }))].sort();
    active.forEach(function (b) {
      var none = [];
      ['english', 'hindi'].forEach(function (from) {
        Object.keys(LANGUAGES).forEach(function (to) { if (from !== to && !used.has(JSON.stringify([from, to, b]))) none.push(from + ' to ' + to); });
      });
      if (none.length) warnings.push(b + ' has no file for ' + none.length + ' of 27 language pairs: ' + none.join(', ') + '.');
    });
    var noSource = new Set(), strays = new Map(), pairs = [];
    names.forEach(function (name) {
      var source = name.split('_')[0], target = name.split('_')[1], src = s.source[source];
      if (!src) { noSource.add(source); return; }
      // The Hindi source is the Hindi version of the same questions, so it is the reference for English to Hindi.
      var ref = s.reference[target] || (target === 'hindi' ? s.source.hindi : null), vendors = [], data = [], blank = 0, part = 0;
      active.forEach(function (b) {
        var x = (used.get(JSON.stringify([source, target, b])) || [])[0];
        if (!x) return;
        if (!x.data) return;
        vendors.push(b);
        data.push(x.data);
        var extra = [...x.data.keys()].filter(function (id) { return !src.has(id); });
        if (extra.length) {
          var k = b + ' has ' + extra.length + ' question id(s) that are not in source_' + source + '.csv, first id ' + extra[0] + '. Check that this is the right source file';
          strays.set(k, (strays.get(k) || []).concat(target));
        }
      });
      if (!vendors.length) return;
      var rows = [...src].map(function (e) {
        return [e[0], e[1].text].concat(data.map(function (d) {
          var t = d.get(e[0]);
          if (!t || !t.text) { blank++; return ''; }
          if ((e[1].question && !t.question) || e[1].options.some(function (o, i) { return o && !t.options[i]; })) part++;
          return t.text;
        }), [ref && ref.has(e[0]) ? ref.get(e[0]).text : '']);
      });
      if (blank) warnings.push(name + ': ' + blank + ' blank or missing translation(s).');
      if (part) warnings.push(name + ': ' + part + ' translation(s) with the question or an option missing.');
      if (!ref) warnings.push(name + ': no reference translation.');
      else if (rows.some(function (r) { return !r[r.length - 1]; })) warnings.push(name + ': some questions have no reference translation.');
      pairs.push({ pair: name, source: source, target: target, vendors: vendors, rows: rows, missing: blank });
    });
    strays.forEach(function (targets, k) { errors.push(k + ' (' + targets.join(', ') + ').'); });
    noSource.forEach(function (l) { errors.push('source_' + l + '.csv was not found.'); });
    if (s.source.english && s.source.hindi) {
      var odd = [...s.source.english.keys()].filter(function (id) { return !s.source.hindi.has(id); }).length + [...s.source.hindi.keys()].filter(function (id) { return !s.source.english.has(id); }).length;
      if (odd) warnings.push(odd + ' question id(s) are in only one of the English and Hindi source files.');
    }
    return { pairs: pairs, vendors: active, folders: [...folders.values()], errors: errors, warnings: warnings, ignored: s.ignored };
  }

  // Ids present in every source file, so one sample can serve all languages.
  function shared(s) {
    var maps = Object.keys(s.source).map(function (k) { return s.source[k]; });
    return maps.length ? [...maps[0].keys()].filter(function (id) { return maps.every(function (m) { return m.has(id); }); }) : [];
  }

  // Rows of one bidder for the server: id, source, reference, translation. keep: Set of ids, or null for all.
  function rowsFor(p, bidder, keep) {
    var c = p.vendors.indexOf(bidder) + 2;
    return p.rows.filter(function (r) { return !keep || keep.has(r[0]); }).map(function (r) { return [r[0], r[1], r[r.length - 1], r[c]]; });
  }

  // Picks n ids. The same ids, n and seed always give the same sample.
  function sample(ids, n, seed) {
    var rank = function (s) {
      var h = 2166136261;
      for (var i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
      h = Math.imul(h ^ h >>> 16, 0x85ebca6b);
      h = Math.imul(h ^ h >>> 13, 0xc2b2ae35);
      return (h ^ h >>> 16) >>> 0;
    };
    var keep = new Set(ids.map(function (id) { return [rank(seed + '|' + id), id]; })
      .sort(function (a, b) { return a[0] - b[0]; }).slice(0, n).map(function (x) { return x[1]; }));
    return ids.filter(function (id) { return keep.has(id); });
  }

  return { scan: scan, build: build, shared: shared, rowsFor: rowsFor, sample: sample, fromName: fromName };
})();
