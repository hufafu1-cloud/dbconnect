// DBA 工具：数据传输（跨连接/跨方言）、转储 SQL 文件、运行 SQL 文件
const fs = require('fs');
const { once } = require('events');
const { finished } = require('stream/promises');
const ddl = require('./db/ddl');
const { splitSql, excerpt } = require('./db/sqlutil');
const { valueLiteral } = require('./db/valueLiteral');
const { tableProjection, tempPath, promoteTemp } = require('./exporter');

/** 原始分页读取（不做展示用清洗），自动剔除 Oracle 分页辅助列 RN__ */
async function fetchRawPage(ad, db, schema, table, columns, pkCols, page, pageSize) {
  const qtable = ad.qualify(db, schema, table);
  const order = pkCols && pkCols.length
    ? ' ORDER BY ' + pkCols.map((c) => ad.quoteIdent(c)).join(', ')
    : '';
  const projection = ad.dialect === 'mssql' ? tableProjection(ad, columns || []) : '*';
  const sql = ad.pageSql(`SELECT ${projection} FROM ${qtable}`, order, pageSize, (page - 1) * pageSize);
  const r = await ad.exec(db, sql);
  const rnIdx = r.columns.findIndex((c) => c.name === 'RN__');
  if (rnIdx >= 0) {
    r.columns.splice(rnIdx, 1);
    for (const row of r.rows) row.splice(rnIdx, 1);
  }
  return r;
}

/**
 * 结果集列类型回落到表元数据的列类型。
 *
 * PostgreSQL 的驱动结果不带类型名（postgres.js 里结果列的 type 固定是空串），
 * 而数组 / json 列必须知道类型才能生成正确的字面量——否则整张表都导不出来。
 * 驱动给了类型就用驱动的，没给才用 tableInfo 的 format_type 结果。
 */
function withMetaTypes(resultColumns, infoColumns) {
  const byName = new Map((infoColumns || []).map((column) => [column.name, column.type || '']));
  return (resultColumns || []).map((column) => ({
    ...column,
    type: column.type || byName.get(column.name) || '',
  }));
}

/** 批量插入一页数据（Oracle 方言逐行 + 事务，其余多行 VALUES） */
async function insertRows(ad, db, schema, table, columns, rows) {
  if (!rows.length) return;
  const T = ad.qualify(db, schema, table);
  const colNames = columns.map((column) => typeof column === 'string' ? column : column.name);
  const colTypes = columns.map((column) => typeof column === 'string' ? '' : column.type || '');
  const colSql = colNames.map((c) => ad.quoteIdent(c)).join(', ');
  const rowVals = (r) => '(' + r.map((v, i) => valueLiteral(ad, v, colTypes[i])).join(', ') + ')';
  if (ad.dialect === 'oracle') {
    const sqls = rows.map((r) => `INSERT INTO ${T} (${colSql}) VALUES ${rowVals(r)}`);
    await ad.execTxn(db, sqls);
  } else {
    await ad.exec(db, `INSERT INTO ${T} (${colSql}) VALUES ${rows.map(rowVals).join(', ')}`);
  }
}

/**
 * 数据传输
 * args: {srcDb, srcSchema, dstDb, dstSchema, tables:[{name, schema?}|名],
 *        createTable, dropExisting, copyData, batchSize, stopOnError}
 * progress({table, phase, tablesDone, tablesTotal, rows})
 */
async function runTransfer(srcAd, dstAd, args, progress) {
  const {
    srcDb, srcSchema, dstDb, dstSchema, tables,
    createTable = true, dropExisting = false, copyData = true,
    batchSize = 500, stopOnError = true,
  } = args;
  const report = { tables: [], warnings: [], errors: [] };
  let done = 0;

  for (const t of tables) {
    const table = typeof t === 'string' ? t : t.name;
    const sSchema = (typeof t === 'object' && t.schema) || srcSchema;
    const dSchema = dstSchema !== undefined && dstSchema !== null && dstSchema !== ''
      ? dstSchema : ((typeof t === 'object' && t.schema) || null);
    const item = { table, rows: 0, status: 'ok' };
    try {
      progress({ table, phase: '读取结构', tablesDone: done, tablesTotal: tables.length, rows: 0 });
      const info = await srcAd.tableInfo(srcDb, sSchema, table);
      let model = ddl.infoToModel(info, table, srcAd.dialect);
      const tr = ddl.translateModel(model, srcAd.dialect, dstAd.dialect);
      model = tr.model;
      for (const w of tr.warnings) report.warnings.push(`[${table}] ${w}`);

      if (dropExisting) {
        try {
          await dstAd.exec(dstDb, `DROP TABLE ${dstAd.qualify(dstDb, dSchema, table)}`);
        } catch (e) { /* 目标不存在则忽略 */ }
      }
      if (createTable) {
        progress({ table, phase: '创建表', tablesDone: done, tablesTotal: tables.length, rows: 0 });
        const built = ddl.buildCreateTable(dstAd, dstDb, dSchema, model);
        for (const w of built.warnings) report.warnings.push(`[${table}] ${w}`);
        await dstAd.execSequential(dstDb, built.sqls);
      }
      if (copyData) {
        const pkCols = info.pk || [];
        let page = 1;
        for (;;) {
          const r = await fetchRawPage(srcAd, srcDb, sSchema, table, info.columns, pkCols, page, batchSize);
          if (!r.rows.length) break;
          await insertRows(dstAd, dstDb, dSchema, table, withMetaTypes(r.columns, info.columns), r.rows);
          item.rows += r.rows.length;
          progress({ table, phase: '复制数据', tablesDone: done, tablesTotal: tables.length, rows: item.rows });
          if (r.rows.length < batchSize) break;
          page++;
        }
      }
    } catch (err) {
      item.status = 'error';
      item.error = (err && err.message) || String(err);
      report.errors.push(`[${table}] ${item.error}`);
      if (stopOnError) {
        report.tables.push(item);
        throw new Error(`表 ${table} 传输失败：${item.error}\n已完成 ${done}/${tables.length} 个表`);
      }
    }
    report.tables.push(item);
    done++;
    progress({ table, phase: '完成', tablesDone: done, tablesTotal: tables.length, rows: item.rows });
  }
  return report;
}

/**
 * 转储 SQL 文件（结构 + 数据）；同方言还原最稳
 * args: {db, schema, tables, file, includeDrop, includeData, batchSize}
 */
async function writeDumpFile(file, render) {
  const temp = tempPath(file);
  const stream = fs.createWriteStream(temp, { encoding: 'utf8', flags: 'wx' });
  const completion = finished(stream);
  // 读取数据库期间文件流也可能失败；先监听，结束时再传播原始错误。
  completion.catch(() => {});
  const write = async (line) => {
    if (stream.destroyed) await completion;
    if (!stream.write(line + '\r\n')) await once(stream, 'drain');
  };
  try {
    const result = await render(write);
    stream.end();
    await completion;
    await promoteTemp(temp, file);
    return result;
  } catch (error) {
    stream.destroy();
    await completion.catch(() => {});
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

function dumpComment(text) {
  return String(text || '').replace(/[\r\n]/g, ' ');
}

async function dumpSql(ad, args, progress) {
  const { db, schema, tables, file, includeDrop = true, includeData = true, batchSize = 1000 } = args;
  if (!Array.isArray(tables) || !tables.length) throw new Error('没有可转储的表');
  return writeDumpFile(file, async (write) => {
    let totalRows = 0;
    await write('-- DBPanda SQL 转储');
    await write(`-- 数据库: ${dumpComment(db)}${schema ? ' / ' + dumpComment(schema) : ''}`);
    await write(`-- 时间: ${new Date().toLocaleString('zh-CN')}`);
    await write('');
    let done = 0;
    for (const t of tables) {
      const table = typeof t === 'string' ? t : t.name;
      const sch = (typeof t === 'object' && t.schema) || schema;
      const objectName = sch ? `${sch}.${table}` : table;
      progress({ table: objectName, phase: '结构', tablesDone: done, tablesTotal: tables.length, rows: totalRows });
      const info = await ad.tableInfo(db, sch, table);
      const T = ad.qualify(db, sch, table);
      await write('-- ----------------------------');
      await write(`-- 表 ${dumpComment(objectName)}`);
      await write('-- ----------------------------');
      if (includeDrop) {
        if (ad.dialect === 'oracle') await write(`-- DROP TABLE ${dumpComment(T)}; -- Oracle 模式请按需手动放开`);
        else await write(`DROP TABLE IF EXISTS ${T};`);
      }
      let createSql = info.ddl;
      if (!createSql) {
        const model = ddl.infoToModel(info, table, ad.dialect);
        createSql = ddl.buildCreateTable(ad, db, sch, model).sqls.join(';\r\n');
      }
      await write(createSql.replace(/;?\s*$/, ';'));
      await write('');
      if (includeData) {
        const pkCols = info.pk || [];
        let page = 1;
        for (;;) {
          const r = await fetchRawPage(ad, db, sch, table, info.columns, pkCols, page, batchSize);
          if (!r.rows.length) break;
          const colSql = r.columns.map((c) => ad.quoteIdent(c.name)).join(', ');
          const columnTypes = withMetaTypes(r.columns, info.columns).map((column) => column.type);
          for (const row of r.rows) {
            await write(`INSERT INTO ${T} (${colSql}) VALUES (${row.map((v, i) => valueLiteral(ad, v, columnTypes[i])).join(', ')});`);
          }
          totalRows += r.rows.length;
          progress({ table: objectName, phase: '数据', tablesDone: done, tablesTotal: tables.length, rows: totalRows });
          if (r.rows.length < batchSize) break;
          page++;
        }
        await write('');
      }
      done++;
    }
    return { tables: tables.length, rows: totalRows, file };
  });
}

async function orderViewDefinitions(ad, db, schema, views, warnings) {
  if (views.length < 2) return views;
  if (!ad.viewDependencies || views.some((view) => view.schema !== schema)) {
    warnings.push('无法确定视图依赖顺序。还原时请先创建被引用的对象。');
    return views;
  }
  let dependencies;
  try {
    dependencies = await ad.viewDependencies(db, schema);
  } catch (error) {
    warnings.push(`读取视图依赖失败，请在还原前核对顺序：${error.message}`);
    return views;
  }
  const byName = new Map(views.map((view) => [view.name, view]));
  const pending = new Map(views.map((view) => [view.name, new Set()]));
  const dependents = new Map(views.map((view) => [view.name, new Set()]));
  for (const { name, dependsOn } of dependencies) {
    if (!byName.has(name) || !byName.has(dependsOn)) continue;
    pending.get(name).add(dependsOn);
    dependents.get(dependsOn).add(name);
  }
  const ready = views.filter((view) => !pending.get(view.name).size);
  for (const view of ready) {
    for (const name of dependents.get(view.name)) {
      const remaining = pending.get(name);
      remaining.delete(view.name);
      if (!remaining.size) ready.push(byName.get(name));
    }
  }
  if (ready.length !== views.length) {
    warnings.push('部分视图存在循环依赖，请在还原前核对顺序。');
    ready.push(...views.filter((view) => pending.get(view.name).size));
  }
  return ready;
}

async function dumpViewDefinitions(ad, { db, schema = null, views, file }, progress) {
  if (!Array.isArray(views) || !views.length) throw new Error('没有可导出的视图');
  const selected = new Map();
  for (const view of views) {
    if (typeof view?.name !== 'string' || !view.name.trim()) throw new Error('视图名称无效');
    const target = { name: view.name, schema: view.schema || schema };
    selected.set(JSON.stringify([target.schema, target.name]), target);
  }
  const warnings = [];
  const ordered = await orderViewDefinitions(ad, db, schema, [...selected.values()], warnings);
  const definitions = [];
  const failures = [];
  for (const view of ordered) {
    const table = view.schema ? `${view.schema}.${view.name}` : view.name;
    progress({ table, phase: '读取视图定义', tablesDone: definitions.length + failures.length, tablesTotal: ordered.length });
    try {
      let sql = String(await ad.viewDdl(db, view.schema, view.name) || '').trim();
      if (!sql) throw new Error('未能读取该视图的 DDL');
      const comments = /^(?:(?:--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)\s*)*/.exec(sql)[0];
      const definition = sql.slice(comments.length);
      if (/^CREATE\s+TABLE\b/i.test(definition)) throw new Error('对象已不是视图');
      if (ad.dialect === 'mssql') sql = comments + definition.replace(/^ALTER(\s+VIEW\b)/i, 'CREATE$1');
      definitions.push({ table, sql });
    } catch (error) {
      failures.push(`${table}：${error.message}`);
    }
  }
  if (failures.length) throw new Error(`${failures.length} 个视图定义读取失败，未写入文件。\n${failures.join('\n')}`);

  return writeDumpFile(file, async (write) => {
    await write('-- DBPanda 视图定义');
    await write(`-- 数据库: ${dumpComment(db)}${schema ? ' / ' + dumpComment(schema) : ''}`);
    await write('-- 还原前请确保被引用的表和未包含在脚本中的视图已存在。');
    for (const warning of warnings) await write(`-- ${dumpComment(warning)}`);
    for (const { table, sql } of definitions) {
      await write('');
      await write(`-- 视图 ${dumpComment(table)}`);
      await write(/;\s*$/.test(sql) ? sql : `${sql}\r\n;`);
      if (ad.dialect === 'mssql') await write('GO');
    }
    return { views: definitions.length, file, warnings };
  });
}

/**
 * 运行 SQL 文件（流式执行，不进编辑器）
 * args: {db, schema, file, encoding, stopOnError, transactionMode, taskId}
 */
async function runSqlFile(ad, args, progress) {
  const buf = fs.readFileSync(args.file);
  if (buf.length > 500 * 1024 * 1024) throw new Error('文件超过 500MB，请拆分后执行');
  let text;
  try {
    text = new TextDecoder((args.encoding || 'utf-8').toLowerCase() === 'gbk' ? 'gbk' : 'utf-8').decode(buf);
  } catch (e) {
    text = buf.toString('utf8');
  }
  const stmts = ad.dialect === 'mssql'
    ? text.split(/^\s*GO\s*(?:--.*)?$/gim).map((s) => s.trim()).filter(Boolean)
    : splitSql(text, ad.dialect);
  const t0 = Date.now();
  let executed = 0;
  let failed = 0;
  let cancelled = false;
  let stoppedOnError = false;
  let committed = false;
  let rolledBack = false;
  let rollbackUnconfirmed = false;
  const errors = [];
  const logs = [];
  const taskId = String(args.taskId || `sql-file-${Date.now()}`);
  const singleTransaction = args.transactionMode === 'single';
  const record = (entry) => {
    logs.push(entry);
    progress({
      phase: entry.status === 'error' ? '错误' : (entry.status === 'cancelled' ? '已停止' : '执行'),
      done: executed + failed,
      total: stmts.length,
      log: entry,
    });
  };
  const executeStatements = async (run, assertActive) => {
    for (let i = 0; i < stmts.length; i++) {
      const statement = stmts[i];
      const started = Date.now();
      try {
        assertActive();
        await run(statement, { requestId: taskId });
        assertActive();
        executed++;
        record({
          index: i + 1,
          status: 'success',
          ms: Date.now() - started,
          sql: excerpt(statement, 240),
        });
      } catch (error) {
        const message = (error && error.message) || String(error);
        if (ad.isOperationCancelled(taskId) || error.code === 'QUERY_CANCELED') {
          cancelled = true;
          record({
            index: i + 1,
            status: 'cancelled',
            ms: Date.now() - started,
            sql: excerpt(statement, 240),
            error: message,
          });
          break;
        }
        failed++;
        errors.push(`第 ${i + 1} 条：${excerpt(statement, 120)} → ${message}`);
        record({
          index: i + 1,
          status: 'error',
          ms: Date.now() - started,
          sql: excerpt(statement, 240),
          error: message,
        });
        if (singleTransaction || args.stopOnError) {
          stoppedOnError = true;
          break;
        }
      }
    }
  };

  const sessionOptions = { requestId: taskId, schema: args.schema || null };
  if (singleTransaction) {
    const transaction = await ad.openCancelableTransaction(args.db, sessionOptions);
    let finished = false;
    try {
      await executeStatements(transaction.run, transaction.assertActive);
      if (failed || cancelled) {
        finished = true;
        try {
          await transaction.finish('rollback');
          rolledBack = true;
        } catch (error) {
          rollbackUnconfirmed = true;
          errors.push(`回滚结果未确认，事务会话已隔离：${(error && error.message) || error}`);
        }
      } else {
        finished = true;
        await transaction.finish('commit');
        committed = true;
      }
    } catch (error) {
      if (!finished) {
        try {
          await transaction.finish('rollback');
          rolledBack = true;
        } catch (rollbackError) {
          rollbackUnconfirmed = true;
        }
      }
      throw error;
    }
  } else {
    try {
      await ad.withCancelableSession(args.db, sessionOptions, executeStatements);
    } catch (error) {
      if (error && (error.code === 'QUERY_CANCELED' || /查询已取消/.test(error.message || ''))) {
        cancelled = true;
      } else {
        throw error;
      }
    }
  }
  progress({
    phase: cancelled ? '已停止' : '完成',
    done: executed + failed,
    total: stmts.length,
  });
  return {
    total: stmts.length,
    executed,
    failed,
    errors,
    logs,
    cancelled,
    stoppedOnError,
    transactionMode: singleTransaction ? 'single' : 'auto',
    committed,
    rolledBack,
    rollbackUnconfirmed,
    ms: Date.now() - t0,
  };
}

module.exports = { runTransfer, dumpSql, dumpViewDefinitions, runSqlFile, valueLiteral };
