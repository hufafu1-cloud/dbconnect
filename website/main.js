/* DBPanda 官网交互：首屏演示、截图切换、生产确认演示、下载线路。无第三方依赖。 */
(function () {
  'use strict';

  var CFG = window.DBPANDA_SITE || {};
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ───── 基础信息：版本号、年份、备案 ───── */
  if (CFG.version) $$('[data-version]').forEach(function (el) { el.textContent = CFG.version; });
  $('#year').textContent = new Date().getFullYear();
  if (CFG.icp) { var icp = $('#icp'); icp.textContent = CFG.icp; icp.hidden = false; }
  if (CFG.gongan) {
    var ga = $('#gongan'); ga.textContent = CFG.gongan; ga.hidden = false;
    if (CFG.gonganUrl) ga.href = CFG.gonganUrl;
  }

  /* ───── 导航吸顶 ───── */
  var nav = $('#nav');
  var onScroll = function () { nav.classList.toggle('stuck', window.scrollY > 8); };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* ───── 数据库滚动带：复制一份内容，首尾相接无缝循环 ───── */
  var marquee = $('#marquee');
  if (marquee && !reduced) marquee.appendChild($('.marquee-track', marquee).cloneNode(true));

  /* ───── 滚动入场 ───── */
  if ('IntersectionObserver' in window && !reduced) {
    document.documentElement.classList.add('js');
    var revealIO = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        var el = en.target;
        el.classList.add('in');
        revealIO.unobserve(el);
        // 入场结束后撤掉入场用的类和延迟，免得拖慢之后的悬停效果
        setTimeout(function () { el.classList.remove('reveal', 'in'); el.style.transitionDelay = ''; }, 1200);
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    $$('.tour, .more-item, .safety-copy, .dialog, .local-list > div, .db-group, .daily, .dl-table').forEach(function (el, i) {
      el.classList.add('reveal');
      // 同一排的卡片依次出现
      if (el.matches('.more-item, .local-list > div, .db-group')) el.style.transitionDelay = (i % 4) * 70 + 'ms';
      revealIO.observe(el);
    });
  }

  /* ───── 下载：线路切换 + 系统识别 ───── */
  var routes = CFG.routes || {};
  function applyRoute(name) {
    var base = routes[name] || routes.mirror || routes.github || '';
    $$('[data-file]').forEach(function (a) { a.href = base + a.getAttribute('data-file'); });
  }
  var savedRoute = null;
  try { savedRoute = localStorage.getItem('dbpanda-route'); } catch (e) { /* 隐私模式下忽略 */ }
  if (savedRoute && routes[savedRoute]) {
    var radio = $('input[name="route"][value="' + savedRoute + '"]');
    if (radio) radio.checked = true;
  }
  applyRoute(($('input[name="route"]:checked') || {}).value || 'mirror');
  $$('input[name="route"]').forEach(function (r) {
    r.addEventListener('change', function () {
      applyRoute(r.value);
      try { localStorage.setItem('dbpanda-route', r.value); } catch (e) { /* 忽略 */ }
    });
  });

  function detectOS() {
    var ua = navigator.userAgent || '';
    var plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    if (/Android|iPhone|iPad|iPod/i.test(ua)) return 'mobile';
    if (/Windows NT 6\.[1-3]/.test(ua)) return 'win7';
    if (/Win/i.test(plat) || /Windows/i.test(ua)) return 'win';
    if (/Mac/i.test(plat) || /Macintosh/i.test(ua)) return 'mac';
    if (/Linux|X11/i.test(plat) || /Linux/i.test(ua)) return 'linux';
    return '';
  }
  var os = detectOS();
  var osName = { win: 'Windows', win7: 'Windows 7 / 8.1', mac: 'macOS', linux: 'Linux' }[os];
  if (osName) {
    $$('.dl-row[data-os="' + os + '"]').forEach(function (row) { row.classList.add('mine'); });
    $('#hero-dl-text').textContent = '下载 ' + osName + ' 版';
    // Windows 只有一个安装包，首屏按钮直接下载；macOS / Linux 要选芯片架构，跳到下载区。
    if (os === 'win') {
      var heroBtn = $('#hero-dl');
      heroBtn.setAttribute('data-file', 'DBPanda-Setup.exe');
      applyRoute(($('input[name="route"]:checked') || {}).value || 'mirror');
    }
  }

  /* ───── 功能截图切换 ───── */
  var tourImg = $('#tour-img'), tourTitle = $('#tour-title');
  var tourTabs = $$('.tour-tab');
  var shotSize = { federated: [1141, 708], undo: [1141, 708], profile: [1194, 708], er: [1251, 708] };
  tourTabs.forEach(function (tab) {
    // 鼠标移上去就预取，点击时不会闪白
    tab.addEventListener('pointerenter', function () { new Image().src = 'assets/shots/' + tab.dataset.shot + '.webp'; }, { once: true });
    tab.addEventListener('click', function () {
      if (tab.getAttribute('aria-selected') === 'true') return;
      tourTabs.forEach(function (t) { t.setAttribute('aria-selected', String(t === tab)); });
      var name = tab.dataset.shot, title = $('strong', tab).textContent;
      tourImg.classList.add('swap');
      setTimeout(function () {
        tourImg.onload = function () { tourImg.classList.remove('swap'); };
        tourImg.width = shotSize[name][0]; tourImg.height = shotSize[name][1];
        tourImg.alt = 'DBPanda ' + title + '界面截图';
        tourImg.src = 'assets/shots/' + name + '.webp';
        tourTitle.textContent = title;
      }, reduced ? 0 : 200);
    });
  });

  /* ───── 生产库二次确认演示 ───── */
  var gInput = $('#guard-input'), gOk = $('#guard-ok'), gCancel = $('#guard-cancel'), gResult = $('#guard-result');
  var GUARD_NAME = '订单库-生产';
  gInput.addEventListener('input', function () {
    gOk.disabled = gInput.value.trim() !== GUARD_NAME;
    gResult.textContent = '';
  });
  gOk.addEventListener('click', function () {
    gResult.textContent = '已通过审批。令牌 30 秒内有效，仅可使用一次。（这里只是演示，没有执行任何语句）';
    gOk.disabled = true;
  });
  gCancel.addEventListener('click', function () {
    gInput.value = ''; gOk.disabled = true; gResult.textContent = '已取消，什么都没有执行。';
  });

  /* ───── 首屏演示 ───── */
  var codeEl = $('#demo-code'), stage = $('#demo-stage'), statusEl = $('#demo-status');
  var titleEl = $('#demo-title'), chipEl = $('#demo-chip');
  var lines = $$('.hl');
  var runId = 0, current = 0, inView = true, userPicked = false;

  var KW = /('[^']*'?)|(\[[^\]]*\]?)|(--[^\n]*)|\b(SELECT|FROM|JOIN|ON|WHERE|GROUP BY|ORDER BY|UPDATE|SET|AS|AND|DESC|LIMIT)\b|\b(COUNT|SUM|NOW)(?=\()|\b(\d+)\b/g;
  function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function highlight(sql) {
    var out = '', last = 0, m;
    KW.lastIndex = 0;
    while ((m = KW.exec(sql))) {
      out += esc(sql.slice(last, m.index));
      var cls = m[1] ? 's' : m[2] ? 'r' : m[3] ? 'c' : m[4] ? 'k' : m[5] ? 'n' : 'n';
      out += '<span class="' + cls + '">' + esc(m[0]) + '</span>';
      last = m.index + m[0].length;
    }
    return out + esc(sql.slice(last));
  }

  function Cancelled() {}
  function makeCtx(id) {
    var alive = function () { return id === runId; };
    var sleep = function (ms) {
      return new Promise(function (res, rej) {
        if (reduced) ms = 0;
        setTimeout(function () { alive() ? res() : rej(new Cancelled()); }, ms);
      });
    };
    // 演示不在视口内或页面在后台时暂停，避免白白耗电
    var gate = function () {
      return new Promise(function (res, rej) {
        (function check() {
          if (!alive()) return rej(new Cancelled());
          if (inView && !document.hidden) return res();
          setTimeout(check, 300);
        })();
      });
    };
    var type = async function (sql) {
      if (reduced) { codeEl.innerHTML = highlight(sql); return; }
      for (var i = 1; i <= sql.length; i++) {
        codeEl.innerHTML = highlight(sql.slice(0, i));
        var ch = sql[i - 1];
        if (i % 12 === 0) await gate();
        await sleep(ch === '\n' ? 130 : ch === ' ' ? 26 : 15 + Math.random() * 22);
      }
    };
    return { alive: alive, sleep: sleep, type: type, gate: gate };
  }
  function status(html) { statusEl.innerHTML = html || '&nbsp;'; }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  var scenes = [
    /* 0 ── 多库广播执行 */
    {
      title: '广播执行',
      chip: '逐库独立执行，非原子操作',
      sql: "-- 目标：连接 订单库-*，库 shop_*\nUPDATE t_order\nSET status = 'closed'\nWHERE status = 'unpaid'\n  AND expire_at < NOW();",
      run: async function (c) {
        var html = '<p class="stage-line">规则展开为 <b>32 个库</b>，其中 <b class="prod">3 个生产库</b>，审批一次覆盖整批</p><div class="shards">';
        for (var i = 0; i < 32; i++) html += '<span class="shard">shop_' + pad2(i) + '</span>';
        html += '</div><div class="stage-foot" id="bfoot"></div>';
        stage.innerHTML = html;
        await c.type(this.sql);
        await c.sleep(500);
        status('执行中，并发 8');
        var cells = $$('.shard', stage), foot = $('#bfoot', stage);
        var FAIL = 17, done = 0;
        for (var b = 0; b < 4; b++) {
          var batch = cells.slice(b * 8, b * 8 + 8);
          batch.forEach(function (el) { el.classList.add('run'); });
          await c.sleep(420);
          for (var j = 0; j < batch.length; j++) {
            var idx = b * 8 + j;
            batch[j].classList.remove('run');
            batch[j].classList.add(idx === FAIL ? 'fail' : 'ok');
            if (idx !== FAIL) done++;
            status('执行中，并发 8，已完成 ' + (idx + 1) + ' / 32');
            await c.sleep(55);
          }
        }
        foot.innerHTML = '<span class="err">shop_17 失败：锁等待超时</span><button type="button" class="mini-btn" tabindex="-1">只重试失败项</button>';
        status('<span class="good">成功 31</span>，<span class="err">失败 1</span>，用时 1.9 s');
        await c.sleep(1500);
        var btn = $('.mini-btn', foot);
        btn.classList.add('press');
        await c.sleep(260);
        btn.classList.remove('press');
        cells[FAIL].className = 'shard run';
        await c.sleep(800);
        cells[FAIL].className = 'shard ok';
        foot.innerHTML = '<span class="good">32 个库全部成功</span>';
        status('<span class="good">成功 32 / 32</span>，共影响 18,204 行，用时 2.6 s');
      }
    },
    /* 1 ── 跨库联邦查询 */
    {
      title: '联邦查询',
      chip: '本地内存计算，非跨库一致性快照',
      sql: "SELECT u.name, COUNT(*) AS orders, SUM(o.amount) AS total\nFROM [订单库.shop.orders] o\nJOIN [用户库.users.public.profile] u ON o.uid = u.uid\nWHERE o.amount > 4500\nGROUP BY u.name ORDER BY total DESC",
      run: async function (c) {
        stage.innerHTML =
          '<div class="srcs">' +
            '<div class="src"><em>MySQL</em>订单库.shop.orders<em class="push">已下推 1 个条件</em><span>1,204 行，38 ms</span></div>' +
            '<div class="src"><em>PostgreSQL</em>用户库.users.public.profile<span>20,000 行，52 ms</span></div>' +
          '</div>' +
          '<table class="grid"><thead><tr><th>name</th><th>orders</th><th>total</th></tr></thead><tbody>' +
            '<tr><td>王伟</td><td>41</td><td>198,452.60</td></tr>' +
            '<tr><td>李娜</td><td>37</td><td>176,930.15</td></tr>' +
            '<tr><td>张敏</td><td>33</td><td>161,207.00</td></tr>' +
            '<tr><td>刘洋</td><td>29</td><td>140,885.42</td></tr>' +
          '</tbody></table>';
        await c.type(this.sql);
        await c.sleep(500);
        status('并发拉取 2 张源表…');
        var srcs = $$('.src', stage), rows = $$('tbody tr', stage);
        await c.sleep(450); srcs[0].classList.add('in');
        await c.sleep(450); srcs[1].classList.add('in');
        status('本地计算中…');
        await c.sleep(500);
        for (var i = 0; i < rows.length; i++) { rows[i].classList.add('in'); await c.sleep(110); }
        status('<span class="good">执行完成</span>，2 张源表，共 318 行，用时 96 ms（本地计算 4 ms）');
      }
    },
    /* 2 ── SQL 后悔药 */
    {
      title: '查询，然后回滚中心',
      chip: '行原值 AES-256-GCM 加密存本机',
      sql: "-- 糟了，忘写 WHERE\nUPDATE customers SET city = '深圳';",
      run: async function (c) {
        var data = [['1', '王伟', '北京'], ['2', '李娜', '上海'], ['3', '张敏', '广州'], ['4', '刘洋', '深圳'], ['5', '陈静', '杭州']];
        var html = '<table class="grid"><thead><tr><th>id</th><th>name</th><th>city</th></tr></thead><tbody>';
        data.forEach(function (r) { html += '<tr class="in"><td>' + r[0] + '</td><td>' + r[1] + '</td><td>' + r[2] + '</td></tr>'; });
        html += '</tbody></table><div class="stage-foot" id="ufoot"></div>';
        stage.innerHTML = html;
        await c.type(this.sql);
        await c.sleep(600);
        var cities = $$('tbody td:nth-child(3)', stage), foot = $('#ufoot', stage);
        cities.forEach(function (td) { td.textContent = '深圳'; td.classList.add('bad'); });
        status('<span class="err">影响 20 行</span>。已存后悔药：customers 的 20 行原值');
        await c.sleep(1100);
        foot.innerHTML = '<span>回滚中心：1 份快照，无冲突</span><button type="button" class="mini-btn" tabindex="-1">回滚 20 行</button>';
        await c.sleep(1500);
        var btn = $('.mini-btn', foot);
        btn.classList.add('press');
        await c.sleep(260);
        btn.classList.remove('press');
        for (var i = 0; i < cities.length; i++) {
          cities[i].textContent = data[i][2];
          cities[i].className = 'back';
          await c.sleep(120);
        }
        foot.innerHTML = '<span class="good">原值已在一个事务内写回</span>';
        status('<span class="good">已回滚 20 行</span>，0 行因冲突跳过');
        await c.sleep(1200);
        cities.forEach(function (td) { td.className = ''; });
      }
    }
  ];

  var HOLD = 4200; // 每幕演完后停留多久再切下一幕
  function setBar(i, p) { lines[i].style.setProperty('--p', p); }

  async function play(i) {
    var id = ++runId, c = makeCtx(id), sc = scenes[i];
    current = i;
    lines.forEach(function (b, k) { b.setAttribute('aria-pressed', String(k === i)); setBar(k, 0); });
    titleEl.textContent = sc.title;
    chipEl.textContent = sc.chip;
    codeEl.innerHTML = ''; stage.innerHTML = ''; status('');
    try {
      await c.gate();
      await sc.run(c);
      if (reduced) return;           // 减少动态效果：停在这一幕的最终画面，不自动轮播
      // 停留期间推进标题下方的进度条，然后播放下一幕
      var t0 = null, spent = 0;
      await new Promise(function (res, rej) {
        function tick(now) {
          if (!c.alive()) return rej(new Cancelled());
          if (t0 !== null && inView && !document.hidden) spent += now - t0;
          t0 = now;
          setBar(i, Math.min(1, spent / HOLD));
          spent >= HOLD ? res() : requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      });
      play((i + 1) % scenes.length);
    } catch (e) {
      if (!(e instanceof Cancelled)) throw e;
    }
  }

  lines.forEach(function (btn, i) {
    btn.addEventListener('click', function () { userPicked = true; play(i); });
  });
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (es) { inView = es[0].isIntersecting; }, { threshold: 0.15 }).observe($('#demo'));
  }
  play(0);
})();
