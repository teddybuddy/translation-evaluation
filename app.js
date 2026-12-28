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

  function pct(done, total) { return total ? Math.floor(100 * done / total) : 0; }
  function bar(done, total) {
    return '<div class="bar" role="img" aria-label="' + pct(done, total) + '% complete"><i style="width:' + (total ? Math.min(100, 100 * done / total) : 0) + '%"></i></div>';
  }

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

  var VIEWS = { dashboard: ['Dashboard', dashboard], progress: ['Progress', progress], questions: ['Question-wise', questions], import: ['Import', importView], home: ['My languages', home] };

  function frame() {
    var tabs = !session ? [] : session.user.role === 'admin' ? ['dashboard', 'progress', 'questions', 'import'] : ['home'];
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
        return '<button class="pair" data-lang="' + esc(l.target) + '"><span class="grow cap"><b>' + esc(l.target) + '</b><br><span class="small soft">From ' + l.pairs.map(function (p) { return esc(p.source); }).join(' and ') + '</span></span>' + bar(l.done, l.total) + '<span class="small">' +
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
          if (!byId.has(q.qid)) byId.set(q.qid, { qid: q.qid, reference: '', parts: [], items: [] });
          var all = byId.get(q.qid);
          all.reference = all.reference || q.reference;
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
    app.innerHTML = '<div class="narrow wide"><div class="row" style="margin-bottom:12px"><h1 class="grow cap">' + esc(work.target) + '</h1>' +
      '<label class="small">Question <select id="jump">' + qs.map(function (x, i) {
        return '<option value="' + i + '"' + (i === at ? ' selected' : '') + '>' + (i + 1) + ' of ' + qs.length + (complete(x) ? ' ✓' : '') + '</option>';
      }).join('') + '</select></label></div><div class="row small" style="margin-bottom:12px"><span class="grow" id="bar"></span><span id="count"></span></div>' + scaleTable() +
      '<div class="panel source"><div class="sources">' + q.parts.map(function (p) {
        return '<div><div class="small soft cap">' + esc(p.language) + ' source</div><div class="text" dir="auto">' + esc(p.text) + '</div></div>';
      }).join('') + '</div>' + (q.reference ? '<details id="ref"' + (work.ref ? ' open' : '') + '><summary class="small">Reference translation</summary><div class="text" dir="auto">' + esc(q.reference) + '</div></details>' : '') + '</div>' +
      q.parts.map(function (p) {
        return '<h2 class="cap">' + esc(work.target) + ' <span style="text-transform:none">translated from</span> ' + esc(p.language) + '</h2>' + (p.items.length ? '' : '<p class="soft">No translations for this question.</p>') + p.items.map(function (t) {
          var i = q.items.indexOf(t), name = 'Bidder ' + esc(t.slot);
          return '<section class="panel item"><h3>' + name + '</h3><div class="text" dir="auto">' + esc(t.text) + '</div><div class="rates">' +
            rate(i, 'a', 'Adequacy', t.a) + rate(i, 'f', 'Fluency', t.f) + '</div><input type="text" maxlength="2000" dir="auto" data-c="' + i + '" placeholder="Comment (optional)" aria-label="Comment on ' + name + ' from ' + esc(p.language) + '" value="' + esc(t.comment) + '"></section>';
        }).join('');
      }).join('') +
      '<div class="row"><button id="prev"' + (at ? '' : ' disabled') + '>Previous</button><span class="grow small soft" id="left"></span><button class="main" id="next">' + (last ? 'Save and finish' : 'Save and next') + '</button></div></div>';

    function left() {
      var n = q.items.filter(function (t) { return !t.a || !t.f; }).length;
      $('#left').textContent = n ? n + ' of ' + q.items.length + ' translations still need ratings' : 'All translations rated';
      var done = 0, total = 0;
      qs.forEach(function (x) { x.items.forEach(function (t) { total++; if (t.a && t.f) done++; }); });
      $('#bar').innerHTML = bar(done, total);
      $('#count').textContent = done + ' of ' + total + ' translations rated';
    }
    left();
    // Stays open or closed from one question to the next.
    if ($('#ref')) $('#ref').ontoggle = function (e) { work.ref = e.target.open; };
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

  // Draws a screen from the dashboard data and keeps it up to date.
  async function live(here, draw) {
    var d = await call('dashboard');
    if (!here()) return;
    draw(d);
    (function wait() {
      timer = setTimeout(async function () {
        if (!here()) return;
        if (!document.hidden) {
          try {
            var fresh = await call('dashboard');
            if (!here()) return;
            var x = $('.scroll') ? $('.scroll').scrollLeft : 0;
            draw(fresh);
            if ($('.scroll')) $('.scroll').scrollLeft = x;
          } catch (e) {
            if (!here()) return;
            if ($('#when')) $('#when').textContent = 'Update failed. Trying again shortly.';
          }
        }
        wait();
      }, REFRESH_MS);
    })();
  }

  function dashboard(here) { return live(here, drawDashboard); }
  function progress(here) { return live(here, drawProgress); }

  function drawProgress(d) {
    var when = '<div class="row"><h1 class="grow">Progress</h1><span class="small soft" id="when">Updated ' + new Date(d.generated).toLocaleTimeString() + '</span></div>';
    if (!d.languages.length) { app.innerHTML = when + '<p>No translations yet. Use Import to load the bidder folders.</p>'; return; }
    // One row per expert and language, adding up the English and Hindi sources.
    var rows = {}, langs = {}, people = {}, done = 0, total = 0;
    d.languages.forEach(function (l) { langs[l.language] = { language: l.language, done: 0, total: 0, experts: 0, finished: 0 }; });
    d.progress.forEach(function (p) {
      var k = p.target + '|' + p.username;
      var r = rows[k] || (rows[k] = { rater: p.rater, username: p.username, target: p.target, done: 0, total: 0, last: '' });
      r.done += p.done;
      r.total += p.total;
      if (p.last > r.last) r.last = p.last;
    });
    rows = Object.keys(rows).sort().map(function (k) { return rows[k]; });
    rows.forEach(function (r) {
      var l = langs[r.target], u = people[r.username] || (people[r.username] = { done: 0, total: 0 });
      [l, u].forEach(function (x) { x.done += r.done; x.total += r.total; });
      l.experts++;
      if (r.done >= r.total) l.finished++;
      done += r.done;
      total += r.total;
    });
    langs = Object.keys(langs).sort().map(function (k) { return langs[k]; });
    people = Object.keys(people).map(function (k) { return people[k]; });
    var count = function (list, fn) { return list.filter(fn).length; };
    var tile = function (value, label) { return '<div class="panel tile"><b>' + value + '</b><span class="small soft">' + label + '</span></div>'; };
    app.innerHTML = when + '<div class="tiles">' +
      tile(pct(done, total) + '%', done + ' of ' + total + ' ratings done') +
      tile(count(langs, function (l) { return l.total && l.done >= l.total; }) + ' of ' + langs.length, 'languages complete') +
      tile(count(people, function (u) { return u.done >= u.total; }) + ' of ' + people.length, 'experts finished') +
      tile(count(people, function (u) { return !u.done; }), 'experts not started') + '</div>' +
      '<h2>By language</h2><div class="scroll"><table><tr><th>Language</th><th>Progress</th><th class="n">Done</th><th class="n">Ratings</th><th class="n">Experts finished</th></tr>' + langs.map(function (l) {
        return '<tr><th class="cap">' + esc(l.language) + '</th>' + (l.experts ? '<td>' + bar(l.done, l.total) + '</td><td class="n">' + pct(l.done, l.total) + '%</td><td class="n">' + l.done + ' of ' + l.total + '</td><td class="n">' + l.finished + ' of ' + l.experts + '</td>' : '<td colspan="4" class="warn">No expert assigned. Add one in the Users tab of the Google Sheet.</td>') + '</tr>';
      }).join('') + '</table></div><h2>By expert</h2>' + (rows.length ? '<div class="scroll"><table><tr><th>Expert</th><th>Language</th><th>Progress</th><th class="n">Done</th><th class="n">Left</th><th>Status</th><th>Last rating</th></tr>' + rows.map(function (r) {
        return '<tr><th>' + esc(r.rater) + '</th><td class="cap">' + esc(r.target) + '</td><td>' + bar(r.done, r.total) + '</td><td class="n">' + pct(r.done, r.total) + '%</td><td class="n">' + (r.total - r.done) + '</td><td>' + (r.done >= r.total ? 'Finished' : r.done ? 'In progress' : 'Not started') + '</td><td>' + (r.last ? new Date(r.last).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '–') + '</td></tr>';
      }).join('') + '</table></div>' : '<p class="warn">No experts are assigned yet.</p>');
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
        return '<tr><th>' + esc(b.bidder) + '<br><span class="soft" style="font-weight:400">Bidder ' + esc(b.label) + '</span></th><td><b>' + b.total + '</b><small class="soft">of ' + 15 * d.languages.length + '</small>' + (b.cells.every(function (c) { return !c || c.complete; }) ? '' : '<small class="soft">provisional</small>') + '</td>' + b.cells.map(function (c) {
          if (!c) return '<td class="none">No file</td>';
          var tip = Object.keys(c.parts).map(function (s) { return 'From ' + s + ': ' + avg(c.parts[s]); }).join('\n') + '\nRated: ' + c.done + ' of ' + c.expected + (c.missing ? '\nBlank translations: ' + c.missing : '');
          var status = c.complete ? 'Final' : c.expected ? Math.floor(100 * c.done / c.expected) + '% rated' : 'No expert';
          return '<td title="' + esc(tip) + '" class="' + (c.marks === null ? 'none' : 'm' + c.marks) + '"><b>' + (c.marks === null ? '–' : c.marks) + '</b><small>' + avg(c.average) + '</small><small>' + status + '</small>' + (c.missing ? '<small>' + c.missing + ' blank</small>' : '') + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>';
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
      $('#result').innerHTML = '<div class="scroll heat q"><table><thead><tr><th>Question</th><th>Source</th>' + d.vendors.map(function (v, i) { return '<th>' + esc(v) + '<br><span class="soft" style="font-weight:400">Bidder ' + esc(d.labels[i]) + '</span></th>'; }).join('') + '</tr></thead><tbody>' + d.questions.map(function (q, i) {
        var isOpen = openIds.has(q.qid);
        return '<tr><th><button data-q="' + i + '" aria-expanded="' + isOpen + '">' + esc(q.qid) + '</button></th><td dir="auto" style="text-align:start"><div class="clip">' + esc(q.source) + '</div></td>' + q.cells.map(function (c) {
          if (!c.text.trim()) return '<td class="none">Blank</td>';
          if (!c.ratings.length) return '<td class="none">–<small>not rated</small></td>';
          var sum = c.ratings.reduce(function (s, r) { return s + r.a + r.f; }, 0), mean = sum / (2 * c.ratings.length);
          return '<td class="' + (mean >= 4.5 ? 'm15' : mean >= 4 ? 'm10' : mean >= 3.5 ? 'm5' : 'm0') + '"><b>' + avg(mean) + '</b><small>' + c.ratings.length + ' rating' + (c.ratings.length > 1 ? 's' : '') + '</small></td>';
        }).join('') + '</tr><tr data-d="' + i + '"' + (isOpen ? '' : ' hidden') + '><th></th><td colspan="' + (d.vendors.length + 1) + '" style="text-align:start">' + [['Source', q.source], ['Reference translation', q.reference]].map(function (x) {
          return x[1] ? '<p><b>' + x[0] + '</b><br><bdi class="text" dir="auto">' + esc(x[1]) + '</bdi></p>' : '';
        }).join('') + q.cells.map(function (c, j) {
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
        var rows = [['source_language', 'target_language', 'question_id', 'source', 'reference', 'bidder', 'translation', 'rater', 'adequacy', 'fluency', 'comment']];
        d.questions.forEach(function (q) {
          q.cells.forEach(function (c, j) {
            (c.ratings.length ? c.ratings : [{}]).forEach(function (r) {
              rows.push([d.source, d.target, q.qid, q.source, q.reference, d.vendors[j], c.text, r.rater, r.a, r.f, r.comment]);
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
    var picker = function (id, title, note) { return '<label class="field">' + title + '<input type="file" id="' + id + '" webkitdirectory multiple><span class="small soft" style="font-weight:400">' + note + '</span></label>'; };
    app.innerHTML = '<div class="narrow"><h1>Import translations</h1><p>Every file needs the columns <b>id</b>, <b>question</b> and <b>option_a</b> to <b>option_d</b>. Rows are matched by <b>id</b>.</p>' +
      '<div class="panel">' + picker('src', '1. Source folder', 'Contains source_english.csv and source_hindi.csv') +
      picker('refs', '2. Reference folder (optional)', 'Contains files such as reference_tamil.csv. Skip this if they are in the source folder.') +
      picker('dir', '3. Bidder folder', 'Contains one folder per bidder, with files such as vendor_english_tamil.csv') +
      '<fieldset><legend>4. Questions to evaluate</legend><p><label><input type="radio" name="which" id="every" checked> All questions</label></p>' +
      '<p><label><input type="radio" name="which" id="some"> Random sample of</label> <input id="n" type="number" min="1" value="50" style="width:90px" aria-label="Number of questions"> questions <button type="button" id="again">Pick a different sample</button></p></fieldset>' +
      '<p class="small soft" id="chosen">Every bidder is evaluated on the same questions, in every language.</p></div><div id="found"></div></div>';
    var seed = 0, reseed = function () { seed = 100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000; };
    reseed();
    var box = $('#found'), off, scanned, reading = 0, inputs = ['#src', '#refs', '#dir'].map(function (s) { return $(s); });
    var list = function (title, items, cls) {
      return items.length ? '<h2 class="' + cls + '">' + title + '</h2><ul class="small">' + items.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '';
    };
    inputs.forEach(function (input) {
      input.onchange = async function () {
        var n = ++reading;
        if (!$('#src').files.length || !$('#dir').files.length) { scanned = null; box.innerHTML = '<p class="soft">Choose both the source folder and the bidder folder.</p>'; return; }
        scanned = null;
        box.innerHTML = '<p class="soft">Reading files…</p>';
        var s = await Importer.scan([...$('#src').files, ...$('#refs').files], [...$('#dir').files]);
        if (!here() || n !== reading) return;
        scanned = s;
        off = new Set();
        found();
      };
    });

    // Changing the number or drawing again means a sample is wanted.
    $('#every').onchange = $('#some').onchange = function () { if (scanned) found(); };
    $('#n').oninput = function () { $('#some').checked = true; if (scanned) found(); };
    $('#again').onclick = function () { $('#some').checked = true; reseed(); if (scanned) found(); };

    function found() {
      var r = Importer.build(scanned, off), ids = Importer.shared(r.pairs), n = Number($('#n').value), some = $('#some').checked, keep = null;
      var note = 'Every bidder is evaluated on the same questions, in every language.', selection = 'all questions';
      if (some && r.pairs.length) {
        if (n >= 1 && n <= ids.length && n % 1 === 0) {
          var picked = Importer.sample(ids, n, seed);
          keep = new Set(picked);
          selection = n + ' of ' + ids.length + ', sample ' + seed;
          note = 'Sample ' + seed + ': ' + n + ' of ' + ids.length + ' questions, the same for every bidder and language. Question ids: ' + picked.join(', ');
        } else r.errors.push('Enter a whole number of questions from 1 to ' + ids.length + '.');
      }
      $('#chosen').textContent = note;
      var chosen = r.pairs.map(function (p) { return keep ? p.rows.filter(function (x) { return keep.has(x[0]); }) : p.rows; });
      box.innerHTML = '<h2>' + r.vendors.length + ' bidder' + (r.vendors.length === 1 ? '' : 's') + ', ' + r.pairs.length + ' language pair' + (r.pairs.length === 1 ? '' : 's') + '</h2>' +
        (r.folders.length ? '<div class="scroll"><table><tr><th>Bidder</th><th>Use files from</th><th class="n">Files</th></tr>' + r.folders.map(function (d, i) {
          return '<tr><th>' + esc(d.bidder) + '</th><td><label><input type="checkbox" data-f="' + i + '"' + (d.on ? ' checked' : '') + '> ' + esc(d.folder || 'top folder') + '</label></td><td class="n">' + d.files + (d.bad ? ', <span class="error">' + d.bad + ' unreadable</span>' : '') + '</td></tr>';
        }).join('') + '</table></div>' : '') + list('Fix these before importing', r.errors, 'error') + list('Please check', r.warnings, 'warn') +
        (r.ignored.length ? '<details class="small" style="margin:14px 0"><summary>' + r.ignored.length + ' other CSV file(s) not used</summary><ul>' + r.ignored.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></details>' : '') +
        (r.pairs.length ? '<h2>Language pairs</h2><div class="scroll"><table><tr><th>Language pair</th><th class="n">Questions</th><th class="n">Bidders</th><th class="n">Blank</th><th>Status</th></tr>' + r.pairs.map(function (p, i) {
          return '<tr><th class="cap">' + esc(p.source) + ' → ' + esc(p.target) + '</th><td class="n">' + chosen[i].length + '</td><td class="n">' + p.vendors.length + '</td><td class="n">' + chosen[i].reduce(function (s, x) { return s + x.slice(2, -1).filter(function (t) { return !t; }).length; }, 0) + '</td><td id="s' + i + '">' + (r.errors.length ? '–' : 'Ready') + '</td></tr>';
        }).join('') + '</table></div><p style="margin-top:14px"><button class="main" id="send"' + (r.errors.length ? ' disabled' : '') + '>Import to Google Sheet</button></p>' : '');
      box.querySelectorAll('[data-f]').forEach(function (c) {
        c.onchange = function () {
          var k = r.folders[c.dataset.f].key;
          if (c.checked) off.delete(k); else off.add(k);
          found();
        };
      });
      if (!$('#send')) return;
      $('#send').onclick = async function () {
        var bad = 0;
        var controls = inputs.concat([$('#send'), $('#every'), $('#some'), $('#n'), $('#again')], [...box.querySelectorAll('[data-f]')]);
        controls.forEach(function (x) { x.disabled = true; });
        for (var i = 0; i < r.pairs.length; i++) {
          var p = r.pairs[i];
          $('#s' + i).textContent = 'Importing…';
          try {
            var out = await call('import', { source: p.source, target: p.target, vendors: p.vendors, rows: chosen[i], selection: selection });
            if (!here()) return;
            $('#s' + i).textContent = 'Imported, ' + out.questions + ' questions';
          } catch (e) {
            if (!here()) return;
            bad++;
            $('#s' + i).innerHTML = '<span class="error">' + esc(e.message) + '</span>';
          }
        }
        controls.forEach(function (x) { x.disabled = false; });
        toast(bad ? bad + ' language pair(s) were not imported.' : 'All language pairs imported.');
      };
    }
  }

  /* ---------- start ---------- */

  addEventListener('beforeunload', function (e) { if (unsaved()) e.preventDefault(); });
  try { if (!DEMO) session = JSON.parse(sessionStorage.getItem('session')); } catch (e) { session = null; }
  if (session && API_URL) go(session.user.role === 'admin' ? 'dashboard' : 'home'); else { session = null; login(); }
})();
