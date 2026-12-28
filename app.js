(function () {
  var DEMO = /[?&]demo\b/.test(location.search);
  var SCALE = {
    a: ['', 'None of the meaning is conveyed', 'Little of the meaning is conveyed', 'Much of the meaning is conveyed', 'Most of the meaning is conveyed', 'All of the meaning is conveyed'],
    f: ['', 'Incomprehensible', 'Disfluent, hard to follow', 'Understandable, non-native', 'Good, minor errors', 'Flawless, native-like']
  };
  var REFRESH_MS = 30000;
  var $ = function (s, el) { return (el || document).querySelector(s); };
  var app = $('#app'), session = null, view = '', work = null, timer = null, visit = 0;

  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.className = 'on';
    clearTimeout(toast.t);
    toast.t = setTimeout(function () { t.className = ''; }, 3000);
  }

  // Averages are cut, not rounded, so 4.49999 never appears as 4.5.
  function avg(x) { return x === null ? '–' : (Math.floor(x * 1e4 + 1e-6) / 1e4).toFixed(4); }

  /* ---------- server ---------- */

  async function call(action, body) {
    var req = Object.assign({ action: action, token: session && session.token }, body);
    try {
      if (DEMO) return await Demo.call(req);
      var res, out;
      try {
        // text/plain avoids a CORS preflight, which Apps Script cannot answer.
        res = await fetch(API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(req) });
        out = await res.json();
      } catch (e) {
        throw new Error('Could not reach the server. Check your connection and try again.');
      }
      if (!out.ok) throw Object.assign(new Error(out.error), { code: out.code });
      return out.data;
    } catch (e) {
      if (e.code === 'auth' && session) { setSession(null); login(e.message); }
      throw e;
    }
  }

  function setSession(s) {
    session = s;
    if (DEMO) return;
    if (s) sessionStorage.setItem('session', JSON.stringify(s)); else sessionStorage.removeItem('session');
  }

  /* ---------- frame ---------- */

  var VIEWS = { dashboard: ['Dashboard', dashboard], questions: ['Question-wise', questions], import: ['Import', importView], home: ['My languages', home] };

  function frame() {
    var tabs = !session ? [] : session.user.role === 'admin' ? ['dashboard', 'questions', 'import'] : ['home'];
    $('#top').innerHTML = (DEMO ? '<p class="demo" style="margin:0">Demo with made-up bidders and sentences. Nothing is saved.</p>' : '') +
      '<div><strong>Translation Evaluation</strong><nav>' + tabs.map(function (t) {
        return '<button data-go="' + t + '"' + (t === view ? ' aria-current="page"' : '') + '>' + VIEWS[t][0] + '</button>';
      }).join('') + '</nav>' + (session ? '<span class="small">' + esc(session.user.name) + '</span><button id="out">Log out</button>' : '') + '</div>';
    document.querySelectorAll('[data-go]').forEach(function (b) { b.onclick = function () { leave(function () { go(b.dataset.go); }); }; });
    if (session) $('#out').onclick = function () { leave(function () { setSession(null); login(); }); };
  }

  // Runs one screen. Late answers for a screen the user has left are dropped.
  async function go(name) {
    var id = ++visit;
    clearTimeout(timer);
    work = null;
    view = name;
    frame();
    app.innerHTML = '<p class="soft">Loading…</p>';
    try {
      await VIEWS[name][1](function () { return id === visit; });
    } catch (e) {
      if (id === visit && session) {
        app.innerHTML = '<p class="error">' + esc(e.message) + '</p><button id="again">Try again</button>';
        $('#again').onclick = function () { go(name); };
      }
    }
  }

  async function leave(next) {
    if (work && !(await saveCurrent())) return;
    if (work && unsaved() && !confirm('Some translations have only one of the two ratings and are not saved. Leave anyway?')) return;
    next();
  }

  function login(msg) {
    visit++;
    clearTimeout(timer);
    view = '';
    work = null;
    frame();
    if (!DEMO && !API_URL) {
      app.innerHTML = '<div class="panel login"><h1>Not connected yet</h1><p>The Google Sheet has not been connected. Follow the steps in the README, then put the web app URL in config.js.</p><p><a href="?demo">Open the demo</a></p></div>';
      return;
    }
    app.innerHTML = '<form class="panel login"><h1>Log in</h1>' + (DEMO ? '<p class="small">Use <b>expert1</b> to rate or <b>admin</b> for the dashboard. The password for both is <b>demo</b>.</p>' : '') +
      '<label class="field">Username<input name="u" autocomplete="username" autocapitalize="none" required></label>' +
      '<label class="field">Password<input name="p" type="password" autocomplete="current-password" required></label>' +
      '<p class="error" role="alert">' + esc(msg || '') + '</p><button class="main">Log in</button></form>';
    var form = $('form');
    form.u.focus();
    form.onsubmit = async function (e) {
      e.preventDefault();
      var b = $('button', form);
      b.disabled = true;
      b.textContent = 'Logging in…';
      try {
        setSession(await call('login', { username: form.u.value, password: form.p.value }));
        go(session.user.role === 'admin' ? 'dashboard' : 'home');
      } catch (err) {
        $('.error', form).textContent = err.message;
        b.disabled = false;
        b.textContent = 'Log in';
      }
    };
  }

  /* ---------- evaluators ---------- */

  async function home(here) {
    var pairs = await call('pairs');
    if (!here()) return;
    // One entry per target language: its English and Hindi sources are rated together.
    var langs = {};
    pairs.sort(function (a, b) { return a.source < b.source ? -1 : 1; }).forEach(function (p) {
      var l = langs[p.target] || (langs[p.target] = { target: p.target, pairs: [], done: 0, total: 0 });
      l.pairs.push(p);
      l.done += p.done;
      l.total += p.total;
    });
    var list = Object.keys(langs).sort().map(function (k) { return langs[k]; });
    app.innerHTML = '<div class="narrow"><h1>My languages</h1><p class="soft">Choose a language to rate. You can stop and return at any time.</p>' +
      (list.length ? '' : '<p class="panel">No translations are assigned to you yet. Please contact the administrator.</p>') +
      list.map(function (l) {
        return '<button class="pair" data-lang="' + esc(l.target) + '"><span class="grow cap"><b>' + esc(l.target) + '</b><br><span class="small soft">From ' + l.pairs.map(function (p) { return esc(p.source); }).join(' and ') + '</span></span><progress max="' + l.total + '" value="' + l.done + '"></progress><span class="small">' +
          (l.total && l.done >= l.total ? 'Complete' : l.done + ' of ' + l.total + ' translations') + '</span></button>';
      }).join('') + '</div>';
    app.querySelectorAll('[data-lang]').forEach(function (b) { b.onclick = function () { open(langs[b.dataset.lang]); }; });
  }

  // Loads every source for one target language and joins them on the question id.
  async function open(lang) {
    var id = ++visit;
    app.innerHTML = '<p class="soft">Loading…</p>';
    try {
      var loaded = await Promise.all(lang.pairs.map(function (p) { return call('load', { pair: p.pair }); }));
      if (id !== visit) return;
      var byId = new Map();
      loaded.forEach(function (d) {
        d.questions.forEach(function (q) {
          if (!byId.has(q.qid)) byId.set(q.qid, { qid: q.qid, parts: [], items: [] });
          var all = byId.get(q.qid);
          all.parts.push({ pair: d.pair, language: d.source, text: q.source, items: q.items });
          q.items.forEach(function (t) { t.pair = d.pair; all.items.push(t); });
        });
      });
      work = { target: lang.target, questions: [...byId.values()] };
      var first = work.questions.findIndex(function (q) { return !complete(q); });
      show(first < 0 ? 0 : first);
    } catch (e) {
      if (session && id === visit) { toast(e.message); go('home'); }
    }
  }

  function complete(q) { return q.items.every(function (t) { return t.a && t.f && !t.dirty; }); }
  function unsaved() { return !!work && work.questions.some(function (q) { return q.items.some(function (t) { return t.dirty; }); }); }

  function scaleTable() {
    return '<details class="panel"><summary><b>Rating scale</b></summary><table><tr><th>Rating</th><th>Adequacy: how completely and accurately the meaning is conveyed</th><th>Fluency: how natural and grammatical it reads</th></tr>' +
      [5, 4, 3, 2, 1].map(function (n) { return '<tr><td><b>' + n + '</b></td><td>' + SCALE.a[n] + '</td><td>' + SCALE.f[n] + '</td></tr>'; }).join('') + '</table></details>';
  }

  function rate(i, key, label, value) {
    return '<fieldset><legend>' + label + '</legend><div class="seg">' + [1, 2, 3, 4, 5].map(function (n) {
      return '<label title="' + SCALE[key][n] + '"><input type="radio" name="' + key + i + '" value="' + n + '" data-i="' + i + '" data-k="' + key + '" aria-label="' + n + ', ' + SCALE[key][n] + '"' + (value === n ? ' checked' : '') + '><span>' + n + '</span></label>';
    }).join('') + '</div><div class="say">' + SCALE[key][value || 0] + '</div></fieldset>';
  }

  function show(at) {
    var qs = work.questions, q = qs[at], last = at === qs.length - 1;
    work.at = at;
    app.innerHTML = '<div class="narrow"><div class="row" style="margin-bottom:12px"><h1 class="grow cap">' + esc(work.target) + '</h1>' +
      '<label class="small">Question <select id="jump">' + qs.map(function (x, i) {
        return '<option value="' + i + '"' + (i === at ? ' selected' : '') + '>' + (i + 1) + ' of ' + qs.length + (complete(x) ? ' ✓' : '') + '</option>';
      }).join('') + '</select></label></div>' + scaleTable() +
      '<div class="panel source">' + q.parts.map(function (p) {
        return '<div class="small soft cap">' + esc(p.language) + ' source</div><div class="text" dir="auto">' + esc(p.text) + '</div>';
      }).join('') + '</div>' +
      q.parts.map(function (p) {
        return '<h2 class="cap">' + esc(work.target) + ' <span style="text-transform:none">translated from</span> ' + esc(p.language) + '</h2>' + (p.items.length ? '' : '<p class="soft">No translations for this question.</p>') + p.items.map(function (t, n) {
          var i = q.items.indexOf(t), name = 'Translation ' + (n + 1);
          return '<section class="panel item"><h3>' + name + '</h3><div class="text" dir="auto">' + esc(t.text) + '</div><div class="rates">' +
            rate(i, 'a', 'Adequacy', t.a) + rate(i, 'f', 'Fluency', t.f) + '</div><input type="text" maxlength="2000" dir="auto" data-c="' + i + '" placeholder="Comment (optional)" aria-label="Comment on ' + name + ' from ' + esc(p.language) + '" value="' + esc(t.comment) + '"></section>';
        }).join('');
      }).join('') +
      '<div class="row"><button id="prev"' + (at ? '' : ' disabled') + '>Previous</button><span class="grow small soft" id="left"></span><button class="main" id="next">' + (last ? 'Save and finish' : 'Save and next') + '</button></div></div>';

    function left() {
      var n = q.items.filter(function (t) { return !t.a || !t.f; }).length;
      $('#left').textContent = n ? n + ' of ' + q.items.length + ' translations still need ratings' : 'All translations rated';
    }
    left();
    app.querySelectorAll('[data-k]').forEach(function (r) {
      r.onchange = function () {
        var t = q.items[r.dataset.i];
        t[r.dataset.k] = Number(r.value);
        t.dirty = true;
        r.closest('fieldset').querySelector('.say').textContent = SCALE[r.dataset.k][r.value];
        left();
      };
    });
    app.querySelectorAll('[data-c]').forEach(function (c) {
      c.oninput = function () { var t = q.items[c.dataset.c]; t.comment = c.value; t.dirty = true; };
    });
    var move = async function (to) {
      if (!(await saveCurrent())) { $('#jump').value = at; return; }
      show(to);
      scrollTo(0, 0);
    };
    $('#jump').onchange = function (e) { move(Number(e.target.value)); };
    $('#prev').onclick = function () { move(at - 1); };
    $('#next').onclick = function () {
      if (!last) return move(at + 1);
      leave(function () {
        var open = qs.filter(function (x) { return !complete(x); }).length;
        toast(open ? 'Saved. ' + open + ' question(s) still need ratings.' : 'Saved. This language is complete.');
        go('home');
      });
    };
  }

  // Saves every translation on this question that has both ratings.
  async function saveCurrent() {
    var q = work.questions[work.at];
    var ready = q.items.filter(function (t) { return t.dirty && t.a && t.f; });
    if (!ready.length) return true;
    var controls = [...document.querySelectorAll('button, input, select')].filter(function (x) { return !x.disabled; });
    controls.forEach(function (x) { x.disabled = true; });
    if ($('#left')) $('#left').textContent = 'Saving…';
    try {
      // Each source is stored separately, so mark each part saved as it succeeds.
      for (var p of q.parts) {
        var mine = ready.filter(function (t) { return t.pair === p.pair; });
        if (!mine.length) continue;
        await call('save', { pair: p.pair, qid: q.qid, ratings: mine.map(function (t) { return { slot: t.slot, a: t.a, f: t.f, comment: t.comment }; }) });
        mine.forEach(function (t) { t.dirty = false; });
      }
      return true;
    } catch (e) {
      toast('Not saved. ' + e.message);
      if ($('#left')) $('#left').textContent = 'Not saved. Please try again.';
      return false;
    } finally {
      controls.forEach(function (x) { x.disabled = false; });
    }
  }

  /* ---------- administrators ---------- */

  var KEY = '<div class="key"><span><i class="m15"></i>15 marks: 4.5 or above</span><span><i class="m10"></i>10 marks: 4.0 to below 4.5</span><span><i class="m5"></i>5 marks: 3.5 to below 4.0</span><span><i class="m0"></i>0 marks: below 3.5</span></div>';

  async function dashboard(here) {
    var d = await call('dashboard');
    if (!here()) return;
    drawDashboard(d);
    (function wait() {
      timer = setTimeout(async function () {
        if (!here()) return;
        if (!document.hidden) {
          try {
            var fresh = await call('dashboard');
            if (!here()) return;
            var x = $('.heat') ? $('.heat').scrollLeft : 0;
            drawDashboard(fresh);
            if ($('.heat')) $('.heat').scrollLeft = x;
          } catch (e) {
            if (!here()) return;
            $('#when').textContent = 'Update failed. Trying again shortly.';
          }
        }
        wait();
      }, REFRESH_MS);
    })();
  }

  function drawDashboard(d) {
    if (!d.bidders.length) {
      app.innerHTML = '<h1>Dashboard</h1><p>No translations yet. Use Import to load the bidder folders.</p>';
      return;
    }
    app.innerHTML = '<div class="row"><h1 class="grow">Dashboard</h1><span class="small soft" id="when">Updated ' + new Date(d.generated).toLocaleTimeString() + '</span><button id="csv">Download scores</button></div>' +
      '<p class="soft">Marks by bidder and target language. Each score is the mean of all Adequacy and Fluency ratings. Marks stay provisional until every assigned expert has finished.</p>' + KEY +
      '<div class="scroll heat"><table><thead><tr><th>Bidder</th><th>Total marks</th>' + d.languages.map(function (l) {
        return '<th class="cap">' + esc(l.language) + '<br><span class="soft" style="font-weight:400;text-transform:none">' + l.raters + ' expert' + (l.raters === 1 ? '' : 's') + '</span></th>';
      }).join('') + '</tr></thead><tbody>' + d.bidders.map(function (b) {
        return '<tr><th>' + esc(b.bidder) + '</th><td><b>' + b.total + '</b><small class="soft">of ' + 15 * d.languages.length + '</small>' + (b.cells.every(function (c) { return !c || c.complete; }) ? '' : '<small class="soft">provisional</small>') + '</td>' + b.cells.map(function (c) {
          if (!c) return '<td class="none">No file</td>';
          var tip = Object.keys(c.parts).map(function (s) { return 'From ' + s + ': ' + avg(c.parts[s]); }).join('\n') + '\nRated: ' + c.done + ' of ' + c.expected + (c.missing ? '\nBlank translations: ' + c.missing : '');
          var status = c.complete ? 'Final' : c.expected ? Math.floor(100 * c.done / c.expected) + '% rated' : 'No expert';
          return '<td title="' + esc(tip) + '" class="' + (c.marks === null ? 'none' : 'm' + c.marks) + '"><b>' + (c.marks === null ? '–' : c.marks) + '</b><small>' + avg(c.average) + '</small><small>' + status + '</small>' + (c.missing ? '<small>' + c.missing + ' blank</small>' : '') + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</tbody></table></div><h2>Expert progress</h2>' +
      (d.progress.length ? '<div class="scroll"><table><tr><th>Expert</th><th>Language pair</th><th>Progress</th><th class="n">Translations rated</th></tr>' + d.progress.map(function (p) {
        return '<tr><th>' + esc(p.rater) + '</th><td class="cap">' + esc(p.source) + ' → ' + esc(p.target) + '</td><td><progress max="' + p.total + '" value="' + p.done + '"></progress></td><td class="n">' + p.done + ' of ' + p.total + '</td></tr>';
      }).join('') + '</table></div>' : '<p class="warn">No evaluators cover these languages. Add them in the Users tab of the Google Sheet.</p>');
    $('#csv').onclick = function () {
      var rows = [['bidder', 'language', 'average', 'marks', 'rated', 'expected', 'blank_translations', 'status']];
      d.bidders.forEach(function (b) {
        b.cells.forEach(function (c, i) {
          if (c) rows.push([b.bidder, d.languages[i].language, c.average, c.marks, c.done, c.expected, c.missing, c.complete ? 'final' : 'provisional']);
        });
      });
      download('scores.csv', rows);
    };
  }

  async function questions(here) {
    var pairs = (await call('dashboard')).pairs;
    if (!here()) return;
    if (!pairs.length) { app.innerHTML = '<h1>Question-wise scores</h1><p>No translations yet. Use Import to load the bidder folders.</p>'; return; }
    app.innerHTML = '<div class="row"><h1 class="grow">Question-wise scores</h1><label class="small">Language pair <select id="pair" class="cap">' + pairs.map(function (p) {
      return '<option value="' + esc(p.pair) + '">' + esc(p.source) + ' → ' + esc(p.target) + '</option>';
    }).join('') + '</select></label><button id="csv" disabled>Download ratings</button></div><p class="soft">Mean of Adequacy and Fluency for each question. Open a question to see the translations and individual ratings.</p>' + KEY.replace(/\d+ marks: /g, '') + '<div id="result"></div>';
    var shown = '', openIds = new Set(), seq = 0;

    async function draw(quiet) {
      var pair = $('#pair').value, n = ++seq;
      if (pair !== shown) { openIds.clear(); $('#csv').disabled = true; }
      if (!quiet) $('#result').innerHTML = '<p class="soft">Loading…</p>';
      try {
        var d = await call('detail', { pair: pair });
        if (!here() || n !== seq) return;
        shown = pair;
        var x = $('.q') ? $('.q').scrollLeft : 0;
        table(d);
        $('.q').scrollLeft = x;
      } catch (e) {
        if (here() && n === seq && !quiet) $('#result').innerHTML = '<p class="error">' + esc(e.message) + '</p>';
      }
    }

    function table(d) {
      $('#result').innerHTML = '<div class="scroll heat q"><table><thead><tr><th>Question</th><th>Source</th>' + d.vendors.map(function (v) { return '<th>' + esc(v) + '</th>'; }).join('') + '</tr></thead><tbody>' + d.questions.map(function (q, i) {
        var isOpen = openIds.has(q.qid);
        return '<tr><th><button data-q="' + i + '" aria-expanded="' + isOpen + '">' + esc(q.qid) + '</button></th><td dir="auto" style="text-align:start">' + esc(q.source) + '</td>' + q.cells.map(function (c) {
          if (!c.text.trim()) return '<td class="none">Blank</td>';
          if (!c.ratings.length) return '<td class="none">–<small>not rated</small></td>';
          var sum = c.ratings.reduce(function (s, r) { return s + r.a + r.f; }, 0), mean = sum / (2 * c.ratings.length);
          return '<td class="' + (mean >= 4.5 ? 'm15' : mean >= 4 ? 'm10' : mean >= 3.5 ? 'm5' : 'm0') + '"><b>' + avg(mean) + '</b><small>' + c.ratings.length + ' rating' + (c.ratings.length > 1 ? 's' : '') + '</small></td>';
        }).join('') + '</tr><tr data-d="' + i + '"' + (isOpen ? '' : ' hidden') + '><th></th><td colspan="' + (d.vendors.length + 1) + '" style="text-align:start">' + q.cells.map(function (c, j) {
          return '<p><b>' + esc(d.vendors[j]) + '</b><br><bdi class="text" dir="auto">' + esc(c.text || '(blank)') + '</bdi>' + c.ratings.map(function (r) {
            return '<br><span class="small">' + esc(r.rater) + ': Adequacy ' + r.a + ', Fluency ' + r.f + (r.comment ? '. <bdi>' + esc(r.comment) + '</bdi>' : '') + '</span>';
          }).join('') + '</p>';
        }).join('') + '</td></tr>';
      }).join('') + '</tbody></table></div>';
      app.querySelectorAll('[data-q]').forEach(function (b) {
        b.onclick = function () {
          var r = $('[data-d="' + b.dataset.q + '"]'), id = d.questions[b.dataset.q].qid;
          r.hidden = !r.hidden;
          b.setAttribute('aria-expanded', !r.hidden);
          if (r.hidden) openIds.delete(id); else openIds.add(id);
        };
      });
      $('#csv').disabled = false;
      $('#csv').onclick = function () {
        var rows = [['source_language', 'target_language', 'question_id', 'source', 'bidder', 'translation', 'rater', 'adequacy', 'fluency', 'comment']];
        d.questions.forEach(function (q) {
          q.cells.forEach(function (c, j) {
            (c.ratings.length ? c.ratings : [{}]).forEach(function (r) {
              rows.push([d.source, d.target, q.qid, q.source, d.vendors[j], c.text, r.rater, r.a, r.f, r.comment]);
            });
          });
        });
        download('ratings_' + d.pair + '.csv', rows);
      };
    }

    $('#pair').onchange = function () { draw(); };
    await draw();
    (function wait() {
      timer = setTimeout(async function () {
        if (!here()) return;
        if (!document.hidden) await draw(true);
        wait();
      }, REFRESH_MS);
    })();
  }

  // UTF-8 with a byte order mark, so Excel shows Indian scripts correctly.
  function download(name, rows) {
    var csv = '\uFEFF' + rows.map(function (r) {
      return r.map(function (v) {
        v = v === null || v === undefined ? '' : typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : String(v);
        return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
      }).join(',');
    }).join('\r\n');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  async function importView(here) {
    app.innerHTML = '<div class="narrow"><h1>Import translations</h1><p>Choose the folder that contains all the bidder folders. Each file should be named like <b>codefork_english_tamil.csv</b> and have the columns <b>id</b>, <b>source</b> and <b>translation</b>.</p>' +
      '<div class="panel"><label class="field">Bidder folder<input type="file" id="dir" webkitdirectory multiple></label>' +
      '<div class="row"><label class="field">Questions to sample per language pair<input id="n" type="number" min="1" placeholder="All questions"></label><label class="field">Sample seed<input id="seed" value="1"></label></div>' +
      '<p class="small soft">The same questions are sampled for every bidder. Record the seed so the sample can be repeated.</p></div><div id="found"></div></div>';
    $('#dir').onchange = async function () {
      var box = $('#found');
      box.innerHTML = '<p class="soft">Reading files…</p>';
      var r = await Importer.read([...$('#dir').files]);
      if (!here()) return;
      var list = function (title, items, cls) {
        return items.length ? '<h2 class="' + cls + '">' + title + '</h2><ul class="small">' + items.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '';
      };
      box.innerHTML = '<h2>' + r.vendors.length + ' bidder' + (r.vendors.length === 1 ? '' : 's') + ', ' + r.pairs.length + ' language pair' + (r.pairs.length === 1 ? '' : 's') + '</h2>' + list('Fix these before importing', r.errors, 'error') + list('Please check', r.warnings, 'warn') +
        (r.pairs.length ? '<div class="scroll"><table><tr><th>Language pair</th><th class="n">Questions</th><th class="n">Bidders</th><th class="n">Blank</th><th>Status</th></tr>' + r.pairs.map(function (p, i) {
          return '<tr><th class="cap">' + esc(p.source) + ' → ' + esc(p.target) + '</th><td class="n">' + p.rows.length + '</td><td class="n">' + p.vendors.length + '</td><td class="n">' + p.missing + '</td><td id="s' + i + '">Ready</td></tr>';
        }).join('') + '</table></div><p style="margin-top:14px"><button class="main" id="send"' + (r.errors.length ? ' disabled' : '') + '>Import to Google Sheet</button></p>' : '');
      if (!$('#send')) return;
      $('#send').onclick = async function () {
        var n = Number($('#n').value) || 0, seed = $('#seed').value, bad = 0;
        $('#send').disabled = $('#dir').disabled = true;
        for (var i = 0; i < r.pairs.length; i++) {
          var p = r.pairs[i];
          $('#s' + i).textContent = 'Importing…';
          try {
            var out = await call('import', { source: p.source, target: p.target, vendors: p.vendors, rows: Importer.sample(p.rows, n, seed) });
            if (!here()) return;
            $('#s' + i).textContent = 'Imported, ' + out.questions + ' questions';
          } catch (e) {
            if (!here()) return;
            bad++;
            $('#s' + i).innerHTML = '<span class="error">' + esc(e.message) + '</span>';
          }
        }
        $('#send').disabled = $('#dir').disabled = false;
        toast(bad ? bad + ' language pair(s) were not imported.' : 'All language pairs imported.');
      };
    };
  }

  /* ---------- start ---------- */

  addEventListener('beforeunload', function (e) { if (unsaved()) e.preventDefault(); });
  try { if (!DEMO) session = JSON.parse(sessionStorage.getItem('session')); } catch (e) { session = null; }
  if (session && API_URL) go(session.user.role === 'admin' ? 'dashboard' : 'home'); else { session = null; login(); }
})();
