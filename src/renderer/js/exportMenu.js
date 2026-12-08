// 表和查询结果共用的导出选项。
import { el } from './util.js';
import { openModal, toast } from './toast.js';
import { authorizeOperation } from './danger.js';
import { t } from './i18n.js';

const FORMATS = [
  { key: 'csv', label: 'CSV 文件 (*.csv)', ext: 'csv' },
  { key: 'xlsx', label: 'Excel 工作簿 (*.xlsx)', ext: 'xlsx' },
  { key: 'json', label: 'JSON 文件 (*.json)', ext: 'json' },
  { key: 'sql', label: 'SQL 脚本 (*.sql)', ext: 'sql' },
  { key: 'md', label: 'Markdown 表格 (*.md)', ext: 'md' },
];

function resultNotes(result) {
  const notes = [];
  if (result.snapshotConsistent === false) {
    notes.push('已使用主键游标分页；导出期间若数据被修改，结果不代表单一时间点快照。');
  }
  if (result.formulaEscaped) {
    notes.push(`为防止表格公式注入，CSV 中 ${result.formulaEscaped.toLocaleString()} 个危险前缀单元格已添加英文单引号；需字节级原值请改用 JSON。`);
  }
  return notes.length ? '\n注意：' + notes.join('\n') : '';
}

export function pickExportPath(defaultName, { label, ext }) {
  const name = String(defaultName || 'export').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
  return window.api.dlg.saveFile({
    title: t('选择保存位置'),
    defaultPath: `${name}.${ext}`,
    filters: [{ name: label, extensions: [ext] }],
  });
}

export function openTableExportDialog(target, where = '') {
  return openExportDialog({
    title: t('导出数据'),
    scope: [target.db, target.schema, target.table].filter(Boolean).join(' › '),
    detail: where ? t('导出范围：符合当前筛选条件的数据') : '',
    defaultName: target.table,
    write: async (file, format) => {
      const approved = await authorizeOperation('db.exportTable', {
        connId: target.connId, db: target.db, schema: target.schema, table: target.table, where, file, format,
      });
      return approved ? window.api.db.exportTable(target.connId, approved) : null;
    },
  });
}

export function openRowsExportDialog({ connId, columns, rows, defaultName }) {
  return openExportDialog({
    title: t('导出结果'),
    detail: t('共 {rows} 行', { rows: rows.length.toLocaleString() }),
    defaultName: defaultName || 'result',
    targetTable: defaultName || 'exported_table',
    write: (file, format, sqlTableName) => window.api.db.exportRows(connId, {
      file, format, columns, rows, sqlTableName,
    }),
  });
}

function openExportDialog({ title, scope, detail, defaultName, targetTable, write }) {
  const format = el('select', {}, ...FORMATS.map((item) => el('option', { value: item.key }, t(item.label))));
  const input = el('input', { type: 'text', value: targetTable || '', spellcheck: false });
  const tableField = el('label', { class: 'export-field', hidden: true }, t('目标表名'), input);
  const controls = el('fieldset', { class: 'export-fields' },
    el('label', { class: 'export-field' }, t('文件格式'), format), tableField);
  const status = el('div', { class: 'export-status', role: 'status' });
  let busy = false;
  let completed = false;

  const modal = openModal({
    title,
    width: 460,
    beforeClose: () => !busy,
    body: el('div', { class: 'export-options' }, scope ? el('div', {}, scope) : null,
      detail ? el('div', { class: 'export-detail' }, detail) : null, controls, status),
    buttons: [
      { label: t('关闭') },
      { label: t('选择保存位置…'), primary: true, onClick: () => { void run(); return false; } },
    ],
  });
  const next = modal.overlay.querySelector('.modal-foot .primary');
  format.addEventListener('change', () => {
    tableField.hidden = !targetTable || format.value !== 'sql';
    status.textContent = '';
  });
  format.focus();

  async function run() {
    if (busy || completed) return;
    const selected = FORMATS.find((item) => item.key === format.value);
    const sqlTableName = tableField.hidden ? null : input.value.trim();
    if (sqlTableName === '') {
      status.textContent = t('请输入目标表名。');
      input.focus();
      return;
    }

    busy = true;
    controls.disabled = next.disabled = true;
    status.textContent = '';
    try {
      const file = await pickExportPath(defaultName, { ...selected, label: t(selected.label) });
      if (!file) return;
      status.textContent = t('正在导出…');
      const result = await write(file, selected.key, sqlTableName);
      if (!result) { status.textContent = ''; return; }
      completed = true;
      const notes = resultNotes(result);
      const summary = t('已导出 {rows} 行', { rows: result.rows.toLocaleString() });
      status.textContent = `${summary}\n${result.file}${notes}`;
      toast.success(status.textContent, notes ? 10000 : 5000);
    } catch (error) {
      status.textContent = t('导出失败：{message}', { message: error.message });
      toast.error(status.textContent);
    } finally {
      busy = false;
      controls.disabled = next.disabled = completed;
    }
  }
  return modal;
}
