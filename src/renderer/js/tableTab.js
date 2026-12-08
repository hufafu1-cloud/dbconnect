// 表数据标签页：分页浏览 + 筛选 + 排序 + 行内编辑
import { el, iconEl, fmtCount } from './util.js';
import { connById, connLabel, connColor, state, setActiveTarget } from './state.js';
import { addTab } from './tabs.js';
import { DataGrid } from './grid.js';
import { quoteIdentOf, quoteLiteralOf, whereLiteralOf } from './dbTypes.js';
import { toast, confirmDialog } from './toast.js';
import { statusbar } from './statusbar.js';
import { authorizeOperation } from './danger.js';
import { getSetting, updateSettings } from './settings.js';
import { noteOpened } from './recentStore.js';
import { t } from './i18n.js';

const PAGE_SIZES = [100, 500, 1000];

/** 默认每页行数来自「选项」，不再是写死的 500——改过之后重启仍然生效 */
function defaultPageSize() {
  const configured = Number(getSetting('tablePageSize'));
  return PAGE_SIZES.includes(configured) ? configured : 500;
}

export function openTableTab(target, openOpts) {
  setActiveTarget(target, 'table-tab');
  noteOpened({ ...target, kind: 'table' });
  const restored = openOpts && openOpts.restoreState;
  const tabId = (openOpts && openOpts.restoreId) || `table:${target.connId}|${target.db}|${target.schema || ''}|${target.table}`;
  const tab = addTab({ id: tabId, title: target.table, icon: 'table', color: connColor(target.connId), target: { ...target }, tooltip: `${connLabel(target.connId)} / ${target.db || ''} / ${target.table}` });
  if (tab.pane.childElementCount) {
    // 已存在：若带新筛选条件则套用并重载
    if (openOpts && openOpts.initialWhere && tab._applyWhere) tab._applyWhere(openOpts.initialWhere);
    return tab;
  }

  let page = restored && Number.isSafeInteger(Number(restored.page)) ? Math.max(1, Number(restored.page)) : 1;
  let pageSize = restored && PAGE_SIZES.includes(Number(restored.pageSize)) ? Number(restored.pageSize) : defaultPageSize();
  let total = null;
  let where = (openOpts && openOpts.initialWhere) || (restored && typeof restored.where === 'string' ? restored.where : '');
  // 多列排序：[{col, dir}]，按优先级排列。旧草稿里是单列的 orderBy/orderDir，兼容读入。
  let sortList = Array.isArray(restored && restored.sortList)
    ? restored.sortList.filter((item) => item && typeof item.col === 'string')
      .map((item) => ({ col: item.col, dir: item.dir === 'desc' ? 'desc' : 'asc' }))
    : (restored && typeof restored.orderBy === 'string' && restored.orderBy
      ? [{ col: restored.orderBy, dir: restored.orderDir === 'desc' ? 'desc' : 'asc' }]
      : []);
  let colLayout = (restored && restored.colLayout) || null;
  // 列头筛选行的原文（列名 -> 用户输入），拼成 SQL 由下面的 filterWhere() 负责
  let colFilters = (restored && restored.colFilters && typeof restored.colFilters === 'object')
    ? { ...restored.colFilters } : {};
  let readonly = true;
  let loading = false;
  let applying = false;
  let confirmingReload = false;
  let viewMode = restored && restored.viewMode === 'form' ? 'form' : 'grid'; // grid | form

  const pageInput = el('input', { type: 'text', value: String(page), style: { width: '44px', textAlign: 'center' } });
  const pageLabel = el('span', { style: { color: 'var(--text-muted)', fontSize: '12px' } }, '');
  const whereInput = el('input', { type: 'text', value: where, placeholder: 'WHERE 条件，如: id > 100 AND name LIKE \'%张%\'', style: { width: '300px', fontFamily: 'var(--mono)' } });
  const roBadge = el('span', { class: 'readonly-badge', style: { display: 'none' } }, '只读（无主键）');
  const infoEl = el('span', {}, '');
  const statsEl = el('span', { class: 'grid-stats' });

  /**
   * 选区统计。数值列才给求和/平均/最值——把文本当 0 参与求和是错的，
   * 所以选区里没有数值时只显示单元格数，不显示一个误导性的 0。
   */
  function renderStats(host, stats) {
    host.replaceChildren();
    if (!stats || stats.cells <= 1) return;
    const num = (v) => (Number.isInteger(v) ? String(v) : Number(v).toFixed(2));
    const item = (label, value) => el('span', {}, `${label} `, el('b', {}, value));
    host.append(item('计数', String(stats.cells)));
    if (stats.nonNull !== stats.cells) host.append(item('非空', String(stats.nonNull)));
    if (stats.numeric) {
      host.append(item('求和', num(stats.sum)));
      host.append(item('平均', num(stats.avg)));
      host.append(item('最小', num(stats.min)));
      host.append(item('最大', num(stats.max)));
    }
  }

  const blobCtxFor = (rowIdx, colName) => {
    const pk = grid._pkOf(rowIdx, false);
    if (!pk) return null;
    return { connId: target.connId, db: target.db, schema: target.schema, table: target.table, column: colName, pk };
  };

  const grid = new DataGrid(el('div'), {
    paged: true,
    isSaving: () => loading || applying || confirmingReload,
    editable: true,
    cellPreview: true,
    onSort: (list) => reloadPage(() => { sortList = list; page = 1; }, () => {
      grid.setSortList(sortList);
      grid.render();
    }),
    onLayoutChange: (layout) => { colLayout = layout; tab.touchRecovery(); },
    onFilter: (filters) => reloadPage(() => { colFilters = filters; page = 1; }, () => {
      grid.filters = { ...colFilters };
      if (Object.keys(colFilters).length) grid.showFilterRow = true;
      btnFilterRow.classList.toggle('active', grid.showFilterRow);
      grid.render();
    }),
    onSelectionStats: (stats) => renderStats(statsEl, stats),
    onChange: () => { updateDirty(); if (viewMode === 'form') { /* 网格已更新模型，表单下次渲染读取最新值 */ } },
    copyContext: {
      table: target.table,
      connId: target.connId,
      db: target.db,
      schema: target.schema,
      connType: (state.connections.find((c) => c.id === target.connId) || {}).type,
    },
    onJumpFk: (fk, value) => {
      const cond = `${qi(fk.refColumn)} = ${jumpLit(value)}`;
      openTableTab({ connId: target.connId, db: target.db, schema: fk.refSchema || target.schema, table: fk.refTable }, { initialWhere: cond });
    },
  });

  const mkBtn = (icon, label, onClick, extra) =>
    el('button', { class: 'pbtn' + (extra ? ' ' + extra : ''), onClick }, iconEl(icon), label);

  const btnApply = mkBtn('check', '应用', applyChanges, 'success');
  const btnDiscard = mkBtn('cross', '放弃', discardChanges, 'danger');
  const btnAdd = mkBtn('plus', '添加行', () => { if (canEdit()) grid.addNewRow(); });
  const btnDel = mkBtn('minus', '删除行', () => { if (canEdit()) { grid.deleteSelected(); updateDirty(); } });
  const btnView = mkBtn('objects', '表单视图', () => toggleView());
  const btnCellPreview = mkBtn('info', '单元格查看器', () => {
    const visible = grid.setCellPreviewVisible(!grid.isCellPreviewVisible());
    btnCellPreview.classList.toggle('active', visible);
  });
  btnCellPreview.title = '显示或隐藏选中单元格的完整内容';
  const btnProfile = mkBtn('explain', '列画像', () => toggleProfile());
  btnProfile.title = '统计整表每列的空值率、去重数、取值分布与数值分布（按需触发，要扫一遍表）';
  // 列头筛选行：条件会下推成 SQL WHERE，不是只过滤当前页
  const btnFilterRow = mkBtn('filter', '筛选行', () => {
    const on = grid.toggleFilterRow();
    btnFilterRow.classList.toggle('active', on);
  });
  btnFilterRow.title = '在列头下方显示筛选框，条件会下推到 SQL（不只过滤当前页）';

  function canEdit() {
    if (readonly) { toast.info(roBadge.textContent || '该表没有主键，数据为只读'); return false; }
    return true;
  }

  const toolbar = el('div', { class: 'pane-toolbar' },
    mkBtn('filter', '条件', () => toggleBuilder()),
    btnFilterRow,
    whereInput,
    mkBtn('run', '应用筛选', () => applyWhere(whereInput.value.trim())),
    el('span', { class: 'sep' }),
    btnAdd, btnDel, btnApply, btnDiscard,
    el('span', { class: 'sep' }),
    btnView,
    btnCellPreview,
    btnProfile,
    mkBtn('importIcon', '导入', async () => {
      const { openImportWizard } = await import('./importWizard.js');
      openImportWizard(target);
    }),
    mkBtn('exportIcon', '导出', async () => {
      const { openTableExportDialog } = await import('./exportMenu.js');
      // 导出要带上列头筛选，否则导出的内容和屏幕上看到的不一致
      openTableExportDialog(target, effectiveWhere());
    }),
    el('span', { class: 'spring' }),
    roBadge,
  );

  // ---------- 筛选构建器 ----------
  const connType = (state.connections.find((c) => c.id === target.connId) || {}).type || 'mysql';
  const qi = quoteIdentOf(connType);
  const lit = quoteLiteralOf(connType);
  const whereLit = whereLiteralOf(connType);
  const colTypeOf = (name) => {
    const c = (grid.columns || []).find((x) => x.name === name);
    return c && c.type ? String(c.type) : '';
  };
  /** 条件里的值字面量：按列类型决定要不要加引号，详见 whereLiteralOf */
  const valueLit = (col, v) => whereLit(colTypeOf(col), v);
  // 外键跳转的目标列在另一张表里，拿不到它的类型定义；
  // 但驱动返回的 JS 类型已经说明了问题：字符串列回来的就是字符串。
  const jumpLit = (v) => (typeof v === 'number' ? String(v) : lit(v));

  /**
   * 把列头筛选行的原文拼成 WHERE 片段。
   *
   * 条件是**下推到 SQL** 的，不是只过滤当前页——表是分页的，
   * 只筛当前页会让用户以为「北京只有这几条」，那是错的。
   *
   * 输入语法（对着输入框的 title 提示）：
   *   abc      → LIKE '%abc%'
   *   >100     → > 100      （>= <= <> != > < = 都支持）
   *   null     → IS NULL
   *   !null    → IS NOT NULL
   * 值一律走 lit()/valueLit() 转义，不直接拼用户原文。
   */
  function filterWhere() {
    const parts = [];
    for (const [col, raw] of Object.entries(colFilters || {})) {
      const text = String(raw == null ? '' : raw).trim();
      if (!text) continue;
      if (/^null$/i.test(text)) { parts.push(`${qi(col)} IS NULL`); continue; }
      if (/^!\s*null$/i.test(text)) { parts.push(`${qi(col)} IS NOT NULL`); continue; }
      const m = /^(>=|<=|<>|!=|>|<|=)\s*(.+)$/.exec(text);
      if (m) {
        parts.push(`${qi(col)} ${m[1] === '!=' ? '<>' : m[1]} ${valueLit(col, m[2])}`);
        continue;
      }
      parts.push(`${qi(col)} LIKE ${lit(`%${text}%`)}`);
    }
    return parts.join(' AND ');
  }

  /** 手写 WHERE 与列头筛选的合集；两边都有时各自加括号再 AND */
  function effectiveWhere() {
    const manual = (where || '').trim();
    const filtered = filterWhere();
    if (manual && filtered) return `(${manual}) AND (${filtered})`;
    return manual || filtered;
  }
  const OPS = [
    ['=', '='], ['<>', '<>'], ['>', '>'], ['>=', '>='], ['<', '<'], ['<=', '<='],
    ['contains', '包含'], ['starts', '开头是'], ['in', 'IN 列表'], ['null', '为空'], ['notnull', '不为空'],
  ];
  const builderRows = [];
  const builderRowsHost = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } });
  const builderPanel = el('div', { class: 'filter-builder', style: { display: 'none' } },
    builderRowsHost,
    el('div', { style: { display: 'flex', gap: '6px', marginTop: '6px' } },
      el('button', { class: 'pbtn', onClick: () => { addBuilderRow(); } }, iconEl('plus'), '添加条件'),
      el('button', { class: 'pbtn success', onClick: applyBuilder }, iconEl('check'), '应用'),
      el('button', { class: 'pbtn', onClick: () => reloadPage(() => {
        builderRows.length = 0;
        renderBuilder();
        whereInput.value = where = '';
        page = 1;
      }) }, iconEl('cross'), '清除')));

  function toggleBuilder() {
    const show = builderPanel.style.display === 'none';
    builderPanel.style.display = show ? '' : 'none';
    if (show && !builderRows.length) addBuilderRow();
    if (show) renderBuilder();
  }

  function addBuilderRow() {
    builderRows.push({ conn: 'AND', col: '', op: '=', val: '' });
    renderBuilder();
  }

  function renderBuilder() {
    builderRowsHost.innerHTML = '';
    const colNames = grid.columns.map((c) => c.name);
    builderRows.forEach((r, i) => {
      const connSel = el('select', { style: { width: '64px', visibility: i === 0 ? 'hidden' : 'visible' } },
        el('option', { value: 'AND' }, 'AND'), el('option', { value: 'OR' }, 'OR'));
      connSel.value = r.conn;
      connSel.addEventListener('change', () => { r.conn = connSel.value; });
      const colSel = el('select', { style: { minWidth: '130px' } },
        ...colNames.map((n) => el('option', { value: n }, n)));
      if (r.col && colNames.includes(r.col)) colSel.value = r.col; else r.col = colNames[0] || '';
      colSel.addEventListener('change', () => { r.col = colSel.value; });
      const opSel = el('select', {}, ...OPS.map(([v, label]) => el('option', { value: v }, label)));
      opSel.value = r.op;
      const valInput = el('input', { type: 'text', value: r.val, placeholder: 'IN 用逗号分隔', style: { width: '180px', fontFamily: 'var(--mono)' } });
      valInput.addEventListener('input', () => { r.val = valInput.value; });
      valInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyBuilder(); });
      const syncVal = () => { valInput.disabled = r.op === 'null' || r.op === 'notnull'; };
      opSel.addEventListener('change', () => { r.op = opSel.value; syncVal(); });
      syncVal();
      builderRowsHost.append(el('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
        connSel, colSel, opSel, valInput,
        el('button', { class: 'pbtn danger', title: '移除', onClick: () => { builderRows.splice(i, 1); renderBuilder(); } }, '✕')));
    });
    if (!builderRows.length) {
      builderRowsHost.append(el('span', { style: { color: 'var(--text-muted)', fontSize: '12px' } }, '点击“添加条件”开始构建筛选'));
    }
  }

  function buildCond(r) {
    if (!r.col) return null;
    const c = qi(r.col);
    switch (r.op) {
      case 'contains': return `${c} LIKE ${lit('%' + r.val + '%')}`;
      case 'starts': return `${c} LIKE ${lit(r.val + '%')}`;
      case 'in': {
        const parts = String(r.val).split(/[,，]/).map((s) => s.trim()).filter(Boolean);
        if (!parts.length) return null;
        return `${c} IN (${parts.map((v) => valueLit(r.col, v)).join(', ')})`;
      }
      case 'null': return `${c} IS NULL`;
      case 'notnull': return `${c} IS NOT NULL`;
      default: return r.val === '' ? null : `${c} ${r.op} ${valueLit(r.col, r.val)}`;
    }
  }

  function applyBuilder() {
    const parts = [];
    builderRows.forEach((r, i) => {
      const cond = buildCond(r);
      if (!cond) return;
      parts.push(parts.length ? `${r.conn} ${cond}` : cond);
    });
    applyWhere(parts.join(' ').trim());
  }

  const gridHost = grid.host;
  gridHost.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column;';
  // 列画像宿主：右侧抽屉。默认不创建面板实例，点开才建——
  // 它一建就要扫表，而打开表看数据是最高频的动作。
  const profileHost = el('div', { class: 'profile-panel', style: { display: 'none' } });
  let profilePanel = null;
  async function toggleProfile() {
    if (profileHost.style.display !== 'none') {
      profileHost.style.display = 'none';
      btnProfile.classList.remove('active');
      return;
    }
    profileHost.style.display = '';
    btnProfile.classList.add('active');
    if (!profilePanel) {
      const { createProfilePanel } = await import('./profilePanel.js');
      profilePanel = createProfilePanel(profileHost, target);
    }
  }

  // 表单视图宿主
  const formHost = el('div', { style: { flex: '1', minHeight: '0', overflow: 'auto', display: 'none' } });
  let formView = null;

  async function toggleView() {
    if (viewMode === 'grid') {
      const { FormView } = await import('./formView.js');
      if (!formView) formView = new FormView(formHost, grid, { isReadonly: () => readonly, blobCtx: blobCtxFor });
      viewMode = 'form';
      gridHost.style.display = 'none';
      formHost.style.display = '';
      btnView.classList.add('active');
      formView.setIndex(0);
    } else {
      viewMode = 'grid';
      formHost.style.display = 'none';
      gridHost.style.display = 'flex';
      btnView.classList.remove('active');
      grid.render(); // 同步表单中所做的编辑
    }
    if (tab.touchRecovery) tab.touchRecovery();
  }

  // FK 跳转用的列映射 + 重载筛选
  async function loadFkMap() {
    try {
      const fks = await window.api.db.foreignKeys(target.connId, { db: target.db, schema: target.schema, table: target.table });
      const map = {};
      for (const fk of fks) {
        fk.columns.forEach((c, i) => { map[c] = { refTable: fk.refTable, refColumn: fk.refColumns[i], refSchema: fk.refSchema }; });
      }
      grid.opts.fkMap = map;
    } catch (e) { grid.opts.fkMap = null; }
  }
  tab._applyWhere = (cond) => {
    tab.activate();
    applyWhere(cond);
  };

  // Navicat 式底部记录操作区：添加 / 删除 / 应用 / 放弃 + 当前记录位置
  const recEl = el('span', { style: { color: 'var(--text-muted)', fontSize: '12px', whiteSpace: 'nowrap' } }, '');
  const navBtn = (label, title, onClick, extra) =>
    el('button', { class: 'pbtn' + (extra ? ' ' + extra : ''), title, onClick, style: { minWidth: '26px', padding: '2px 7px' } }, label);
  const navAdd = navBtn('＋', '添加行', () => { if (canEdit()) grid.addNewRow(); });
  const navDel = navBtn('－', '删除选中行', () => { if (canEdit()) { grid.deleteSelected(); updateDirty(); } });
  const navApply = navBtn('✓', '应用更改', applyChanges, 'success');
  const navDiscard = navBtn('✗', '放弃更改', discardChanges, 'danger');

  function updateRecordInfo() {
    if (total === null) { recEl.textContent = ''; return; }
    const hasSel = grid.selection.size && grid.lastSel !== null;
    recEl.textContent = hasSel
      ? `第 ${fmtCount((page - 1) * pageSize + grid.lastSel + 1)} 条（共 ${fmtCount(total)} 条）`
      : `共 ${fmtCount(total)} 条记录`;
  }
  grid.opts.onSelect = () => updateRecordInfo();

  const pager = el('div', { class: 'pane-info' },
    el('span', { style: { display: 'inline-flex', gap: '2px', alignItems: 'center' } },
      navAdd, navDel, navApply, navDiscard),
    el('span', { class: 'sep' }),
    el('button', { class: 'pbtn table-refresh-bottom', title: '刷新当前表数据', onClick: () => reloadPage() }, iconEl('refresh'), '刷新'),
    el('span', { class: 'sep' }),
    el('span', { style: { display: 'inline-flex', gap: '2px', alignItems: 'center' } },
      el('button', { class: 'pbtn', title: '第一页', onClick: () => goPage(1) }, '⏮'),
      el('button', { class: 'pbtn', title: '上一页', onClick: () => goPage(page - 1) }, '◀'),
      pageInput,
      pageLabel,
      el('button', { class: 'pbtn', title: '下一页', onClick: () => goPage(page + 1) }, '▶'),
      el('button', { class: 'pbtn', title: '最后一页', onClick: () => goPage(Infinity) }, '⏭')),
    el('span', {}, '每页',
      (() => {
        const sel = el('select', {}, ...PAGE_SIZES.map((n) => el('option', { value: n, selected: n === pageSize ? 'selected' : null }, n)));
        sel.value = String(pageSize);
        sel.addEventListener('change', () => reloadPage(() => {
          pageSize = Number(sel.value);
          page = 1;
          // 同时记成新的默认值：用户改一次，以后新打开的表和下次启动都沿用
          updateSettings({ tablePageSize: pageSize }).catch(() => { /* 保存失败不影响本次翻页 */ });
        }, () => { sel.value = String(pageSize); }));
        return sel;
      })(), '行'),
    recEl,
    statsEl,
    infoEl,
  );

  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const n = parseInt(pageInput.value, 10);
      if (n >= 1) goPage(n);
    }
  });
  whereInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyWhere(whereInput.value.trim());
  });

  const workArea = el('div', { class: 'table-work' }, gridHost, formHost, profileHost);
  tab.pane.append(toolbar, builderPanel, workArea, pager);
  tab._toggleProfile = toggleProfile;
  tab._profileData = () => (profilePanel ? profilePanel.data : null);
  tab._runProfile = async (scope) => {
    await toggleProfile();
    await profilePanel.run(scope);
    return profilePanel.data;
  };
  tab.setRecovery('table', () => (grid.isDirty() ? null : {
    target: { ...target },
    where,
    sortList,
    colLayout,
    colFilters,
    page,
    pageSize,
    viewMode,
  }));
  tab.setIsDirty(() => grid.isDirty());
  tab.setOnShow(() => {
    setActiveTarget(target, 'table-tab');
    statusbar.setLeft(`${connLabel(target.connId)} › ${target.db || ''} › ${target.table}`);
  });

  function pageCount() {
    return total === null ? null : Math.max(1, Math.ceil(total / pageSize));
  }

  function applyWhere(condition) {
    return reloadPage(() => {
      whereInput.value = where = condition;
      page = 1;
    });
  }

  function goPage(n) {
    return reloadPage(() => {
      const pc = pageCount() || 1;
      page = Math.min(Math.max(1, n === Infinity ? pc : n), pc);
    }, () => { pageInput.value = String(page); });
  }

  async function reloadPage(change = () => {}, restore = () => {}) {
    if (loading || applying || confirmingReload) { restore(); return; }
    grid.commitEditor();
    if (grid.isDirty()) {
      confirmingReload = true;
      const ok = await confirmDialog(t('未应用的更改'), t('重新加载将丢弃当前页未应用的更改。继续吗？'), {
        danger: true, okLabel: t('继续'),
      });
      confirmingReload = false;
      if (!ok) { restore(); return; }
    }
    change();
    await load();
  }

  async function load() {
    if (loading) return;
    loading = true;
    grid.clearRange();
    infoEl.textContent = '加载中…';
    try {
      const r = await window.api.db.tableData(target.connId, {
        db: target.db, schema: target.schema, table: target.table,
        page, pageSize, where: effectiveWhere(), orderBy: sortList,
      });
      total = r.total;
      const connectionReadOnly = connById(target.connId)?.readOnly === true;
      readonly = connectionReadOnly || !!r.readonlyReason || !r.pk || !r.pk.length;
      roBadge.textContent = connectionReadOnly ? t('只读连接') : r.readonlyReason || '只读（无主键）';
      roBadge.title = roBadge.textContent;
      roBadge.style.display = readonly ? '' : 'none';
      grid.opts.editable = !readonly;
      grid.setSortList(sortList);
      grid.setData({ columns: r.columns, rows: r.rows, pk: r.pk, rowIds: r.rowIds, rowIdColumn: r.rowIdColumn });
      // 列布局与筛选行要在 setData 之后恢复：setData 检测到列集合变化会先清掉它们
      const hasFilters = Object.keys(colFilters).length > 0;
      if (colLayout || hasFilters) {
        if (colLayout) grid.setLayout(colLayout);
        if (hasFilters) { grid.filters = { ...colFilters }; grid.showFilterRow = true; }
        grid.render();
      }
      btnFilterRow.classList.toggle('active', grid.showFilterRow);
      pageInput.value = String(page);
      pageLabel.textContent = `/ ${pageCount()} 页`;
      infoEl.textContent = `共 ${fmtCount(total)} 行 · 本页 ${r.rows.length} 行 · 查询耗时 ${r.ms} ms`;
      statusbar.setRight(`${fmtCount(total)} 行 · ${r.ms} ms`);
      if (viewMode === 'form' && formView) formView.setIndex(0);
      updateRecordInfo();
      updateDirty();
      if (tab.touchRecovery) tab.touchRecovery();
    } catch (e) {
      infoEl.textContent = '';
      toast.error('加载失败: ' + e.message);
    } finally {
      loading = false;
    }
  }

  function updateDirty() {
    tab.setDirty(grid.isDirty());
    const n = grid.cellEdits.size + grid.newRows.length + grid.deletedRows.size;
    btnApply.disabled = !grid.isDirty();
    btnDiscard.disabled = !grid.isDirty();
    navApply.disabled = !grid.isDirty();
    navDiscard.disabled = !grid.isDirty();
    if (grid.isDirty()) infoEl.textContent = `待应用更改: ${n} 处（点击“应用”提交）`;
  }

  async function applyChanges() {
    const edits = grid.getPendingEdits();
    if (!edits.length || applying) return;
    applying = true;
    try {
      const approved = await authorizeOperation('db.applyEdits', {
        connId: target.connId,
        db: target.db, schema: target.schema, table: target.table, edits,
      });
      if (!approved) return;
      const r = await window.api.db.applyEdits(target.connId, approved);
      toast.success(`已应用 ${r.count} 处更改`);
      await load();
    } catch (e) {
      toast.error('应用失败（已回滚）:\n' + e.message, 12000);
    } finally {
      applying = false;
    }
  }

  async function discardChanges() {
    grid.clearPending();
    grid.render();
    updateDirty();
    infoEl.textContent = '已放弃全部更改';
  }

  load();
  loadFkMap();
  if (viewMode === 'form') {
    // toggleView expects the current mode to be grid before switching.
    viewMode = 'grid';
    toggleView();
  }
  return tab;
}
