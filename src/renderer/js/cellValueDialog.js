import { t } from './i18n.js';
import { openModal, toast } from './toast.js';
import { cellText, el } from './util.js';

// 先校验语法，再用原始 token 排版，保留大整数、指数写法、转义和重复键。
const JSON_TOKEN = /"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;

function formatJson(text) {
  const parts = [];
  let depth = 0;
  let previous;
  for (const [token] of text.matchAll(JSON_TOKEN)) {
    const closing = token === '}' || token === ']';
    const opening = previous === '{' || previous === '[';
    if (closing) depth--;
    if (previous === ':') parts.push(' ');
    else if (closing ? !opening : opening || previous === ',') {
      parts.push('\n', '  '.repeat(Math.min(depth, 40)));
    }
    parts.push(token);
    if (token === '{' || token === '[') depth++;
    previous = token;
  }
  return parts.join('');
}

function highlightJson(pre, text) {
  // 大值依然可完整复制，避免为每个 token 创建 DOM 节点。
  if (text.length > 128_000) { pre.textContent = text; return; }
  const fragment = document.createDocumentFragment();
  let end = 0;
  for (const { 0: token, index } of text.matchAll(JSON_TOKEN)) {
    fragment.append(text.slice(end, index));
    end = index + token.length;
    if (token.startsWith('"')) {
      const kind = text[end] === ':' ? 'key' : 'string';
      fragment.append(el('span', { class: `cell-json-${kind}` }, token));
    } else if ('{}[],:'.includes(token)) fragment.append(token);
    else fragment.append(el('span', { class: 'cell-json-literal' }, token));
  }
  fragment.append(text.slice(end));
  pre.replaceChildren(fragment);
}

function validateJson(text) {
  try { JSON.parse(text); return null; }
  catch (error) { return error; }
}

function errorPosition(error, text) {
  const match = /\bposition (\d+)/i.exec(error.message);
  if (match) return Number(match[1]);
  if (/unexpected end/i.test(error.message)) return text.length;
  // 有些 V8 错误只报告出错的 token。按 JSON 语法找到第一个不符合预期的位置。
  const lex = /[\t\r\n ]+|"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[\s\S]/g;
  const closers = [];
  let expect = 'value';
  for (const { 0: token, index } of text.matchAll(lex)) {
    if (/^[\t\r\n ]/.test(token)) continue;
    const closer = closers.at(-1);
    if (token === closer && ['afterValue', 'keyOrEnd', 'valueOrEnd'].includes(expect)) {
      closers.pop();
      expect = 'afterValue';
    } else if (expect === 'key' || expect === 'keyOrEnd') {
      if (token.length < 2 || token[0] !== '"') return index;
      expect = 'colon';
    } else if (expect === 'colon') {
      if (token !== ':') return index;
      expect = 'value';
    } else if (expect === 'afterValue') {
      if (token !== ',' || !closer) return index;
      expect = closer === '}' ? 'key' : 'value';
    } else if (token === '{' || token === '[') {
      closers.push(token === '{' ? '}' : ']');
      expect = token === '{' ? 'keyOrEnd' : 'valueOrEnd';
    } else if ((token.length >= 2 && token[0] === '"') || /^-?\d|^(?:true|false|null)$/.test(token)) {
      expect = 'afterValue';
    } else return index;
  }
  return text.length;
}

export function openCellValueDialog({ column, value, truncated, bulk, onApply, onClose }) {
  const originalNull = !bulk && value == null;
  const raw = cellText(value);
  const nativeJson = /^jsonb?$/i.test((column.type || '').trim());
  const looksLikeJson = (text) => nativeJson || /^\s*[\[{]/.test(text);
  const editable = !!onApply;
  const hasJson = !editable && !originalNull && !truncated && looksLikeJson(raw) && !validateJson(raw);
  let formatted;
  let jsonEditor;
  let jsonOriginal;
  let jsonFormatted;
  let jsonDraft;
  let mode;
  let skipDiscard = false;
  let draftNull = originalNull;
  let bulkHasValue = value !== undefined;
  const button = (label, onClick, primary = false) => el('button', {
    class: primary ? 'btn primary' : 'btn', type: 'button', onClick,
  }, t(label));
  const rawButton = button('原文', () => showValue('raw'));
  const jsonButton = button('JSON', () => showValue('json'));
  const tabs = el('div', { class: 'cell-value-modes', role: 'group', 'aria-label': t('查看格式'), hidden: !hasJson }, rawButton, jsonButton);
  const pre = el('pre', { class: 'viewer-text cell-value-content', tabIndex: 0, 'aria-label': t('单元格内容') });
  const input = el('textarea', {
    class: 'viewer-text cell-value-content', spellcheck: false, 'aria-label': t('单元格内容'),
  });
  input.value = raw;
  const initialInput = input.value;
  const viewport = el('div');
  const jsonHost = el('div', { class: 'viewer-text cell-value-content cell-json-editor' });
  const length = el('span', { class: 'cell-value-length' });
  const status = el('div', { class: 'cell-value-status', role: 'alert', hidden: true });
  const discard = el('div', { class: 'cell-value-discard', role: 'alert', hidden: true },
    el('span', {}, t('放弃这次未保存的修改？')),
    button('继续编辑', () => { discard.hidden = true; showValue('raw'); }),
    button('放弃修改', () => { skipDiscard = true; modal.close(); }));
  const details = el('div', { class: 'cell-value-details' },
    column.type ? el('span', {}, column.type) : null,
    length,
    onApply ? null : el('span', {}, t(truncated ? '内容已截断，仅供查看' : '只读')));
  const body = el('div', {}, bulk ? el('p', { class: 'cell-value-fill-description' }, bulk.description) : null,
    viewport, details, status, discard);
  const footer = el('div', { class: 'modal-foot cell-value-actions' });
  const dirty = () => bulk ? bulkHasValue : draftNull !== originalNull || (!draftNull && input.value !== initialInput);
  const title = t(bulk ? '批量填充 — {column}' : editable ? '编辑单元格 — {column}' : '单元格查看器 — {column}', { column: column.name });
  const modal = openModal({
    title,
    width: 680,
    body: el('div', {}, tabs, body),
    footer,
    beforeClose: () => {
      if (!editable || skipDiscard || !dirty()) return true;
      discard.hidden = false;
      discard.querySelector('button').focus();
      return false;
    },
    onClose,
  });
  modal.overlay.classList.add('cell-value-overlay');
  const dialog = modal.overlay.firstElementChild;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', title);
  modal.overlay.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); modal.close(); }
    if (event.key !== 'Tab') return;
    const focusable = [...dialog.querySelectorAll('button:not(:disabled), textarea, [tabindex="0"]')]
      .filter((node) => node.getClientRects().length);
    const edge = event.shiftKey ? focusable[0] : focusable.at(-1);
    if (event.target === edge) {
      event.preventDefault();
      (event.shiftKey ? focusable.at(-1) : focusable[0]).focus();
    }
  });

  function updateLength(isNull, text) {
    length.textContent = isNull ? t('SQL NULL') : t('{count} 个字符', { count: text.length });
  }

  function showValue(nextMode) {
    const isNull = editable ? draftNull : originalNull;
    const text = editable ? input.value : raw;
    if (nextMode === 'json' && editable && !isNull) {
      if (viewport.contains(jsonHost)) { jsonEditor.focus(); return; }
      const error = validateJson(text);
      if (error) { showJsonError(error); return; }
    }
    mode = nextMode;
    rawButton.setAttribute('aria-pressed', String(mode === 'raw'));
    jsonButton.setAttribute('aria-pressed', String(mode === 'json'));
    copy.textContent = t(mode === 'json' && !isNull ? '复制格式化内容' : '复制');
    if (editable && mode === 'raw') {
      tabs.hidden = !looksLikeJson(text);
      if (!viewport.contains(input)) viewport.replaceChildren(input);
      input.focus();
      return;
    }
    if (editable && mode === 'json' && !isNull) {
      openJsonEditor(text);
      return;
    }
    pre.classList.toggle('cell-value-json', mode === 'json');
    if (mode === 'json' && !isNull) {
      formatted = formatJson(text);
      highlightJson(pre, formatted);
    } else pre.textContent = isNull ? t('SQL NULL') : text;
    viewport.replaceChildren(pre);
    pre.scrollTop = 0;
    pre.scrollLeft = 0;
    pre.focus({ preventScroll: true });
  }

  function openJsonEditor(text) {
    viewport.replaceChildren(jsonHost);
    if (!jsonEditor) {
      jsonEditor = window.CodeMirror(jsonHost, {
        mode: { name: 'javascript', json: true },
        indentUnit: 2,
        screenReaderLabel: t('JSON 内容'),
        extraKeys: { Tab: false, 'Shift-Tab': false },
      });
      jsonEditor.on('change', (editor, change) => {
        if (change.origin === 'setValue') return;
        const value = editor.getValue();
        // 撤销到刚格式化的文本时，还原进入 JSON 标签之前的草稿。
        jsonDraft = value === jsonFormatted ? jsonOriginal : value;
        input.value = jsonDraft;
        updateDraft();
      });
    }
    if (text !== jsonDraft) {
      jsonOriginal = jsonDraft = text;
      jsonFormatted = formatJson(text);
      jsonEditor.setValue(jsonFormatted);
      jsonEditor.clearHistory();
    }
    jsonEditor.refresh();
    jsonEditor.focus();
  }

  const applyButton = button(bulk ? '填充' : '保存', applyDraft, true);
  applyButton.title = t('保存到当前网格');
  const setEmptyValue = (asNull) => {
    draftNull = asNull;
    bulkHasValue = true;
    input.value = '';
    updateDraft();
    showValue('raw');
  };
  const nullButton = button('设为 NULL', () => setEmptyValue(!!bulk || !draftNull));

  function updateDraft() {
    discard.hidden = true;
    status.hidden = true;
    input.removeAttribute('aria-invalid');
    jsonHost.removeAttribute('aria-invalid');
    input.placeholder = draftNull ? t('SQL NULL') : bulk ? t('输入要填充的值') : '';
    tabs.hidden = mode !== 'json' && !looksLikeJson(input.value);
    updateLength(draftNull, input.value);
    if (!bulk) nullButton.textContent = t(draftNull ? '设为空字符串' : '设为 NULL');
    applyButton.disabled = !dirty();
  }

  function showJsonError(error) {
    const offset = errorPosition(error, input.value);
    const lines = input.value.slice(0, offset).split('\n');
    status.textContent = t('JSON 在第 {line} 行第 {column} 列有语法错误。', {
      line: lines.length, column: lines.at(-1).length + 1,
    });
    status.hidden = false;
    const end = Math.min(offset + 1, input.value.length);
    if (viewport.contains(jsonHost)) {
      jsonHost.setAttribute('aria-invalid', 'true');
      jsonEditor.focus();
      jsonEditor.setSelection(jsonEditor.posFromIndex(offset), jsonEditor.posFromIndex(end));
    } else {
      input.focus();
      input.setAttribute('aria-invalid', 'true');
      input.setSelectionRange(offset, end);
    }
  }

  function applyDraft() {
    if (!dirty()) return;
    const draft = draftNull ? null : input.value;
    const error = (nativeJson || mode === 'json') && !draftNull ? validateJson(draft) : null;
    if (error) { showJsonError(error); return; }
    const applyError = onApply(draft);
    if (applyError) {
      status.textContent = applyError;
      status.hidden = false;
      return;
    }
    skipDiscard = true;
    modal.close();
  }

  input.addEventListener('input', () => { draftNull = false; bulkHasValue = true; updateDraft(); });
  const copy = button('复制', async () => {
    const isNull = editable ? draftNull : originalNull;
    const text = editable && dirty() ? input.value : raw;
    try {
      const displayed = editable && mode === 'json' && !isNull ? jsonEditor.getValue() : formatted;
      await navigator.clipboard.writeText(isNull ? '' : mode === 'json' ? displayed : text);
      toast.success(t('已复制'));
    } catch (error) {
      toast.error(t('复制失败：{message}', { message: error.message }));
    }
  });
  if (editable) {
    footer.append(nullButton);
    if (bulk) footer.append(button('设为空字符串', () => setEmptyValue(false)));
    footer.append(el('span', { class: 'spring' }), copy, button('取消', () => modal.close()), applyButton);
    updateDraft();
    showValue('raw');
    if (bulk) input.setSelectionRange(input.value.length, input.value.length);
  } else {
    footer.append(el('span', { class: 'spring' }), copy, button('关闭', () => modal.close(), true));
    updateLength(originalNull, raw);
    showValue(hasJson ? 'json' : 'raw');
  }
  return modal;
}
