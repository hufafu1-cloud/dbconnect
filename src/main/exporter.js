// 数据导出：CSV / JSON / SQL INSERT / Excel(xlsx) / Markdown
// 两种来源：整表分页拉取（exportTable）、内存中的结果集（exportRows）
const fs = require('fs');
const crypto = require('crypto');
const { csvCell, formatDate } = require('./db/sqlutil');
const { textLiteral } = require('./db/valueLiteral');

const FORMATS = {
  csv: { ext: 'csv', name: 'CSV 文件' },
  json: { ext: 'json', name: 'JSON 文件' },
  sql: { ext: 'sql', name: 'SQL 脚本' },
  xlsx: { ext: 'xlsx', name: 'Excel 工作簿' },
  md: { ext: 'md', name: 'Markdown 表格' },
};

function pad(value, width = 2) { return String(value).padStart(width, '0'); }

function dateValue(v, type, dialect) {
  if (dialect !== 'mssql' || !/\b(date|time|datetime|datetime2|datetimeoffset|smalldatetime)\b/i.test(String(type || ''))) {
    return formatDate(v);
  }
  const kind = String(type || '').toLowerCase();
  const utc = kind.includes('datetimeoffset');
  const get = (local, universal) => v[utc ? universal : local]();
  const year = get('getFullYear', 'getUTCFullYear');
  const month = get('getMonth', 'getUTCMonth') + 1;
  const day = get('getDate', 'getUTCDate');
  const hour = get('getHours', 'getUTCHours');
  const minute = get('getMinutes', 'getUTCMinutes');
  const second = get('getSeconds', 'getUTCSeconds');
  const millis = get('getMilliseconds', 'getUTCMilliseconds');
  const extraTicks = Math.max(0, Math.min(9999, Math.round(Number(v.nanosecondsDelta || 0) * 1e7)));
  const date = `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
  if (/^date\b/.test(kind)) return date;
  const time = `${pad(hour)}:${pad(minute)}:${pad(second)}.${pad(millis, 3)}${pad(extraTicks, 4)}`;
  if (/^time\b/.test(kind)) return time;
  return `${date} ${time}${utc ? ' +00:00' : ''}`;
}

function plain(v, type, dialect) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object' && v.__blob) return '0x' + v.hex;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const buf = Buffer.isBuffer(v) ? v : Buffer.from(v);
    return '0x' + buf.toString('hex');
  }
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  if (v instanceof Date) return dateValue(v, type, dialect);
  if (typeof v === 'object') {
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }
  return v;
}

function sqlValue(ctx, v, type) {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const buf = Buffer.isBuffer(v) ? v : Buffer.from(v);
    return ctx.blobLiteral(buf);
  }
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number' && !Number.isFinite(v)) {
    throw new Error('非有限浮点值（NaN/Infinity）无法可靠生成为 SQL INSERT；请改用 CSV 或 JSON 导出');
  }
  if (ctx.dialect === 'postgres' && v !== null && v !== undefined) {
    const pgType = String(type || '').trim().toLowerCase();
    const isObjectValue = typeof v === 'object' && !(v instanceof Date);
    if (Array.isArray(v) || /\[\]\s*$/.test(pgType) || (/\binterval\b/.test(pgType) && isObjectValue)) {
      throw new Error(`PostgreSQL ${type || 'array/interval'} 值无法可靠生成为 SQL INSERT；请改用 CSV 或 JSON 导出`);
    }
  }
  const x = plain(v, type, ctx.dialect);
  if (x === null) return 'NULL';
  if (typeof x === 'number' || typeof x === 'boolean') return ctx.literal(x);
  return textLiteral(ctx, x);
}

function cursorLiteral(adapter, value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return adapter.blobLiteral(Buffer.isBuffer(value) ? value : Buffer.from(value));
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('非有限浮点主键无法用于稳定游标分页；请改用查询页的明确排序导出');
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) {
    return adapter.literal(value);
  }
  const normalized = value instanceof Date ? formatDate(value) : value;
  return textLiteral(adapter, normalized);
}

function keysetWhere(adapter, keyColumns, lastValues) {
  const branches = [];
  for (let i = 0; i < keyColumns.length; i++) {
    const parts = [];
    for (let j = 0; j < i; j++) {
      parts.push(`${adapter.quoteIdent(keyColumns[j])} = ${cursorLiteral(adapter, lastValues[j])}`);
    }
    parts.push(`${adapter.quoteIdent(keyColumns[i])} > ${cursorLiteral(adapter, lastValues[i])}`);
    branches.push(`(${parts.join(' AND ')})`);
  }
  return `(${branches.join(' OR ')})`;
}

/**
 * tedious materializes exact numerics as JavaScript numbers and high-precision
 * temporal values as Date objects. Cast those columns before the driver sees
 * them so whole-table exports retain the server's exact textual value.
 */
function tableProjection(adapter, columns) {
  if (!columns.length) return '*';
  if (adapter.dialect === 'oracle') return oracleProjection(adapter, columns);
  if (adapter.dialect !== 'mssql') return '*';
  return columns.map((column) => {
    const ident = adapter.quoteIdent(column.name);
    // SQL Server alias types keep their display name in `type`; `baseType`
    // identifies the underlying exact numeric/temporal representation.
    const type = String(column.baseType || column.type || '').trim().toLowerCase();
    let expression = ident;
    if (/^(decimal|numeric)\b/.test(type)) {
      expression = `CONVERT(varchar(100), ${ident})`;
    } else if (/^(money|smallmoney)\b/.test(type)) {
      expression = `CONVERT(varchar(100), ${ident}, 2)`;
    } else if (/^datetimeoffset\b/.test(type)) {
      // SQL Server's default datetimeoffset text keeps both seven fractional
      // digits and the stored source offset (for example +08:00). The style
      // 127 projection used previously did not retain that source offset in
      // the SQL Server 2022 integration export.
      expression = `CONVERT(varchar(50), ${ident})`;
    } else if (/^datetime2\b/.test(type)) {
      expression = `CONVERT(varchar(50), ${ident}, 126)`;
    } else if (/^time\b/.test(type)) {
      expression = `CONVERT(varchar(30), ${ident})`;
    }
    return expression === ident ? ident : `${expression} AS ${ident}`;
  }).join(', ');
}

/**
 * Oracle：日期时间类必须由服务端转成文本才能保住亚毫秒精度。
 *
 * oracledb 的 Thin 模式把 DATE/TIMESTAMP 解码成 JS Date，而 JS Date 只到毫秒，
 * TIMESTAMP(6) 的 .123456 会在驱动层就变成 .123——这是客户端挽回不了的丢失。
 * 用 TO_CHAR 让数据库直接给文本即可绕开。格式串里的 FF 会按列自身的精度输出，
 * 不补零也不截断（TIMESTAMP(6) 给 6 位，TIMESTAMP(3) 给 3 位）。
 *
 * NUMBER 不在此处理：驱动的 fetchAsString 已经能无损取回，
 * 走 TO_CHAR 反而要操心 NLS 数字格式与科学计数法。
 */
function oracleProjection(adapter, columns) {
  return columns.map((column) => {
    const ident = adapter.quoteIdent(column.name);
    const type = String(column.type || '').trim().toUpperCase();
    let expression = ident;
    if (/^TIMESTAMP.*WITH\s+(LOCAL\s+)?TIME\s+ZONE/.test(type)) {
      expression = `TO_CHAR(${ident}, 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM')`;
    } else if (/^TIMESTAMP/.test(type)) {
      expression = `TO_CHAR(${ident}, 'YYYY-MM-DD HH24:MI:SS.FF')`;
    } else if (/^DATE$/.test(type)) {
      expression = `TO_CHAR(${ident}, 'YYYY-MM-DD HH24:MI:SS')`;
    }
    return expression === ident ? ident : `${expression} AS ${ident}`;
  }).join(', ');
}

/** 流式写出器：按行追加，最后 finish() */
async function createWriter(format, file, ctx) {
  if (!FORMATS[format]) throw new Error('不支持的导出格式: ' + format);
  if (format === 'xlsx') {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useStyles: false, useSharedStrings: false });
    const MAX_XLSX_ROWS = 1048576;
    const MAX_XLSX_COLUMNS = 16384;
    const MAX_XLSX_TEXT = 32767;
    let ws = null;
    let columns = [];
    let columnTypes = [];
    let sheetNo = 0;
    let dataRows = 0;
    const cell = (v, type) => {
      const x = plain(v, type, ctx.dialect);
      if (x === null || typeof x === 'number' || typeof x === 'boolean') return x;
      const text = String(x);
      if (text.length > MAX_XLSX_TEXT) {
        throw new Error(`Excel 单元格最多支持 ${MAX_XLSX_TEXT.toLocaleString()} 个字符；请改用 CSV、JSON 或 SQL 导出以保留完整值`);
      }
      return text;
    };
    const newSheet = () => {
      sheetNo++;
      ws = wb.addWorksheet(`Sheet${sheetNo}`);
      ws.addRow(columns).commit();
      dataRows = 0;
    };
    return {
      async header(cols) {
        columns = cols.map((c) => cell(c.name));
        columnTypes = cols.map((c) => c.type || '');
        if (columns.length > MAX_XLSX_COLUMNS) {
          throw new Error(`Excel 工作表最多支持 ${MAX_XLSX_COLUMNS.toLocaleString()} 列`);
        }
        newSheet();
      },
      async row(r) {
        // Header occupies the first row on every sheet.
        if (dataRows >= MAX_XLSX_ROWS - 1) {
          ws.commit();
          newSheet();
        }
        ws.addRow(r.map((value, i) => cell(value, columnTypes[i]))).commit();
        dataRows++;
      },
      async finish() {
        if (ws) ws.commit();
        await wb.commit();
        return { sheets: sheetNo };
      },
      async abort() {
        await destroyStream(wb.stream);
      },
    };
  }

  const ws = fs.createWriteStream(file, { encoding: 'utf8' });
  let streamError = null;
  ws.on('error', (err) => { streamError = streamError || err; });
  const write = async (s) => {
    if (streamError) throw streamError;
    if (!ws.write(s)) {
      await new Promise((resolve, reject) => {
        const onDrain = () => { cleanup(); resolve(); };
        const onError = (err) => { cleanup(); reject(err); };
        const cleanup = () => {
          ws.removeListener('drain', onDrain);
          ws.removeListener('error', onError);
        };
        ws.once('drain', onDrain);
        ws.once('error', onError);
      });
    }
    if (streamError) throw streamError;
  };
  const writeLn = (s) => write(s + '\r\n');
  const finishStream = async () => {
    if (streamError) throw streamError;
    await new Promise((resolve, reject) => {
      const onFinish = () => { cleanup(); resolve(); };
      const onError = (err) => { cleanup(); reject(err); };
      const cleanup = () => {
        ws.removeListener('finish', onFinish);
        ws.removeListener('error', onError);
      };
      ws.once('finish', onFinish);
      ws.once('error', onError);
      ws.end();
    });
    if (streamError) throw streamError;
    return {};
  };
  const abort = async () => destroyStream(ws);
  let first = true;
  let colNames = [];
  let colTypes = [];
  let formulaEscaped = 0;
  const setColumns = (cols) => {
    colNames = cols.map((c) => c.name);
    colTypes = cols.map((c) => c.type || '');
  };
  const duplicates = (foldCase) => {
    const seen = new Set();
    const repeated = new Set();
    for (const name of colNames) {
      const key = foldCase ? String(name).toLowerCase() : String(name);
      if (seen.has(key)) repeated.add(String(name));
      seen.add(key);
    }
    return [...repeated];
  };
  const csvSafe = (value, sourceWasString = typeof value === 'string') => {
    // Only text cells can be formulas. Converting first would incorrectly turn
    // legitimate negative numbers / bigints into escaped spreadsheet strings.
    // Drivers also return exact DECIMAL/NUMERIC/BIGINT values as strings. A
    // syntactically complete signed number is data, not a spreadsheet formula.
    const numericText = typeof value === 'string'
      && /^[+\-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+\-]?\d+)?$/.test(value);
    if (sourceWasString && typeof value === 'string' && !numericText && /^[=+\-@\t\r]/.test(value)) {
      formulaEscaped++;
      return "'" + value;
    }
    return value;
  };

  const writers = {
    csv: {
      async header(cols) { setColumns(cols); await write('﻿'); await writeLn(colNames.map((name) => csvCell(csvSafe(name))).join(',')); },
      async row(r) {
        await writeLn(r.map((v, i) => csvCell(csvSafe(plain(v, colTypes[i], ctx.dialect), typeof v === 'string'))).join(','));
      },
      async finish() { await finishStream(); return { formulaEscaped }; },
      abort,
    },
    json: {
      async header(cols) {
        setColumns(cols);
        const repeated = duplicates(false);
        if (repeated.length) throw new Error(`JSON 对象无法保留重复列名：${repeated.join(', ')}；请改用 CSV 或 XLSX`);
        await write('[\n');
      },
      async row(r) {
        const obj = {};
        colNames.forEach((n, i) => { obj[n] = plain(r[i], colTypes[i], ctx.dialect); });
        await write((first ? '' : ',\n') + '  ' + JSON.stringify(obj));
        first = false;
      },
      async finish() { await write('\n]\n'); return finishStream(); },
      abort,
    },
    sql: {
      async header(cols) {
        setColumns(cols);
        const repeated = duplicates(true);
        if (repeated.length) throw new Error(`SQL INSERT 无法可靠回放重复列名：${repeated.join(', ')}；请改用 CSV 或 XLSX`);
        await writeLn(`-- 由 DBPanda 导出于 ${new Date().toLocaleString('zh-CN')}`);
        await writeLn('');
      },
      async row(r) {
        const q = ctx.quoteIdent;
        const vals = r.map((v, i) => sqlValue(ctx, v, colTypes[i]));
        await writeLn(`INSERT INTO ${ctx.tableRef} (${colNames.map(q).join(', ')}) VALUES (${vals.join(', ')});`);
      },
      finish: finishStream,
      abort,
    },
    md: {
      async header(cols) {
        setColumns(cols);
        await writeLn('| ' + colNames.map(mdCell).join(' | ') + ' |');
        await writeLn('| ' + colNames.map(() => '---').join(' | ') + ' |');
      },
      async row(r) {
        await writeLn('| ' + r.map((v, i) => {
          const x = plain(v, colTypes[i], ctx.dialect);
          return mdCell(x === null ? '' : String(x));
        }).join(' | ') + ' |');
      },
      finish: finishStream,
      abort,
    },
  };
  return writers[format];
}

async function destroyStream(stream) {
  if (!stream || stream.closed || typeof stream.destroy !== 'function') return;
  await new Promise((resolve) => {
    const done = () => resolve();
    stream.once('close', done);
    try { if (!stream.destroyed) stream.destroy(); }
    catch (e) { resolve(); }
  });
}

function mdCell(s) {
  return String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function tempPath(file) {
  return `${file}.dbpanda-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
}

async function promoteTemp(temp, file) {
  try {
    await fs.promises.rename(temp, file);
  } catch (err) {
    if (!['EEXIST', 'EPERM'].includes(err && err.code)) throw err;
    const backup = `${file}.dbpanda-backup-${crypto.randomBytes(6).toString('hex')}.tmp`;
    let backedUp = false;
    try {
      await fs.promises.rename(file, backup);
      backedUp = true;
    } catch (backupErr) {
      if (backupErr && backupErr.code !== 'ENOENT') throw backupErr;
    }
    try {
      await fs.promises.rename(temp, file);
    } catch (replaceErr) {
      if (backedUp) {
        try { await fs.promises.rename(backup, file); }
        catch (rollbackErr) {
          replaceErr.message += `；原文件保留在 ${backup}（自动回滚失败：${rollbackErr.message}）`;
        }
      }
      throw replaceErr;
    }
    if (backedUp) await fs.promises.rm(backup, { force: true });
  }
}

/**
 * 非 SQL 数据源的整表分页读取。
 *
 * 下面的 readTableBySql 是拼 `SELECT … FROM …` 再交给 pageSql/exec 的，
 * 对 Redis / MongoDB / Elasticsearch 这类没有 SQL 的数据源根本走不通。
 * 与其给每种都伪造一段假 SQL 让 exec 去解析（脆弱且难排错），
 * 不如开一个显式的扩展点：适配器实现 fetchTablePage 就走这条路。
 *
 * 契约：fetchTablePage({db, schema, table, limit, next}) →
 *   { columns: [{name}], rows: [[…]], next }
 *   - 首次调用 next 为 undefined；适配器返回的 next 原样回传给下一次调用
 *   - next 为 null / undefined 表示已到末尾
 *
 * 刻意用**不透明的续传令牌**而不是 offset：Redis 的 SCAN、Elasticsearch 的
 * search_after、MongoDB 的游标都是续传式的。若按 offset 翻页，每页都得从头重扫，
 * 复杂度 O(n²)——真机验证时 25000 个键的导出就是这么暴露出来的。
 */
async function readTableByToken(adapter, a, onPage) {
  const pageSize = Number(a.pageSize) || 5000;
  let columns = null;
  let read = 0;
  let next;
  for (;;) {
    const page = await adapter.fetchTablePage({
      db: a.db, schema: a.schema, table: a.table, limit: pageSize, next,
    });
    if (!page || !Array.isArray(page.rows) || !Array.isArray(page.columns)) {
      throw new Error('分页读取未返回结果集');
    }
    if (!columns) columns = page.columns;
    read += page.rows.length;
    const proceed = await onPage(columns, page.rows);
    if (proceed === false) {
      return {
        columns: columns || [], rows: read, orderedBy: [],
        pagination: 'token', snapshotConsistent: false, stopped: true,
      };
    }
    next = page.next;
    if (next === null || next === undefined) break;
  }
  return {
    columns: columns || [], rows: read, orderedBy: [],
    // 非 SQL 数据源按续传令牌翻页（Redis SCAN 等），读取期间若有写入可能重复或
    // 遗漏行，与关系库的游标分页一样不提供跨页一致性快照，这里如实标注。
    pagination: 'token', snapshotConsistent: false, stopped: false,
  };
}

/**
 * SQL 数据源的整表分页读取（主键游标翻页）。
 *
 * 有主键就按主键 keyset 翻页；没有主键则**只允许单次查询取完**，
 * 超过一页立刻报错而不是退回 OFFSET——无稳定唯一序的 OFFSET 分页会重复行、漏行，
 * 而它产出的文件/结果看起来完全正常，属于最难发现的一类错误。
 */
async function readTableBySql(adapter, a, onPage) {
  const pageSize = Number(a.pageSize) || 5000;
  const info = await adapter.tableInfo(a.db, a.schema, a.table);
  const infoColumns = Array.isArray(info.columns) ? info.columns : [];
  const columnNames = new Set(infoColumns.map((c) => c.name));
  const declaredPk = (Array.isArray(info.pk) ? info.pk : []).filter((name) => columnNames.has(name));
  // ClickHouse exposes its sorting key as a "primary key", but it is not unique;
  // using it as a keyset cursor would skip equal-key rows at page boundaries.
  const pk = adapter.dialect === 'clickhouse' ? [] : declaredPk;
  const qtable = adapter.qualify(a.db, a.schema, a.table);
  // 列裁剪（联邦查询用）：只取用得上的列，但**主键必须留着**——
  // keyset 翻页要靠它做游标，裁掉了就只能退回不可靠的 OFFSET 分页。
  const wanted = Array.isArray(a.columns) && a.columns.length
    ? new Set(a.columns.map((name) => String(name).toLowerCase()))
    : null;
  const selected = wanted
    ? infoColumns.filter((c) => wanted.has(String(c.name).toLowerCase()) || pk.includes(c.name))
    : infoColumns;
  const projection = (wanted && selected.length && selected.length < infoColumns.length)
    ? (adapter.dialect === 'mssql' || adapter.dialect === 'oracle'
      ? tableProjection(adapter, selected)
      : selected.map((c) => adapter.quoteIdent(c.name)).join(', '))
    : tableProjection(adapter, infoColumns);
  const projectedColumns = (wanted && selected.length) ? selected : infoColumns;
  const where = String(a.where || '').trim();
  const orderClause = pk.length
    ? ` ORDER BY ${pk.map((name) => adapter.quoteIdent(name)).join(', ')}`
    : '';
  let columns = null;
  let read = 0;
  let lastKey = null;
  let pages = 0;
  for (;;) {
    const filters = [];
    if (where) filters.push(`(${where})`);
    if (lastKey) filters.push(keysetWhere(adapter, pk, lastKey));
    const select = `SELECT ${projection} FROM ${qtable}${filters.length ? ' WHERE ' + filters.join(' AND ') : ''}`;
    // A table without a real unique key is safe only when one statement returns
    // the whole result. Probe one extra row and refuse unreliable OFFSET paging.
    const fetchSize = pk.length ? pageSize : pageSize + 1;
    const sql = adapter.pageSql(select, orderClause, fetchSize, 0);
    const r = await adapter.exec(a.db, sql);
    if (!r || !Array.isArray(r.rows) || !Array.isArray(r.columns)) {
      throw new Error('分页读取未返回结果集');
    }
    if (!columns) columns = projectedColumns.length ? projectedColumns : r.columns;
    if (!pk.length && r.rows.length > pageSize) {
      throw new Error(`表 ${a.table} 没有可用于无损游标分页的唯一主键，超过 ${pageSize.toLocaleString()} 行时无法保证无重复、无遗漏；请先建立合适的主键，或改用带明确唯一排序的查询结果`);
    }
    // OceanBase Oracle 的 ROWNUM 分页会在结果尾部附加 RN__；只返回表的真实列。
    const width = columns.length || r.columns.length;
    const rows = r.rows.map((row) => (row.length > width ? row.slice(0, width) : row));
    read += rows.length;
    pages++;
    const proceed = await onPage(columns, rows);
    if (proceed === false) {
      return {
        columns: columns || [], rows: read, orderedBy: pk,
        pagination: pages > 1 ? 'keyset' : 'single-query',
        snapshotConsistent: pages <= 1, stopped: true,
      };
    }
    if (r.rows.length < pageSize) break;
    if (!pk.length) break;
    const exactIndex = new Map(r.columns.map((col, i) => [String(col.name), i]));
    const foldedIndex = new Map();
    r.columns.forEach((col, i) => {
      const folded = String(col.name).toLowerCase();
      const list = foldedIndex.get(folded) || [];
      list.push(i);
      foldedIndex.set(folded, list);
    });
    const lastRow = r.rows[r.rows.length - 1];
    lastKey = pk.map((name) => {
      let at = exactIndex.get(String(name));
      if (at === undefined) {
        const folded = foldedIndex.get(String(name).toLowerCase()) || [];
        if (folded.length === 1) [at] = folded;
      }
      if (at === undefined) throw new Error(`结果缺少主键列 ${name}，无法继续稳定分页`);
      return lastRow[at];
    });
  }
  return {
    columns: columns || [], rows: read, orderedBy: pk,
    pagination: pages > 1 ? 'keyset' : 'single-query',
    snapshotConsistent: pages <= 1, stopped: false,
  };
}

/**
 * 整表分页读取的统一入口——导出与跨库联邦查询共用同一份分页实现。
 *
 * 两者要的东西完全一样：稳定、无重复、无遗漏地取走一张表；差别只在拿到行之后
 * 是写文件还是灌进本地引擎。分页本身的坑（keyset 与 OFFSET 之争、无主键表必须拒绝、
 * Oracle 的 RN__ 辅助列、ClickHouse 的伪主键、非 SQL 源的续传令牌）只应该有一份实现。
 *
 * onPage(columns, rows) 返回 false 即提前停止：联邦查询靠它在超过行数上限时立刻收手，
 * 不必把整张表读完再拒绝。
 */
async function readTablePages(adapter, a, onPage) {
  return typeof adapter.fetchTablePage === 'function'
    ? readTableByToken(adapter, a, onPage)
    : readTableBySql(adapter, a, onPage);
}

/** 整表导出（分页拉取） */
async function exportTable(adapter, a) {
  const ctx = {
    dialect: adapter.dialect,
    quoteIdent: (n) => adapter.quoteIdent(n),
    literal: (v) => adapter.literal(v),
    blobLiteral: (v) => adapter.blobLiteral(v),
    tableRef: a.sqlTableName ? a.sqlTableName : adapter.qualify(a.db, a.schema, a.table),
  };
  const temp = tempPath(a.file);
  let headerDone = false;
  let w;
  try {
    w = await createWriter(a.format || 'csv', temp, ctx);
    const meta = await readTablePages(adapter, a, async (columns, rows) => {
      if (!headerDone) { await w.header(columns); headerDone = true; }
      for (const row of rows) await w.row(row);
      return true;
    });
    const writerMeta = await w.finish();
    await promoteTemp(temp, a.file);
    return {
      rows: meta.rows, file: a.file, truncated: false,
      orderedBy: meta.orderedBy,
      pagination: meta.pagination,
      snapshotConsistent: meta.snapshotConsistent,
      ...(writerMeta || {}),
    };
  } catch (err) {
    if (w && w.abort) await w.abort().catch(() => {});
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

/** 结果集导出（内存行） */
async function exportRows(adapter, a) {
  const ctx = {
    dialect: adapter ? adapter.dialect : 'sql',
    quoteIdent: adapter ? (n) => adapter.quoteIdent(n) : (n) => '"' + String(n).replace(/"/g, '""') + '"',
    literal: adapter ? (v) => adapter.literal(v) : (v) => "'" + String(v).replace(/'/g, "''") + "'",
    blobLiteral: adapter ? (v) => adapter.blobLiteral(v) : (v) => "X'" + v.toString('hex') + "'",
    tableRef: a.sqlTableName || 'exported_table',
  };
  const temp = tempPath(a.file);
  let w;
  try {
    w = await createWriter(a.format || 'csv', temp, ctx);
    await w.header(a.columns);
    for (const row of a.rows) await w.row(row);
    const writerMeta = await w.finish();
    await promoteTemp(temp, a.file);
    return { rows: a.rows.length, file: a.file, ...(writerMeta || {}) };
  } catch (err) {
    if (w && w.abort) await w.abort().catch(() => {});
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

module.exports = { exportTable, exportRows, readTablePages, tableProjection, tempPath, promoteTemp, FORMATS };
