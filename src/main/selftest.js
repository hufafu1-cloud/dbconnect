// 自检：不依赖外部数据库服务器，用 SQLite 适配器跑通核心链路 + 工具函数单测
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  splitSql, statementAt, sanitizeValue, limitQueryRows, statementKind, hasClickHouseFormatClause,
  hasSQLiteExternalFileClause, transactionControlKind, unsafeSessionMutationKind, simpleEditableSelect,
} = require('./db/sqlutil');
const { SQLiteAdapter } = require('./db/sqlite');
const { MySQLAdapter } = require('./db/mysql');
const { OBOracleAdapter } = require('./db/oboracle');
const { ClickHouseAdapter } = require('./db/clickhouse');
const { parseNcx, parseNcxBuffer } = require('./navicatNcx');
const { decryptNavicatSecret } = require('./navicatCrypto');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

async function runSelfTest() {
  const navicatV1 = decryptNavicatSecret('0EA71F51DD37BFB60CCBA219BE3A');
  check('navicat decrypts V1 Blowfish passwords', navicatV1.plaintext === 'This is a test'
    && navicatV1.version === 'v1', navicatV1);
  const navicatV2 = decryptNavicatSecret('B75D320B6211468D63EB3B67C9E85933');
  check('navicat decrypts V2 AES passwords', navicatV2.plaintext === 'This is a test'
    && navicatV2.version === 'v2', navicatV2);
  check('navicat rejects invalid encrypted passwords', (() => {
    try { decryptNavicatSecret('not-a-navicat-cipher'); return false; }
    catch (error) { return /Navicat|密码|密文/.test(error.message); }
  })());
  // ---- Navicat NCX import ----
  const ncxBasic = parseNcx(`<?xml version="1.0" encoding="UTF-8"?>
    <Connections>
      <Connection ConnectionName="Local MySQL" ConnType="MYSQL" Host="127.0.0.1"
        Port="3307" UserName="root" Database="app" Password="B75D320B6211468D63EB3B67C9E85933" />
      <Connection Name="Unsupported" Type="ORACLE" Host="db.example" />
    </Connections>`);
  check('ncx maps a MySQL connection', ncxBasic.connections.length === 1
    && ncxBasic.connections[0].type === 'mysql'
    && ncxBasic.connections[0].name === 'Local MySQL'
    && ncxBasic.connections[0].host === '127.0.0.1'
    && ncxBasic.connections[0].port === 3307
    && ncxBasic.connections[0].user === 'root'
    && ncxBasic.connections[0].database === 'app', ncxBasic);
  check('ncx automatically decrypts database passwords', ncxBasic.connections[0].password === 'This is a test'
    && ncxBasic.passwordImported === 1, ncxBasic);
  check('ncx reports unsupported connection types', ncxBasic.skipped.length === 1
    && /ORACLE/i.test(ncxBasic.skipped[0].type), ncxBasic.skipped);

  const ncxGrouped = parseNcx(`<NavicatConnections>
    <MySQL><Group Name="Production"><Connection Name="Primary" Host="db.internal" UserName="deploy">
      <SSH Enabled="true" Host="jump.internal" Port="2222" UserName="ops"
        Authentication="publickey" PrivateKeyFile="C:\\keys\\ops.pem"
        Password="B75D320B6211468D63EB3B67C9E85933" Passphrase="0EA71F51DD37BFB60CCBA219BE3A" />
    </Connection></Group></MySQL>
    <SQLite><Connection Name="Local Cache" DatabaseFile="C:\\data\\cache.db" /></SQLite>
  </NavicatConnections>`);
  const ncxSsh = ncxGrouped.connections.find((item) => item.name === 'Primary');
  const ncxSqlite = ncxGrouped.connections.find((item) => item.type === 'sqlite');
  check('ncx inherits type and group from ancestors', ncxSsh && ncxSsh.type === 'mysql'
    && ncxSsh.group === 'Production', ncxSsh);
  check('ncx decrypts SSH password and passphrase', ncxSsh && ncxSsh.ssh && ncxSsh.ssh.enabled
    && ncxSsh.ssh.host === 'jump.internal' && ncxSsh.ssh.port === 2222
    && ncxSsh.ssh.user === 'ops' && ncxSsh.ssh.authType === 'key'
    && ncxSsh.ssh.keyFile === 'C:\\keys\\ops.pem'
    && ncxSsh.ssh.password === 'This is a test' && ncxSsh.ssh.passphrase === 'This is a test', ncxSsh && ncxSsh.ssh);
  check('ncx maps SQLite file paths', ncxSqlite && ncxSqlite.file === 'C:\\data\\cache.db', ncxSqlite);
  const ncxChildFields = parseNcx(`<Connections><Connection ConnectionType="SQLite">
    <Name>Child Fields</Name><DatabaseFileName>C:\\data\\child.db</DatabaseFileName>
  </Connection></Connections>`);
  check('ncx maps child-element fields', ncxChildFields.connections.length === 1
    && ncxChildFields.connections[0].name === 'Child Fields'
    && ncxChildFields.connections[0].file === 'C:\\data\\child.db', ncxChildFields);
  const ncxBadPassword = parseNcx(`<Connections>
    <Connection Name="Bad Password" Type="MYSQL" Host="localhost" Password="not-valid" />
    <Connection Name="Good Password" Type="MYSQL" Host="localhost" Password="B75D320B6211468D63EB3B67C9E85933" />
  </Connections>`);
  check('ncx skips only connections whose password cannot decrypt', ncxBadPassword.connections.length === 1
    && ncxBadPassword.connections[0].name === 'Good Password'
    && ncxBadPassword.skipped.some((item) => item.name === 'Bad Password' && /密码|解密/.test(item.reason)), ncxBadPassword);

  const utf16Source = '<?xml version="1.0"?><Connections><Connection Name="PG" Type="PostgreSQL" Host="localhost" /></Connections>';
  const utf16Ncx = parseNcxBuffer(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Source, 'utf16le')]));
  check('ncx decodes UTF-16LE files', utf16Ncx.connections.length === 1
    && utf16Ncx.connections[0].type === 'postgres', utf16Ncx);
  const utf16Le = Buffer.from(utf16Source.replace('PostgreSQL', 'SQL Server'), 'utf16le');
  const utf16Be = Buffer.alloc(utf16Le.length);
  for (let i = 0; i < utf16Le.length; i += 2) { utf16Be[i] = utf16Le[i + 1]; utf16Be[i + 1] = utf16Le[i]; }
  const utf16BeNcx = parseNcxBuffer(Buffer.concat([Buffer.from([0xfe, 0xff]), utf16Be]));
  check('ncx decodes UTF-16BE files', utf16BeNcx.connections.length === 1
    && utf16BeNcx.connections[0].type === 'mssql', utf16BeNcx);
  check('ncx rejects DTD and entities', (() => {
    try { parseNcx('<!DOCTYPE x [<!ENTITY y "z">]><Connections/>'); return false; }
    catch (error) { return /DTD|ENTITY|实体/.test(error.message); }
  })());
  check('ncx rejects malformed XML', (() => {
    try { parseNcx('<Connections><Connection></Connections>'); return false; }
    catch (error) { return /XML|解析/.test(error.message); }
  })());
  console.log('[SELFTEST] 开始');

  // ---- splitSql ----
  check('split 基本', splitSql('SELECT 1; SELECT 2', 'sqlite').length === 2);
  check('split 字符串内分号', splitSql("SELECT ';'; SELECT 2", 'sqlite').length === 2);
  check('split 行注释', splitSql('-- a;b\nSELECT 1', 'sqlite').length === 1);
  check('split 块注释', splitSql('/* ; */ SELECT 1; SELECT 2', 'sqlite').length === 2);
  check('split mysql 反斜杠', splitSql("SELECT 'a\\';b'; SELECT 2", 'mysql').length === 2);
  check('split pg 美元引用', splitSql('CREATE FUNCTION f() RETURNS void AS $x$ a; b $x$ LANGUAGE sql; SELECT 1', 'postgres').length === 2);
  check('split pg E 字符串', splitSql("SELECT E'it\\'s; ok' AS x; SELECT 2", 'postgres').length === 2);
  check('split pg 嵌套块注释', splitSql('/* outer /* inner */ ; still outer */ SELECT 1; SELECT 2', 'postgres').length === 2);
  check('split oracle q 引用', splitSql("SELECT q'[It's; fine]' FROM dual; SELECT 2 FROM dual", 'oracle').length === 2);
  check('split 尾部无分号', splitSql('SELECT 1', 'sqlite').length === 1);
  const cursorSql = "SELECT ';' AS a;\n-- next\nSELECT 2;\nSELECT 3";
  const cursorSecond = statementAt(cursorSql, 'sqlite', cursorSql.indexOf('SELECT 2') + 3);
  const cursorThird = statementAt(cursorSql, 'sqlite', cursorSql.indexOf('SELECT 3') + 3);
  check('光标语句忽略字符串内分号', cursorSecond && /SELECT 2/.test(cursorSecond.sql)
    && !/SELECT 3/.test(cursorSecond.sql), cursorSecond);
  check('光标语句定位末尾语句', cursorThird && cursorThird.sql === 'SELECT 3', cursorThird);
  const routineCursor = "CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET x = ';'; UPDATE t SET x = '2'; END; SELECT 9";
  const cursorRoutine = statementAt(routineCursor, 'sqlite', routineCursor.indexOf("x = '2'"));
  check('光标语句保留触发器过程体', cursorRoutine && /^CREATE TRIGGER/.test(cursorRoutine.sql)
    && /UPDATE t SET x = '2'/.test(cursorRoutine.sql), cursorRoutine);
  const mssqlGoSql = 'SELECT 1 AS a\nGO\nSELECT 2 AS b\nGO -- next batch\nSELECT 3 AS c';
  const mssqlGoCurrent = statementAt(mssqlGoSql, 'mssql', mssqlGoSql.indexOf('SELECT 2') + 4);
  check('光标语句识别 SQL Server GO 批分隔', mssqlGoCurrent
    && /SELECT 2 AS b/.test(mssqlGoCurrent.sql)
    && !/SELECT 1|SELECT 3/.test(mssqlGoCurrent.sql), mssqlGoCurrent);
  const mssqlProcSql = 'CREATE PROCEDURE p AS\nBEGIN\n SELECT 1;\n SELECT 2;\nEND\nGO\nSELECT 9';
  const mssqlProcCurrent = statementAt(mssqlProcSql, 'mssql', mssqlProcSql.indexOf('SELECT 2') + 3);
  check('光标语句保留 SQL Server 过程批', mssqlProcCurrent
    && /^CREATE PROCEDURE/.test(mssqlProcCurrent.sql)
    && /SELECT 1;[\s\S]*SELECT 2;/.test(mssqlProcCurrent.sql), mssqlProcCurrent);
  const mysqlNestedRoutineSql = 'CREATE PROCEDURE nested_p()\nBEGIN\n BEGIN\n  SELECT 1;\n END;\n SELECT 2;\nEND;\nSELECT 3';
  const mysqlNestedParts = splitSql(mysqlNestedRoutineSql, 'mysql');
  const mysqlNestedCurrent = statementAt(mysqlNestedRoutineSql, 'mysql', mysqlNestedRoutineSql.indexOf('SELECT 2') + 3);
  const mysqlAfterRoutine = statementAt(mysqlNestedRoutineSql, 'mysql', mysqlNestedRoutineSql.indexOf('SELECT 3') + 3);
  check('MySQL 嵌套 BEGIN END 不提前截断过程体', mysqlNestedParts.length === 2
    && mysqlNestedCurrent && /^CREATE PROCEDURE/.test(mysqlNestedCurrent.sql)
    && /SELECT 1;[\s\S]*SELECT 2;/.test(mysqlNestedCurrent.sql), { mysqlNestedParts, mysqlNestedCurrent });
  check('MySQL 过程后的普通语句独立定位', mysqlAfterRoutine && mysqlAfterRoutine.sql === 'SELECT 3', mysqlAfterRoutine);

  const oracleProcAndSql = 'CREATE OR REPLACE PROCEDURE p AS\nBEGIN\n IF 1 = 1 THEN\n  NULL;\n END IF;\nEND;\nSELECT 9 FROM dual';
  const oracleProcCurrent = statementAt(oracleProcAndSql, 'oracle', oracleProcAndSql.indexOf('NULL') + 2);
  const oracleAfterProc = statementAt(oracleProcAndSql, 'oracle', oracleProcAndSql.indexOf('SELECT 9') + 3);
  check('Oracle PL/SQL 内层分号保留完整块', oracleProcCurrent
    && /^CREATE OR REPLACE PROCEDURE/.test(oracleProcCurrent.sql)
    && /NULL;[\s\S]*END IF;[\s\S]*END;$/.test(oracleProcCurrent.sql), oracleProcCurrent);
  check('Oracle PL/SQL 后续 SQL 独立定位', oracleAfterProc
    && /^SELECT 9 FROM dual$/.test(oracleAfterProc.sql)
    && !/PROCEDURE/.test(oracleAfterProc.sql), oracleAfterProc);
  const oracleSlashSql = 'BEGIN\n NULL;\nEND;\n/\nSELECT 10 FROM dual';
  const oracleSlashAfter = statementAt(oracleSlashSql, 'oracle12', oracleSlashSql.indexOf('SELECT 10') + 3);
  check('Oracle 斜杠块分隔符不并入后续 SQL', oracleSlashAfter
    && oracleSlashAfter.sql === 'SELECT 10 FROM dual', oracleSlashAfter);
  const oracleRunAll = splitSql(oracleSlashSql, 'oracle12');
  check('Oracle 运行全部拆分 PL/SQL 与后续 SQL', oracleRunAll.length === 2
    && /^BEGIN/.test(oracleRunAll[0]) && oracleRunAll[1] === 'SELECT 10 FROM dual', oracleRunAll);
  check('Oracle PL/SQL 运行时保留 END 分号', /END;$/.test(oracleRunAll[0]), oracleRunAll[0]);

  const mssqlFlowSql = 'IF 1 = 1\nBEGIN\n SELECT 1;\n SELECT 2;\nEND\nGO\nSELECT 9';
  const mssqlFlowCurrent = statementAt(mssqlFlowSql, 'mssql', mssqlFlowSql.indexOf('SELECT 2') + 3);
  const mssqlAfterFlow = statementAt(mssqlFlowSql, 'mssql', mssqlFlowSql.indexOf('SELECT 9') + 3);
  check('SQL Server 控制流保留完整 GO 批', mssqlFlowCurrent
    && /^IF 1 = 1/.test(mssqlFlowCurrent.sql)
    && /SELECT 1;[\s\S]*SELECT 2;[\s\S]*END$/.test(mssqlFlowCurrent.sql), mssqlFlowCurrent);
  check('SQL Server 控制流后的 GO 批独立定位', mssqlAfterFlow
    && mssqlAfterFlow.sql === 'SELECT 9', mssqlAfterFlow);
  const mssqlRunAll = splitSql(mssqlGoSql, 'mssql');
  check('SQL Server 运行全部按 GO 拆批', mssqlRunAll.length === 3
    && /SELECT 1/.test(mssqlRunAll[0]) && /SELECT 3/.test(mssqlRunAll[2]), mssqlRunAll);
  check('事务边界识别不误伤 T-SQL/PLSQL BEGIN 块', !transactionControlKind('BEGIN SELECT 1; END', 'mssql')
    && transactionControlKind('BEGIN TRANSACTION', 'mssql') === 'BEGIN TRANSACTION'
    && transactionControlKind('SELECT 1; BEGIN TRAN; UPDATE t SET x = 1', 'mssql') === 'BEGIN TRANSACTION'
    && !transactionControlKind('CREATE PROCEDURE p AS BEGIN TRAN; ROLLBACK; RETURN;', 'mssql')
    && !transactionControlKind('BEGIN NULL; END;', 'oracle')
    && transactionControlKind('BEGIN', 'mysql') === 'BEGIN');
  check('保存点回滚不会被误判为结束整个事务',
    transactionControlKind('ROLLBACK TO SAVEPOINT before_update', 'postgres') === 'ROLLBACK TO'
    && transactionControlKind('ROLLBACK TO before_update', 'sqlite') === 'ROLLBACK TO'
    && transactionControlKind('ROLLBACK TO SAVEPOINT before_update', 'mysql') === 'ROLLBACK TO');
  check('SQL Server 分号事务脚本可按边界逐句同步状态',
    splitSql('BEGIN TRAN; UPDATE t SET x = 1; COMMIT;', 'mssql').length === 3,
    splitSql('BEGIN TRAN; UPDATE t SET x = 1; COMMIT;', 'mssql'));
  check('MSSQL/SQLite 会话污染语句识别', unsafeSessionMutationKind('SET NOCOUNT ON', 'mssql') === 'SET NOCOUNT'
    && unsafeSessionMutationKind('SELECT 1; SET NOCOUNT ON', 'mssql') === 'SET NOCOUNT'
    && unsafeSessionMutationKind('DECLARE @x int; SET XACT_ABORT ON', 'mssql') === 'SET XACT_ABORT'
    && unsafeSessionMutationKind('SELECT 1; SET CONTEXT_INFO 0x01', 'mssql') === 'SET CONTEXT_INFO'
    && unsafeSessionMutationKind('SET FMTONLY ON', 'mssql') === 'SET FMTONLY'
    && unsafeSessionMutationKind('SET OFFSETS SELECT ON', 'mssql') === 'SET OFFSETS'
    && !unsafeSessionMutationKind('DECLARE @x int; SET @x = 1; SELECT @x', 'mssql')
    && !unsafeSessionMutationKind('UPDATE t SET x = 1 WHERE id = 2', 'mssql')
    && unsafeSessionMutationKind('CREATE TABLE #tmp(id int)', 'mssql') === '临时对象'
    && unsafeSessionMutationKind('PRAGMA foreign_keys = OFF', 'sqlite') === 'PRAGMA 设置');
  const mysqlRunAll = splitSql(mysqlNestedRoutineSql, 'mysql');
  check('MySQL 运行全部拆分过程与后续 SQL', mysqlRunAll.length === 2
    && /^CREATE PROCEDURE/.test(mysqlRunAll[0]) && mysqlRunAll[1] === 'SELECT 3', mysqlRunAll);

  // ---- 查询结果上限下推 ----
  const limSqlite = limitQueryRows('SELECT * FROM t ORDER BY id; -- tail', 'sqlite', 2);
  check('limit sqlite 下推探针', limSqlite.applied && /LIMIT 3\s*;\s*-- tail$/.test(limSqlite.sql), limSqlite);
  const limCte = limitQueryRows('WITH x AS (SELECT 1 AS id) SELECT * FROM x', 'postgres', 5);
  check('limit CTE 下推探针', limCte.applied && /LIMIT 6$/.test(limCte.sql), limCte);
  const limMssql = limitQueryRows('SELECT DISTINCT id FROM t ORDER BY id', 'mssql', 10);
  check('limit mssql TOP 位置', limMssql.applied && /^SELECT DISTINCT TOP \(11\)/.test(limMssql.sql), limMssql);
  const cappedExisting = limitQueryRows('SELECT * FROM t LIMIT 4000000', 'mysql', 2);
  check('limit 收紧巨大已有上限', cappedExisting.applied && /LIMIT 3$/.test(cappedExisting.sql), cappedExisting);
  const fetchIdentifier = limitQueryRows('SELECT fetch, 4000000 AS marker FROM t', 'sqlite', 2);
  check('limit 不把 SQLite fetch 列误判为子句', fetchIdentifier.applied
    && /fetch, 4000000 AS marker/.test(fetchIdentifier.sql) && /LIMIT 3$/.test(fetchIdentifier.sql), fetchIdentifier);
  const cappedFetch = limitQueryRows('SELECT * FROM t OFFSET 0 ROWS FETCH NEXT 4000000 ROWS ONLY', 'mssql', 2);
  check('limit 收紧合法 FETCH 子句', cappedFetch.applied && /FETCH NEXT 3 ROWS ONLY$/.test(cappedFetch.sql), cappedFetch);
  const pgOffset = limitQueryRows('SELECT * FROM t ORDER BY id OFFSET 10', 'postgres', 2);
  check('limit PostgreSQL OFFSET 前注入', pgOffset.applied && /LIMIT 3 OFFSET 10$/.test(pgOffset.sql), pgOffset);
  const msOffset = limitQueryRows('SELECT * FROM t ORDER BY id OFFSET 10 ROWS', 'mssql', 2);
  check('limit MSSQL OFFSET 后追加 FETCH', msOffset.applied && /OFFSET 10 ROWS FETCH NEXT 3 ROWS ONLY$/.test(msOffset.sql), msOffset);
  const msOffsetOption = limitQueryRows('SELECT * FROM t ORDER BY id OFFSET 10 ROWS OPTION (RECOMPILE)', 'mssql', 2);
  check('limit MSSQL FETCH 插在 OPTION 前且保留空格', msOffsetOption.applied
    && /OFFSET 10 ROWS\s+FETCH NEXT 3 ROWS ONLY OPTION \(RECOMPILE\)$/.test(msOffsetOption.sql), msOffsetOption);
  check('limit Oracle 未探测能力时保守不改写', !limitQueryRows('SELECT * FROM t ORDER BY id', 'oracle', 2).applied);
  const oracle12Limit = limitQueryRows('SELECT * FROM t ORDER BY id', 'oracle12', 2);
  check('limit Oracle 探测支持后使用 FETCH FIRST', oracle12Limit.applied
    && /FETCH FIRST 3 ROWS ONLY$/.test(oracle12Limit.sql), oracle12Limit);
  const sqliteBacktick = limitQueryRows('SELECT `foo LIMIT 4000000` FROM t', 'sqlite', 2);
  check('limit 不改写 SQLite 反引号标识符内容', sqliteBacktick.applied
    && /`foo LIMIT 4000000`/.test(sqliteBacktick.sql), sqliteBacktick);
  const sqliteBracket = limitQueryRows('SELECT [foo LIMIT 4000000] FROM t', 'sqlite', 2);
  check('limit 不改写 SQLite 方括号标识符内容', sqliteBracket.applied
    && /\[foo LIMIT 4000000\]/.test(sqliteBracket.sql), sqliteBracket);
  const clickhouseHeredoc = limitQueryRows('SELECT $$hello LIMIT 4000000$$ AS s', 'clickhouse', 2);
  check('limit 不改写 ClickHouse heredoc 内容', clickhouseHeredoc.applied
    && /\$\$hello LIMIT 4000000\$\$/.test(clickhouseHeredoc.sql), clickhouseHeredoc);
  const mysqlDoubleMinus = limitQueryRows('SELECT * FROM t WHERE x = 5--2', 'mysql', 2);
  check('limit 正确区分 MySQL 双减号与注释', mysqlDoubleMinus.applied
    && /x = 5--2 LIMIT 3$/.test(mysqlDoubleMinus.sql), mysqlDoubleMinus);
  const clickhouseSettings = limitQueryRows('SELECT number FROM numbers(10) SETTINGS max_threads = 1', 'clickhouse', 2);
  check('limit ClickHouse 插在 SETTINGS 前', clickhouseSettings.applied
    && /LIMIT 3 SETTINGS max_threads = 1$/.test(clickhouseSettings.sql), clickhouseSettings);
  const clickhouseFormat = limitQueryRows('SELECT number FROM numbers(10) FORMAT JSONEachRow', 'clickhouse', 2);
  check('limit ClickHouse 插在 FORMAT 前', clickhouseFormat.applied
    && /LIMIT 3 FORMAT JSONEachRow$/.test(clickhouseFormat.sql), clickhouseFormat);
  const clickhouseLimitBy = limitQueryRows('SELECT number % 2 AS k, number FROM numbers(10) LIMIT 5 BY k', 'clickhouse', 2);
  check('limit ClickHouse LIMIT BY 后补全局上限', clickhouseLimitBy.applied
    && /LIMIT 5 BY k LIMIT 3$/.test(clickhouseLimitBy.sql), clickhouseLimitBy);
  check('limit 不改写 MySQL 可执行注释', !limitQueryRows('SELECT * FROM t /*!50000 LIMIT 4000000 */', 'mysql', 2).applied);
  check('limit 不改写 MariaDB 可执行注释', !limitQueryRows('SELECT * FROM t /*M! LIMIT 4000000 */', 'mysql', 2).applied);
  check('limit 不误标 MSSQL 无分号多语句批次', !limitQueryRows('SELECT * FROM t\nSELECT * FROM u', 'mssql', 2).applied);
  check('limit 保留较小已有上限', !limitQueryRows('SELECT * FROM t LIMIT 2', 'mysql', 2).applied);
  const sqliteUnlimited = limitQueryRows('SELECT * FROM t LIMIT -1 OFFSET 5', 'sqlite', 2);
  check('limit 收紧 SQLite LIMIT -1', sqliteUnlimited.applied && /LIMIT 3 OFFSET 5$/.test(sqliteUnlimited.sql), sqliteUnlimited);
  const sqliteNegativeOffset = limitQueryRows('SELECT * FROM t LIMIT -1, 2', 'sqlite', 2);
  check('limit 不把 SQLite 逗号语法负 offset 当 count', !sqliteNegativeOffset.applied
    && /LIMIT -1, 2$/.test(sqliteNegativeOffset.sql), sqliteNegativeOffset);
  const sqliteCommaUnlimited = limitQueryRows('SELECT * FROM t LIMIT 2, -1', 'sqlite', 2);
  check('limit 收紧 SQLite 逗号语法无限 count', sqliteCommaUnlimited.applied
    && /LIMIT 2, 3$/.test(sqliteCommaUnlimited.sql), sqliteCommaUnlimited);
  const pgNullLimit = limitQueryRows('SELECT * FROM t LIMIT NULL', 'postgres', 2);
  check('limit 收紧 PostgreSQL LIMIT NULL', pgNullLimit.applied && /LIMIT 3$/.test(pgNullLimit.sql), pgNullLimit);
  check('limit 不改写写语句', !limitQueryRows('UPDATE t SET a = 1', 'postgres', 2).applied);
  check('statementKind 跳过注释', statementKind('/* head */\nSELECT 1', 'clickhouse') === 'SELECT');
  check('statementKind 识别 CTE 主查询', statementKind('WITH x AS (SELECT 1) SELECT * FROM x', 'clickhouse') === 'SELECT');
  check('statementKind 识别 WITH INSERT', statementKind('WITH 1 AS x INSERT INTO t SELECT x', 'clickhouse') === 'INSERT');
  check('可编辑查询识别简单单表 SELECT *',
    simpleEditableSelect('SELECT * FROM users WHERE id = 1 ORDER BY id', 'sqlite').parts[0] === 'users');
  check('可编辑查询识别限定表和别名',
    simpleEditableSelect('SELECT u.* FROM "tenant"."users" AS u WHERE u.id = 1', 'postgres').alias === 'u');
  check('可编辑查询识别直接字段列表',
    simpleEditableSelect('SELECT u.id, u.name FROM users u WHERE u.id = 1', 'postgres').columns.join(',') === 'id,name');
  check('可编辑查询拒绝 JOIN',
    simpleEditableSelect('SELECT * FROM users u JOIN roles r ON r.id = u.role_id', 'postgres') === null);
  check('可编辑查询拒绝表达式和别名列',
    simpleEditableSelect('SELECT COUNT(*) FROM users', 'postgres') === null
      && simpleEditableSelect('SELECT id AS user_id FROM users', 'postgres') === null);
  check('clickhouse 识别末尾 FORMAT 子句', hasClickHouseFormatClause('SELECT 1 FORMAT JSONEachRow'));
  check('clickhouse 不把 format 列误判为子句', !hasClickHouseFormatClause('SELECT format FROM t'));
  check('sqlite 识别外部文件 SQL', hasSQLiteExternalFileClause("ATTACH DATABASE 'other.db' AS other")
    && hasSQLiteExternalFileClause("VACUUM main INTO 'copy.db'")
    && !hasSQLiteExternalFileClause("SELECT 'ATTACH DATABASE x'"));
  const clickhouseSessionAdapter = new ClickHouseAdapter({});
  const clickhouseSessionIds = [];
  clickhouseSessionAdapter._getClient = () => ({
    command: async (options) => { clickhouseSessionIds.push(options.session_id); },
    query: async (options) => {
      clickhouseSessionIds.push(options.session_id);
      return { json: async () => ({ meta: [], data: [] }) };
    },
  });
  const clickhouseSessionResult = await clickhouseSessionAdapter.runScript(
    'db', 'SET max_threads = 1; CREATE TABLE t_session (id UInt8) ENGINE = Memory;',
  );
  check('ClickHouse 脚本内 SET 使用同一 HTTP session',
    clickhouseSessionIds.length === 2
      && clickhouseSessionIds[0]
      && clickhouseSessionIds[0] === clickhouseSessionIds[1]
      && !clickhouseSessionResult.some((item) => item.error),
  { clickhouseSessionIds, clickhouseSessionResult });
  const wasmMemory = new SQLiteAdapter({ file: ':memory:' });
  let wasmMemoryExported = false;
  wasmMemory.file = ':memory:';
  wasmMemory.mode = 'wasm';
  wasmMemory._dirty = true;
  wasmMemory.db = { export() { wasmMemoryExported = true; return new Uint8Array(); } };
  wasmMemory._flush();
  check('sqlite WASM :memory: 不尝试写入本地文件', !wasmMemoryExported);

  // ---- sanitizeValue ----
  check('sanitize null', sanitizeValue(null) === null);
  check('sanitize bigint', sanitizeValue(123n) === '123');
  check('sanitize date', /^2024-01-02 03:04:05/.test(sanitizeValue(new Date(2024, 0, 2, 3, 4, 5))));
  const blob = sanitizeValue(Buffer.from([1, 2, 255]));
  check('sanitize blob', blob && blob.__blob && blob.hex === '0102ff' && blob.length === 3);

  // ---- 方言转义 ----
  const my = new MySQLAdapter({});
  check('mysql quoteIdent', my.quoteIdent('a`b') === '`a``b`');
  check('mysql literal', my.literal("a'b\\c") === "'a''b\\\\c'");
  check('mysql 连接归池前启用 COM_RESET_CONNECTION', /resetOnRelease:\s*true/.test(
    fs.readFileSync(path.join(__dirname, 'db', 'mysql.js'), 'utf8')));
  check('mysql 查询事务使用 AUTOCOMMIT=0 并在归池前恢复',
    my._transactionBeginSqls()[0] === 'SET AUTOCOMMIT = 0'
    && my._transactionCleanupSqls('commit')[0] === 'SET AUTOCOMMIT = 1');
  let mysqlDdlAllowedInTransaction = true;
  try { my._assertTransactionSql(['ALTER TABLE t ADD COLUMN x INT']); }
  catch (e) { mysqlDdlAllowedInTransaction = false; }
  check('mysql 显式事务按原生规则允许 DDL', mysqlDdlAllowedInTransaction);
  let mysqlImplicitCommitDenied = false;
  try { my._assertTransactionSql(['LOCK TABLES t WRITE']); } catch (e) { mysqlImplicitCommitDenied = /隐式提交/.test(e.message); }
  check('mysql 手动事务拒绝隐式提交管理语句', mysqlImplicitCommitDenied);
  const mysqlUnsafeTransactionSql = [
    '/*!40101 SET autocommit=1 */',
    '/*! COMMIT */',
    '/*M!100100 ALTER TABLE t ADD COLUMN x INT */',
    'RESET MASTER',
    'STOP REPLICA',
    'CHANGE REPLICATION SOURCE TO SOURCE_HOST = \'127.0.0.1\'',
    'FLUSH TABLES',
    'CACHE INDEX t IN cache1',
    'LOAD INDEX INTO CACHE t',
    'CHECK TABLE t',
    "SET PASSWORD = 'secret'",
  ];
  check('mysql 手动事务拒绝可执行注释和隐式提交管理语句', mysqlUnsafeTransactionSql.every((sql) => {
    try { my._assertTransactionSql([sql]); return false; } catch (e) { return /可执行注释|隐式提交/.test(e.message); }
  }), mysqlUnsafeTransactionSql);
  let unboundTransactionBoundaryDenied = false;
  try { my._assertQueryPageSql(['BEGIN']); }
  catch (e) { unboundTransactionBoundaryDenied = /必须通过查询标签会话/.test(e.message); }
  check('未绑定查询标签的底层入口仍拒绝事务边界', unboundTransactionBoundaryDenied);
  const { MSSQLAdapter: MSSQLGuardAdapter } = require('./db/mssql');
  const mssqlGuard = new MSSQLGuardAdapter({});
  let mssqlBlockAllowed = true;
  try { mssqlGuard._assertTransactionSql(['BEGIN\n SELECT 1;\nEND']); } catch (e) { mssqlBlockAllowed = false; }
  let mssqlBeginTransactionAllowed = true;
  try { mssqlGuard._assertTransactionSql(['BEGIN TRANSACTION']); }
  catch (e) { mssqlBeginTransactionAllowed = false; }
  check('MSSQL 固定事务会话允许 BEGIN 控制块和事务控制语句',
    mssqlBlockAllowed && mssqlBeginTransactionAllowed);
  check('MSSQL 未分隔事务批次不会被误当成单独 BEGIN',
    mssqlGuard._queryTransactionAction('BEGIN TRAN\nUPDATE t SET x = 1') === 'ambiguous-batch');
  const mysqlAdvancedColumnMeta = new MySQLAdapter({});
  mysqlAdvancedColumnMeta._q = async (sql) => {
    if (/SHOW FULL COLUMNS/i.test(sql)) return [{
      Field: 'updated_at', Type: 'timestamp', Collation: null, Null: 'NO', Key: '', Default: 'CURRENT_TIMESTAMP',
      Extra: 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP', Comment: '',
    }, {
      Field: 'name', Type: 'varchar(40)', Collation: 'utf8mb4_bin', Null: 'YES', Key: '', Default: null,
      Extra: '', Comment: '',
    }];
    if (/SHOW INDEX/i.test(sql)) return [];
    if (/SHOW CREATE TABLE/i.test(sql)) return [{ 'Create Table': 'CREATE TABLE `t` (...)' }];
    if (/information_schema\.TABLES/i.test(sql)) return [{ tc: '' }];
    return [];
  };
  const mysqlAdvancedColumns = await mysqlAdvancedColumnMeta.tableInfo('db1', null, 't');
  check('MySQL ON UPDATE 等高级栏位只读且保留字符集元数据', mysqlAdvancedColumns.columns[0].editSafe === false
    && mysqlAdvancedColumns.columns[1].charset === 'utf8mb4'
    && mysqlAdvancedColumns.columns[1].collation === 'utf8mb4_bin', mysqlAdvancedColumns.columns);

  // ---- ClickHouse ----
  const ch = new ClickHouseAdapter({});
  check('ch quoteIdent', ch.quoteIdent('a`b') === '`a``b`');
  check('ch literal', ch.literal("a'b\\c") === "'a\\'b\\\\c'");
  check('ch qualify', ch.qualify('db', null, 't') === '`db`.`t`');
  check('split clickhouse 反斜杠', splitSql("SELECT 'a\\';b'; SELECT 2", 'clickhouse').length === 2);
  check('split clickhouse 反引号', splitSql('SELECT `a;b`; SELECT 2', 'clickhouse').length === 2);
  check('ch 语句分类', (() => {
    const q = /^\s*(select|with|show|desc|describe|explain|exists)\b/i;
    return q.test('  WITH x AS (SELECT 1) SELECT * FROM x') && q.test('SHOW DATABASES') &&
      !q.test('INSERT INTO t VALUES (1)') && !q.test('ALTER TABLE t DELETE WHERE 1');
  })());
  check('ch 只读原因', typeof ch.readonlyReason === 'string' && ch.readonlyReason.length > 0);
  let chQueryOptions = null;
  ch.defaultDb = 'default';
  ch.clients = new Map([['default', {
    query: async (options) => {
      chQueryOptions = options;
      return { json: async () => ({ meta: [], data: [] }) };
    },
  }]]);
  await ch._run(null, 'SELECT 1');
  check('ch JSON 精确数值/非有限浮点使用引号', chQueryOptions
    && chQueryOptions.clickhouse_settings.output_format_json_quote_64bit_integers === 1
    && chQueryOptions.clickhouse_settings.output_format_json_quote_decimals === 1
    && chQueryOptions.clickhouse_settings.output_format_json_quote_denormals === 1, chQueryOptions);
  const chMetadata = new ClickHouseAdapter({});
  let chColumnSql = '';
  chMetadata._run = async (_db, sql) => {
    const text = String(sql);
    if (/database = 'system' AND table = 'columns'/.test(text)) {
      return { rows: [['default_kind']] };
    }
    if (/FROM system\.columns WHERE database = 'db1'/.test(text)) {
      chColumnSql = text;
      return {
        rows: [
          ['id', 'UInt32', '', '', 1, 1, '', '', ''],
          ['note', 'String', '', '', 0, 0, '', '', ''],
        ],
      };
    }
    if (/SELECT sorting_key, primary_key, partition_key/.test(text)) {
      return { rows: [['id', 'id', '']] };
    }
    if (/system\.data_skipping_indices/.test(text)) return { rows: [] };
    if (/SHOW CREATE TABLE/.test(text)) {
      return { rows: [['CREATE TABLE `db1`.`t` (`id` UInt32, `note` String) ENGINE = MergeTree ORDER BY id']] };
    }
    if (/SELECT comment FROM system\.tables/.test(text)) return { rows: [['']] };
    throw new Error(`Unexpected ClickHouse metadata query: ${text}`);
  };
  const chInfo = await chMetadata.tableInfo('db1', null, 't');
  check('ClickHouse 旧版元数据列按能力投影且不触发未知栏位查询',
    /default_kind/.test(chColumnSql)
    && /'' AS codec_expression/.test(chColumnSql)
    && /'' AS ttl_expression/.test(chColumnSql)
    && chInfo.columns.every((column) => column.editSafe === true), { sql: chColumnSql, columns: chInfo.columns });
  check('ClickHouse 排序主键仅用于结构展示而不冒充唯一行键',
    chInfo.columns[0].key === 'PRI' && chInfo.pk.length === 0, chInfo);

  // ---- OceanBase（MySQL 兼容模式，继承 MySQL 适配器） ----
  const { OceanBaseAdapter } = require('./db/oceanbase');
  const { createAdapter, shutdownAdapter } = require('./db');
  const ob = new OceanBaseAdapter({ host: 'x', user: 'root@sys' });
  check('ob 注册', createAdapter({ type: 'oceanbase', host: 'x' }) instanceof OceanBaseAdapter);
  check('ob 方言继承', ob.dialect === 'mysql');

  const shutdownOrder = [];
  const neverSettles = new Promise(() => {});
  const shutdownStarted = Date.now();
  await shutdownAdapter({
    cancel: async () => { shutdownOrder.push('cancel'); },
    closeTransactions: async () => { shutdownOrder.push('transactions'); return neverSettles; },
    close: async () => { shutdownOrder.push('close'); return neverSettles; },
  }, { cancelMs: 10, transactionsMs: 20, closeMs: 20 });
  check('连接关闭先取消活动查询且等待有界', shutdownOrder.join(',') === 'cancel,transactions,close'
    && Date.now() - shutdownStarted < 1000, { shutdownOrder, ms: Date.now() - shutdownStarted });
  check('ob 转义继承', ob.quoteIdent('a`b') === '`a``b`' && ob.literal("a'b") === "'a''b'");
  check('ob 限定名', ob.qualify('db1', null, 't1') === '`db1`.`t1`');
  check('ob 网格可编辑', ob.readonlyReason === null);

  // ---- OceanBase Oracle 模式 ----
  const { OBOracleAdapter } = require('./db/oboracle');
  const obo = new OBOracleAdapter({ host: 'x', user: 'SYS@t' });
  check('obo 注册', createAdapter({ type: 'oboracle', host: 'x' }) instanceof OBOracleAdapter);
  check('obo 方言', obo.dialect === 'oracle');
  check('obo quoteIdent', obo.quoteIdent('a"b') === '"a""b"');
  check('obo literal 无反斜杠转义', obo.literal("a\\b'c") === "'a\\b''c'");
  check('obo 限定名', obo.qualify('SCOTT', null, 'EMP') === '"SCOTT"."EMP"');
  const psql = obo.pageSql('SELECT * FROM "T"', ' ORDER BY "ID" ASC', 100, 200);
  check('obo ROWNUM 分页', psql.includes('ROWNUM <= 300') && psql.includes('"RN__" > 200') && psql.includes('ORDER BY "ID" ASC'), psql);
  check('split oracle 注释与引号', splitSql("SELECT ';' FROM dual; -- x;\nSELECT q FROM t", 'oracle').length === 2);
  check('split oracle 反斜杠非转义', splitSql("SELECT 'a\\'; SELECT 2 FROM dual", 'oracle').length === 2);
  let oboErr = null;
  try { await obo.action(null, { action: 'createDatabase', newName: 'x' }); } catch (e) { oboErr = e; }
  check('obo 屏蔽建库', oboErr !== null && /CREATE USER/.test(oboErr.message));

  // ---- DDL 构建器 ----
  const ddl = require('./db/ddl');
  const { PostgresAdapter } = require('./db/postgres');
  const pgA = new PostgresAdapter({});
  const pgTypes = require('pg').types;
  const exactJson = '{"id":9007199254740993,"amount":1234567890.123456789}';
  check('PG JSON parser 保留高精度原文', pgTypes.getTypeParser(114, 'text')(exactJson) === exactJson
    && pgTypes.getTypeParser(3802, 'text')(exactJson) === exactJson);
  const exactNumericArray = pgTypes.getTypeParser(1231, 'text')('{12345678901234567890.123456789,-0.000000000000000001}');
  check('PG numeric[] parser 保留元素精度', exactNumericArray[0] === '12345678901234567890.123456789'
    && exactNumericArray[1] === '-0.000000000000000001', exactNumericArray);
  const exactTimestampArray = pgTypes.getTypeParser(1115, 'text')('{"2024-01-02 03:04:05.123456"}');
  check('PG timestamp[] parser 不转换 Date', exactTimestampArray[0] === '2024-01-02 03:04:05.123456', exactTimestampArray);
  const pgMetadata = new PostgresAdapter({});
  pgMetadata._q = async (_db, sql) => {
    if (sql.includes("con.contype = 'f'")) return [{
      name: 'fk_unvalidated', col: 'parent_id', refschema: 'public', reftab: 'parent', refcol: 'id', ord: 1,
      definition: 'FOREIGN KEY (parent_id) REFERENCES parent(id) NOT VALID',
      validated: false, deferrable: false, deferred: false, match_type: 's', is_local: true,
      inherited_count: 0, parent_constraint_id: 0, on_update: 'NO ACTION', on_delete: 'NO ACTION',
    }];
    return [{
      name: 'uq_deferred', kind: 'u', expression: '', definition: 'UNIQUE (id) DEFERRABLE',
      validated: true, deferrable: true, deferred: false, no_inherit: false, is_local: true,
      inherited_count: 0, parent_constraint_id: 0, col: 'id', ord: 1, index_name: 'uq_deferred',
    }];
  };
  const pgUnsafeFk = await pgMetadata.listForeignKeys('db1', 'public', 'child');
  const pgUnsafeConstraint = await pgMetadata.listConstraints('db1', 'public', 'child');
  check('PG 未验证/可延迟约束禁止无损重建', pgUnsafeFk[0].rebuildSafe === false
    && pgUnsafeConstraint[0].rebuildSafe === false, { pgUnsafeFk, pgUnsafeConstraint });
  const pgCatalogQueries = [];
  pgMetadata._q = async (_db, sql) => {
    pgCatalogQueries.push(sql);
    return [];
  };
  await pgMetadata.tableInfo('db1', 'public', 't1');
  const pgIndexCatalogSql = pgCatalogQueries.find((sql) => sql.includes('FROM pg_index ix')) || '';
  check('PG 旧版本目录不直接引用 PG11 indnkeyatts 栏位', pgIndexCatalogSql.includes("row_to_json(ix)->>'indnkeyatts'")
    && !/\bix\.indnkeyatts\b/.test(pgIndexCatalogSql), pgIndexCatalogSql);
  const pgEstimation = new PostgresAdapter({});
  pgEstimation._q = async (_db, sql) => {
    if (sql.includes("relkind IN ('r', 'p')")) {
      pgEstimation._lastListSql = sql;
      return [
        { name: 't_analyzed', rows: '42', comment: '' },
        { name: 't_never_analyzed', rows: null, comment: '' },
        { name: 't_bulk_loaded', rows: null, comment: '' },
      ];
    }
    return [];
  };
  const pgObjects = await pgEstimation.listObjects('db1', 'public');
  check('PG 未分析表行数显示未知而非 0', pgObjects.tables[0].rows === 42 && pgObjects.tables[1].rows === null,
    pgObjects.tables);
  check('PG 行数估算联查 pg_stat_user_tables', /pg_stat_user_tables/.test(pgEstimation._lastListSql || '')
    && /n_tup_ins/.test(pgEstimation._lastListSql || ''), pgEstimation._lastListSql);
  const pgRowId = new PostgresAdapter({});
  pgRowId._q = async (_db, _sql, params) => [{ relkind: params[1] === 'part_tbl' ? 'p' : 'r' }];
  check('PG 无主键普通表回退 ctid 而分区表不回退',
    (await pgRowId.rowIdFor('db1', 'public', 'plain_tbl')) === 'ctid'
    && (await pgRowId.rowIdFor('db1', 'public', 'part_tbl')) === null);
  const rowIdAdapter = new (class extends require('./db/base').BaseAdapter {
    quoteIdent(n) { return '"' + n + '"'; }
    qualify(_db, schema, table) { return `"${schema}"."${table}"`; }
    async tableInfo() { return { columns: [{ name: 'a', type: 'text' }, { name: 'b', type: 'int4' }], pk: [] }; }
    async rowIdFor() { return 'ctid'; }
    pageSql(sql) { return sql; }
    async exec(_db, sql) {
      if (sql.includes('COUNT(*)')) return { columns: [{ name: 'count' }], rows: [[2]] };
      return { columns: [{ name: 'a' }, { name: 'b' }, { name: 'ctid' }], rows: [['x', 1, '(0,1)'], ['y', 2, '(0,2)']] };
    }
  })({});
  const rowIdData = await rowIdAdapter.tableData('db1', { schema: 's', table: 't', page: 1, pageSize: 10 });
  check('无主键表回退行标识后仍可编辑且不显示标识列',
    rowIdData.pk.length === 1 && rowIdData.pk[0] === 'ctid' && rowIdData.rowIdColumn === 'ctid'
    && rowIdData.columns.length === 2 && rowIdData.rows.every((r) => r.length === 2)
    && rowIdData.rowIds.join(',') === '(0,1),(0,2)', rowIdData);
  const mysqlObjects = new MySQLAdapter({});
  mysqlObjects._q = async (sql) => {
    if (String(sql).startsWith('SHOW FULL TABLES')) {
      return [{ Tables_in_db: 't_stale', Table_type: 'BASE TABLE' }, { Tables_in_db: 't_ok', Table_type: 'BASE TABLE' }];
    }
    if (String(sql).includes('information_schema.TABLES')) {
      mysqlObjects._metaSql = sql;
      return [
        { tn: 't_stale', trows: 0, tcomment: '', tengine: 'InnoDB', dlen: 16384, ilen: 0 },
        { tn: 't_ok', trows: 5, tcomment: '', tengine: 'InnoDB', dlen: 16384, ilen: 0 },
      ];
    }
    return [];
  };
  const mysqlObjs = await mysqlObjects.listObjects('db1');
  const mysqlStale = mysqlObjs.tables.find((t) => t.name === 't_stale');
  const mysqlOk = mysqlObjs.tables.find((t) => t.name === 't_ok');
  check('MySQL InnoDB 估算 0 但有数据页时显示未知', mysqlStale && mysqlStale.rows === null && mysqlOk && mysqlOk.rows === 5,
    mysqlObjs.tables);
  check('MySQL 行数估算读取 DATA_LENGTH', /DATA_LENGTH/.test(mysqlObjects._metaSql || ''), mysqlObjects._metaSql);
  const mssqlObjects = new (require('./db/mssql').MSSQLAdapter)({});
  mssqlObjects._q = async (_db, sql) => {
    if (String(sql).includes('sys.tables')) {
      mssqlObjects._listSql = sql;
      return [
        { sch: 'dbo', name: 't_stale', rowcnt: null, comment: '' },
        { sch: 'dbo', name: 't_ok', rowcnt: 12, comment: '' },
      ];
    }
    return [];
  };
  const mssqlObjs = await mssqlObjects.listObjects('db1');
  check('SQL Server 行数未知不为 0', mssqlObjs.tables[0].rows === null && mssqlObjs.tables[1].rows === 12, mssqlObjs.tables);
  check('SQL Server 行数估算使用有效的分区统计列',
    /sys\.dm_db_partition_stats/.test(mssqlObjects._listSql || '')
    && /p\.row_count/.test(mssqlObjects._listSql || '')
    && /p\.used_page_count/.test(mssqlObjects._listSql || '')
    && !/p\.data_pages/.test(mssqlObjects._listSql || ''), mssqlObjects._listSql);
  const sqliteRowId = new SQLiteAdapter({});
  sqliteRowId._execRaw = (sql) => ({
    rows: [/norowid/i.test(String(sql))
      ? ['CREATE TABLE norowid (a INT) WITHOUT ROWID']
      : ['CREATE TABLE plain (a INT)']],
  });
  check('SQLite 无主键普通表回退 rowid', (await sqliteRowId.rowIdFor(null, null, 'plain')) === 'rowid'
    && (await sqliteRowId.rowIdFor(null, null, 'norowid')) === null);
  check('SQLite rowid 伪列不加引号', sqliteRowId.quoteRowId('rowid') === 'rowid'
    && sqliteRowId.quoteRowId('name') === sqliteRowId.quoteIdent('name'));
  check('obo 无主键表回退 ROWID', (await obo.rowIdFor('SCOTT', null, 'EMP')) === 'ROWID');
  const oboObjects = new OBOracleAdapter({});
  oboObjects._q = async (sql) => (String(sql).includes('all_tables') ? [
    { TABLE_NAME: 'T_STALE', NUM_ROWS: 0, BLOCKS: 8, COMMENTS: '' },
    { TABLE_NAME: 'T_OK', NUM_ROWS: 3, BLOCKS: 1, COMMENTS: '' },
  ] : []);
  const oboObjs = await oboObjects.listObjects('SCOTT');
  check('Oracle 估算 0 但有 blocks 时显示未知', oboObjs.tables[0].rows === null && oboObjs.tables[1].rows === 3,
    oboObjs.tables);
  const { EventEmitter } = require('events');
  const pgSessionAdapter = new PostgresAdapter({});
  const pgSessionClient = new EventEmitter();
  const pgSessionQueries = [];
  let pgReleasedWith = null;
  pgSessionClient.query = async (sql) => { pgSessionQueries.push(typeof sql === 'string' ? sql : sql.text); return { rows: [] }; };
  pgSessionClient.release = (error) => { pgReleasedWith = error || false; };
  pgSessionAdapter._getPool = () => ({ connect: async () => pgSessionClient });
  await pgSessionAdapter.withSession('db1', async () => true);
  check('PG 普通会话归池前执行 DISCARD ALL', pgSessionQueries.includes('DISCARD ALL') && pgReleasedWith === false,
    { pgSessionQueries, pgReleasedWith });
  const pgSchemaAdapter = new PostgresAdapter({});
  const pgSchemaClient = new EventEmitter();
  const pgSchemaQueries = [];
  pgSchemaClient.query = async (sql, params) => {
    const text = typeof sql === 'string' ? sql : sql.text;
    pgSchemaQueries.push({ text, params });
    if (text.includes('FROM pg_namespace')) return { rows: [{ ok: 1 }] };
    return { rows: [], fields: [], rowCount: 0, command: 'OK' };
  };
  pgSchemaClient.release = () => {};
  pgSchemaAdapter._getPool = () => ({ connect: async () => pgSchemaClient });
  await pgSchemaAdapter.withSession('db1', async () => true, { schema: 'tenant "one' });
  check('PG 查询执行会话应用并转义选中的 search_path',
    pgSchemaQueries.some((item) => item.text === 'SET search_path TO "tenant ""one"')
    && pgSchemaQueries.some((item) => item.text.includes('FROM pg_namespace')
      && item.params && item.params[0] === 'tenant "one'), pgSchemaQueries);
  const pgSearchPathAdapter = new PostgresAdapter({});
  const pgSearchPathClients = [];
  pgSearchPathAdapter._getPool = () => ({
    connect: async () => {
      const client = new EventEmitter();
      client.searchPath = 'initial';
      client.createdSchema = null;
      client.query = async (sql) => {
        const text = typeof sql === 'string' ? sql : sql.text;
        const upper = text.trim().toUpperCase();
        if (upper.startsWith('SELECT 1 FROM PG_NAMESPACE')) return { rows: [{ ok: 1 }] };
        const setPath = /^SET\s+SEARCH_PATH\s+TO\s+"?([^";]+)"?/i.exec(text);
        if (setPath) {
          client.searchPath = setPath[1].replace(/""/g, '"');
          return { rows: [], rowCount: 0, command: 'SET' };
        }
        if (upper.startsWith('CREATE TABLE')) {
          client.createdSchema = client.searchPath;
          return { rows: [], rowCount: 0, command: 'CREATE' };
        }
        return { rows: [], rowCount: 0, command: upper.split(/\s+/)[0] || 'OK' };
      };
      client.release = () => {};
      pgSearchPathClients.push(client);
      return client;
    },
  });
  const pgSearchPathResult = await pgSearchPathAdapter.runQuerySessionScript(
    'pg-search-path', 'db1',
    'SET search_path TO znxxthgl; COMMIT; CREATE TABLE t_court (id int);',
    { schema: 'public' },
  );
  check('PG SET search_path 经 COMMIT 后建表仍使用同一会话模式',
    pgSearchPathClients.length === 1
      && pgSearchPathClients[0].createdSchema === 'znxxthgl'
      && !pgSearchPathResult.some((item) => item.error),
  { pgSearchPathClients: pgSearchPathClients.length, pgSearchPathResult });
  const mysqlSessionAdapter = new MySQLAdapter({});
  const mysqlSessionConnections = [];
  mysqlSessionAdapter.pool = {
    getConnection: async () => {
      const conn = {
        database: 'initial',
        createdDatabase: null,
        query: async (sql) => {
          const text = typeof sql === 'string' ? sql : sql.sql;
          const upper = text.trim().toUpperCase();
          const use = /^USE\s+`?([^`;]+)`?/i.exec(text);
          if (use) conn.database = use[1].trim();
          if (upper.startsWith('CREATE TABLE')) conn.createdDatabase = conn.database;
          return [{ affectedRows: 0, info: '' }, undefined];
        },
        release: () => {},
        destroy: () => {},
      };
      mysqlSessionConnections.push(conn);
      return conn;
    },
  };
  const mysqlSessionResult = await mysqlSessionAdapter.runQuerySessionScript(
    'mysql-session', 'default_db',
    'USE tenant_db; COMMIT; CREATE TABLE t_court (id INT);',
  );
  check('MySQL USE 经 COMMIT 后建表仍使用同一会话数据库',
    mysqlSessionConnections.length === 1
      && mysqlSessionConnections[0].createdDatabase === 'tenant_db'
      && !mysqlSessionResult.some((item) => item.error),
  { mysqlSessionConnections: mysqlSessionConnections.length, mysqlSessionResult });
  const oracleSessionAdapter = new OBOracleAdapter({});
  const oracleSessionConnections = [];
  oracleSessionAdapter.pool = {
    getConnection: async () => {
      const conn = {
        schema: 'INITIAL_SCHEMA',
        createdSchema: null,
        query: async (sql) => {
          const text = typeof sql === 'string' ? sql : sql.sql;
          const upper = text.trim().toUpperCase();
          const setSchema = /ALTER\s+SESSION\s+SET\s+CURRENT_SCHEMA\s*=\s*"?([^";]+)"?/i.exec(text);
          if (setSchema) conn.schema = setSchema[1].trim();
          if (upper.startsWith('CREATE TABLE')) conn.createdSchema = conn.schema;
          return [{ affectedRows: 0, info: '' }, undefined];
        },
        release: () => {},
        destroy: () => {},
      };
      oracleSessionConnections.push(conn);
      return conn;
    },
  };
  const oracleSessionResult = await oracleSessionAdapter.runQuerySessionScript(
    'oracle-session', 'INITIAL_SCHEMA',
    'ALTER SESSION SET CURRENT_SCHEMA = "TENANT_SCHEMA"; COMMIT; CREATE TABLE t_court (id INT);',
  );
  check('Oracle ALTER SESSION 经 COMMIT 后建表仍使用同一会话模式',
    oracleSessionConnections.length === 1
      && oracleSessionConnections[0].createdSchema === 'TENANT_SCHEMA'
      && !oracleSessionResult.some((item) => item.error),
  { oracleSessionConnections: oracleSessionConnections.length, oracleSessionResult });
  const pgExplainAdapter = new PostgresAdapter({});
  const pgExplainClient = new EventEmitter();
  const pgExplainQueries = [];
  pgExplainClient.query = async (sql, params) => {
    const text = typeof sql === 'string' ? sql : sql.text;
    pgExplainQueries.push({ text, params });
    if (text.includes('FROM pg_namespace')) return { rows: [{ ok: 1 }] };
    if (text.startsWith('EXPLAIN ')) {
      return {
        fields: [{ name: 'QUERY PLAN' }],
        rows: [[[{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', 'Plan Rows': 2, 'Total Cost': 3 } }]]],
        rowCount: 1,
        command: 'EXPLAIN',
      };
    }
    return { rows: [], fields: [], rowCount: 0, command: 'OK' };
  };
  pgExplainClient.release = () => {};
  pgExplainAdapter._getPool = () => ({ connect: async () => pgExplainClient });
  const pgExplain = await pgExplainAdapter.explainPlan('db1', 'SELECT * FROM orders', { schema: 'tenant' });
  check('PG 执行计划沿用查询页选中的模式', pgExplain.format === 'tree'
    && pgExplain.root && pgExplain.root.title === 'Seq Scan'
    && pgExplainQueries.some((item) => item.text === 'SET search_path TO "tenant"'), { pgExplain, pgExplainQueries });
  const pgCleanupAdapter = new PostgresAdapter({});
  const pgCleanupClient = new EventEmitter();
  let pgCleanupReleasedWith = null;
  let pgCleanupReported = null;
  pgCleanupClient.query = async (sql) => {
    const text = typeof sql === 'string' ? sql : sql.text;
    if (text === 'DISCARD ALL') throw new Error('discard failed');
    return { rows: [], fields: [], rowCount: 0, command: String(text).split(/\s+/)[0] || 'OK' };
  };
  pgCleanupClient.release = (error) => { pgCleanupReleasedWith = error || false; };
  pgCleanupAdapter._getPool = () => ({ connect: async () => pgCleanupClient });
  const oldWarn = console.warn;
  console.warn = () => {};
  let pgCleanupResult;
  try {
    await pgCleanupAdapter.beginTransaction('pg-cleanup', 'db1');
    pgCleanupResult = await pgCleanupAdapter.commitTransaction('pg-cleanup');
    await pgCleanupAdapter.withSession('db1', async () => 'query-succeeded', {
      onCleanupError: (error) => { pgCleanupReported = error; },
    });
  } finally {
    console.warn = oldWarn;
  }
  check('PG COMMIT 成功后 DISCARD 失败不伪报事务失败', pgCleanupResult
    && /事务已提交/.test(pgCleanupResult.warning || '')
    && pgCleanupReleasedWith && pgCleanupReported && /discard failed/.test(pgCleanupReported.message),
  { pgCleanupResult, pgCleanupReleasedWith: pgCleanupReleasedWith && pgCleanupReleasedWith.message });
  const pgLostAdapter = new PostgresAdapter({});
  const pgLostClient = new EventEmitter();
  let pgLostReleaseError = null;
  pgLostClient.query = async () => ({ rows: [] });
  pgLostClient.release = (error) => { pgLostReleaseError = error; };
  pgLostAdapter._getPool = () => ({ connect: async () => pgLostClient });
  const pgLostPromise = pgLostAdapter.withSession('db1', async () => new Promise(() => {}));
  setImmediate(() => pgLostClient.emit('error', new Error('socket lost')));
  let pgLostCaught = false;
  try { await pgLostPromise; } catch (e) { pgLostCaught = /socket lost/.test(e.message); }
  check('PG 固定会话断线不会触发未监听 error 且会销毁会话', pgLostCaught
    && pgLostReleaseError && pgLostClient.listenerCount('error') === 0, pgLostReleaseError && pgLostReleaseError.message);
  const { MSSQLAdapter } = require('./db/mssql');
  const mssqlMetadata = new MSSQLAdapter({});
  mssqlMetadata._q = async (_db, sql) => (sql.includes('sys.key_constraints') ? [{
    name: 'uq_t_id', index_name: 'uq_t_id', col: 'id', ord: 1,
    type_desc: 'NONCLUSTERED', has_filter: false, fill_factor: 0, is_disabled: false,
  }] : []);
  const mssqlUnique = await mssqlMetadata.listConstraints('db1', 'dbo', 't1');
  check('SQL Server 既有 UNIQUE 因物理属性未知而只读', mssqlUnique[0].rebuildSafe === false, mssqlUnique);

  const strictMysqlMeta = new MySQLAdapter({});
  strictMysqlMeta.serverVersion = 'MySQL 8.0.36';
  strictMysqlMeta._q = async (sql) => {
    if (sql.includes("CONSTRAINT_TYPE = 'UNIQUE'")) return [];
    throw new Error('catalog denied');
  };
  let mysqlConstraintMetadataBlocked = false;
  try { await strictMysqlMeta.listConstraints('db1', null, 't1'); }
  catch (e) { mysqlConstraintMetadataBlocked = /禁止.*设计器|读取 CHECK 约束失败/.test(e.message); }
  check('MySQL 约束元数据不完整时 fail closed', mysqlConstraintMetadataBlocked);
  const model1 = {
    table: 't1', comment: '测试表', options: '',
    columns: [
      { name: 'id', origName: null, type: 'int', length: '', scale: '', notNull: true, pk: true, autoInc: true, def: '', comment: '主键' },
      { name: 'name', origName: null, type: 'varchar', length: '100', scale: '', notNull: false, pk: false, autoInc: false, def: '匿名', comment: '' },
      { name: 'amount', origName: null, type: 'decimal', length: '10', scale: '2', notNull: false, pk: false, autoInc: false, def: '0', comment: '' },
    ],
    indexes: [{ name: 'idx_name', origName: null, columns: ['name'], unique: false }],
  };
  const c1 = ddl.buildCreateTable(my, 'db1', null, model1);
  check('ddl mysql 建表', c1.sqls[0].includes('`id` int NOT NULL AUTO_INCREMENT')
    && c1.sqls[0].includes("`name` varchar(100) NULL DEFAULT '匿名'")
    && c1.sqls[0].includes('PRIMARY KEY (`id`)')
    && c1.sqls[0].includes('COMMENT'), c1.sqls);
  check('ddl mysql 索引', c1.sqls.some((s) => s.includes('CREATE INDEX `idx_name`')), c1.sqls);
  const c2 = ddl.buildCreateTable(pgA, 'db1', 'public', model1);
  check('ddl pg 建表', c2.sqls[0].includes('GENERATED BY DEFAULT AS IDENTITY')
    && c2.sqls.some((s) => s.startsWith('COMMENT ON TABLE'))
    && c2.sqls.some((s) => s.includes("COMMENT ON COLUMN") && s.includes('主键')), c2.sqls);

  // ALTER 差异
  const orig = JSON.parse(JSON.stringify(model1));
  orig.columns.forEach((c) => { c.origName = c.name; });
  const mod = JSON.parse(JSON.stringify(orig));
  mod.columns[1].name = 'full_name';                 // 改名
  mod.columns[2].length = '12';                      // 改类型
  mod.columns.push({ name: 'created_at', origName: null, type: 'datetime', length: '', scale: '', notNull: false, pk: false, autoInc: false, def: 'CURRENT_TIMESTAMP', comment: '' });
  mod.indexes = [];                                  // 删索引
  const a1 = ddl.buildAlterTable(my, 'db1', null, orig, mod);
  check('ddl mysql change', a1.sqls.some((s) => s.includes('CHANGE COLUMN `name` `full_name`')), a1.sqls);
  check('ddl mysql modify', a1.sqls.some((s) => s.includes('CHANGE COLUMN `amount`') && s.includes('decimal(12,2)')), a1.sqls);
  check('ddl mysql add', a1.sqls.some((s) => s.includes('ADD COLUMN `created_at` datetime NULL DEFAULT CURRENT_TIMESTAMP')), a1.sqls);
  check('ddl mysql drop index', a1.sqls.some((s) => s.includes('DROP INDEX `idx_name`')), a1.sqls);
  const a2 = ddl.buildAlterTable(pgA, 'db1', 'public', orig, mod);
  check('ddl pg rename+type', a2.sqls.some((s) => s.includes('RENAME COLUMN "name" TO "full_name"'))
    && a2.sqls.some((s) => s.includes('ALTER COLUMN "amount" TYPE decimal(12,2)')), a2.sqls);
  check('ddl PG 删除索引使用目标 Schema 限定名', a2.sqls.some((s) => s === 'DROP INDEX "public"."idx_name"'), a2.sqls);

  const mysqlRenameOriginal = JSON.parse(JSON.stringify(orig));
  mysqlRenameOriginal.indexes.forEach((index) => { index.origName = index.name; });
  const mysqlRenameOnly = JSON.parse(JSON.stringify(mysqlRenameOriginal));
  mysqlRenameOnly.table = 't1_renamed';
  const mysqlRenameSql = ddl.buildAlterTable(my, 'db1', null, mysqlRenameOriginal, mysqlRenameOnly);
  check('ddl MySQL 纯表重命名可执行且完整限定目标', mysqlRenameSql.sqls.length === 1
    && mysqlRenameSql.sqls[0] === 'RENAME TABLE `db1`.`t1` TO `db1`.`t1_renamed`', mysqlRenameSql.sqls);
  const mysqlRenameMixed = JSON.parse(JSON.stringify(mysqlRenameOnly));
  mysqlRenameMixed.columns.find((column) => column.name === 'amount').length = '18';
  let mysqlRenameMixedBlocked = false;
  try { ddl.buildAlterTable(my, 'db1', null, mysqlRenameOriginal, mysqlRenameMixed); }
  catch (e) { mysqlRenameMixedBlocked = /表重命名请单独保存/.test(e.message); }
  check('ddl MySQL 表重命名与结构变更必须分两次保存', mysqlRenameMixedBlocked);

  const advancedColumnOrig = JSON.parse(JSON.stringify(orig));
  advancedColumnOrig.columns[1].editSafe = false;
  advancedColumnOrig.columns[1].editUnsafeReason = 'ON UPDATE / GENERATED';
  const advancedColumnChanged = JSON.parse(JSON.stringify(advancedColumnOrig));
  advancedColumnChanged.columns[1].comment = 'changed';
  let advancedColumnEditBlocked = false;
  try { ddl.buildAlterTable(my, 'db1', null, advancedColumnOrig, advancedColumnChanged); }
  catch (e) { advancedColumnEditBlocked = /无法无损保留|当前为只读/.test(e.message); }
  const advancedColumnDeleted = JSON.parse(JSON.stringify(advancedColumnOrig));
  advancedColumnDeleted.columns.splice(1, 1);
  let advancedColumnDeleteBlocked = false;
  try { ddl.buildAlterTable(my, 'db1', null, advancedColumnOrig, advancedColumnDeleted); }
  catch (e) { advancedColumnDeleteBlocked = /不能在设计器中删除/.test(e.message); }
  check('ddl 高级栏位属性在编辑和删除时均 fail closed', advancedColumnEditBlocked && advancedColumnDeleteBlocked);

  const collatedOrig = JSON.parse(JSON.stringify(orig));
  const collatedName = collatedOrig.columns.find((column) => column.name === 'name');
  collatedName.charset = 'utf8mb4';
  collatedName.collation = 'utf8mb4_bin';
  const collatedMod = JSON.parse(JSON.stringify(collatedOrig));
  collatedMod.columns.find((column) => column.name === 'name').comment = '保留排序规则';
  const collatedAlter = ddl.buildAlterTable(my, 'db1', null, collatedOrig, collatedMod);
  check('ddl MySQL CHANGE 栏位保留字符集与排序规则', collatedAlter.sqls.some((sql) => (
    sql.includes('CHARACTER SET utf8mb4 COLLATE utf8mb4_bin') && sql.includes("COMMENT '保留排序规则'")
  )), collatedAlter.sqls);

  const constrainedCreate = JSON.parse(JSON.stringify(model1));
  constrainedCreate.foreignKeys = [{
    name: 'fk_t1_owner', origName: null, columns: ['id'], refSchema: '', refTable: 'owners', refColumns: ['id'],
    onUpdate: 'CASCADE', onDelete: 'SET NULL',
  }];
  constrainedCreate.constraints = [
    { kind: 'unique', name: 'uq_t1_name', origName: null, columns: ['name'], expression: '' },
    { kind: 'check', name: 'ck_t1_amount', origName: null, columns: [], expression: 'amount >= 0' },
  ];
  const constrainedMysql = ddl.buildCreateTable(my, 'db1', null, constrainedCreate);
  check('ddl mysql 创建外键动作', constrainedMysql.sqls[0].includes('CONSTRAINT `fk_t1_owner` FOREIGN KEY (`id`)')
    && constrainedMysql.sqls[0].includes('ON DELETE SET NULL ON UPDATE CASCADE'), constrainedMysql.sqls[0]);
  check('ddl mysql 创建 UNIQUE/CHECK 约束', constrainedMysql.sqls[0].includes('CONSTRAINT `uq_t1_name` UNIQUE (`name`)')
    && constrainedMysql.sqls[0].includes('CONSTRAINT `ck_t1_amount` CHECK (amount >= 0)'), constrainedMysql.sqls[0]);

  const constrainedOrig = JSON.parse(JSON.stringify(constrainedCreate));
  constrainedOrig.columns.forEach((c) => { c.origName = c.name; });
  constrainedOrig.indexes.forEach((ix) => { ix.origName = ix.name; });
  constrainedOrig.foreignKeys.forEach((fk) => { fk.origName = fk.name; });
  constrainedOrig.constraints.forEach((item) => { item.origName = item.name; });
  const inboundOrig = JSON.parse(JSON.stringify(constrainedOrig));
  inboundOrig._referencedBy = [{
    name: 'fk_external_t1', schema: 'sales', table: 'orders', columns: ['t1_id'], refColumns: ['id'],
  }];
  const inboundTypeChange = JSON.parse(JSON.stringify(inboundOrig));
  inboundTypeChange.columns.find((column) => column.name === 'id').type = 'bigint';
  const inboundRename = JSON.parse(JSON.stringify(inboundOrig));
  inboundRename.columns.find((column) => column.name === 'id').name = 'new_id';
  const inboundDelete = JSON.parse(JSON.stringify(inboundOrig));
  inboundDelete.columns = inboundDelete.columns.filter((column) => column.name !== 'id');
  const inboundErrors = [inboundTypeChange, inboundRename, inboundDelete].map((next) => {
    try { ddl.buildAlterTable(my, 'db1', null, inboundOrig, next); return ''; }
    catch (e) { return e.message; }
  });
  check('ddl 入站外键阻止被引用栏位改类型/改名/删除', inboundErrors.every((message) => /外部表|入站外键/.test(message)), inboundErrors);
  const inboundPkChange = JSON.parse(JSON.stringify(inboundOrig));
  inboundPkChange.columns.find((column) => column.name === 'id').pk = false;
  let inboundPkBlocked = false;
  try { ddl.buildAlterTable(my, 'db1', null, inboundOrig, inboundPkChange); }
  catch (e) { inboundPkBlocked = /主键正被其他表外键引用/.test(e.message); }
  check('ddl 入站外键阻止删除被引用主键', inboundPkBlocked);
  const constrainedMod = JSON.parse(JSON.stringify(constrainedOrig));
  constrainedMod.foreignKeys[0].onDelete = 'CASCADE';
  constrainedMod.constraints = [
    { ...constrainedMod.constraints[1], expression: 'amount >= 1' },
    { kind: 'unique', name: 'uq_t1_amount', origName: null, columns: ['amount'], expression: '' },
  ];
  const constrainedAlter = ddl.buildAlterTable(my, 'db1', null, constrainedOrig, constrainedMod);
  check('ddl mysql 修改外键使用先删后建', constrainedAlter.sqls[0].includes('DROP FOREIGN KEY `fk_t1_owner`')
    && constrainedAlter.sqls.some((s) => s.includes('ADD CONSTRAINT `fk_t1_owner`') && s.includes('ON DELETE CASCADE')), constrainedAlter.sqls);
  check('ddl mysql 删除/修改 UNIQUE CHECK', constrainedAlter.sqls.some((s) => s.includes('DROP INDEX `uq_t1_name`'))
    && constrainedAlter.sqls.some((s) => s.includes('DROP CHECK `ck_t1_amount`'))
    && constrainedAlter.sqls.some((s) => s.includes('ADD CONSTRAINT `ck_t1_amount` CHECK (amount >= 1)'))
    && constrainedAlter.sqls.some((s) => s.includes('ADD CONSTRAINT `uq_t1_amount` UNIQUE (`amount`)')), constrainedAlter.sqls);
  my.serverVersion = 'MySQL 10.11.0-MariaDB';
  const constrainedMaria = ddl.buildAlterTable(my, 'db1', null, constrainedOrig, constrainedMod);
  check('ddl mariadb 删除 CHECK 使用 DROP CONSTRAINT', constrainedMaria.sqls.some((s) => s.includes('DROP CONSTRAINT `ck_t1_amount`')),
    constrainedMaria.sqls);
  my.serverVersion = '';

  // 未显式编辑约束时，受约束栏位改类型也必须先拆约束再修改栏位，最后只重建一次。
  const dependencyMod = JSON.parse(JSON.stringify(constrainedOrig));
  dependencyMod.columns.find((c) => c.name === 'id').type = 'bigint';
  dependencyMod.columns.find((c) => c.name === 'name').length = '160';
  dependencyMod.columns.find((c) => c.name === 'amount').length = '14';
  const mysqlDependency = ddl.buildAlterTable(my, 'db1', null, constrainedOrig, dependencyMod);
  const mysqlFkDrops = mysqlDependency.sqls.filter((s) => s.includes('DROP FOREIGN KEY `fk_t1_owner`'));
  const mysqlFkAdds = mysqlDependency.sqls.filter((s) => s.includes('ADD CONSTRAINT `fk_t1_owner`'));
  const mysqlUniqueDrops = mysqlDependency.sqls.filter((s) => s.includes('DROP INDEX `uq_t1_name`'));
  const mysqlUniqueAdds = mysqlDependency.sqls.filter((s) => s.includes('ADD CONSTRAINT `uq_t1_name`'));
  const mysqlCheckDrops = mysqlDependency.sqls.filter((s) => /DROP (?:CHECK|CONSTRAINT) `ck_t1_amount`/.test(s));
  const mysqlCheckAdds = mysqlDependency.sqls.filter((s) => s.includes('ADD CONSTRAINT `ck_t1_amount`'));
  const mysqlDependencySql = mysqlDependency.sqls.join('\n');
  check('ddl mysql 类型变更自动拆建依赖约束且不重复',
    mysqlFkDrops.length === 1 && mysqlFkAdds.length === 1
      && mysqlUniqueDrops.length === 1 && mysqlUniqueAdds.length === 1
      && mysqlCheckDrops.length === 1 && mysqlCheckAdds.length === 1,
    mysqlDependency.sqls);
  check('ddl mysql 依赖约束顺序包围类型变更且合并为单条 ALTER',
    mysqlDependency.sqls.length === 1
      && mysqlDependencySql.indexOf('DROP FOREIGN KEY `fk_t1_owner`') < mysqlDependencySql.indexOf('CHANGE COLUMN `id`')
      && mysqlDependencySql.indexOf('DROP INDEX `uq_t1_name`') < mysqlDependencySql.indexOf('CHANGE COLUMN `name`')
      && mysqlDependencySql.indexOf('DROP CHECK `ck_t1_amount`') < mysqlDependencySql.indexOf('CHANGE COLUMN `amount`')
      && mysqlDependencySql.indexOf('ADD CONSTRAINT `fk_t1_owner`') > mysqlDependencySql.lastIndexOf('CHANGE COLUMN')
      && mysqlDependencySql.indexOf('ADD CONSTRAINT `uq_t1_name`') > mysqlDependencySql.lastIndexOf('CHANGE COLUMN')
      && mysqlDependencySql.indexOf('ADD CONSTRAINT `ck_t1_amount`') > mysqlDependencySql.lastIndexOf('CHANGE COLUMN'),
    mysqlDependency.sqls);

  // CHECK 中函数名可能与栏位名同名。MySQL 重命名不会自动改写 CHECK，
  // 因此未手动更新表达式时必须阻止；更新后不能误改函数名。
  const lowerCheckOrig = JSON.parse(JSON.stringify(constrainedOrig));
  lowerCheckOrig.indexes = [];
  lowerCheckOrig.foreignKeys = [];
  lowerCheckOrig.columns.push({
    name: 'lower', origName: 'lower', type: 'varchar', length: '100', scale: '',
    notNull: false, pk: false, autoInc: false, def: '', comment: '',
  });
  lowerCheckOrig.constraints = [{
    kind: 'check', name: 'ck_t1_lower', origName: 'ck_t1_lower', columns: [],
    expression: "lower(`lower`) <> ''", rebuildSafe: true,
  }];
  const lowerCheckRenamed = JSON.parse(JSON.stringify(lowerCheckOrig));
  lowerCheckRenamed.columns.find((c) => c.origName === 'lower').name = 'normalized';
  let lowerRenameBlocked = false;
  try { ddl.buildAlterTable(my, 'db1', null, lowerCheckOrig, lowerCheckRenamed); }
  catch (e) { lowerRenameBlocked = /检查约束 ck_t1_lower.*手动更新 CHECK 表达式/.test(e.message); }
  check('ddl mysql CHECK 函数名与栏位名冲突时拒绝静默重命名', lowerRenameBlocked);
  lowerCheckRenamed.constraints[0].expression = "lower(`normalized`) <> ''";
  const lowerCheckAlter = ddl.buildAlterTable(my, 'db1', null, lowerCheckOrig, lowerCheckRenamed);
  check('ddl mysql 手改 CHECK 后保留 lower 函数名', lowerCheckAlter.sqls.some((s) => (
    s.includes("ADD CONSTRAINT `ck_t1_lower` CHECK (lower(`normalized`) <> '')")
  )) && !lowerCheckAlter.sqls.some((s) => /CHECK \(normalized\s*\(/i.test(s)), lowerCheckAlter.sqls);

  const unsafeConstraintOriginal = (kind) => {
    const source = JSON.parse(JSON.stringify(constrainedOrig));
    source.indexes = [];
    source.foreignKeys = kind === 'fk'
      ? [{ ...source.foreignKeys[0], rebuildSafe: false }]
      : [];
    source.constraints = kind === 'unique'
      ? [{ ...source.constraints.find((item) => item.kind === 'unique'), rebuildSafe: false }]
      : (kind === 'check'
        ? [{ ...source.constraints.find((item) => item.kind === 'check'), rebuildSafe: false }]
        : []);
    return source;
  };
  const unsafeEditedErrors = ['fk', 'unique', 'check'].map((kind) => {
    const source = unsafeConstraintOriginal(kind);
    const changed = JSON.parse(JSON.stringify(source));
    if (kind === 'fk') changed.foreignKeys[0].onDelete = 'CASCADE';
    else if (kind === 'unique') changed.constraints[0].columns = ['amount'];
    else changed.constraints[0].expression = 'amount >= 1';
    try { ddl.buildAlterTable(my, 'db1', null, source, changed); return ''; }
    catch (e) { return e.message; }
  });
  check('ddl rebuildSafe=false 阻止编辑 FK/UNIQUE/CHECK', unsafeEditedErrors.every((message) => /无法无损保留/.test(message)),
    unsafeEditedErrors);
  const unsafeDependencyErrors = ['fk', 'unique', 'check'].map((kind) => {
    const source = unsafeConstraintOriginal(kind);
    const changed = JSON.parse(JSON.stringify(source));
    if (kind === 'fk') changed.columns.find((c) => c.name === 'id').type = 'bigint';
    else if (kind === 'unique') changed.columns.find((c) => c.name === 'name').length = '160';
    else changed.columns.find((c) => c.name === 'amount').length = '14';
    try { ddl.buildAlterTable(my, 'db1', null, source, changed); return ''; }
    catch (e) { return e.message; }
  });
  check('ddl rebuildSafe=false 阻止因类型变化重建 FK/UNIQUE/CHECK', unsafeDependencyErrors.every((message) => /无法无损保留/.test(message)),
    unsafeDependencyErrors);

  const renameOnlyOrig = JSON.parse(JSON.stringify(constrainedOrig));
  renameOnlyOrig.indexes = [];
  renameOnlyOrig.constraints = renameOnlyOrig.constraints.filter((item) => item.kind === 'unique');
  const renameOnlyStale = JSON.parse(JSON.stringify(renameOnlyOrig));
  renameOnlyStale.columns.find((c) => c.origName === 'id').name = 'owner_id';
  renameOnlyStale.columns.find((c) => c.origName === 'name').name = 'full_name';
  const renameOnlySynced = JSON.parse(JSON.stringify(renameOnlyStale));
  renameOnlySynced.foreignKeys[0].columns = ['owner_id'];
  renameOnlySynced.constraints[0].columns = ['full_name'];
  const renameOnlyResults = [renameOnlyStale, renameOnlySynced]
    .map((next) => ddl.buildAlterTable(my, 'db1', null, renameOnlyOrig, next));
  const rebuildSql = /DROP FOREIGN KEY|DROP INDEX `uq_t1_name`|ADD CONSTRAINT `(?:fk_t1_owner|uq_t1_name)`/;
  check('ddl 仅重命名栏位不重建未编辑 FK/UNIQUE', renameOnlyResults.every((result) => (
    result.sqls.some((s) => s.includes('CHANGE COLUMN `id` `owner_id`'))
      && result.sqls.some((s) => s.includes('CHANGE COLUMN `name` `full_name`'))
      && !result.sqls.some((s) => rebuildSql.test(s))
  )), renameOnlyResults.map((result) => result.sqls));

  const pgDependency = ddl.buildAlterTable(pgA, 'db1', 'public', constrainedOrig, dependencyMod);
  const pgConstraintSql = (verb, name) => pgDependency.sqls.filter((s) => s.includes(`${verb} CONSTRAINT "${name}"`));
  const pgDrops = ['fk_t1_owner', 'uq_t1_name', 'ck_t1_amount'].flatMap((name) => pgConstraintSql('DROP', name));
  const pgAdds = ['fk_t1_owner', 'uq_t1_name', 'ck_t1_amount'].flatMap((name) => pgConstraintSql('ADD', name));
  const pgFirstType = pgDependency.sqls.findIndex((s) => s.includes(' ALTER COLUMN ') && s.includes(' TYPE '));
  const pgLastType = pgDependency.sqls.reduce((last, s, i) => s.includes(' ALTER COLUMN ') && s.includes(' TYPE ') ? i : last, -1);
  check('ddl postgres 类型变更自动拆建依赖约束且不重复', pgDrops.length === 3 && pgAdds.length === 3
    && new Set(pgDrops).size === 3 && new Set(pgAdds).size === 3, pgDependency.sqls);
  check('ddl postgres 依赖约束顺序包围类型变更', pgDrops.every((s) => pgDependency.sqls.indexOf(s) < pgFirstType)
    && pgAdds.every((s) => pgDependency.sqls.indexOf(s) > pgLastType), pgDependency.sqls);

  const constrainedPg = ddl.buildCreateTable(pgA, 'db1', 'public', {
    ...constrainedCreate,
    foreignKeys: [{ ...constrainedCreate.foreignKeys[0], onUpdate: 'SET DEFAULT', onDelete: 'RESTRICT' }],
  });
  check('ddl postgres 外键动作', constrainedPg.sqls[0].includes('ON DELETE RESTRICT ON UPDATE SET DEFAULT'), constrainedPg.sqls[0]);
  const constrainedOracle = ddl.buildCreateTable(obo, 'SCOTT', null, constrainedCreate);
  check('ddl oracle 明确降级 ON UPDATE', constrainedOracle.warnings.some((w) => /不支持 ON UPDATE CASCADE/.test(w))
    && !constrainedOracle.sqls[0].includes('ON UPDATE'), constrainedOracle);
  const sqliteConstraintAlter = ddl.buildAlterTable(new SQLiteAdapter({}), 'main', null, constrainedOrig, constrainedMod);
  check('ddl sqlite 既有外键约束明确降级', sqliteConstraintAlter.sqls.length === 0
    && sqliteConstraintAlter.warnings.some((w) => /需要重建表/.test(w)), sqliteConstraintAlter);
  const clickhouseConstraints = ddl.buildCreateTable(ch, 'default', null, constrainedCreate);
  check('ddl clickhouse 不伪装支持外键约束', !/FOREIGN KEY|CONSTRAINT/.test(clickhouseConstraints.sqls[0])
    && clickhouseConstraints.warnings.length >= 3, clickhouseConstraints);

  const constraintModel = ddl.infoToModel({
    columns: [{ name: 'id', type: 'int', nullable: false, key: '', extra: '', def: null }], pk: [],
    indexes: [{ name: 'uq_t_id_idx', columns: ['id'], unique: true, primary: false }],
    foreignKeys: [], constraints: [{ kind: 'unique', name: 'uq_t_id', indexName: 'uq_t_id_idx', columns: ['id'] }],
  }, 't', 'postgres');
  check('ddl 约束背后的唯一索引不重复展示', constraintModel.constraints.length === 1 && constraintModel.indexes.length === 0, constraintModel);
  const unsafeConstraintModel = ddl.infoToModel({
    columns: [{
      name: 'id', type: 'int', nullable: false, key: '', extra: '', def: null,
      editSafe: false, editUnsafeReason: 'generated', charset: 'utf8mb4', collation: 'utf8mb4_bin',
    }], pk: [], indexes: [],
    foreignKeys: [{
      name: 'fk_t_parent', columns: ['id'], refSchema: '', refTable: 'parent', refColumns: ['id'],
      onUpdate: 'NO ACTION', onDelete: 'NO ACTION', rebuildSafe: false,
    }],
    constraints: [
      { kind: 'unique', name: 'uq_t_id', columns: ['id'], rebuildSafe: false },
      { kind: 'check', name: 'ck_t_id', expression: 'id > 0', rebuildSafe: false },
    ],
  }, 't', 'mysql');
  check('ddl infoToModel 传播 rebuildSafe=false', unsafeConstraintModel.foreignKeys[0].rebuildSafe === false
    && unsafeConstraintModel.constraints.every((item) => item.rebuildSafe === false)
    && unsafeConstraintModel.columns[0].editSafe === false
    && unsafeConstraintModel.columns[0].charset === 'utf8mb4'
    && unsafeConstraintModel.columns[0].collation === 'utf8mb4_bin', unsafeConstraintModel);
  const safeIndexModel = ddl.infoToModel({
    columns: [{ name: 'id', type: 'int', nullable: false, key: '', extra: '', def: null }], pk: [],
    indexes: [
      { name: 'idx_plain', columns: ['id'], unique: false, primary: false, editable: true },
      { name: 'idx_expression', columns: ['id'], unique: false, primary: false, editable: false },
    ],
    foreignKeys: [], constraints: [],
  }, 't', 'postgres');
  check('ddl 不可无损编辑的高级索引不进入设计模型', safeIndexModel.indexes.length === 1
    && safeIndexModel.indexes[0].name === 'idx_plain', safeIndexModel);

  // ---- CSV 解析 ----
  const { parseCsv } = require('./importer');
  const csv1 = parseCsv('a,b,c\r\n1,"x,y",3\n4,"含""引号""与\n换行",6\n', ',');
  check('csv 基本', csv1.length === 3 && csv1[1][1] === 'x,y', csv1);
  check('csv 引号换行', csv1[2][1] === '含"引号"与\n换行', csv1[2]);
  const csvDbeaverCompat = parseCsv('a,b,c\n1,说明含有"未转义引号,3\n2,正常,4\n', ',');
  check('csv 兼容字段中间未转义引号', csvDbeaverCompat.length === 3 && csvDbeaverCompat[1][1] === '说明含有"未转义引号' && csvDbeaverCompat[2][0] === '2', csvDbeaverCompat);
  check('csv tab', parseCsv('a\tb\n1\t2', '\\t')[1][1] === '2');

  // ---- 设计器建表 → 导入 → 导出 端到端（SQLite） ----
  const file2 = path.join(os.tmpdir(), `dbconnect-design-${Date.now()}.db`);
  const ad2 = new SQLiteAdapter({ id: 'd', type: 'sqlite', file: file2 });
  await ad2.connect();
  await ad2.exec('main', 'CREATE TABLE owner (id INTEGER PRIMARY KEY)');
  const sqliteConstraintModel = {
    table: 'child_constraints', comment: '', options: '', indexes: [],
    columns: [
      { name: 'id', origName: null, type: 'INTEGER', length: '', scale: '', notNull: true, pk: true, autoInc: false, def: '', comment: '' },
      { name: 'owner_id', origName: null, type: 'INTEGER', length: '', scale: '', notNull: false, pk: false, autoInc: false, def: '', comment: '' },
      { name: 'code', origName: null, type: 'TEXT', length: '', scale: '', notNull: false, pk: false, autoInc: false, def: '', comment: '' },
    ],
    foreignKeys: [{
      name: 'fk_child_owner', origName: null, columns: ['owner_id'], refSchema: '', refTable: 'owner', refColumns: ['id'],
      onUpdate: 'CASCADE', onDelete: 'SET NULL',
    }],
    constraints: [
      { kind: 'unique', name: 'uq_child_code', origName: null, columns: ['code'], expression: '' },
      { kind: 'check', name: 'ck_child_code', origName: null, columns: [], expression: "length(code) >= 2" },
    ],
  };
  const sqliteConstraintBuilt = ddl.buildCreateTable(ad2, 'main', null, sqliteConstraintModel);
  await ad2.execSequential('main', sqliteConstraintBuilt.sqls);
  const sqliteDesignedFks = await ad2.listForeignKeys('main', null, 'child_constraints');
  const sqliteDesignedConstraints = await ad2.listConstraints('main', null, 'child_constraints');
  check('设计器 SQLite 外键动作回读', sqliteDesignedFks.length === 1
    && sqliteDesignedFks[0].columns[0] === 'owner_id' && sqliteDesignedFks[0].refTable === 'owner'
    && sqliteDesignedFks[0].onUpdate === 'CASCADE' && sqliteDesignedFks[0].onDelete === 'SET NULL', sqliteDesignedFks);
  check('设计器 SQLite UNIQUE/CHECK 回读', sqliteDesignedConstraints.some((item) => item.kind === 'unique' && item.columns[0] === 'code')
    && sqliteDesignedConstraints.some((item) => item.kind === 'check' && item.name === 'ck_child_code'
      && item.expression === 'length(code) >= 2'), sqliteDesignedConstraints);
  await ad2.exec('main', "CREATE TABLE check_literal (note TEXT DEFAULT 'CHECK(fake)', amount INTEGER CONSTRAINT ck_amount CHECK(amount >= 0))");
  const literalChecks = await ad2.listConstraints('main', null, 'check_literal');
  check('SQLite CHECK 回读忽略字符串中的 CHECK 文本', literalChecks.filter((item) => item.kind === 'check').length === 1
    && literalChecks.some((item) => item.name === 'ck_amount'), literalChecks);
  const sModel = {
    table: 'imp_test', comment: '', options: '',
    columns: [
      { name: 'id', origName: null, type: 'INTEGER', length: '', scale: '', notNull: true, pk: true, autoInc: true, def: '', comment: '' },
      { name: 'name', origName: null, type: 'TEXT', length: '', scale: '', notNull: false, pk: false, autoInc: false, def: '', comment: '' },
      { name: 'score', origName: null, type: 'REAL', length: '', scale: '', notNull: false, pk: false, autoInc: false, def: '', comment: '' },
    ],
    indexes: [{ name: 'ix_imp_name', origName: null, columns: ['name'], unique: false }],
  };
  const built = ddl.buildCreateTable(ad2, 'main', null, sModel);
  await ad2.execSequential('main', built.sqls);
  const objsD = await ad2.listObjects('main');
  check('设计器建表生效', objsD.tables.some((t) => t.name === 'imp_test'));

  const { runImport } = require('./importer');
  const impRows = [['1', '张三', '88.5'], ['2', "李'四", ''], ['3', '王五', '72']];
  const impRes = await runImport(ad2, {
    db: 'main', table: 'imp_test',
    mapping: [{ target: 'id', sourceIndex: 0 }, { target: 'name', sourceIndex: 1 }, { target: 'score', sourceIndex: 2 }],
    emptyAsNull: true, errorMode: 'abort', batchSize: 2,
  }, impRows, null);
  check('导入行数', impRes.ok === 3 && impRes.failed === 0, impRes);
  const impQ = await ad2.runScript('main', 'SELECT name, score FROM imp_test ORDER BY id');
  check('导入数据正确', impQ[0].rows[1][0] === "李'四" && impQ[0].rows[1][1] === null, impQ[0].rows);

  // ---- 多格式导出 ----
  const exporter = require('./exporter');
  const expBase = path.join(os.tmpdir(), `dbconnect-exp-${Date.now()}`);
  const eCsv = await exporter.exportTable(ad2, { db: 'main', table: 'imp_test', file: expBase + '.csv', format: 'csv' });
  check('导出 csv 行数', eCsv.rows === 3);
  const csvTxt = fs.readFileSync(expBase + '.csv', 'utf8');
  check('导出 csv 内容', csvTxt.includes('id,name,score') && csvTxt.includes("李'四"), csvTxt.slice(0, 80));
  await exporter.exportTable(ad2, { db: 'main', table: 'imp_test', file: expBase + '.json', format: 'json' });
  const jsonArr = JSON.parse(fs.readFileSync(expBase + '.json', 'utf8'));
  check('导出 json', jsonArr.length === 3 && jsonArr[0].name === '张三' && jsonArr[1].score === null, jsonArr[0]);
  await exporter.exportTable(ad2, { db: 'main', table: 'imp_test', file: expBase + '.sql', format: 'sql' });
  const sqlTxt = fs.readFileSync(expBase + '.sql', 'utf8');
  check('导出 sql', sqlTxt.includes('INSERT INTO "imp_test" ("id", "name", "score") VALUES') && sqlTxt.includes("'李''四'"), sqlTxt.slice(0, 200));
  await exporter.exportTable(ad2, { db: 'main', table: 'imp_test', file: expBase + '.xlsx', format: 'xlsx' });
  const ExcelJS = require('exceljs');
  const wbCheck = new ExcelJS.Workbook();
  await wbCheck.xlsx.readFile(expBase + '.xlsx');
  const wsCheck = wbCheck.worksheets[0];
  check('导出 xlsx', wsCheck.rowCount === 4 && wsCheck.getCell('B2').value === '张三',
    { rows: wsCheck.rowCount, b2: wsCheck.getCell('B2').value });
  await exporter.exportRows(ad2, {
    file: expBase + '.md', format: 'md',
    columns: [{ name: 'a' }, { name: 'b' }],
    rows: [['x|y', null]],
  });
  const mdTxt = fs.readFileSync(expBase + '.md', 'utf8');
  check('导出 md', mdTxt.includes('| a | b |') && mdTxt.includes('x\\|y'), mdTxt);

  // CSV 防公式注入只处理原始文本，不应改变负数或负 bigint 的类型语义。
  const formulaCsv = expBase + '-formula.csv';
  const formulaMeta = await exporter.exportRows(ad2, {
    file: formulaCsv, format: 'csv',
    columns: [
      { name: 'text_formula' }, { name: 'number' }, { name: 'bigint' },
      { name: 'decimal_string', type: 'decimal(38,10)' }, { name: 'text_number', type: 'text' },
      { name: 'minus_formula', type: 'text' },
    ],
    rows: [['=1+1', -12.5, -9007199254740993n, '-12345678901234567890.1234567890', '-12.5', '-1+2']],
  });
  const formulaText = fs.readFileSync(formulaCsv, 'utf8');
  check('CSV 公式文本加前缀且负数/精确数值字符串保持原值', formulaMeta.formulaEscaped === 2
    && formulaText.includes("'=1+1,-12.5,-9007199254740993,-12345678901234567890.1234567890,-12.5,'-1+2"),
  { formulaMeta, formulaText });
  try { fs.unlinkSync(formulaCsv); } catch (e) { /* ignore */ }
  const mysqlModeSql = expBase + '-mysql-mode.sql';
  await exporter.exportRows(my, {
    file: mysqlModeSql, format: 'sql', sqlTableName: '`t`',
    columns: [{ name: 'v', type: 'varchar(50)' }], rows: [["a'b\\c"]],
  });
  const mysqlModeText = fs.readFileSync(mysqlModeSql, 'utf8');
  check('MySQL SQL 导出字符串不依赖 NO_BACKSLASH_ESCAPES',
    mysqlModeText.includes("_utf8mb4 X'6127625c63'"), mysqlModeText);
  try { fs.unlinkSync(mysqlModeSql); } catch (e) { /* ignore */ }
  const nonFiniteJson = expBase + '-nonfinite.json';
  await exporter.exportRows(pgA, {
    file: nonFiniteJson, format: 'json', columns: [{ name: 'nan', type: 'double precision' }, { name: 'inf', type: 'double precision' }],
    rows: [[NaN, Infinity]],
  });
  const nonFiniteValues = JSON.parse(fs.readFileSync(nonFiniteJson, 'utf8'))[0];
  check('JSON 导出非有限浮点不静默变成 null', nonFiniteValues.nan === 'NaN' && nonFiniteValues.inf === 'Infinity', nonFiniteValues);
  try { fs.unlinkSync(nonFiniteJson); } catch (e) { /* ignore */ }
  let nonFiniteSqlDenied = false;
  const nonFiniteSql = expBase + '-nonfinite.sql';
  try {
    await exporter.exportRows(pgA, {
      file: nonFiniteSql, format: 'sql', columns: [{ name: 'v', type: 'double precision' }], rows: [[NaN]],
    });
  } catch (e) { nonFiniteSqlDenied = /非有限浮点值/.test(e.message); }
  check('SQL 导出明确拒绝非有限浮点', nonFiniteSqlDenied && !fs.existsSync(nonFiniteSql));

  // PostgreSQL 驱动把数组和 interval 返回为对象；静默 JSON.stringify 后
  // 生成的 INSERT 不可可靠回放，因此 SQL 格式应明确拒绝并推荐无损格式。
  for (const sample of [
    { type: 'integer[]', value: [1, 2] },
    { type: 'interval', value: { days: 1, hours: 2 } },
  ]) {
    const target = `${expBase}-pg-${sample.type.replace(/\W/g, '')}.sql`;
    let pgExportErr = null;
    try {
      await exporter.exportRows(pgA, {
        file: target, format: 'sql', columns: [{ name: 'v', type: sample.type }], rows: [[sample.value]],
      });
    } catch (e) { pgExportErr = e; }
    check(`PG ${sample.type} SQL 导出明确拒绝`, pgExportErr && /CSV.*JSON/.test(pgExportErr.message)
      && !fs.existsSync(target), pgExportErr && pgExportErr.message);
  }

  // MSSQL 全表导出须在 tedious 解析前转换精确数值和高精度时间；
  // 高精度时间主键仍必须用于 keyset 游标，而不是退回不可靠的分页。
  const msColumns = [
    { name: 'seq', type: 'int' },
    { name: 'id', type: 'datetime2' },
    { name: 'amount', type: 'decimal(38,10)' },
    { name: 'alias_amount', type: 'exact_amount', baseType: 'decimal(38,10)' },
    { name: 'ratio', type: 'numeric(38,20)' },
    { name: 'cash', type: 'money' },
    { name: 'offset_at', type: 'datetimeoffset' },
    { name: 'clock_at', type: 'time' },
    { name: 'label', type: 'nvarchar(50)' },
  ];
  const msSqls = [];
  let msPage = 0;
  const msRows = Array.from({ length: 5000 }, () => [
    5000, '2024-01-02T03:04:05.1234567', '12345678901234567890.1234567890',
    '98765432109876543210.1234567890', '0.12345678901234567890', '12.3400', '2024-01-02T03:04:05.1234567+08:00',
    '03:04:05.1234567', '精确值',
  ]);
  const msMock = {
    dialect: 'mssql',
    quoteIdent: (name) => '[' + String(name).replace(/]/g, ']]') + ']',
    literal: (value) => value === null ? 'NULL'
      : typeof value === 'number' ? String(value)
      : typeof value === 'boolean' ? (value ? '1' : '0')
      : "N'" + String(value).replace(/'/g, "''") + "'",
    blobLiteral: (value) => '0x' + value.toString('hex'),
    qualify: (_db, schema, table) => `${schema ? `[${schema}].` : ''}[${table}]`,
    tableInfo: async () => ({ columns: msColumns, pk: ['seq', 'id'], ddl: 'CREATE TABLE [dbo].[precise] ([seq] int)' }),
    pageSql: (select, order, limit, offset) => `${select}${order} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`,
    exec: async (_db, sql) => {
      msSqls.push(sql);
      msPage++;
      return { columns: msColumns, rows: msPage === 1 ? msRows : [] };
    },
  };
  const msFile = expBase + '-mssql.json';
  const msMeta = await exporter.exportTable(msMock, {
    db: 'db', schema: 'dbo', table: 'precise', file: msFile, format: 'json',
  });
  check('MSSQL 全表导出服务端精确投影',
    /CONVERT\(varchar\(100\), \[amount\]\) AS \[amount\]/.test(msSqls[0])
    && /CONVERT\(varchar\(100\), \[alias_amount\]\) AS \[alias_amount\]/.test(msSqls[0])
    && /CONVERT\(varchar\(100\), \[ratio\]\) AS \[ratio\]/.test(msSqls[0])
    && /CONVERT\(varchar\(100\), \[cash\], 2\) AS \[cash\]/.test(msSqls[0])
    && /CONVERT\(varchar\(50\), \[id\], 126\) AS \[id\]/.test(msSqls[0])
    && /CONVERT\(varchar\(50\), \[offset_at\]\) AS \[offset_at\]/.test(msSqls[0])
    && /CONVERT\(varchar\(30\), \[clock_at\]\) AS \[clock_at\]/.test(msSqls[0]), msSqls[0]);
  check('MSSQL 数值/高精度时间复合主键保持精确 keyset 分页', msMeta.pagination === 'keyset'
    && msMeta.orderedBy.join(',') === 'seq,id' && msSqls.length === 2
    && /\(\[seq\] > 5000\)/.test(msSqls[1])
    && /\[seq\] = 5000 AND \[id\] > N'2024-01-02T03:04:05\.1234567'/.test(msSqls[1]), msSqls[1]);
  try { fs.unlinkSync(msFile); } catch (e) { /* ignore */ }
  msPage = 0;
  msSqls.length = 0;
  const msDumpFile = expBase + '-mssql-dump.sql';
  const transferForPrecision = require('./transfer');
  await transferForPrecision.dumpSql(msMock, {
    db: 'db', schema: 'dbo', tables: [{ name: 'precise' }], file: msDumpFile,
    includeDrop: false, includeData: true, batchSize: 5000,
  }, () => {});
  const msDumpText = fs.readFileSync(msDumpFile, 'utf8');
  check('MSSQL 转储同样使用服务端精确投影',
    /CONVERT\(varchar\(100\), \[amount\]\) AS \[amount\]/.test(msSqls[0])
    && msDumpText.includes("N'12345678901234567890.1234567890'")
    && msDumpText.includes("N'2024-01-02T03:04:05.1234567+08:00'"));
  try { fs.unlinkSync(msDumpFile); } catch (e) { /* ignore */ }

  // 整表导出必须绕过展示层的 200KB 文本 / 256B BLOB 预览截断。
  const longText = '长文本'.repeat(70050);
  const longBlob = Buffer.alloc(1024, 0xab);
  await ad2.exec('main', 'ALTER TABLE imp_test ADD COLUMN big_text TEXT');
  await ad2.exec('main', 'ALTER TABLE imp_test ADD COLUMN payload BLOB');
  await ad2.exec('main', `UPDATE imp_test SET big_text = ${ad2.literal(longText)}, payload = X'${longBlob.toString('hex')}' WHERE id = 1`);
  await ad2.exec('main', "INSERT INTO imp_test (id, name) VALUES (9007199254740993, '大整数')");
  const exactInteger = await ad2.exec('main', "SELECT id FROM imp_test WHERE name = '大整数'");
  check('SQLite 64 位整数原始读取不失真', String(exactInteger.rows[0][0]) === '9007199254740993', exactInteger.rows[0][0]);
  const rawExp = await exporter.exportTable(ad2, { db: 'main', table: 'imp_test', file: expBase + '-raw.json', format: 'json' });
  const rawJson = JSON.parse(fs.readFileSync(expBase + '-raw.json', 'utf8'));
  check('整表导出长文本不截断', rawJson[0].big_text === longText, rawJson[0].big_text && rawJson[0].big_text.length);
  check('整表导出 BLOB 不截断', rawJson[0].payload === '0x' + longBlob.toString('hex'), rawJson[0].payload && rawJson[0].payload.length);
  check('整表导出 64 位整数不失真', rawJson.some((row) => row.id === '9007199254740993'));
  check('整表导出主键稳定排序', rawExp.truncated === false && rawExp.orderedBy.join(',') === 'id', rawExp);
  await exporter.exportTable(ad2, { db: 'main', table: 'imp_test', file: expBase + '-raw.sql', format: 'sql' });
  const rawSql = fs.readFileSync(expBase + '-raw.sql', 'utf8');
  check('SQL 导出使用完整 BLOB 字面量', rawSql.includes("X'" + longBlob.toString('hex') + "'"));
  check('SQL 导出 64 位整数保持数值字面量', rawSql.includes('VALUES (9007199254740993,'));
  for (const ext of ['.csv', '.json', '.sql', '.xlsx', '.md']) {
    try { fs.unlinkSync(expBase + ext); } catch (e) { /* ignore */ }
  }
  for (const ext of ['-raw.json', '-raw.sql']) {
    try { fs.unlinkSync(expBase + ext); } catch (e) { /* ignore */ }
  }

  // ---- Excel 导入解析 ----
  const { parseFile } = require('./importer');
  const xlsxIn = expBase + '-in.xlsx';
  {
    const wb2 = new ExcelJS.Workbook();
    const ws2 = wb2.addWorksheet('数据');
    ws2.addRow(['编号', '名称']);
    ws2.addRow([1, '测试甲']);
    ws2.addRow([2, '测试乙']);
    await wb2.xlsx.writeFile(xlsxIn);
    const px = await parseFile(xlsxIn, { format: 'xlsx', headerRow: true, preview: 0 });
    check('xlsx 解析', px.columns[1] === '名称' && px.totalRows === 2 && px.rows[1][1] === '测试乙', px);
    try { fs.unlinkSync(xlsxIn); } catch (e) { /* ignore */ }
  }

  for (const externalSql of ["ATTACH DATABASE 'other.db' AS other", "VACUUM main INTO 'copy.db'"]) {
    let externalFileDenied = false;
    try { await ad2.exec('main', externalSql); }
    catch (e) { externalFileDenied = /不允许 ATTACH 或 VACUUM INTO/.test(e.message); }
    check(`SQLite 拒绝 SQL 访问外部文件: ${externalSql.split(' ')[0]}`, externalFileDenied);
  }

  await ad2.close();
  try { fs.unlinkSync(file2); } catch (e) { /* ignore */ }

  // ---- SQLite 全链路 ----
  const file = path.join(os.tmpdir(), `dbconnect-selftest-${Date.now()}.db`);
  const ad = new SQLiteAdapter({ id: 't', type: 'sqlite', file });
  await ad.connect();
  check('适配器初始活动查询/事务摘要为空', ad.connectionActivity().requests === 0
    && ad.connectionActivity().transactions === 0, ad.connectionActivity());
  console.log('  · SQLite 模式:', ad.mode, ad.serverVersion);

  await ad.runScript('main', `
    CREATE TABLE fk_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE fk_child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES fk_parent(id));
    CREATE TABLE fk_child_implicit (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES fk_parent);
  `);
  const sqliteOrphan = await ad.runScript('main', 'INSERT INTO fk_child(id, parent_id) VALUES (1, 999)');
  check('SQLite 连接强制启用外键约束', sqliteOrphan.some((item) => /FOREIGN KEY constraint failed/i.test(item.error || '')), sqliteOrphan);
  const sqliteImplicitRefs = await ad.listReferencingForeignKeys('main', null, 'fk_parent');
  check('SQLite 省略父栏位的入站外键补齐目标主键', sqliteImplicitRefs.some((item) => (
    item.table === 'fk_child_implicit' && item.refColumns.length === 1 && item.refColumns[0] === 'id'
  )), sqliteImplicitRefs);
  // ---- 数据字典：结构必须完整，格式必须不被内容撑坏 ----
  const dataDict = require('./dataDict');
  await ad.runScript('main', `
    CREATE TABLE dict_demo (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL DEFAULT 'x',
      note TEXT
    );
    CREATE UNIQUE INDEX idx_dict_name ON dict_demo(name);
    CREATE VIEW dict_view AS SELECT id FROM dict_demo;
  `);
  const dict = await dataDict.collect(ad, { db: 'main', includeViews: false });
  const demo = dict.tables.find((x) => x.name === 'dict_demo');
  check('dict 收集到表与字段', !!demo && demo.columns.length === 3);
  check('dict 主键被标出', !!demo && (demo.pk || []).includes('id'));
  check('dict 默认不含视图', !dict.tables.some((x) => x.name === 'dict_view'));
  const dictWithViews = await dataDict.collect(ad, { db: 'main', includeViews: true });
  check('dict 可选包含视图', dictWithViews.tables.some((x) => x.name === 'dict_view'));
  const md = dataDict.toMarkdown(dict);
  check('dict Markdown 含表名与字段', md.includes('## dict_demo') && md.includes('| name |'));
  check('dict Markdown 含索引', md.includes('idx_dict_name'));
  const html = dataDict.toHtml(dict);
  check('dict HTML 结构完整', html.startsWith('<!doctype html>') && html.includes('<td>name</td>'));
  // 表名/注释里带竖线或尖括号时，不能把表格或 HTML 撑坏
  const nasty = {
    db: 'main', generatedAt: new Date().toISOString(),
    tables: [{
      name: 'a|b', kind: 'table', comment: '<script>x</script>', pk: ['id'],
      columns: [{ name: 'c|d', type: 'TEXT', nullable: true, comment: 'line1\nline2' }],
      indexes: [], foreignKeys: [],
    }],
  };
  const nastyMd = dataDict.toMarkdown(nasty);
  check('dict Markdown 转义竖线与换行',
    nastyMd.includes('c\\|d') && nastyMd.includes('line1<br>line2'));
  check('dict HTML 转义尖括号',
    dataDict.toHtml(nasty).includes('&lt;script&gt;') && !dataDict.toHtml(nasty).includes('<script>x</script>'));
  // 单表读失败不能让整份字典失败
  const brokenAdapter = {
    listObjects: async () => ({ tables: [{ name: 'ok_table' }, { name: 'boom' }], views: [] }),
    tableInfo: async (db, schema, table) => {
      if (table === 'boom') throw new Error('模拟元数据读取失败');
      return { columns: [{ name: 'id', type: 'INT' }], indexes: [], pk: ['id'] };
    },
    listForeignKeys: async () => [],
  };
  const partial = await dataDict.collect(brokenAdapter, { db: 'main' });
  check('dict 单表失败不影响整份字典',
    partial.tables.length === 2
    && partial.tables.find((x) => x.name === 'ok_table').columns.length === 1
    && /模拟元数据读取失败/.test(partial.tables.find((x) => x.name === 'boom').error));

  // ---- 备份 / 还原：端到端，备份必须真的能还原回来 ----
  const backup = require('./backup');
  // store / safety 在本文件后面才声明，这里用局部别名避免 TDZ
  const bkStore = require('./store');
  const bkSafety = require('./safety');
  await ad.runScript('main', `
    CREATE TABLE bk_demo (id INTEGER PRIMARY KEY, v TEXT);
    INSERT INTO bk_demo(v) VALUES ('a'), ('b'), ('c');
  `);
  const bkConn = bkStore.save({ name: '备份自检', type: 'sqlite', file });
  const made = await backup.create(ad, {
    connId: bkConn.id, connName: '备份自检', db: 'main', name: '自检备份', keep: 3,
  });
  check('backup 生成元数据与压缩文件', made.id && made.bytes > 0 && made.tables >= 1
    && fs.existsSync(path.join(backup.backupRoot(), made.dataFile)));
  check('backup 压缩后体积小于原始 SQL', made.bytes < made.rawBytes);
  check('backup 校验统计到语句数', made.statements > 0);
  const listed = await backup.list({ connId: bkConn.id });
  check('backup 能按连接列出且新的在前', listed.length >= 1 && listed[0].id === made.id && !listed[0].missing);

  // 还原前先把数据毁掉，能恢复才算数
  await ad.runScript('main', "DELETE FROM bk_demo; INSERT INTO bk_demo(v) VALUES ('毁掉了');");
  const restored = await backup.restore(ad, { id: made.id, db: 'main' });
  const afterRestore = await ad.runScript('main', 'SELECT v FROM bk_demo ORDER BY id');
  const restoredValues = (afterRestore[0].rows || []).map((r) => (Array.isArray(r) ? r[0] : r.v));
  check('backup 还原后数据与备份时一致',
    restored.executed > 0 && restoredValues.join(',') === 'a,b,c', restoredValues);

  // 中间的未压缩 .sql 不能留在备份目录里
  check('backup 不残留未压缩的中间文件',
    !fs.readdirSync(backup.backupRoot()).some((n) => n.endsWith('.sql')));

  // 校验必须能识别损坏的备份
  const corrupt = path.join(backup.backupRoot(), 'corrupt-test.sql.gz');
  fs.writeFileSync(corrupt, Buffer.from('这不是 gzip 数据'));
  let corruptDetected = false;
  try { await backup.verify(corrupt); } catch (e) { corruptDetected = /无法解压|损坏/.test(e.message); }
  check('backup 校验能识别损坏文件', corruptDetected);
  fs.rmSync(corrupt, { force: true });

  // 保留份数：连做 4 份、keep=2，应当只剩最近 2 份
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 1100)); // 备份 id 含到秒的时间戳，避免同秒重名
    await backup.create(ad, { connId: bkConn.id, connName: '备份自检', db: 'main', keep: 2 });
  }
  const afterPrune = (await backup.list({ connId: bkConn.id })).filter((x) => x.db === 'main');
  check('backup 按保留份数自动清理旧备份', afterPrune.length === 2, afterPrune.length);
  // 只统计本次测试连接/库对应的元数据，避免用户目录中其它备份影响断言。
  const retainedDataFiles = afterPrune
    .filter((item) => item.connId === bkConn.id && item.db === 'main' && !item.missing)
    .map((item) => item.dataFile);
  check('backup 清理后不留孤儿数据文件',
    retainedDataFiles.length === 2
      && retainedDataFiles.every((name) => fs.existsSync(path.join(backup.backupRoot(), name))));

  // 数据文件被手工删除时要如实标出，而不是假装备份还在
  const victim = afterPrune[0];
  fs.rmSync(path.join(backup.backupRoot(), victim.dataFile), { force: true });
  const withMissing = await backup.list({ connId: bkConn.id });
  check('backup 数据文件缺失会被标出', withMissing.find((x) => x.id === victim.id).missing === true);

  await backup.remove(victim.id);
  check('backup 删除会同时清掉元数据',
    !(await backup.list({ connId: bkConn.id })).some((x) => x.id === victim.id));

  // 只读连接必须拦住还原（还原会 DROP 现有表）
  const roBackupConn = bkStore.save({ name: '只读还原自检', type: 'sqlite', file, readOnly: true });
  let restoreBlocked = false;
  try { bkSafety.assertNotReadOnly('backup.restore', { connId: roBackupConn.id, id: made.id }); }
  catch (e) { restoreBlocked = /已设为只读/.test(e.message); }
  check('backup 只读连接拒绝还原', restoreBlocked);
  const prodBackupConn = bkStore.save({ name: '生产还原自检', type: 'sqlite', file, env: 'prod' });
  // 失败信息必须说清楚是哪一步、哪张表——否则只有一句原始驱动报错，无从排查
  const failingAdapter = {
    listObjects: async () => ({ tables: [{ name: 'ok_t' }, { name: 'bad_t' }], views: [] }),
    tableInfo: async (d, s, table) => {
      if (table === 'bad_t') throw new Error('Authentication failed');
      return { columns: [{ name: 'id', type: 'INT' }], indexes: [], pk: ['id'], ddl: 'CREATE TABLE ok_t (id INT)' };
    },
    listForeignKeys: async () => [],
    qualify: (d, s, t) => `"${t}"`,
    quoteIdent: (n) => `"${n}"`,
    pageSql: (sql) => sql,
    exec: async () => ({ columns: [{ name: 'id', type: 'INT' }], rows: [] }),
    dialect: 'clickhouse',
  };
  let backupFailDetail = '';
  try {
    await backup.create(failingAdapter, { connId: bkConn.id, connName: 'x', db: 'db_dict' });
  } catch (e) { backupFailDetail = e.message; }
  check('backup 失败信息包含阶段、表名与库名',
    /读取表结构/.test(backupFailDetail) && /bad_t/.test(backupFailDetail)
    && /db_dict/.test(backupFailDetail) && /Authentication failed/.test(backupFailDetail),
    backupFailDetail);
  let emptyDbMessage = '';
  try {
    await backup.create({ listObjects: async () => ({ tables: [], views: [] }) },
      { connId: bkConn.id, connName: 'x', db: 'db_empty' });
  } catch (e) { emptyDbMessage = e.message; }
  check('backup 空库给出带库名的提示', /db_empty/.test(emptyDbMessage), emptyDbMessage);

  check('backup 生产连接还原必须审批',
    bkSafety.describe('backup.restore', { connId: prodBackupConn.id, id: made.id, db: 'main' }).required === true);
  bkStore.remove(bkConn.id);
  bkStore.remove(roBackupConn.id);
  bkStore.remove(prodBackupConn.id);
  // ---- 定时任务：排期算错了会导致任务不跑或狂跑，必须钉死 ----
  const scheduler = require('./scheduler');
  const schedConn = bkStore.save({ name: '定时自检', type: 'sqlite', file });
  const mkJob = (extra) => scheduler.save({
    name: '定时自检任务', connId: schedConn.id, db: 'main', kind: 'backup', ...extra,
  });
  const daily = mkJob({ scheduleType: 'daily', at: '02:30' });
  check('schedule 保存并回显时刻', daily.at === '02:30' && daily.scheduleType === 'daily');
  const nextDaily = new Date(daily.nextRunAt);
  check('schedule 每日任务下次运行落在设定时刻',
    nextDaily.getHours() === 2 && nextDaily.getMinutes() === 30 && daily.nextRunAt > Date.now());
  const weekly = mkJob({ scheduleType: 'weekly', at: '03:00', weekday: 5 });
  check('schedule 每周任务下次运行落在设定星期',
    new Date(weekly.nextRunAt).getDay() === 5 && new Date(weekly.nextRunAt).getHours() === 3);
  const interval = mkJob({ scheduleType: 'interval', intervalMinutes: 30 });
  check('schedule 间隔任务按分钟排期',
    interval.nextRunAt - Date.now() <= 30 * 60 * 1000 + 1000);
  check('schedule 间隔下限被夹住', mkJob({ scheduleType: 'interval', intervalMinutes: 1 }).intervalMinutes === 5);
  check('schedule 非法时刻回落到 02:00', mkJob({ scheduleType: 'daily', at: '99:99' }).at === '02:00');
  check('schedule 非法类型回落到备份', mkJob({ kind: 'rm -rf' }).kind === 'backup');
  check('schedule 停用后不再排期', mkJob({ enabled: false }).nextRunAt === null);

  let missingConn = false;
  try { scheduler.save({ name: 'x', db: 'main' }); } catch (e) { missingConn = /必须指定连接/.test(e.message); }
  check('schedule 缺少连接会被拒绝', missingConn);
  let missingDb = false;
  try { scheduler.save({ name: 'x', connId: schedConn.id }); } catch (e) { missingDb = /必须指定数据库/.test(e.message); }
  check('schedule 缺少数据库会被拒绝', missingDb);

  // 端到端：手动触发一次备份作业，必须真的产出备份
  const beforeRun = (await backup.list({ connId: schedConn.id })).length;
  const ran = await scheduler.runNow(daily.id);
  check('schedule 手动执行备份作业成功', ran.lastStatus === 'ok', ran.lastMessage);
  check('schedule 执行后确实产出了备份',
    (await backup.list({ connId: schedConn.id })).length === beforeRun + 1);
  check('schedule 执行后重新排到下一次', ran.nextRunAt > Date.now());

  // 未保存密码的连接不能自动连，必须如实报错而不是静默跳过
  const noPwConn = bkStore.save({
    name: '免密自检', type: 'mysql', host: '127.0.0.1', port: 1, user: 'u',
    password: 'x', savePassword: false,
  });
  const noPwJob = scheduler.save({ name: '免密任务', connId: noPwConn.id, db: 'main', kind: 'backup' });
  bkStore.clearSessionPasswords();
  const noPwResult = await scheduler.runNow(noPwJob.id);
  check('schedule 未保存密码的连接给出明确错误',
    noPwResult.lastStatus === 'failed' && /未保存密码/.test(noPwResult.lastMessage), noPwResult.lastMessage);

  for (const job of scheduler.list()) scheduler.remove(job.id);
  check('schedule 删除后列表为空', scheduler.list().length === 0);
  bkStore.remove(schedConn.id);
  bkStore.remove(noPwConn.id);

  await ad.runScript('main', 'DROP TABLE bk_demo;');

  await ad.runScript('main', 'DROP VIEW dict_view; DROP TABLE dict_demo;');
  await ad.runScript('main', 'DROP TABLE fk_child_implicit; DROP TABLE fk_child; DROP TABLE fk_parent;');
  await ad.runScript('main', `
    CREATE TABLE idx_advanced (name TEXT, amount INTEGER);
    CREATE INDEX idx_simple ON idx_advanced(name);
    CREATE INDEX idx_partial ON idx_advanced(amount) WHERE amount > 0;
    CREATE INDEX idx_expression ON idx_advanced(lower(name));
    CREATE INDEX idx_desc ON idx_advanced(amount DESC);
  `);
  const sqliteAdvancedInfo = await ad.tableInfo('main', null, 'idx_advanced');
  const sqliteIndexSafety = new Map(sqliteAdvancedInfo.indexes.map((item) => [item.name, item.editable]));
  check('SQLite 高级索引只读且基础索引可编辑', sqliteIndexSafety.get('idx_simple') === true
    && sqliteIndexSafety.get('idx_partial') === false
    && sqliteIndexSafety.get('idx_expression') === false
    && sqliteIndexSafety.get('idx_desc') === false, sqliteAdvancedInfo.indexes);
  await ad.runScript('main', 'DROP TABLE idx_advanced;');
  const sqliteReconnect = new SQLiteAdapter({ type: 'sqlite', file: ':memory:' });
  await sqliteReconnect.connect();
  check('SQLite 每次新连接都会重新启用外键约束', Number(sqliteReconnect._execRaw('PRAGMA foreign_keys').rows[0][0]) === 1);
  await sqliteReconnect.close();

  const r1 = await ad.runScript('main', `
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, age INT, note TEXT);
    INSERT INTO users (name, age, note) VALUES ('张三', 30, NULL);
    INSERT INTO users (name, age, note) VALUES ('李四', 25, 'it''s ok');
    SELECT * FROM users ORDER BY id;
  `);
  check('runScript 语句数', r1.length === 4, r1.map((x) => x.error || 'ok'));
  check('runScript 无错误', r1.every((x) => !x.error), r1.find((x) => x.error));
  const sel = r1[3];
  const capped = await ad.runScript('main', 'SELECT * FROM users ORDER BY id', { maxRows: 1 });
  check('runScript 数据库侧限额', capped[0].rows.length === 1 && capped[0].truncated === true
    && capped[0].rowCount === 1 && capped[0].rowCountExact === false, capped[0]);
  check('单表 SELECT * 结果携带可编辑目标',
    capped[0].editTarget && capped[0].editTarget.table === 'users'
      && capped[0].editTarget.pk[0] === 'id', capped[0].editTarget);
  const directColumnsResult = await ad.runScript('main', 'SELECT id, name FROM users ORDER BY id');
  check('包含主键的直接字段列表可编辑',
    directColumnsResult[0].editTarget && directColumnsResult[0].editTarget.pk[0] === 'id');
  const missingPkResult = await ad.runScript('main', 'SELECT name FROM users ORDER BY id');
  check('缺少主键的查询结果保守只读',
    !missingPkResult[0].editTarget && /完整主键/.test(missingPkResult[0].editReadonlyReason || ''));
  const explicitLimit = await ad.runScript('main', 'SELECT * FROM users ORDER BY id LIMIT 2', { maxRows: 1 });
  check('runScript 已有 LIMIT 结果精确', explicitLimit[0].rows.length === 1 && explicitLimit[0].truncated === true
    && explicitLimit[0].rowCount === 2 && explicitLimit[0].rowCountExact === true, explicitLimit[0]);
  check('查询返回行', sel && sel.rowCount === 2);
  check('查询返回中文', sel && sel.rows[0][1] === '张三');
  check('NULL 透传', sel && sel.rows[0][3] === null);

  const autoEdit = await ad.applyQueryEdits('query-tx:auto-edit', 'main', {
    schema: null,
    table: 'users',
    edits: [{ kind: 'update', where: { id: 1 }, set: { note: '查询结果编辑' } }],
  });
  const autoEditValue = await ad.runScript('main', 'SELECT note FROM users WHERE id = 1');
  check('查询结果 Ctrl+S 自动提交修改', autoEdit.count === 1 && autoEdit.pendingTransaction === false
    && autoEditValue[0].rows[0][0] === '查询结果编辑');
  const resultEditTxId = 'query-tx:result-edit';
  await ad.beginTransaction(resultEditTxId, 'main');
  const pendingEdit = await ad.applyQueryEdits(resultEditTxId, 'main', {
    schema: null,
    table: 'users',
    edits: [{ kind: 'update', where: { id: 1 }, set: { note: '事务内结果编辑' } }],
  });
  const pendingValue = await ad.runTransactionScript(resultEditTxId, 'main', 'SELECT note FROM users WHERE id = 1');
  await ad.rollbackTransaction(resultEditTxId);
  const rolledBackEditValue = await ad.runScript('main', 'SELECT note FROM users WHERE id = 1');
  check('查询结果修改沿用当前显式事务', pendingEdit.pendingTransaction === true
    && pendingValue[0].rows[0][0] === '事务内结果编辑'
    && rolledBackEditValue[0].rows[0][0] === '查询结果编辑');

  // 查询标签显式事务：同一固定会话中执行，提交/回滚后释放。
  const txId = 'selftest-explicit-tx';
  await ad.beginTransaction(txId, 'main');
  check('显式事务状态 active', ad.transactionStatus(txId).state === 'active', ad.transactionStatus(txId));
  const txUpdate = await ad.runTransactionScript(txId, 'main', 'UPDATE users SET age = 77 WHERE id = 1', { requestId: 'tx-update' });
  check('显式事务内语句成功', txUpdate.length === 1 && !txUpdate[0].error, txUpdate);
  let sqliteOutsideBlocked = false;
  try { await ad.runScript('main', 'SELECT age FROM users WHERE id = 1'); }
  catch (e) { sqliteOutsideBlocked = /显式事务/.test(e.message); }
  check('SQLite 显式事务期间阻止其他会话混入', sqliteOutsideBlocked);
  await ad.rollbackTransaction(txId);
  const rolledBackAge = await ad.runScript('main', 'SELECT age FROM users WHERE id = 1');
  check('显式事务回滚恢复数据', Number(rolledBackAge[0].rows[0][0]) === 30, rolledBackAge);

  await ad.beginTransaction(txId, 'main');
  await ad.runTransactionScript(txId, 'main', "INSERT INTO users (name, age) VALUES ('事务提交', 44)", { requestId: 'tx-insert' });
  await ad.commitTransaction(txId);
  const committedRow = await ad.runScript('main', "SELECT age FROM users WHERE name = '事务提交'");
  check('显式事务提交持久化数据', Number(committedRow[0].rows[0][0]) === 44, committedRow);

  const handwrittenTxId = 'query-handwritten';
  const handwrittenBegin = await ad.runQuerySessionScript(
    handwrittenTxId, 'main', 'BEGIN;', { requestId: 'handwritten-begin' },
  );
  check('查询页手写 BEGIN 开始固定会话事务', handwrittenBegin[0].message === '事务已开始'
    && ad.transactionStatus(handwrittenTxId).state === 'active', handwrittenBegin);
  await ad.runQuerySessionScript(
    handwrittenTxId, 'main',
    "INSERT INTO users (name, age) VALUES ('手写提交', 51);",
    { requestId: 'handwritten-insert' },
  );
  const handwrittenCommit = await ad.runQuerySessionScript(
    handwrittenTxId, 'main', 'COMMIT;', { requestId: 'handwritten-commit' },
  );
  const handwrittenCommittedRow = await ad.runScript(
    'main', "SELECT age FROM users WHERE name = '手写提交'",
  );
  check('查询页手写 COMMIT 与工具栏状态同步', handwrittenCommit[0].message === '事务已提交'
    && ad.transactionStatus(handwrittenTxId).state === 'idle'
    && Number(handwrittenCommittedRow[0].rows[0][0]) === 51,
  { handwrittenCommit, handwrittenCommittedRow });

  const mixedTxId = 'query-mixed-boundaries';
  const mixedRollback = await ad.runQuerySessionScript(
    mixedTxId, 'main',
    "BEGIN; INSERT INTO users (name, age) VALUES ('整段回滚', 52); ROLLBACK;",
    { requestId: 'mixed-rollback' },
  );
  const mixedRolledBackRow = await ad.runScript(
    'main', "SELECT age FROM users WHERE name = '整段回滚'",
  );
  check('运行全部支持 BEGIN/语句/ROLLBACK 并保持同一会话',
    mixedRollback.length === 3
    && mixedRollback[0].message === '事务已开始'
    && mixedRollback[2].message === '事务已回滚'
    && mixedRolledBackRow[0].rows.length === 0
    && ad.transactionStatus(mixedTxId).state === 'idle',
  { mixedRollback, mixedRolledBackRow });

  const buttonSqlMixedId = 'query-button-sql-mixed';
  await ad.beginTransaction(buttonSqlMixedId, 'main');
  await ad.runQuerySessionScript(
    buttonSqlMixedId, 'main',
    "INSERT INTO users (name, age) VALUES ('按钮开始SQL提交', 53); COMMIT;",
    { requestId: 'button-sql-mixed' },
  );
  const buttonSqlMixedRow = await ad.runScript(
    'main', "SELECT age FROM users WHERE name = '按钮开始SQL提交'",
  );
  check('工具栏开始与手写 COMMIT 共用同一事务状态',
    ad.transactionStatus(buttonSqlMixedId).state === 'idle'
    && Number(buttonSqlMixedRow[0].rows[0][0]) === 53, buttonSqlMixedRow);

  await ad.beginTransaction(txId, 'main');
  const txBad = await ad.runTransactionScript(txId, 'main', 'SELECT * FROM table_does_not_exist', { requestId: 'tx-bad' });
  check('事务语句失败进入 failed 状态', txBad.some((item) => item.error)
    && ad.transactionStatus(txId).state === 'failed', { txBad, status: ad.transactionStatus(txId) });
  let failedCommitDenied = false;
  try { await ad.commitTransaction(txId); } catch (e) { failedCommitDenied = /只能回滚/.test(e.message); }
  check('失败事务禁止提交', failedCommitDenied);
  await ad.rollbackTransaction(txId);
  const clickhouseTx = new ClickHouseAdapter({ type: 'clickhouse' });
  check('ClickHouse 显式事务安全降级', clickhouseTx.transactionStatus('tx-check').supported === false,
    clickhouseTx.transactionStatus('tx-check'));
  let clickhouseBoundaryDenied = false;
  try { await clickhouseTx.runQuerySessionScript('tx-check', 'default', 'BEGIN'); }
  catch (e) { clickhouseBoundaryDenied = /不支持跨语句显式事务|仅支持自动提交/.test(e.message); }
  check('ClickHouse 手写事务边界给出明确降级提示', clickhouseBoundaryDenied);

  const { BaseAdapter } = require('./db/base');
  class FakeTransactionAdapter extends BaseAdapter {
    constructor(options = {}) {
      super({});
      this.options = options;
      this.log = [];
      this.invalidated = 0;
    }
    get dialect() { return 'postgres'; }
    async withSession(_db, fn) {
      const run = async (sql) => {
        this.log.push(sql);
        if (this.options.failTerminal === sql) throw new Error(`terminal failed: ${sql}`);
        if (this.options.failSql === sql) throw new Error(`statement failed: ${sql}`);
        if (this.options.failCleanup && sql === 'SESSION CLEANUP') throw new Error('cleanup failed');
        return { affected: 0 };
      };
      run.invalidate = () => { this.invalidated++; };
      return fn(run);
    }
    _transactionCleanupSqls() { return this.options.cleanup ? ['SESSION CLEANUP'] : []; }
  }

  class FakeMySQLTransactionAdapter extends FakeTransactionAdapter {
    get dialect() { return 'mysql'; }
  }
  const mysqlStatementError = new FakeMySQLTransactionAdapter({ failSql: 'BAD SQL' });
  await mysqlStatementError.beginTransaction('mysql-statement-error', 'db');
  const mysqlStatementErrorResult = await mysqlStatementError.runQuerySessionScript(
    'mysql-statement-error', 'db', 'BAD SQL',
  );
  check('MySQL 单条语句失败不伪报整个事务已中止',
    mysqlStatementErrorResult.some((item) => item.error)
    && mysqlStatementError.transactionStatus('mysql-statement-error').state === 'active',
  mysqlStatementErrorResult);
  await mysqlStatementError.rollbackTransaction('mysql-statement-error');
  const mysqlDdlTransaction = new FakeMySQLTransactionAdapter();
  await mysqlDdlTransaction.beginTransaction('mysql-ddl-warning', 'db');
  const mysqlDdlResult = await mysqlDdlTransaction.runQuerySessionScript(
    'mysql-ddl-warning', 'db', 'ALTER TABLE t ADD COLUMN x INT',
  );
  check('MySQL 事务内 DDL 保留原生执行并提示隐式提交风险',
    /隐式提交/.test(mysqlDdlResult[0].warning || '')
    && mysqlDdlTransaction.transactionStatus('mysql-ddl-warning').state === 'active',
  mysqlDdlResult);
  await mysqlDdlTransaction.rollbackTransaction('mysql-ddl-warning');

  const commitFirst = new FakeTransactionAdapter();
  await commitFirst.beginTransaction('race-commit-first', 'db');
  const commitFirstResults = await Promise.allSettled([
    commitFirst.commitTransaction('race-commit-first'),
    commitFirst.rollbackTransaction('race-commit-first'),
  ]);
  check('并发提交/回滚只允许首个终态成功', commitFirstResults.filter((r) => r.status === 'fulfilled').length === 1
    && commitFirstResults.filter((r) => r.status === 'rejected').length === 1
    && commitFirst.log.filter((sql) => sql === 'COMMIT' || sql === 'ROLLBACK').join(',') === 'COMMIT',
  { results: commitFirstResults.map((r) => r.status), log: commitFirst.log });

  const rollbackFirst = new FakeTransactionAdapter();
  await rollbackFirst.beginTransaction('race-rollback-first', 'db');
  const rollbackFirstResults = await Promise.allSettled([
    rollbackFirst.rollbackTransaction('race-rollback-first'),
    rollbackFirst.commitTransaction('race-rollback-first'),
  ]);
  check('并发回滚/提交不会伪报第二次成功', rollbackFirstResults.filter((r) => r.status === 'fulfilled').length === 1
    && rollbackFirstResults.filter((r) => r.status === 'rejected').length === 1
    && rollbackFirst.log.filter((sql) => sql === 'COMMIT' || sql === 'ROLLBACK').join(',') === 'ROLLBACK',
  { results: rollbackFirstResults.map((r) => r.status), log: rollbackFirst.log });

  const taintedTx = new FakeTransactionAdapter({ failTerminal: 'COMMIT' });
  await taintedTx.beginTransaction('tainted', 'db');
  let taintedError = null;
  try { await taintedTx.commitTransaction('tainted'); } catch (e) { taintedError = e; }
  check('终态失败销毁而非复用事务会话', !!taintedError && taintedTx.invalidated > 0,
    { error: taintedError && taintedError.message, invalidated: taintedTx.invalidated, log: taintedTx.log });
  check('提交确认丢失明确提示结果未知', taintedError
    && taintedError.code === 'TRANSACTION_COMMIT_OUTCOME_UNKNOWN'
    && /可能已经提交|重新查询/.test(taintedError.message), taintedError && taintedError.message);

  const rollbackUnknown = new FakeTransactionAdapter({ failTerminal: 'ROLLBACK' });
  await rollbackUnknown.beginTransaction('rollback-unknown', 'db');
  let rollbackUnknownError = null;
  try { await rollbackUnknown.rollbackTransaction('rollback-unknown'); } catch (e) { rollbackUnknownError = e; }
  check('回滚确认丢失提示会话隔离并要求核对', rollbackUnknownError
    && rollbackUnknownError.code === 'TRANSACTION_ROLLBACK_UNCONFIRMED'
    && /回滚结果未确认|重新查询/.test(rollbackUnknownError.message)
    && rollbackUnknown.invalidated > 0, rollbackUnknownError && rollbackUnknownError.message);

  const ddlCommitUnknown = new FakeTransactionAdapter({ failTerminal: 'COMMIT' });
  let ddlCommitUnknownError = null;
  try { await ddlCommitUnknown.execTxn('db', ['ALTER TABLE t ADD x int']); }
  catch (e) { ddlCommitUnknownError = e; }
  check('设计器事务 COMMIT 断线明确提示 DDL 结果未知', ddlCommitUnknownError
    && ddlCommitUnknownError.code === 'TRANSACTION_COMMIT_OUTCOME_UNKNOWN'
    && ddlCommitUnknown.invalidated > 0, ddlCommitUnknownError && ddlCommitUnknownError.message);

  const mssqlDdlUnknown = new MSSQLGuardAdapter({});
  let mssqlPoolClosed = false;
  mssqlDdlUnknown.pool = {
    request: () => ({ batch: async () => { const error = new Error('socket lost'); error.code = 'ESOCKET'; throw error; } }),
    close: async () => { mssqlPoolClosed = true; },
  };
  let mssqlDdlUnknownError = null;
  try { await mssqlDdlUnknown.execTxn('db', ['ALTER TABLE t ADD x int']); }
  catch (e) { mssqlDdlUnknownError = e; }
  await new Promise((resolve) => setImmediate(resolve));
  check('SQL Server 设计器网络错误提示提交结果未知并退役连接池', mssqlDdlUnknownError
    && mssqlDdlUnknownError.code === 'TRANSACTION_COMMIT_OUTCOME_UNKNOWN'
    && mssqlDdlUnknown.pool === null && mssqlPoolClosed, mssqlDdlUnknownError && mssqlDdlUnknownError.message);

  const cleanupTx = new FakeTransactionAdapter({ cleanup: true, failCleanup: true });
  await cleanupTx.beginTransaction('cleanup-fails', 'db');
  const cleanupCommit = await cleanupTx.commitTransaction('cleanup-fails');
  check('提交成功但会话清理失败时保留已提交结果并隔离会话', cleanupCommit.action === 'committed'
    && /事务已提交/.test(cleanupCommit.warning || '') && cleanupTx.invalidated > 0, cleanupCommit);

  const ownerTx = new FakeTransactionAdapter();
  await ownerTx.beginTransaction('wc-7:owned-a', 'db');
  await ownerTx.beginTransaction('wc-8:other-a', 'db');
  await ownerTx.closeTransactionsByPrefix('wc-7:');
  check('渲染进程事务清理只回滚所属事务', ownerTx.transactionStatus('wc-7:owned-a').state === 'idle'
    && ownerTx.transactionStatus('wc-8:other-a').state === 'active', ownerTx.log);
  await ownerTx.rollbackTransaction('wc-8:other-a');

  class OwnerRequestAdapter extends FakeTransactionAdapter {
    async cancel(requestId) { this.log.push(`cancel:${requestId}`); this._markRequestCancelled(requestId); }
  }
  const ownerRequests = new OwnerRequestAdapter();
  ownerRequests._beginRequest({ requestId: 'wc-7:req-a' });
  ownerRequests._beginRequest({ requestId: 'wc-8:req-b' });
  await ownerRequests.cancelRequestsByPrefix('wc-7:');
  check('渲染进程清理同时取消所属普通查询且不影响其他 owner', ownerRequests._isRequestCancelled('wc-7:req-a')
    && !ownerRequests._isRequestCancelled('wc-8:req-b')
    && ownerRequests.log.includes('cancel:wc-7:req-a') && !ownerRequests.log.includes('cancel:wc-8:req-b'), ownerRequests.log);
  ownerRequests._endRequest('wc-7:req-a');
  ownerRequests._endRequest('wc-8:req-b');

  class CancelRaceAdapter extends BaseAdapter {
    get dialect() { return 'postgres'; }
    async withSession(_db, fn) {
      return fn(async () => {
        this._markRequestCancelled('cancel-race');
        return { affected: 1 };
      });
    }
  }
  const cancelRace = new CancelRaceAdapter({});
  const cancelRaceResult = await cancelRace.runScript('db', 'UPDATE t SET x = 1', { requestId: 'cancel-race' });
  check('取消与成功返回竞态明确显示结果未知', cancelRaceResult.length === 1
    && /QUERY_OUTCOME_UNKNOWN/.test(cancelRaceResult[0].error || '')
    && /结果未知|可能已经生效/.test(cancelRaceResult[0].error || ''), cancelRaceResult);

  await ad.runScript('main',
    "DELETE FROM users WHERE name IN ('事务提交', '手写提交', '整段回滚', '按钮开始SQL提交')");

  const objs = await ad.listObjects('main');
  check('listObjects', objs.tables.length === 1 && objs.tables[0].name === 'users' && Number(objs.tables[0].rows) === 2);

  const info = await ad.tableInfo('main', null, 'users');
  check('tableInfo 列', info.columns.length === 4);
  check('tableInfo 主键', info.pk.length === 1 && info.pk[0] === 'id');
  check('tableInfo DDL', /CREATE TABLE/i.test(info.ddl));

  const data = await ad.tableData('main', { table: 'users', page: 1, pageSize: 10 });
  check('tableData 总数', data.total === 2);
  check('tableData 主键', data.pk[0] === 'id');
  check('tableData 列元数据包含 COMMENT', data.columns.every((column) =>
    Object.prototype.hasOwnProperty.call(column, 'comment')));

  const dataW = await ad.tableData('main', { table: 'users', page: 1, pageSize: 10, where: 'age > 26', orderBy: 'id', orderDir: 'desc' });
  check('tableData where', dataW.total === 1 && dataW.rows[0][1] === '张三');
  let badPageSizeDenied = false;
  try {
    await ad.tableData('main', { table: 'users', page: 1, pageSize: '1; DROP TABLE users; --', skipCount: true });
  } catch (e) { badPageSizeDenied = /每页行数/.test(e.message); }
  check('tableData 拒绝分页参数 SQL 注入', badPageSizeDenied
    && (await ad.listObjects('main')).tables.some((table) => table.name === 'users'));

  // applyEdits：改 + 增 + 删
  const ae = await ad.applyEdits('main', {
    schema: null, table: 'users',
    edits: [
      { kind: 'update', where: { id: 1 }, set: { age: '31', note: "中文'引号" } },
      { kind: 'insert', values: { name: '王五', age: '40' } },
      { kind: 'delete', where: { id: 2 } },
    ],
  });
  check('applyEdits 条数', ae.count === 3, ae.sqls);
  const after = await ad.runScript('main', 'SELECT id, name, age, note FROM users ORDER BY id');
  const rows = after[0].rows;
  check('update 生效', Number(rows[0][2]) === 31 && rows[0][3] === "中文'引号", rows);
  check('insert/delete 生效', rows.length === 2 && rows[1][1] === '王五', rows);

  // 事务回滚：第二条失败应回滚第一条
  let txnErr = null;
  try {
    await ad.applyEdits('main', {
      schema: null, table: 'users',
      edits: [
        { kind: 'update', where: { id: 1 }, set: { age: '99' } },
        { kind: 'insert', values: { name: null } }, // NOT NULL 违反
      ],
    });
  } catch (e) { txnErr = e; }
  const afterTxn = await ad.runScript('main', 'SELECT age FROM users WHERE id = 1');
  check('事务回滚', txnErr !== null && Number(afterTxn[0].rows[0][0]) === 31, txnErr && txnErr.message);

  // 错误语句报告
  const bad = await ad.runScript('main', 'SELECT * FROM not_exists');
  check('错误语句报告', bad.length === 1 && !!bad[0].error);

  // action
  await ad.action('main', { action: 'rename', table: 'users', newName: 'users2' });
  const objs2 = await ad.listObjects('main');
  check('重命名表', objs2.tables[0].name === 'users2');
  await ad.action('main', { action: 'truncate', table: 'users2' });
  const cnt = await ad.runScript('main', 'SELECT COUNT(*) FROM users2');
  check('清空表', Number(cnt[0].rows[0][0]) === 0);
  await ad.action('main', { action: 'dropTable', table: 'users2' });
  const objs3 = await ad.listObjects('main');
  check('删除表', objs3.tables.length === 0);

  await ad.close();
  try { fs.unlinkSync(file); } catch (e) { /* ignore */ }

  // ---- store 加解密 ----
  const store = require('./store');
  const importTag = `NCX-${Date.now()}`;
  const connectionFile = path.join(require('electron').app.getPath('userData'), 'connections.json');
  const originalWriteFileSync = fs.writeFileSync;
  let connectionWrites = 0;
  fs.writeFileSync = function countedWrite(fileName, ...args) {
    if (path.resolve(String(fileName)) === path.resolve(connectionFile)) connectionWrites += 1;
    return originalWriteFileSync.call(this, fileName, ...args);
  };
  let importedBatch;
  try {
    importedBatch = store.importConnections([
      {
        name: importTag, type: 'mysql', host: 'db-one.example', port: 3306,
        user: 'reader', database: 'app', password: ' db-imported-secret ', group: 'Imported',
        ssh: { enabled: true, host: 'jump.example', port: 22, user: 'ops', authType: 'key', keyFile: 'C:\\keys\\ops.pem', password: ' ssh-imported-secret ', passphrase: ' key-imported-secret ' },
      },
      { name: importTag, type: 'postgres', host: 'db-two.example', port: 5432, user: 'reader', database: 'app' },
    ]);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
  check('store ncx import persists a batch once', connectionWrites === 1, connectionWrites);
  check('store ncx import renames name conflicts', importedBatch.imported === 2
    && importedBatch.renamed === 1
    && importedBatch.connections.some((item) => item.name === `${importTag} (Navicat)`), importedBatch);
  const importedSecret = store.list().find((item) => item.name === importTag);
  check('store ncx import safely preserves decrypted secrets', importedSecret
    && importedSecret.password === ' db-imported-secret '
    && importedSecret.ssh.password === ' ssh-imported-secret '
    && importedSecret.ssh.passphrase === ' key-imported-secret ', importedSecret);
  const importedPublic = store.listPublic().find((item) => item.name === importTag);
  check('store ncx public preview never exposes imported secrets', importedPublic && importedPublic.hasPassword
    && importedPublic.ssh.hasPassword && importedPublic.ssh.hasPassphrase
    && !Object.prototype.hasOwnProperty.call(importedPublic, 'password')
    && !Object.prototype.hasOwnProperty.call(importedPublic.ssh, 'password')
    && !Object.prototype.hasOwnProperty.call(importedPublic.ssh, 'passphrase'), importedPublic);
  const importedRaw = fs.readFileSync(connectionFile, 'utf8');
  check('store ncx imported secrets are never persisted as plaintext',
    !importedRaw.includes('db-imported-secret')
    && !importedRaw.includes('ssh-imported-secret')
    && !importedRaw.includes('key-imported-secret'));
  const duplicateBatch = store.importConnections([
    {
      name: importTag, type: 'mysql', host: 'db-one.example', port: 3306,
      user: 'reader', database: 'app', group: 'Imported',
      ssh: { enabled: true, host: 'jump.example', port: 22, user: 'ops', authType: 'key', keyFile: 'C:\\keys\\ops.pem' },
    },
  ]);
  check('store ncx import skips exact duplicates', duplicateBatch.imported === 0 && duplicateBatch.skipped === 1, duplicateBatch);
  const duplicatePreview = store.previewImportConnections([
    {
      name: importTag, type: 'mysql', host: 'db-one.example', port: 3306,
      user: 'reader', database: 'app',
      ssh: { enabled: true, host: 'jump.example', port: 22, user: 'ops', authType: 'key', keyFile: 'C:\\keys\\ops.pem' },
    },
    { name: `${importTag}-new`, type: 'sqlite', file: 'C:\\data\\new.db' },
  ]);
  check('store ncx preview marks duplicates without writing', duplicatePreview[0].duplicate === true
    && duplicatePreview[1].duplicate === false, duplicatePreview);
  const upgradeTag = `${importTag}-upgrade`;
  store.importConnections([
    { name: upgradeTag, type: 'mysql', host: 'upgrade.example', port: 3306, user: 'reader', database: 'app' },
  ]);
  const upgradePreview = store.previewImportConnections([
    { name: upgradeTag, type: 'mysql', host: 'upgrade.example', port: 3306, user: 'reader', database: 'app', password: 'auto-filled' },
  ]);
  check('store ncx preview allows filling a missing password', upgradePreview[0].duplicate === false
    && upgradePreview[0].credentialUpdate === true, upgradePreview);
  const upgradedBatch = store.importConnections([
    { name: upgradeTag, type: 'mysql', host: 'upgrade.example', port: 3306, user: 'reader', database: 'app', password: 'auto-filled' },
  ]);
  check('store ncx re-import fills missing credentials without duplicating', upgradedBatch.imported === 0
    && upgradedBatch.updated === 1
    && store.list().find((item) => item.name === upgradeTag).password === 'auto-filled', upgradedBatch);
  for (const item of store.listPublic().filter((entry) => entry.name === importTag
      || entry.name === `${importTag} (Navicat)` || entry.name === upgradeTag)) {
    store.remove(item.id);
  }
  const saved = store.save({ name: '自检', type: 'mysql', host: '127.0.0.1', user: 'CaseUser', password: 'p@ss中文' });
  const got = store.getById(saved.id);
  check('store 密码往返', got.password === 'p@ss中文');
  const publicConn = store.listPublic().find((c) => c.id === saved.id);
  check('store 公共列表不暴露密码', publicConn && publicConn.hasPassword === true && !Object.prototype.hasOwnProperty.call(publicConn, 'password'));
  check('store 旧连接默认将密码保存在本地', publicConn && publicConn.savePassword === true);

  const sessionOnly = store.save({
    name: '会话密码自检', type: 'mysql', host: 'session.example', port: 3306,
    user: 'reader', password: ' session-only-secret ', savePassword: false,
    ssh: { enabled: true, host: 'jump.session.example', port: 22, user: 'ops', authType: 'password', password: 'ssh-stays-saved' },
  });
  let sessionPublic = store.listPublic().find((c) => c.id === sessionOnly.id);
  let sessionRaw = JSON.parse(fs.readFileSync(connectionFile, 'utf8')).find((c) => c.id === sessionOnly.id);
  check('store 会话密码不落盘', sessionRaw && sessionRaw.savePassword === false
    && sessionRaw.password.enc === 'none'
    && !fs.readFileSync(connectionFile, 'utf8').includes('session-only-secret'));
  check('store 会话密码公共状态脱敏', sessionPublic && !sessionPublic.hasPassword
    && sessionPublic.hasSessionPassword && sessionPublic.savePassword === false
    && !Object.prototype.hasOwnProperty.call(sessionPublic, 'password'));
  check('store 会话密码首次连接前可用', store.getById(sessionOnly.id).password === ' session-only-secret '
    && !store.needsSessionPassword(sessionOnly.id));
  check('store 数据库密码开关不影响 SSH 凭据', sessionPublic.ssh.hasPassword
    && store.getById(sessionOnly.id).ssh.password === 'ssh-stays-saved');
  let sessionScopeDenied = false;
  try { store.save({ ...sessionPublic, host: 'other-session.example' }); }
  catch (e) { sessionScopeDenied = /重新输入数据库密码/.test(e.message); }
  check('store 会话密码同样绑定连接作用域', sessionScopeDenied);

  store.clearSessionPasswords();
  sessionPublic = store.listPublic().find((c) => c.id === sessionOnly.id);
  check('store 模拟重启后要求补输会话密码', store.needsSessionPassword(sessionOnly.id)
    && !sessionPublic.hasSessionPassword && store.getById(sessionOnly.id).password === '');
  let promoteWithoutPasswordDenied = false;
  try { store.save({ ...sessionPublic, savePassword: true }); }
  catch (e) { promoteWithoutPasswordDenied = /重新输入.*数据库密码/.test(e.message); }
  check('store 会话密码丢失后不能静默提升为空密码', promoteWithoutPasswordDenied);

  store.setSessionPassword(sessionOnly.id, ' reentered-secret ');
  check('store 补输密码保留首尾空格', store.getById(sessionOnly.id).password === ' reentered-secret ');
  sessionPublic = store.listPublic().find((c) => c.id === sessionOnly.id);
  store.save({ ...sessionPublic, savePassword: true });
  sessionPublic = store.listPublic().find((c) => c.id === sessionOnly.id);
  check('store 会话密码可提升为本地安全保存', sessionPublic.hasPassword && sessionPublic.savePassword
    && !sessionPublic.hasSessionPassword && store.getById(sessionOnly.id).password === ' reentered-secret ');
  store.save({ ...sessionPublic, savePassword: false });
  sessionRaw = JSON.parse(fs.readFileSync(connectionFile, 'utf8')).find((c) => c.id === sessionOnly.id);
  check('store 已保存密码可降级为仅当前会话', sessionRaw.password.enc === 'none'
    && store.getById(sessionOnly.id).password === ' reentered-secret ');
  const sessionImportPreview = store.previewImportConnections([{
    name: '会话密码自检', type: 'mysql', host: 'session.example', port: 3306,
    user: 'reader', password: 'must-not-return-to-disk',
    ssh: { enabled: true, host: 'jump.session.example', port: 22, user: 'ops', authType: 'password' },
  }]);
  const sessionImportResult = store.importConnections([{
    name: '会话密码自检', type: 'mysql', host: 'session.example', port: 3306,
    user: 'reader', password: 'must-not-return-to-disk',
    ssh: { enabled: true, host: 'jump.session.example', port: 22, user: 'ops', authType: 'password' },
  }]);
  sessionRaw = JSON.parse(fs.readFileSync(connectionFile, 'utf8')).find((c) => c.id === sessionOnly.id);
  check('store 重导入不会绕过禁止本地保存选项', sessionImportPreview[0].duplicate
    && sessionImportResult.skipped === 1 && sessionRaw.password.enc === 'none'
    && !fs.readFileSync(connectionFile, 'utf8').includes('must-not-return-to-disk'));
  store.remove(sessionOnly.id);
  check('store 删除连接同时清理会话密码', !store.needsSessionPassword(sessionOnly.id)
    && store.listPublic().every((c) => c.id !== sessionOnly.id));

  const blankSession = store.save({ name: '空密码会话自检', type: 'mysql', host: 'blank.example', user: 'root', password: '' });
  store.save({ ...store.listPublic().find((c) => c.id === blankSession.id), savePassword: false });
  check('store 空密码取消本地保存后首次连接仍可用', !store.needsSessionPassword(blankSession.id)
    && store.listPublic().find((c) => c.id === blankSession.id).hasSessionPassword);
  store.remove(blankSession.id);

  const brokenSaved = store.save({ name: '损坏凭据替换', type: 'mysql', host: '127.0.0.2', user: 'root', password: 'old-secret' });
  const brokenConnectionFile = path.join(require('electron').app.getPath('userData'), 'connections.json');
  const brokenRaw = JSON.parse(fs.readFileSync(brokenConnectionFile, 'utf8'));
  brokenRaw.find((item) => item.id === brokenSaved.id).password = { enc: 'safe', v: 'invalid-safe-storage-payload' };
  fs.writeFileSync(brokenConnectionFile, JSON.stringify(brokenRaw, null, 2), 'utf8');
  const brokenPublic = store.listPublic().find((c) => c.id === brokenSaved.id);
  let replacementHydrated = null;
  try { replacementHydrated = store.hydrateConfig({ ...brokenPublic, password: 'new-secret' }); } catch (e) { /* checked below */ }
  check('store 损坏旧凭据不阻止显式新密码测试', replacementHydrated && replacementHydrated.password === 'new-secret');
  store.save({ ...brokenPublic, password: 'new-secret' });
  check('store 显式新密码可覆盖损坏旧凭据', store.getById(brokenSaved.id).password === 'new-secret');
  store.remove(brokenSaved.id);
  store.save({ ...publicConn, name: '自检-保留密钥' });
  check('store 脱敏编辑保留密码', store.getById(saved.id).password === 'p@ss中文');
  check('store 测试配置恢复密码', store.hydrateConfig(publicConn).password === 'p@ss中文');
  let dbScopeHydrateDenied = false;
  try { store.hydrateConfig({ ...publicConn, host: '203.0.113.10' }); } catch (e) { dbScopeHydrateDenied = /重新输入数据库密码/.test(e.message); }
  check('store 禁止将旧密码代填到新端点', dbScopeHydrateDenied);
  let dbScopeSaveDenied = false;
  try { store.save({ ...publicConn, host: '203.0.113.10' }); } catch (e) { dbScopeSaveDenied = /重新输入数据库密码/.test(e.message); }
  check('store 禁止将旧密码保存到新端点', dbScopeSaveDenied);
  let dbUserCaseDenied = false;
  try { store.hydrateConfig({ ...publicConn, user: 'caseuser' }); }
  catch (e) { dbUserCaseDenied = /重新输入数据库密码/.test(e.message); }
  check('store 数据库用户名大小写变化必须重输密码', dbUserCaseDenied);
  let dbSshRouteDenied = false;
  try {
    store.hydrateConfig({
      ...publicConn,
      ssh: { enabled: true, host: 'attacker-jump.example', port: 22, user: 'relay', authType: 'password', password: '' },
    });
  } catch (e) { dbSshRouteDenied = /重新输入数据库密码/.test(e.message); }
  check('store 禁止经新 SSH 路由复用旧数据库密码', dbSshRouteDenied);
  store.save({ ...publicConn, approvalToken: 'must-not-persist' });
  const persistedConnections = fs.readFileSync(path.join(require('electron').app.getPath('userData'), 'connections.json'), 'utf8');
  check('store 不持久化审批令牌', !persistedConnections.includes('must-not-persist'));
  store.remove(saved.id);
  check('store 删除', store.list().every((c) => c.id !== saved.id));

  const savedMssql = store.save({
    name: '自检mssql', type: 'mssql', host: 'sql.example', port: 1433, user: 'sa',
    password: 'secret', options: { encrypt: true, trustCert: false },
  });
  const publicMssql = store.listPublic().find((c) => c.id === savedMssql.id);
  let mssqlTlsScopeDenied = false;
  try { store.hydrateConfig({ ...publicMssql, options: { encrypt: false, trustCert: true } }); }
  catch (e) { mssqlTlsScopeDenied = /重新输入数据库密码/.test(e.message); }
  check('store SQL Server TLS 策略变化必须重输密码', mssqlTlsScopeDenied);
  store.remove(savedMssql.id);

  // ---- 连接分组 ----
  store.addGroup('  测试组A  ');
  check('group 新建去空格', store.listGroups().includes('测试组A'));
  const gConn = store.save({ name: '组内连接', type: 'sqlite', file: 'g.db', group: '测试组A' });
  store.renameGroup('测试组A', '测试组B');
  check('group 重命名联动连接', store.getById(gConn.id).group === '测试组B'
    && store.listGroups().includes('测试组B') && !store.listGroups().includes('测试组A'));
  store.removeGroup('测试组B');
  check('group 删除后连接保留', !store.getById(gConn.id).group
    && !store.listGroups().includes('测试组B'));
  store.remove(gConn.id);
  let gErr = null;
  try { store.addGroup('   '); } catch (e) { gErr = e; }
  check('group 空名拒绝', gErr !== null);

  // SSH 配置加密往返
  const savedSsh = store.save({
    name: '自检ssh', type: 'mysql', host: 'h', password: 'dbpw',
    ssh: { enabled: true, host: 'jump', port: 22, user: 'ops', authType: 'password', password: 'sshpw密', keyFile: '', passphrase: 'pp' },
  });
  const gotSsh = store.getById(savedSsh.id);
  check('store ssh 密码往返', gotSsh.ssh.password === 'sshpw密' && gotSsh.ssh.passphrase === 'pp' && gotSsh.ssh.host === 'jump');
  const publicSsh = store.listPublic().find((c) => c.id === savedSsh.id);
  check('store 公共列表不暴露 SSH 密钥', publicSsh.ssh.hasPassword && publicSsh.ssh.hasPassphrase
    && !Object.prototype.hasOwnProperty.call(publicSsh.ssh, 'password')
    && !Object.prototype.hasOwnProperty.call(publicSsh.ssh, 'passphrase'));
  let sshScopeDenied = false;
  try {
    store.hydrateConfig({ ...publicSsh, ssh: { ...publicSsh.ssh, host: 'other-jump.example' } });
  } catch (e) { sshScopeDenied = /重新输入数据库密码|重新输入 SSH 密码|重新输入私钥口令/.test(e.message); }
  check('store 禁止将旧 SSH 凭据代填到新跳板机', sshScopeDenied);
  const rawTxt = fs.readFileSync(path.join(require('electron').app.getPath('userData'), 'connections.json'), 'utf8');
  check('store ssh 密码不以明文落盘', !rawTxt.includes('sshpw密'));
  store.remove(savedSsh.id);

  // Renderer 文件能力：未经过原生对话框授权的路径不得由 IPC 层读写。
  const fileAccess = require('./fileAccess');
  const capabilityFile = path.join(os.tmpdir(), `dbpanda-file-cap-${Date.now()}.txt`);
  fs.writeFileSync(capabilityFile, 'ok', 'utf8');
  fileAccess.clear();
  let denied = false;
  try { fileAccess.assertAllowed(capabilityFile, 'read'); } catch (e) { denied = /尚未.*授权/.test(e.message); }
  check('file capability 拒绝未授权路径', denied);
  fileAccess.grant(capabilityFile, 'rw');
  check('file capability 放行已授权路径', fileAccess.assertAllowed(capabilityFile, 'read') === capabilityFile
    && fileAccess.assertAllowed(capabilityFile, 'write') === capabilityFile);
  fileAccess.clear();
  fileAccess.grant(capabilityFile, 'r');
  let readOnlyWriteDenied = false;
  try { fileAccess.assertAllowed(capabilityFile, 'write'); } catch (e) { readOnlyWriteDenied = /写入/.test(e.message); }
  check('file capability 只读授权不能写入', readOnlyWriteDenied);
  fileAccess.clear();
  fileAccess.grant(capabilityFile, 'w');
  let writeOnlyReadDenied = false;
  try { fileAccess.assertAllowed(capabilityFile, 'read'); } catch (e) { writeOnlyReadDenied = /读取/.test(e.message); }
  check('file capability 只写授权不能读取', writeOnlyReadDenied);
  fileAccess.clear();
  fileAccess.grant(capabilityFile, 'rw');
  let purposeDenied = false;
  try { fileAccess.assertPurposeAllowed(capabilityFile, 'sqlite'); } catch (e) { purposeDenied = /SQLite 数据库/.test(e.message); }
  check('file capability 通用授权不能升级为 SQLite 路径授权', purposeDenied);
  fileAccess.grantPurpose(capabilityFile, 'sqlite');
  check('file capability SQLite 专用授权生效', fileAccess.assertPurposeAllowed(capabilityFile, 'sqlite') === capabilityFile);
  let crossPurposeDenied = false;
  try { fileAccess.assertPurposeAllowed(capabilityFile, 'ssh-key'); } catch (e) { crossPurposeDenied = /SSH 私钥/.test(e.message); }
  check('file capability 用途之间不能互相升级', crossPurposeDenied);
  let appConfigDenied = false;
  try {
    fileAccess.grant(path.join(require('electron').app.getPath('userData'), 'connections.json'), 'rw');
  } catch (e) { appConfigDenied = /内部配置文件/.test(e.message); }
  check('file capability 拒绝 Renderer 授权应用内部配置', appConfigDenied);
  let workspaceFileDenied = false;
  try {
    fileAccess.grant(path.join(require('electron').app.getPath('userData'), 'workspace-v1.json'), 'rw');
  } catch (e) { workspaceFileDenied = /内部配置文件/.test(e.message); }
  check('file capability 拒绝 Renderer 授权工作区恢复文件', workspaceFileDenied);
  const stableDigest = require('crypto').createHash('sha256').update('ok').digest('hex');
  const fileSnapshot = await fileAccess.snapshot(capabilityFile, stableDigest);
  fs.writeFileSync(capabilityFile, 'changed-after-snapshot', 'utf8');
  check('file capability 私有快照不受原文件后续改写影响', fs.readFileSync(fileSnapshot.path, 'utf8') === 'ok');
  await fileSnapshot.cleanup();
  let changedSnapshotDenied = false;
  try { await fileAccess.snapshot(capabilityFile, stableDigest); }
  catch (e) { changedSnapshotDenied = /审批后发生变化/.test(e.message); }
  check('file capability 快照内容必须匹配审批摘要', changedSnapshotDenied);
  fileAccess.clear();
  try { fs.unlinkSync(capabilityFile); } catch (e) { /* ignore */ }

  // ---- 主进程生产库审批令牌 ----
  const safety = require('./safety');
  const prodConn = store.save({ name: '生产自检', type: 'sqlite', file: 'prod.db', env: 'prod' });
  const devConn = store.save({ name: '开发自检', type: 'sqlite', file: 'dev.db', env: 'dev' });
  const prodPayload = { connId: prodConn.id, db: 'main', sql: 'DELETE FROM users', maxRows: 200 };
  const sender = { sender: { id: 101 } };
  check('safety 主进程识别生产危险 SQL', safety.describe('db.query', prodPayload).required === true);
  check('safety 非生产不要求审批', safety.describe('db.query', { ...prodPayload, connId: devConn.id }).required === false);
  check('safety 生产自由 SQL 即使只读也要求可信审批', safety.describe('db.query', {
    ...prodPayload, sql: 'SELECT * FROM users',
  }).required === true);
  check('safety 拒绝 MySQL 可执行注释绕过', safety.describe('db.query', { ...prodPayload, sql: '/*!50000 DROP TABLE users */' }).required === true);
  check('safety 拒绝 MariaDB 可执行注释绕过', safety.describe('db.query', { ...prodPayload, sql: '/*M! DROP TABLE users */' }).required === true);
  check('safety 拒绝 SQL Server 控制流绕过', safety.describe('db.query', { ...prodPayload, sql: 'IF 1=1 DROP TABLE users' }).required === true);
  check('safety 不把 MySQL 双减号误作注释', safety.describe('db.query', {
    ...prodPayload, sql: "SELECT 1--1 INTO OUTFILE '/tmp/dbpanda-test'",
  }).required === true);
  check('safety 生产查询中的副作用函数必须审批', safety.describe('db.query', {
    ...prodPayload, sql: "SELECT setval('important_seq', 1)",
  }).required === true);
  check('safety 未知自定义函数必须审批', safety.describe('db.query', {
    ...prodPayload, sql: 'SELECT dangerous_security_definer_fn()',
  }).required === true);
  check('safety 生产聚合查询同样要求可信审批', safety.describe('db.query', {
    ...prodPayload, sql: 'SELECT COUNT(*) FROM users',
  }).required === true);
  let whereInjectionDenied = false;
  try { safety.assertWhereFragment('1=1; DROP TABLE users; --'); } catch (e) { whereInjectionDenied = /筛选条件/.test(e.message); }
  check('safety 拒绝筛选条件附加 SQL', whereInjectionDenied);

  // ---- 只读连接：与生产审批互补的常态防线，拦截同样在主进程完成 ----
  const roConn = store.save({ name: '只读自检', type: 'sqlite', file: 'ro.db', readOnly: true });
  const rwConn = store.save({ name: '可写自检', type: 'sqlite', file: 'rw.db' });
  const readOnlyDenied = (operation, payload) => {
    try { safety.assertNotReadOnly(operation, payload); return false; }
    catch (e) { return /已设为只读/.test(e.message); }
  };
  const readOnlyAllowed = (operation, payload) => {
    try { safety.assertNotReadOnly(operation, payload); return true; }
    catch (e) { return false; }
  };
  check('readonly 标记归一为严格布尔', store.getById(roConn.id).readOnly === true
    && store.getById(rwConn.id).readOnly === false);
  check('readonly 拒绝表数据修改', readOnlyDenied('db.applyEdits', { connId: roConn.id, edits: [{}] }));
  check('readonly 拒绝对象操作', readOnlyDenied('db.action', { connId: roConn.id, action: 'dropTable' }));
  check('readonly 拒绝表结构变更', readOnlyDenied('design.apply', { connId: roConn.id }));
  check('readonly 拒绝数据导入', readOnlyDenied('import.run', { connId: roConn.id }));
  check('readonly 拒绝 SQL 文件执行', readOnlyDenied('dba.runSqlFile', { connId: roConn.id }));
  check('readonly 拒绝结束会话', readOnlyDenied('db.killProcesses', { connId: roConn.id, pids: [1] }));
  check('readonly 拒绝写操作 SQL', readOnlyDenied('db.query', { connId: roConn.id, sql: 'DELETE FROM users' }));
  check('readonly 拒绝多语句中夹带的写操作',
    readOnlyDenied('db.query', { connId: roConn.id, sql: 'SELECT 1; UPDATE users SET a=1' }));
  check('readonly 拒绝 MySQL 可执行注释绕过',
    readOnlyDenied('db.query', { connId: roConn.id, sql: '/*!50000 DROP TABLE users */' }));
  check('readonly 拒绝 SELECT INTO 绕过',
    readOnlyDenied('db.query', { connId: roConn.id, sql: "SELECT * INTO OUTFILE '/tmp/x' FROM users" }));
  check('readonly 拒绝 CTE 中的写操作',
    readOnlyDenied('db.query', { connId: roConn.id, sql: 'WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x' }));
  check('readonly 允许只读查询', readOnlyAllowed('db.query', { connId: roConn.id, sql: 'SELECT * FROM users' }));
  check('readonly 允许导出到本地文件', readOnlyAllowed('db.exportTable', { connId: roConn.id, table: 'users' }));
  check('readonly 允许转储', readOnlyAllowed('dba.dump', { connId: roConn.id, file: 'x.sql' }));
  check('readonly 只拦目标端写入，源端只读不影响传出',
    readOnlyDenied('dba.transfer', { srcConnId: rwConn.id, dstConnId: roConn.id })
    && readOnlyAllowed('dba.transfer', { srcConnId: roConn.id, dstConnId: rwConn.id }));
  check('readonly 数据同步仅统计/生成脚本不拦截',
    readOnlyAllowed('dba.dataSync', { srcConnId: rwConn.id, dstConnId: roConn.id, mode: 'count' })
    && readOnlyAllowed('dba.dataSync', { srcConnId: rwConn.id, dstConnId: roConn.id, mode: 'script' })
    && readOnlyDenied('dba.dataSync', { srcConnId: rwConn.id, dstConnId: roConn.id, mode: 'apply' }));
  check('readonly 不影响普通连接', readOnlyAllowed('db.applyEdits', { connId: rwConn.id, edits: [{}] }));
  let readOnlyConsumeDenied = false;
  try { safety.consume(sender, 'db.applyEdits', { connId: roConn.id, edits: [{}] }); }
  catch (e) { readOnlyConsumeDenied = /已设为只读/.test(e.message); }
  check('readonly 在 consume 卡点生效（渲染进程绕不过）', readOnlyConsumeDenied);
  let readOnlyIssueDenied = false;
  try { safety.issue(sender, 'db.applyEdits', { connId: roConn.id, edits: [{}] }, '只读自检'); }
  catch (e) { readOnlyIssueDenied = /已设为只读/.test(e.message); }
  check('readonly 审批签发阶段就拒绝，不让用户白输连接名', readOnlyIssueDenied);
  store.remove(roConn.id);
  store.remove(rwConn.id);

  // ---- 影响范围预检：宁可说「无法预估」，也不能给一个可能是错的行数 ----
  const impact = require('./impact');
  const one = (sql) => impact.analyzeStatement(sql);
  const countOf = (sql) => { const r = one(sql); return r && r.supported ? r.countSql : null; };
  const refused = (sql) => { const r = one(sql); return !!r && r.supported === false; };
  check('impact 非写操作不预检', one('SELECT * FROM users') === null);
  check('impact DELETE 带 WHERE',
    countOf('DELETE FROM users WHERE id > 100') === 'SELECT COUNT(*) AS dbpanda_impact FROM users WHERE id > 100');
  check('impact UPDATE 带 WHERE',
    countOf('UPDATE users SET a = 1 WHERE id = 5') === 'SELECT COUNT(*) AS dbpanda_impact FROM users WHERE id = 5');
  check('impact DELETE 无 WHERE 统计整表',
    countOf('DELETE FROM users') === 'SELECT COUNT(*) AS dbpanda_impact FROM users' && one('DELETE FROM users').hasWhere === false);
  check('impact UPDATE 无 WHERE 统计整表',
    countOf('UPDATE users SET a = 1') === 'SELECT COUNT(*) AS dbpanda_impact FROM users');
  check('impact 保留模式限定的表名',
    countOf('DELETE FROM app.users WHERE x = 1') === 'SELECT COUNT(*) AS dbpanda_impact FROM app.users WHERE x = 1');
  check('impact 带引号的表名原样保留',
    countOf('DELETE FROM "my table" WHERE x = 1') === 'SELECT COUNT(*) AS dbpanda_impact FROM "my table" WHERE x = 1');
  // 最容易写错的一条：SET 里的子查询也有 WHERE，不能把它当成语句的 WHERE
  check('impact 不把 SET 子查询里的 WHERE 当成语句条件',
    countOf('UPDATE t SET a = (SELECT max(x) FROM y WHERE y.id = 1) WHERE t.id = 2')
      === 'SELECT COUNT(*) AS dbpanda_impact FROM t WHERE t.id = 2');
  check('impact 字符串字面量里的 where/join 不影响解析',
    countOf("DELETE FROM t WHERE name = 'where join from'")
      === "SELECT COUNT(*) AS dbpanda_impact FROM t WHERE name = 'where join from'");
  check('impact 注释里的 join 不影响解析',
    countOf('DELETE FROM t -- join b\n WHERE id = 1')
      === 'SELECT COUNT(*) AS dbpanda_impact FROM t WHERE id = 1');
  check('impact 拒绝 MySQL 多表删除', refused('DELETE a FROM a JOIN b ON a.id = b.id WHERE b.x = 1'));
  check('impact 拒绝 USING 多表删除', refused('DELETE FROM a USING b WHERE a.id = b.id'));
  check('impact 拒绝关联更新（UPDATE JOIN）', refused('UPDATE a JOIN b ON a.id = b.id SET a.x = 1'));
  check('impact 拒绝关联更新（SET 后带 FROM）', refused('UPDATE a SET x = 1 FROM b WHERE a.id = b.id'));
  check('impact 拒绝逗号多表更新', refused('UPDATE a, b SET a.x = 1 WHERE a.id = b.id'));
  check('impact 拒绝 CTE 开头的写操作', refused('WITH x AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT * FROM x)'));
  check('impact 拒绝 RETURNING', refused('DELETE FROM t WHERE id = 1 RETURNING *'));
  check('impact 拒绝 OUTPUT', refused('DELETE FROM t OUTPUT deleted.id WHERE id = 1'));
  check('impact 拒绝 LIMIT（实际影响受条数限制）', refused('DELETE FROM t WHERE x = 1 LIMIT 10'));
  check('impact 拒绝 TOP', refused('DELETE TOP (10) FROM t WHERE x = 1'));
  check('impact 子查询里的 LIMIT 不误判为条数限制',
    countOf('DELETE FROM t WHERE id IN (SELECT id FROM y LIMIT 10)')
      === 'SELECT COUNT(*) AS dbpanda_impact FROM t WHERE id IN (SELECT id FROM y LIMIT 10)');
  check('impact 未闭合的字符串不会让掩码越界', typeof impact.maskLiterals("DELETE FROM t WHERE a = 'unclosed") === 'string');
  // 端到端：在真实 SQLite 上跑一次预检，行数必须与实际删除数一致
  const impactDb = new (require('better-sqlite3') || Object)(':memory:');
  impactDb.exec('CREATE TABLE imp(id INTEGER PRIMARY KEY, v INTEGER)');
  const insertImp = impactDb.prepare('INSERT INTO imp(v) VALUES (?)');
  for (let i = 1; i <= 25; i++) insertImp.run(i);
  const impactPreview = await impact.preview('DELETE FROM imp WHERE v > 10', {
    splitStatements: safety.splitStatements,
    runCount: async (countSql) => [{ rows: [impactDb.prepare(countSql).get()] }],
  });
  const actuallyDeleted = impactDb.prepare('DELETE FROM imp WHERE v > 10').run().changes;
  check('impact 预估行数与实际影响行数一致',
    impactPreview.length === 1 && impactPreview[0].rows === 15 && actuallyDeleted === 15);
  impactDb.close();
  let safeWhereAccepted = true;
  try { safety.assertWhereFragment("name = 'a;b'"); } catch (e) { safeWhereAccepted = false; }
  check('safety 允许字符串中的分号', safeWhereAccepted);
  let whereFunctionDenied = false;
  try { safety.assertWhereFragment('pg_terminate_backend(123)'); } catch (e) { whereFunctionDenied = /筛选条件/.test(e.message); }
  check('safety 筛选条件拒绝副作用函数', whereFunctionDenied);
  let qualifiedFunctionDenied = false;
  try { safety.assertWhereFragment('public.count() > 0'); } catch (e) { qualifiedFunctionDenied = /筛选条件/.test(e.message); }
  check('safety 筛选条件拒绝可伪装内建函数的限定名', qualifiedFunctionDenied);
  let unicodeFunctionDenied = false;
  try { safety.assertWhereFragment('危险()'); } catch (e) { unicodeFunctionDenied = /筛选条件/.test(e.message); }
  check('safety 筛选条件拒绝非 ASCII 自定义函数', unicodeFunctionDenied);
  let customOperatorDenied = false;
  try { safety.assertWhereFragment('1 OPERATOR(public.danger) 2'); } catch (e) { customOperatorDenied = /筛选条件/.test(e.message); }
  check('safety 筛选条件拒绝显式自定义运算符', customOperatorDenied);
  let explainInjectionDenied = false;
  try { safety.assertReadOnlyQuery('SELECT 1; DROP TABLE users'); } catch (e) { explainInjectionDenied = /单条只读/.test(e.message); }
  check('safety 执行计划拒绝附加 SQL', explainInjectionDenied);
  check('safety 生产标记降级必须审批', safety.describe('conn.save', { ...prodConn, env: 'dev' }).required === true);
  check('safety 生产会话终止必须审批', safety.describe('db.killProcesses', { connId: prodConn.id, pids: [1, 2] }).required === true);
  check('safety 从生产源生成同步脚本必须审批', safety.describe('dba.dataSync', {
    srcConnId: prodConn.id, dstConnId: devConn.id, mode: 'script', file: 'sync.sql',
  }).required === true);
  let wrongConfirm = false;
  try { safety.issue(sender, 'db.query', prodPayload, '错误连接名'); } catch (e) { wrongConfirm = /不匹配/.test(e.message); }
  check('safety 拒绝错误连接名', wrongConfirm);
  const approval = safety.issue(sender, 'db.query', prodPayload, '生产自检');
  safety.consume(sender, 'db.query', { ...prodPayload, approvalToken: approval });
  let replayDenied = false;
  try { safety.consume(sender, 'db.query', { ...prodPayload, approvalToken: approval }); } catch (e) { replayDenied = /过期|已使用/.test(e.message); }
  check('safety 令牌单次消费', replayDenied);
  const tamperToken = safety.issue(sender, 'db.query', prodPayload, '生产自检');
  let tamperDenied = false;
  try {
    safety.consume(sender, 'db.query', { ...prodPayload, sql: 'DROP TABLE users', approvalToken: tamperToken });
  } catch (e) { tamperDenied = /内容.*不匹配/.test(e.message); }
  check('safety 拒绝审批后篡改参数', tamperDenied);
  const senderToken = safety.issue(sender, 'db.query', prodPayload, '生产自检');
  let senderDenied = false;
  try { safety.consume({ sender: { id: 202 } }, 'db.query', { ...prodPayload, approvalToken: senderToken }); } catch (e) { senderDenied = /来源不匹配/.test(e.message); }
  check('safety 令牌绑定 Renderer', senderDenied);
  const configBoundToken = safety.issue(sender, 'db.query', prodPayload, '生产自检');
  store.save({ ...prodConn, file: 'prod-moved.db' });
  let configSwapDenied = false;
  try { safety.consume(sender, 'db.query', { ...prodPayload, approvalToken: configBoundToken }); }
  catch (e) { configSwapDenied = /内容.*不匹配/.test(e.message); }
  check('safety 令牌绑定连接配置快照', configSwapDenied);
  const dialogFingerprint = safety.fingerprint('db.query', prodPayload);
  store.save({ ...prodConn, file: 'prod-moved-again.db' });
  let approvalWindowSwapDenied = false;
  try { safety.issue(sender, 'db.query', prodPayload, '生产自检', dialogFingerprint); }
  catch (e) { approvalWindowSwapDenied = /审批期间.*已改变/.test(e.message); }
  check('safety 原生确认窗口期间配置变化不会签发新目标令牌', approvalWindowSwapDenied);
  const approvedInput = path.join(os.tmpdir(), `dbpanda-approved-input-${Date.now()}.csv`);
  fs.writeFileSync(approvedInput, 'id,name\n1,AAAA\n', 'utf8');
  const approvedStat = fs.statSync(approvedInput);
  const importPayload = {
    connId: prodConn.id, file: approvedInput, table: 'users', schema: '', truncate: false,
  };
  const fileBoundToken = safety.issue(sender, 'import.run', importPayload, '生产自检');
  fs.writeFileSync(approvedInput, 'id,name\n1,BBBB\n', 'utf8'); // same byte length
  try { fs.utimesSync(approvedInput, approvedStat.atime, approvedStat.mtime); } catch (e) { /* hash remains authoritative */ }
  let fileContentSwapDenied = false;
  try { safety.consume(sender, 'import.run', { ...importPayload, approvalToken: fileBoundToken }); }
  catch (e) { fileContentSwapDenied = /内容与审批不匹配/.test(e.message); }
  check('safety 文件审批绑定 SHA-256 内容而非仅路径和时间戳', fileContentSwapDenied);
  try { fs.unlinkSync(approvedInput); } catch (e) { /* ignore */ }
  store.remove(prodConn.id);
  store.remove(devConn.id);

  // ---- 查询历史 ----
  const history = require('./history');
  history.clear();
  history.add({ connId: 'c1', connName: '连接A', db: 'db1', sql: 'SELECT 1', ms: 5, ok: true, statements: 1 });
  history.add({ connId: 'c1', connName: '连接A', db: 'db1', sql: 'SELECT bad', ms: 3, ok: false, error: 'no such table', statements: 1 });
  const hl = history.list({});
  check('history 记录', hl.length === 2 && hl[0].sql === 'SELECT bad' && hl[0].ok === false);
  check('history 搜索', history.list({ search: 'bad' }).length === 1);
  history.flushSync();
  check('history 落盘', fs.existsSync(path.join(require('electron').app.getPath('userData'), 'history.json')));
  history.clear();
  check('history 清空', history.list({}).length === 0);

  // ---- SQL 格式化 ----
  const { format } = require('sql-formatter');
  const fmtOut = format('select id,name from users where id=1 and name like \'%a%\'', { language: 'mysql', keywordCase: 'upper' });
  check('sql-formatter 基本', fmtOut.includes('SELECT') && fmtOut.includes('\n') && fmtOut.includes('WHERE'), fmtOut.slice(0, 60));
  const fmtPl = format('select * from dual', { language: 'plsql', keywordCase: 'upper' });
  check('sql-formatter plsql', fmtPl.includes('SELECT'), fmtPl);

  // ---- SSH 主机密钥与隧道（错误路径，不需要真实 SSH 服务器） ----
  const sshHostKeys = require('./sshHostKeys');
  const fakeHostKey = (algorithm, marker) => {
    const name = Buffer.from(algorithm, 'utf8');
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(name.length, 0);
    return Buffer.concat([prefix, name, Buffer.from(marker, 'utf8')]);
  };
  const hostKey1 = fakeHostKey('ssh-ed25519', 'selftest-key-one');
  const hostKey2 = fakeHostKey('ssh-ed25519', 'selftest-key-two');
  const selftestSshHost = `selftest-${process.pid}.invalid`;
  const hostFp = sshHostKeys.fingerprintKey(hostKey1);
  check('ssh 主机密钥生成 OpenSSH 风格 SHA256 指纹', hostFp.algorithm === 'ssh-ed25519'
    && /^SHA256:[A-Za-z0-9+/]+$/.test(hostFp.fingerprint), hostFp);
  check('ssh known-host 规范化主机名', sshHostKeys.endpointId('EXAMPLE.INVALID.', 22022)
    === sshHostKeys.endpointId('example.invalid', 22022));
  let firstPrompt = null;
  const firstTrust = await sshHostKeys.verifyHostKey(selftestSshHost, 22022, hostKey1, {
    confirm: async (details) => { firstPrompt = details; return true; },
  });
  check('ssh 首次连接须确认后才持久信任', firstTrust.accepted && firstTrust.status === 'new'
    && firstPrompt && firstPrompt.status === 'new'
    && sshHostKeys.getKnownHost(selftestSshHost, 22022).fingerprint === hostFp.fingerprint);
  let repeatedPrompt = false;
  const repeatedTrust = await sshHostKeys.verifyHostKey(selftestSshHost.toUpperCase() + '.', 22022, hostKey1, {
    confirm: async () => { repeatedPrompt = true; return false; },
  });
  check('ssh 已知相同指纹自动校验', repeatedTrust.accepted && repeatedTrust.status === 'trusted' && !repeatedPrompt);
  const changedRejected = await sshHostKeys.verifyHostKey(selftestSshHost, 22022, hostKey2, {
    confirm: async (details) => details.status !== 'changed',
  });
  check('ssh 已变更指纹默认拒绝且不覆盖旧记录', !changedRejected.accepted
    && changedRejected.status === 'changed'
    && sshHostKeys.getKnownHost(selftestSshHost, 22022).fingerprint === hostFp.fingerprint);
  const changedAccepted = await sshHostKeys.verifyHostKey(selftestSshHost, 22022, hostKey2, {
    confirm: async (details) => details.status === 'changed',
  });
  check('ssh 已核验的变更指纹可显式更新', changedAccepted.accepted && changedAccepted.status === 'changed'
    && sshHostKeys.getKnownHost(selftestSshHost, 22022).fingerprint
      === sshHostKeys.fingerprintKey(hostKey2).fingerprint);

  const { openTunnel } = require('./tunnel');
  let tunErr = null;
  try {
    await openTunnel({ host: '127.0.0.1', port: 1, user: 'x', authType: 'password', password: 'y' }, 'db', 3306);
  } catch (e) { tunErr = e; }
  check('tunnel 连接失败报错', tunErr !== null && /SSH 连接失败/.test(tunErr.message), tunErr && tunErr.message);
  let tunErr2 = null;
  try {
    await openTunnel({ host: 'h', port: 22, user: 'x', authType: 'key', keyFile: 'Z:\\not\\exist\\id_rsa' }, 'db', 3306);
  } catch (e) { tunErr2 = e; }
  check('tunnel 私钥缺失报错', tunErr2 !== null && /读取私钥文件失败/.test(tunErr2.message));
  let tunErr3 = null;
  try {
    await openTunnel({ host: '', user: 'x' }, 'db', 3306);
  } catch (e) { tunErr3 = e; }
  check('tunnel 缺主机报错', tunErr3 !== null && /SSH 主机未填写/.test(tunErr3.message));

  // ---- 保存的查询 ----
  const queries = require('./queries');
  const q1 = queries.save({ connId: 'cA', name: '查询一', sql: 'SELECT 1' });
  const q2 = queries.save({ connId: 'cA', name: '查询一', sql: 'SELECT 2' }); // 重名自动加序号
  queries.save({ connId: 'cB', name: '其他连接', sql: 'SELECT 3' });
  check('queries 保存与重名', q1.name === '查询一' && q2.name === '查询一 (2)');
  check('queries 按连接隔离', queries.list('cA').length === 2 && queries.list('cB').length === 1);
  const q1b = queries.save({ id: q1.id, connId: 'cA', name: '查询一改', sql: 'SELECT 11' });
  check('queries 更新', q1b.name === '查询一改' && queries.list('cA').find((x) => x.id === q1.id).sql === 'SELECT 11');
  queries.rename(q2.id, '改名');
  check('queries 重命名', queries.list('cA').some((x) => x.name === '改名'));
  queries.remove(q1.id);
  queries.remove(q2.id);
  check('queries 删除', queries.list('cA').length === 0);
  for (const q of queries.list('cB')) queries.remove(q.id);

  // ---- 列级补全（SQLite 全库列清单） ----
  const file3 = path.join(os.tmpdir(), `dbconnect-cols-${Date.now()}.db`);
  const ad3 = new SQLiteAdapter({ id: 'c', type: 'sqlite', file: file3 });
  await ad3.connect();
  await ad3.runScript('main', 'CREATE TABLE aa (x INT, y TEXT); CREATE TABLE bb (z REAL)');
  const allCols = await ad3.listAllColumns('main');
  check('listAllColumns', allCols.aa && allCols.aa.join(',') === 'x,y' && allCols.bb[0] === 'z', allCols);
  let cancelErr = null;
  try { await ad3.cancel(); } catch (e) { cancelErr = e; }
  check('sqlite cancel 提示不支持', cancelErr !== null && /不支持取消/.test(cancelErr.message));
  await ad3.close();
  try { fs.unlinkSync(file3); } catch (e) { /* ignore */ }

  // mysql cancel 无活动会话时静默返回
  let myCancelOk = true;
  try { await my.cancel(); } catch (e) { myCancelOk = false; }
  check('mysql cancel 空闲安全', myCancelOk);

  // 逐请求取消注册表：取消 A 不得污染同一连接上并行的 B。
  const requestRegistry = new SQLiteAdapter({});
  const requestA = requestRegistry._beginRequest({ requestId: 'request-a' });
  const requestB = requestRegistry._beginRequest({ requestId: 'request-b' });
  const handleA = { id: 'a' }, handleB = { id: 'b' };
  requestRegistry._trackRequestHandle(handleA, requestA);
  requestRegistry._trackRequestHandle(handleB, requestB);
  requestRegistry._markRequestCancelled(requestA);
  check('cancel 精确标记单个请求', requestRegistry._requestStates.get(requestA).cancelled === true
    && requestRegistry._requestStates.get(requestB).cancelled === false);
  check('cancel 精确索引活动句柄', requestRegistry._requestHandlesFor(requestA)[0] === handleA
    && requestRegistry._requestHandlesFor(requestB)[0] === handleB);
  let onlyACancelled = false;
  try { requestRegistry._assertRequestActive(requestA); } catch (e) { onlyACancelled = e.code === 'QUERY_CANCELED'; }
  let bStillActive = true;
  try { requestRegistry._assertRequestActive(requestB); } catch (e) { bStillActive = false; }
  check('cancel A 不影响 B', onlyACancelled && bStillActive);
  requestRegistry._untrackRequestHandle(handleA, requestA);
  requestRegistry._untrackRequestHandle(handleB, requestB);
  requestRegistry._endRequest(requestA);
  requestRegistry._endRequest(requestB);
  check('cancel 请求结束后清理注册表', requestRegistry._requestStates.size === 0
    && requestRegistry._requestHandles.size === 0 && requestRegistry._activeRequestHandles.size === 0);
  const queuedRegistry = new SQLiteAdapter({});
  const queuedId = queuedRegistry._beginRequest({ requestId: 'queued-request' });
  let resolveAcquire;
  let lateReleased = false;
  const queuedAcquire = queuedRegistry._acquireForRequest(
    () => new Promise((resolve) => { resolveAcquire = resolve; }),
    () => { lateReleased = true; },
    queuedId,
  );
  await Promise.resolve();
  queuedRegistry._markRequestCancelled(queuedId);
  let queuedCancelled = false;
  try { await queuedAcquire; } catch (e) { queuedCancelled = e.code === 'QUERY_CANCELED'; }
  check('cancel 可立即结束连接池排队请求', queuedCancelled);
  resolveAcquire({ id: 'late-connection' });
  await new Promise((resolve) => setImmediate(resolve));
  check('cancel 自动释放晚到连接', lateReleased);
  queuedRegistry._endRequest(queuedId);

  // ---- 对象覆盖面 ----
  check('base objectCaps 默认关闭', Object.values(new SQLiteAdapter({}).objectCaps).filter(Boolean).length === 1); // 仅 triggers
  check('mysql objectCaps', my.objectCaps.routines && my.objectCaps.triggers && my.objectCaps.events && my.objectCaps.users && !my.objectCaps.sequences);
  check('mysql dropUserSql', my.dropUserSql('u1', 'localhost') === "DROP USER 'u1'@'localhost'");
  check('pg dropTriggerSql', pgA.dropTriggerSql('d', 'public', 'trg', 't1') === 'DROP TRIGGER "trg" ON "public"."t1"');
  check('ob 无事件', new (require('./db/oceanbase').OceanBaseAdapter)({}).objectCaps.events === false);

  // SQLite 触发器全链路
  const file4 = path.join(os.tmpdir(), `dbconnect-trg-${Date.now()}.db`);
  const ad4 = new SQLiteAdapter({ id: 't4', type: 'sqlite', file: file4 });
  await ad4.connect();
  await ad4.runScript('main', `
    CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT, at TEXT);
    CREATE TRIGGER trg_at AFTER INSERT ON logs BEGIN UPDATE logs SET at = datetime('now') WHERE id = NEW.id; END;
  `);
  const trgs = await ad4.listTriggers('main');
  check('sqlite listTriggers', trgs.length === 1 && trgs[0].name === 'trg_at' && trgs[0].table === 'logs', trgs);
  const trgDdl = await ad4.objectDdl('main', null, 'TRIGGER', 'trg_at');
  check('sqlite trigger ddl', /CREATE TRIGGER trg_at/i.test(trgDdl), trgDdl);
  await ad4.runScript('main', "INSERT INTO logs (msg) VALUES ('x')");
  const trgFired = await ad4.runScript('main', 'SELECT at FROM logs WHERE id = 1');
  check('sqlite trigger 生效', trgFired[0].rows[0][0] !== null);
  await ad4.action('main', { action: 'dropTrigger', name: 'trg_at', table: 'logs' });
  check('sqlite dropTrigger', (await ad4.listTriggers('main')).length === 0);
  await ad4.close();
  try { fs.unlinkSync(file4); } catch (e) { /* ignore */ }

  // 存储过程整段执行启发式（MySQL 方言：过程体内分号不拆分）
  const procSql = 'CREATE PROCEDURE p1(IN x INT)\nBEGIN\n  SELECT x;\n  SELECT x + 1;\nEND';
  let capturedStmts = null;
  const fakeMy = new MySQLAdapter({});
  fakeMy.withSession = async (_db, fn) => fn(async (s) => { (capturedStmts = capturedStmts || []).push(s); return { affected: 0 }; });
  await fakeMy.runScript('d1', procSql);
  check('mysql 过程整段执行', capturedStmts && capturedStmts.length === 1 && capturedStmts[0].includes('SELECT x + 1'), capturedStmts && capturedStmts.length);
  capturedStmts = null;
  await fakeMy.runScript('d1', `${procSql};\nSELECT 9`);
  check('mysql 过程后续语句继续执行', capturedStmts && capturedStmts.length === 2
    && /CREATE PROCEDURE/.test(capturedStmts[0]) && capturedStmts[1] === 'SELECT 9', capturedStmts);
  capturedStmts = null;
  await fakeMy.runScript('d1', 'SELECT 1; SELECT 2');
  check('mysql 普通语句仍拆分', capturedStmts && capturedStmts.length === 2);

  // 混合脚本中的过程体感知拆分
  const mixed = splitSql(
    "CREATE TABLE a (x INT); CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE a SET x = 1; UPDATE a SET x = 2; END; SELECT 1",
    'sqlite');
  check('split 触发器体感知', mixed.length === 3 && /END$/i.test(mixed[1]) && mixed[2] === 'SELECT 1', mixed.map((s) => s.slice(0, 30)));

  // ---- DBA 工具：类型映射 / BLOB 字面量 / 传输 / 转储回环 ----
  const transfer = require('./transfer');
  const srcModel = {
    table: 'tt', comment: '', options: '',
    columns: [
      { name: 'id', origName: 'id', type: 'int', length: '', scale: '', notNull: true, pk: true, autoInc: false, def: '', comment: '' },
      { name: 'flag', origName: 'flag', type: 'tinyint', length: '1', scale: '', notNull: false, pk: false, autoInc: false, def: '', comment: '' },
      { name: 'body', origName: 'body', type: 'longtext', length: '', scale: '', notNull: false, pk: false, autoInc: false, def: '', comment: '' },
      { name: 'created', origName: 'created', type: 'datetime', length: '', scale: '', notNull: false, pk: false, autoInc: false, def: '', comment: '' },
      { name: 'amount', origName: 'amount', type: 'decimal', length: '10', scale: '2', notNull: false, pk: false, autoInc: false, def: '', comment: '' },
    ],
    indexes: [],
  };
  const trPg = ddl.translateModel(srcModel, 'mysql', 'postgres').model;
  check('类型映射 mysql→pg',
    trPg.columns[1].type === 'boolean' && trPg.columns[2].type === 'text' &&
    trPg.columns[3].type === 'timestamp' && trPg.columns[4].type === 'numeric' && trPg.columns[4].length === '10', trPg.columns.map((c) => c.type));
  const trMs = ddl.translateModel(srcModel, 'mysql', 'mssql').model;
  check('类型映射 mysql→mssql', trMs.columns[2].type === 'nvarchar' && trMs.columns[2].length === 'max' && trMs.columns[3].type === 'datetime2', trMs.columns.map((c) => `${c.type}(${c.length})`));
  const trLite = ddl.translateModel(srcModel, 'mysql', 'sqlite').model;
  check('类型映射 mysql→sqlite', trLite.columns[0].type === 'INTEGER' && trLite.columns[2].type === 'TEXT');
  check('同方言不变', ddl.translateModel(srcModel, 'mysql', 'mysql').model.columns[2].type === 'longtext');

  const buf = Buffer.from([0x01, 0xab, 0xff]);
  check('blob mysql', my.blobLiteral(buf) === '0x01abff');
  check('blob pg', pgA.blobLiteral(buf) === "'\\x01abff'");
  check('blob sqlite', new SQLiteAdapter({}).blobLiteral(buf) === "X'01abff'");
  check('blob oracle', obo.blobLiteral(buf) === "HEXTORAW('01abff')");
  check('blob clickhouse', ch.blobLiteral(buf) === "unhex('01abff')");
  check('valueLiteral 混合', transfer.valueLiteral(my, null) === 'NULL'
    && transfer.valueLiteral(my, 12.5) === '12.5'
    && transfer.valueLiteral(my, buf) === '0x01abff'
    && transfer.valueLiteral(my, "a'b\\c") === "_utf8mb4 X'6127625c63'");
  check('ClickHouse 复杂值字面量',
    transfer.valueLiteral(ch, [1, 'x', null], 'Array(String)') === "[1, 'x', NULL]"
    && transfer.valueLiteral(ch, { key: 'value' }, 'Map(String, String)') === "map('key', 'value')"
    && transfer.valueLiteral(ch, { key: 1 }, 'JSON') === "'{\"key\":1}'");

  // ---- 达梦 DM（Oracle 兼容方言，dmdb 纯 JS 驱动）----
  //
  // 达梦没有公开镜像，无法真机验证。能离线验的是两件事：
  //   1. 它确实复用了 oracleBase 的 Oracle 方言（引号、字面量、限定名、ROWNUM 分页）
  //   2. 连接串的构造——这是读驱动源码 + 实测 Node url.parse 得出的两个坑，
  //      写错的直接后果就是"连不上"或"用错误的密码去认证"
  {
    const { DMAdapter } = require('./db/dm');
    const { OracleBaseAdapter } = require('./db/oracleBase');
    const dm = new DMAdapter({ host: 'h', user: 'SYSDBA', password: 'p' });

    check('dm 注册', createAdapter({ type: 'dm', host: 'x' }) instanceof DMAdapter);
    check('dm 复用 Oracle 方言基类', dm instanceof OracleBaseAdapter);
    check('dm 方言为 oracle', dm.dialect === 'oracle');
    check('dm quoteIdent 用双引号', dm.quoteIdent('a"b') === '"a""b"');
    check('dm literal 无反斜杠转义', dm.literal("a\b'c") === "'a\b''c'");
    check('dm 限定名', dm.qualify('SCOTT', null, 'EMP') === '"SCOTT"."EMP"');
    const paged = dm.pageSql('SELECT * FROM "T"', ' ORDER BY "ID" ASC', 100, 200);
    check('dm ROWNUM 分页', paged.includes('ROWNUM <= 300') && paged.includes('"RN__" > 200'), paged);

    // 连接串：密码含 @ 必须转义，否则 url.parse 会把 host 切错
    const at = new DMAdapter({ host: '10.0.0.5', port: 5237, user: 'SYSDBA', password: 'My@Pass' });
    check('dm 连接串对密码做 percent 转义',
      at._connectString() === 'dm://SYSDBA:My%40Pass@10.0.0.5:5237', at._connectString());
    check('dm 连接串使用默认端口 5236',
      new DMAdapter({ host: 'h', user: 'u', password: 'p' })._connectString().endsWith(':5236'));

    // 密码含冒号：dmdb 按 auth.split(':') 取值，必然截断且转义救不了，
    // 必须提前拦下并说明原因，而不是拿错误的密码去认证
    let colonBlocked = null;
    try { new DMAdapter({ host: 'h', user: 'u', password: 'has:colon' })._connectString(); }
    catch (e) { colonBlocked = e.message; }
    check('dm 含冒号的密码被提前拦截并说明原因',
      colonBlocked && /冒号/.test(colonBlocked) && /截断/.test(colonBlocked), colonBlocked);

    // 事务哨兵不得发往服务端
    const sent = [];
    const fakeConn = {
      __dbpandaInTxn: false,
      execute: async (sql) => { sent.push(sql); return { rowsAffected: 0 }; },
    };
    await dm._run(fakeConn, '--dbpanda:dm-txn-begin');
    check('dm 事务开始哨兵只翻转标记、不发语句',
      sent.length === 0 && fakeConn.__dbpandaInTxn === true, sent);
    await dm._run(fakeConn, '--dbpanda:dm-txn-end');
    check('dm 事务结束哨兵同理',
      sent.length === 0 && fakeConn.__dbpandaInTxn === false, sent);
  }

  // ---- StarRocks / Doris：CONNECT_ATTRS 必须摘掉 ----
  //
  // 真机验证抓到的致命 bug：mysql2 默认在握手响应里带连接属性
  // （_client_name / _client_version），StarRocks / Doris 的 FE 解析不了就**直接关闭连接**。
  // 表现是 "Connection lost: The server closed the connection."，发生在握手之后、
  // 认证完成之前，报错里完全看不出原因——不修的话这两种类型 100% 连不上。
  {
    const { MySQLAdapter } = require('./db/mysql');
    const { StarRocksAdapter } = require('./db/starrocks');
    const { DorisAdapter } = require('./db/doris');

    check('mysql 默认不动能力位',
      Object.keys(new MySQLAdapter({}).extraPoolOptions()).length === 0,
      new MySQLAdapter({}).extraPoolOptions());
    check('starrocks 摘掉 CONNECT_ATTRS',
      new StarRocksAdapter({}).extraPoolOptions().flags === '-CONNECT_ATTRS',
      new StarRocksAdapter({}).extraPoolOptions());
    check('doris 继承同一处理',
      new DorisAdapter({}).extraPoolOptions().flags === '-CONNECT_ATTRS',
      new DorisAdapter({}).extraPoolOptions());
    // 只摘这一个：其它能力位是逐个二分确认过不需要动的，别顺手多摘
    check('不误伤其它能力位',
      !/SESSION_TRACK|QUERY_ATTRIBUTES|PLUGIN_AUTH/.test(
        new StarRocksAdapter({}).extraPoolOptions().flags),
      new StarRocksAdapter({}).extraPoolOptions().flags);
  }

  // ---- openGauss：PG 9.2 内核缺的两样东西 ----
  //
  // 两条都是真机验证撞出来的，且后果都比"某个节点加载失败"严重：
  //   1. WITH ORDINALITY 是 PG 9.4 才有的语法，openGauss（9.2.4 内核）直接语法错误，
  //      导致**任何表的结构都打不开**。
  //   2. openGauss 没实现 DISCARD，父类归池前执行 DISCARD ALL 会让每条会话都被判为
  //      污染并销毁，连接池完全失效且每次操作刷一条警告。
  {
    const { PostgresAdapter } = require('./db/postgres');
    const { OpenGaussAdapter } = require('./db/opengauss');

    check('pg 默认会话重置语句是 DISCARD ALL',
      new PostgresAdapter({}).sessionResetSql() === 'DISCARD ALL');
    check('opengauss 不用 DISCARD（它没实现）',
      !/DISCARD/i.test(new OpenGaussAdapter({}).sessionResetSql()),
      new OpenGaussAdapter({}).sessionResetSql());

    // 9.4 以下必须走不含 WITH ORDINALITY 的旧写法
    const legacy = new PostgresAdapter({});
    legacy.serverVersionNum = 90204;
    const legacySql = [];
    legacy._q = async (db, sql, params) => {
      legacySql.push(sql);
      if (/FROM pg_index/.test(sql)) {
        return [{
          name: 'idx_a', indisunique: true, indisprimary: false, indnatts: 2,
          has_expression: false, has_predicate: false, def: 'CREATE INDEX ...', indkey: '2 1',
        }];
      }
      return [{ attnum: 1, attname: 'id' }, { attnum: 2, attname: 'note' }];
    };
    const legacyRows = await legacy._indexRows('d', 'gaussdb', 't');
    check('pg 9.2 上不发出 WITH ORDINALITY',
      legacySql.every((sql) => !/WITH ORDINALITY/i.test(sql)), legacySql.length);
    check('pg 9.2 上按 indkey 顺序在客户端展开列',
      legacyRows.map((r) => r.col).join(',') === 'note,id',
      legacyRows.map((r) => r.col));
    check('pg 9.2 上列序号从 1 递增',
      legacyRows.map((r) => r.ord).join(',') === '1,2', legacyRows.map((r) => r.ord));
    check('pg 9.2 上不谎报 INCLUDE 列',
      legacyRows.every((r) => r.has_include === false));

    // 新版本仍走首选写法
    const modern = new PostgresAdapter({});
    modern.serverVersionNum = 160000;
    let modernSql = null;
    modern._q = async (db, sql) => { modernSql = sql; return []; };
    await modern._indexRows('d', 'public', 't');
    check('pg 9.4+ 仍使用 WITH ORDINALITY 的首选写法',
      /WITH ORDINALITY/i.test(modernSql || ''), modernSql && modernSql.slice(0, 60));

    // 版本号未知时先试首选写法，失败再降级——中间件后面版本号可能取不到
    const unknown = new PostgresAdapter({});
    unknown.serverVersionNum = 0;
    const tried = [];
    unknown._q = async (db, sql) => {
      tried.push(/WITH ORDINALITY/i.test(sql) ? 'modern' : 'legacy');
      if (/WITH ORDINALITY/i.test(sql)) throw new Error('syntax error at or near "."');
      if (/FROM pg_index/.test(sql)) return [];
      return [];
    };
    await unknown._indexRows('d', 'public', 't');
    check('pg 版本号未知时首选写法失败会自动降级',
      tried[0] === 'modern' && tried.includes('legacy'), tried);
  }

  // ---- TiDB：取消查询必须下发服务端 KILL ----
  //
  // 真机验证发现的坑：父类（MySQL）靠销毁客户端 socket 中断查询，这在 MySQL 上有效，
  // 但在 TiDB 上语句仍会在服务端跑到自然结束——8 秒的 SLEEP 要等满 8 秒，
  // 最后只得到一句「执行结果未知」，等于「停止查询」什么也没停下。
  // TiDB 是分布式的，必须用 KILL TIDB QUERY 按全局 connection id 路由到正确节点。
  {
    const { TiDBAdapter } = require('./db/tidb');
    const td = new TiDBAdapter({});
    const issued = [];
    td.pool = { query: async (sql) => { issued.push(sql); } };
    td._requestHandlesFor = () => [{ threadId: 2097190 }];
    td._markRequestCancelled = () => {};
    await td.cancel('req-1');
    check('tidb 取消时下发 KILL TIDB QUERY 而不是只销毁 socket',
      issued.some((sql) => /^KILL TIDB QUERY 2097190$/.test(sql)), issued);

    // 语法不被识别时要退回标准写法，不能让取消整个失效
    const legacy = new TiDBAdapter({});
    const legacyIssued = [];
    legacy.pool = { query: async (sql) => {
      legacyIssued.push(sql);
      if (/KILL TIDB/.test(sql)) throw new Error("You have an error in your SQL syntax");
    } };
    legacy._requestHandlesFor = () => [{ threadId: 42 }];
    legacy._markRequestCancelled = () => {};
    await legacy.cancel('req-2');
    check('tidb KILL TIDB 不被识别时退回 KILL QUERY',
      legacyIssued.some((sql) => /^KILL QUERY 42$/.test(sql)), legacyIssued);
  }

  // ---- MongoDB（非关系型，只读浏览）----
  //
  // 不连真实实例也能验的：命令解析、只读边界、BSON 值转换。
  // 只读边界尤其重要——它是产品承诺，解析器放过一个写操作就等于承诺失效。
  {
    const { MongoDBAdapter } = require('./db/mongodb');
    const mg = new MongoDBAdapter({ host: 'x' });

    check('mongodb 注册', createAdapter({ type: 'mongodb', host: 'x' }) instanceof MongoDBAdapter);
    check('mongodb 方言', mg.dialect === 'mongodb');
    check('mongodb 网格只读', !!mg.readonlyReason);
    check('mongodb 禁用表设计器', !!mg.designerReason);
    check('mongodb 不支持事务', mg.transactionSupport.supported === false);
    check('mongodb 无对象节点', Object.values(mg.objectCaps).every((v) => v === false), mg.objectCaps);

    // 命令解析
    const find = mg._parseCommand('orders.find({"status":"paid"}, {"limit":10})');
    check('mongodb 解析 find 与两个参数',
      find.collection === 'orders' && find.op === 'find'
      && find.args[0].status === 'paid' && find.args[1].limit === 10, find);
    const agg = mg._parseCommand('orders.aggregate([{"$group":{"_id":"$city"}}])');
    check('mongodb 解析 aggregate 管道',
      agg.op === 'aggregate' && Array.isArray(agg.args[0]) && agg.args[0][0].$group, agg);
    check('mongodb 允许 db. 前缀',
      mg._parseCommand('db.orders.countDocuments({})').collection === 'orders');
    check('mongodb 允许带点号的集合名',
      mg._parseCommand('log.events.find({})').collection === 'log.events');
    check('mongodb 允许无参数调用',
      mg._parseCommand('orders.estimatedDocumentCount()').args.length === 0);

    // 只读边界：写操作必须在解析阶段就被拒
    const writeOps = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany',
      'drop', 'replaceOne', 'findOneAndUpdate', 'findOneAndDelete', 'bulkWrite', 'createIndex', 'renameCollection'];
    let allRefused = true;
    let leaked = null;
    for (const op of writeOps) {
      try { mg._parseCommand(`orders.${op}({})`); allRefused = false; leaked = leaked || op; }
      catch (e) { /* 预期被拒 */ }
    }
    check('mongodb 写操作全部被拒', allRefused, leaked && ('放行了 ' + leaked));

    let readsOk = true;
    let wrongly = null;
    for (const op of ['find', 'aggregate', 'countDocuments', 'distinct', 'estimatedDocumentCount']) {
      try { mg._parseCommand(`orders.${op}()`); }
      catch (e) { readsOk = false; wrongly = wrongly || op; }
    }
    check('mongodb 只读操作正常放行', readsOk, wrongly && ('误拒了 ' + wrongly));

    // 非法输入要给出可操作的提示，而不是抛底层异常
    let badSyntax = null;
    try { mg._parseCommand('SELECT * FROM orders'); } catch (e) { badSyntax = e.message; }
    check('mongodb 非命令形式给出用法提示',
      badSyntax && /支持的形式/.test(badSyntax), badSyntax);
    let badJson = null;
    try { mg._parseCommand('orders.find({status:"paid"})'); } catch (e) { badJson = e.message; }
    check('mongodb 非严格 JSON 明确指出键要加双引号',
      badJson && /双引号/.test(badJson), badJson);

    // BSON 值转换
    check('mongodb 原始类型直出',
      mg._cellValue('a') === 'a' && mg._cellValue(3) === 3 && mg._cellValue(true) === true);
    check('mongodb null 保持 null', mg._cellValue(null) === null && mg._cellValue(undefined) === null);
    check('mongodb 嵌套对象转 JSON 文本',
      mg._cellValue({ a: { b: 1 } }) === '{"a":{"b":1}}', mg._cellValue({ a: { b: 1 } }));
    check('mongodb 数组转 JSON 文本',
      mg._cellValue([1, 2]) === '[1,2]', mg._cellValue([1, 2]));
    {
      const { ObjectId } = require('mongodb');
      const oid = new ObjectId('507f1f77bcf86cd799439011');
      check('mongodb ObjectId 转十六进制字符串',
        mg._cellValue(oid) === '507f1f77bcf86cd799439011', mg._cellValue(oid));
    }

    // 聚合管道里的写阶段必须拦掉——$out / $merge 会把结果写进集合
    {
      const fake = new MongoDBAdapter({ host: 'x' });
      fake.client = { db: () => ({ collection: () => ({ aggregate: () => ({ toArray: async () => [] }) }) }) };
      let outBlocked = false;
      try { await fake._runCommand('d', 'orders.aggregate([{"$out":"copy"}])'); }
      catch (e) { outBlocked = /只读/.test(e.message) && /\$out/.test(e.message); }
      check('mongodb 聚合管道的 $out 被拦截', outBlocked);
      let mergeBlocked = false;
      try { await fake._runCommand('d', 'orders.aggregate([{"$merge":"copy"}])'); }
      catch (e) { mergeBlocked = /只读/.test(e.message); }
      check('mongodb 聚合管道的 $merge 被拦截', mergeBlocked);
    }

    // 对象操作
    let mgAction = false;
    try { await mg.action('d', { action: 'dropTable', table: 't' }); }
    catch (e) { mgAction = /只读/.test(e.message) && /Compass/.test(e.message); }
    check('mongodb 对象操作被拒并指向 Compass', mgAction);

    // 导出扩展点：必须用 _id 续传而不是 skip（skip 在大集合上是 O(n)）
    check('mongodb 提供非 SQL 导出扩展点', typeof mg.fetchTablePage === 'function');
    {
      const seen = [];
      const fake = new MongoDBAdapter({ host: 'x' });
      fake._inferColumns = async () => ({ columns: [{ name: '_id' }, { name: 'n' }], sampled: 0 });
      let batch = 0;
      fake.client = { db: () => ({ collection: () => ({
        find: (filter) => { seen.push(filter); batch++; return { toArray: async () => (
          batch === 1 ? [{ _id: 1, n: 'a' }, { _id: 2, n: 'b' }] : []
        ) }; },
      }) }) };
      const p1 = await fake.fetchTablePage({ db: 'd', table: 't', limit: 2 });
      check('mongodb 首页不带游标条件',
        Object.keys(seen[0]).length === 0, seen[0]);
      check('mongodb 首页返回最后一条的 _id 作为续传令牌',
        p1.next && p1.next.afterId === 2, p1.next);
      const p2 = await fake.fetchTablePage({ db: 'd', table: 't', limit: 2, next: p1.next });
      check('mongodb 续传用 _id > 上次而不是 skip',
        seen[1] && seen[1]._id && seen[1]._id.$gt === 2, seen[1]);
      check('mongodb 取完后 next 为 null', p2.next === null, p2.next);
    }
  }

  // ---- Elasticsearch / OpenSearch（非关系型，只读浏览）----
  //
  // 不连真实集群也能验的几件事：mapping 展平、深翻页拦截、错误翻译、
  // 以及 ES 与 OpenSearch 两种不同的 SQL 响应结构。
  {
    const { ElasticsearchAdapter } = require('./db/elasticsearch');
    const es = new ElasticsearchAdapter({ host: 'x' });

    check('es 注册', createAdapter({ type: 'elasticsearch', host: 'x' }) instanceof ElasticsearchAdapter);
    check('es 方言', es.dialect === 'elasticsearch');
    check('es 网格只读', !!es.readonlyReason);
    check('es 禁用表设计器', !!es.designerReason);
    check('es 不支持事务', es.transactionSupport.supported === false);

    // mapping 展平：嵌套字段要变成 a.b.c
    const flat = es._flattenMapping({
      title: { type: 'text' },
      user: { properties: { name: { type: 'keyword' }, addr: { properties: { city: { type: 'keyword' } } } } },
    });
    const names = flat.map((c) => c.name).sort();
    check('es 嵌套 mapping 展平为点号路径',
      names.join(',') === 'title,user.addr.city,user.name', names);

    // 按路径取值
    check('es 按路径取嵌套值',
      es._pick({ user: { addr: { city: '杭州' } } }, 'user.addr.city') === '杭州');
    check('es 路径缺失返回 null', es._pick({ a: 1 }, 'x.y.z') === null);
    check('es 对象值转 JSON 文本',
      es._pick({ tags: ['a', 'b'] }, 'tags') === '["a","b"]',
      es._pick({ tags: ['a', 'b'] }, 'tags'));

    // 深翻页：ES 的 from+size 上限必须提前拦下并说清怎么办，
    // 而不是把 ES 的原始报错甩给用户
    es.maxResultWindow = 10000;
    let windowBlocked = false;
    try {
      await es.tableData('c', { table: 't', page: 21, pageSize: 500 });
    } catch (e) {
      windowBlocked = /max_result_window/.test(e.message) && /导出不受此限制|整表导出不受此限制/.test(e.message);
    }
    check('es 深翻页超限时明确拦截并给出出路', windowBlocked);

    // 错误翻译
    const authErr = es._errorText(401, { error: { type: 'security_exception', reason: 'missing auth' } }, '');
    check('es 401 翻译为权限提示',
      /拒绝访问/.test(authErr) && /用户名\/密码/.test(authErr), authErr);
    const parseErr = es._errorText(400, {
      error: { type: 'parsing_exception', root_cause: [{ reason: 'line 1:8: mismatched input' }] },
    }, '');
    check('es 语法错误带出 root_cause 的原因',
      /mismatched input/.test(parseErr), parseErr);

    // 两种发行版的 SQL 响应结构
    const esLike = { columns: [{ name: 'a', type: 'text' }], rows: [['x']] };
    const osLike = { schema: [{ name: 'a', type: 'text' }], datarows: [['x']] };
    es._request = async () => esLike;
    const r1 = await es._runSql('SELECT 1');
    check('es 解析 Elasticsearch 的 columns/rows',
      r1.columns[0].name === 'a' && r1.rows[0][0] === 'x', r1);
    es._request = async () => osLike;
    const r2 = await es._runSql('SELECT 1');
    check('es 解析 OpenSearch 的 schema/datarows',
      r2.columns[0].name === 'a' && r2.rows[0][0] === 'x', r2);

    // 发行版识别决定 SQL 端点
    const os = new ElasticsearchAdapter({ host: 'x' });
    os._request = async () => ({ cluster_name: 'c1', version: { number: '2.11.0', distribution: 'opensearch' } });
    await os.connect();
    check('opensearch 识别与端点',
      os.isOpenSearch === true && os.sqlPath.includes('_plugins/_sql')
      && /^OpenSearch 2\.11\.0$/.test(os.serverVersion), { p: os.sqlPath, v: os.serverVersion });
    // format 参数在两边含义相反（真机撞出来的）：
    //   ES 的 ?format=json 给 {columns, rows}；
    //   OpenSearch 的 ?format=json 是"返回 ES 原生 DSL 响应"，要 jdbc 才给 {schema, datarows}。
    // 用错时 HTTP 200、有响应体，但解析出来空列空行，不报任何错——极难发现。
    check('opensearch 必须用 format=jdbc 而非 json',
      /format=jdbc/.test(os.sqlPath) && !/format=json/.test(os.sqlPath), os.sqlPath);
    const es8 = new ElasticsearchAdapter({ host: 'x' });
    es8._request = async () => ({ cluster_name: 'c2', version: { number: '8.15.0' } });
    await es8.connect();
    check('elasticsearch 识别与端点',
      es8.isOpenSearch === false && es8.sqlPath === '/_sql?format=json'
      && /^Elasticsearch 8\.15\.0$/.test(es8.serverVersion), { p: es8.sqlPath, v: es8.serverVersion });
    check('es 伪库名用集群名', (await es8.listDatabases()).join() === 'c2');

    // 响应结构无法识别时必须明确报错，不能静默返回空结果集
    {
      const weird = new ElasticsearchAdapter({ host: 'x' });
      weird._request = async () => ({ took: 2, hits: { hits: [] } });
      let shapeErr = null;
      try { await weird._runSql('SELECT 1'); } catch (e) { shapeErr = e.message; }
      check('es 无法解析的 SQL 响应结构会明确报错而非返回空',
        shapeErr && /无法解析/.test(shapeErr) && /took, hits/.test(shapeErr), shapeErr);
    }

    // 只读边界
    let esAction = false;
    try { await es.action('c', { action: 'dropTable' }); }
    catch (e) { esAction = /只读/.test(e.message) && /Kibana/.test(e.message); }
    check('es 对象操作被拒并指向 Kibana', esAction);

    // 导出扩展点：必须提供，且用 scroll 而非 from/size（否则一万条以后取不到）
    check('es 提供非 SQL 导出扩展点', typeof es.fetchTablePage === 'function');
    {
      const calls = [];
      const fake = new ElasticsearchAdapter({ host: 'x' });
      fake.tableInfo = async () => ({ columns: [{ name: '_id' }, { name: 'title' }] });
      fake._request = async (method, path, body) => {
        calls.push(path);
        if (path.includes('scroll=')) {
          return { _scroll_id: 'S1', hits: { hits: [{ _id: '1', _source: { title: 'a' } }] } };
        }
        if (path === '/_search/scroll' && method === 'POST') {
          return { _scroll_id: 'S1', hits: { hits: [] } };
        }
        return {};
      };
      const p1 = await fake.fetchTablePage({ db: 'c', table: 't', limit: 10 });
      check('es 首页用 scroll 而不是 from/size',
        calls[0].includes('scroll=') && !calls[0].includes('from='), calls[0]);
      check('es 首页返回续传令牌', p1.next && p1.next.scrollId === 'S1', p1.next);
      const p2 = await fake.fetchTablePage({ db: 'c', table: 't', limit: 10, next: p1.next });
      check('es 取完后 next 为 null', p2.next === null && p2.rows.length === 0, p2);
      check('es 取完后释放 scroll 上下文',
        calls.some((c) => c === '/_search/scroll') && calls.length >= 3, calls);
    }
  }

  // ---- Redis（非关系型，只读浏览）----
  //
  // 只读白名单是**安全边界**：它一旦破了，"Redis 连接是只读的"这个承诺就没了。
  // 因此这里逐条验写命令被拒、读命令放行、以及几个容易漏的子命令。
  // 键前缀映射与命令拆分同样验，它们决定树上看到的结构对不对。
  {
    const { RedisAdapter, READ_ONLY_COMMANDS, NO_PREFIX } = require('./db/redis');
    const rd = new RedisAdapter({});

    check('redis 注册', createAdapter({ type: 'redis', host: 'x' }) instanceof RedisAdapter);
    check('redis 方言', rd.dialect === 'redis');
    check('redis 网格只读', !!rd.readonlyReason);
    check('redis 禁用表设计器', !!rd.designerReason);
    check('redis 不支持事务', rd.transactionSupport.supported === false);
    check('redis 无对象节点',
      Object.values(rd.objectCaps).every((v) => v === false), rd.objectCaps);

    // 库编号
    check('redis 库名映射', rd._dbIndex('db0') === 0 && rd._dbIndex('db15') === 15 && rd._dbIndex('x') === 0);

    // 键前缀 → 伪表
    check('redis 键前缀归类',
      rd._prefixOf('user:1001') === 'user' && rd._prefixOf('a:b:c') === 'a'
      && rd._prefixOf('plain') === NO_PREFIX && rd._prefixOf(':lead') === NO_PREFIX);
    check('redis 伪表匹配式',
      rd._patternOf('user') === 'user:*' && rd._patternOf(NO_PREFIX) === '*');

    // 命令拆分：引号包裹、含空格
    check('redis 命令拆分处理引号',
      JSON.stringify(rd._splitCommand('HGET "user:1001" name')) === '["HGET","user:1001","name"]',
      JSON.stringify(rd._splitCommand('HGET "user:1001" name')));
    check('redis 命令拆分保留空参数',
      JSON.stringify(rd._splitCommand("GET ''")) === '["GET",""]',
      JSON.stringify(rd._splitCommand("GET ''")));
    let unbalanced = false;
    try { rd._splitCommand('GET "abc'); } catch (e) { unbalanced = /引号没有闭合/.test(e.message); }
    check('redis 引号未闭合时报错', unbalanced);

    // 只读边界
    const writeCommands = ['set', 'del', 'flushall', 'flushdb', 'hset', 'lpush', 'sadd', 'zadd',
      'expire', 'rename', 'restore', 'migrate', 'shutdown', 'bgsave', 'script', 'eval', 'subscribe'];
    let allBlocked = true;
    let firstAllowed = null;
    for (const cmd of writeCommands) {
      try { rd._assertReadOnly([cmd, 'k', 'v']); allBlocked = false; firstAllowed = firstAllowed || cmd; }
      catch (e) { /* 预期被拒 */ }
    }
    check('redis 写入/管理命令全部被拒', allBlocked, firstAllowed && ('放行了 ' + firstAllowed));

    let readsPass = true;
    let firstBlocked = null;
    for (const cmd of ['get', 'hgetall', 'lrange', 'smembers', 'zrange', 'scan', 'ttl', 'type', 'info']) {
      try { rd._assertReadOnly([cmd, 'k']); }
      catch (e) { readsPass = false; firstBlocked = firstBlocked || cmd; }
    }
    check('redis 读取命令正常放行', readsPass, firstBlocked && ('误拒了 ' + firstBlocked));

    // KEYS 会阻塞实例，即使是"读"也必须拒
    let keysBlocked = false;
    try { rd._assertReadOnly(['keys', '*']); } catch (e) { keysBlocked = /阻塞整个 Redis 实例/.test(e.message); }
    check('redis 拒绝 KEYS（会阻塞实例）', keysBlocked);
    check('redis 白名单里确实含 keys（靠专项拦截而非漏配）', READ_ONLY_COMMANDS.has('keys'));

    // 白名单里的命令，其写入类子命令仍要拦住
    let configSetBlocked = false;
    try { rd._assertReadOnly(['config', 'set', 'maxmemory', '0']); }
    catch (e) { configSetBlocked = /写入\/管理操作/.test(e.message); }
    check('redis CONFIG SET 被拦截', configSetBlocked);
    let configGetOk = true;
    try { rd._assertReadOnly(['config', 'get', 'databases']); } catch (e) { configGetOk = false; }
    check('redis CONFIG GET 放行', configGetOk);
    let clientKillBlocked = false;
    try { rd._assertReadOnly(['client', 'kill', 'id', '1']); }
    catch (e) { clientKillBlocked = /写入\/管理操作/.test(e.message); }
    check('redis CLIENT KILL 被拦截', clientKillBlocked);

    // 对象操作一律拒绝
    let actionBlocked = false;
    try { await rd.action('db0', { action: 'dropTable', table: 't' }); }
    catch (e) { actionBlocked = /只读/.test(e.message); }
    check('redis 对象操作被拒绝', actionBlocked);

    // 回复 → 结果集
    const flat = rd._replyToResult('LRANGE', ['a', 'b']);
    check('redis 数组回复转结果集',
      flat.rows.length === 2 && flat.rows[0][0] === 'a', JSON.stringify(flat));
    const obj = rd._replyToResult('HGETALL', { name: 'x', age: '3' });
    check('redis 哈希回复转两列',
      obj.columns.length === 2 && obj.rows.length === 2, JSON.stringify(obj));
    const nil = rd._replyToResult('GET', null);
    check('redis 空回复保留为 NULL', nil.rows[0][0] === null);

    // 值预览
    check('redis 哈希预览按 field=value 展开',
      rd._preview('hash', ['0', ['a', '1', 'b', '2']]) === 'a=1, b=2',
      rd._preview('hash', ['0', ['a', '1', 'b', '2']]));
    check('redis 有序集预览带分值',
      rd._preview('zset', ['one', '1', 'two', '2']) === 'one(1), two(2)',
      rd._preview('zset', ['one', '1', 'two', '2']));
    check('redis 超长字符串预览被截断',
      rd._preview('string', 'x'.repeat(500)).endsWith(' …'));

    // 导出扩展点：Redis 必须提供 fetchTablePage，否则导出会去拼 SQL
    check('redis 提供非 SQL 导出扩展点', typeof rd.fetchTablePage === 'function');

    // 续传令牌契约：导出循环靠 next 判断结束，返回 offset 语义会导致无限循环或提前中断。
    // 真机验证时这里曾用 offset，每页从游标 0 重扫，既超出 SCAN 上限又是 O(n^2)。
    {
      const fake = new RedisAdapter({});
      const scanned = [];
      fake._withDb = async (_db, fn) => fn({
        scan: async (cursor) => {
          scanned.push(cursor);
          // 模拟两批后结束：0 -> 17 -> 0
          if (cursor === '0') return ['17', ['a:1', 'a:2']];
          return ['0', ['a:3']];
        },
        pipeline: () => ({ type() { return this; }, ttl() { return this; },
          strlen() { return this; }, getrange() { return this; }, exists() { return this; },
          exec: async () => [] }),
      });
      const p1 = await fake.fetchTablePage({ db: 'db0', table: 'a', limit: 1 });
      check('redis 未扫完时返回续传令牌', p1.next && p1.next.cursor === '17', p1.next);
      const p2 = await fake.fetchTablePage({ db: 'db0', table: 'a', limit: 1, next: p1.next });
      check('redis 扫完后 next 为 null（导出循环据此结束）', p2.next === null, p2.next);
      check('redis 续传从上次游标继续而非重头扫',
        scanned.join(',') === '0,17', scanned);
    }
  }

  // ---- 原生 Oracle（oracledb Thin 模式）----
  //
  // 方言层与 OceanBase Oracle 模式共用 oracleBase.js，已有 obo 的用例覆盖。
  // 这里只验传输层里最容易出错、且不需要真实实例就能验的三件事：
  //   1. Thin 模式不加载原生模块（否则 Electron 打包必炸）
  //   2. 连接串：服务名与 SID 的写法完全不同，猜错直接 ORA-12514/12505
  //   3. 事务哨兵：Oracle 没有 SET AUTOCOMMIT，事务靠驱动的 autoCommit 开关
  {
    const oracledb = require('oracledb');
    const { OracleAdapter, TXN_BEGIN, TXN_END } = require('./db/oracle');

    check('oracledb 处于 Thin 模式（不需要 Instant Client / 原生模块）', oracledb.thin === true);
    check('oracle 注册', createAdapter({ type: 'oracle', host: 'x', database: 'ORCL' }) instanceof OracleAdapter);

    // 连接串
    const svc = new OracleAdapter({ host: 'db.example.com', port: 1521, database: 'ORCLPDB1' });
    check('Oracle 服务名走 EZConnect', svc._connectString() === 'db.example.com:1521/ORCLPDB1',
      svc._connectString());
    const sid = new OracleAdapter({
      host: 'db.example.com', port: 1521, database: 'ORCL', options: { connectType: 'sid' },
    });
    check('Oracle SID 展开成完整 DESCRIPTION',
      sid._connectString() === '(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db.example.com)(PORT=1521))(CONNECT_DATA=(SID=ORCL)))',
      sid._connectString());
    let missingName = false;
    try { new OracleAdapter({ host: 'h' })._connectString(); } catch (e) { missingName = /服务名或 SID/.test(e.message); }
    check('Oracle 未填服务名/SID 时明确报错', missingName);

    // 方言：与 OB Oracle 模式一致
    const ora = new OracleAdapter({});
    check('Oracle 方言', ora.dialect === 'oracle');
    check('Oracle quoteIdent', ora.quoteIdent('a"b') === '"a""b"');
    check('Oracle 限定名', ora.qualify('SCOTT', null, 'EMP') === '"SCOTT"."EMP"');
    check('Oracle 屏蔽建库（Schema 即用户）', await (async () => {
      try { await ora.action(null, { action: 'createDatabase', newName: 'x' }); return false; }
      catch (e) { return /CREATE USER/.test(e.message); }
    })());

    // 事务哨兵：不能把 SET AUTOCOMMIT 发给 Oracle（ORA-00900）
    check('Oracle 事务开关不使用 SET AUTOCOMMIT',
      !ora._transactionBeginSqls().some((x) => /AUTOCOMMIT/i.test(x))
      && !ora._transactionCleanupSqls().some((x) => /AUTOCOMMIT/i.test(x)));
    check('OB Oracle 仍使用 SET AUTOCOMMIT（MySQL 线协议可用）',
      obo._transactionBeginSqls().join() === 'SET AUTOCOMMIT = 0');

    // 哨兵只翻转标记、不发往服务端；事务期间 autoCommit 必须关闭
    {
      const executed = [];
      const fakeConn = {
        execute: async (sql, binds, opts) => {
          executed.push({ sql, autoCommit: opts.autoCommit });
          return { rowsAffected: 1 };
        },
      };
      await ora._run(fakeConn, TXN_BEGIN);
      await ora._run(fakeConn, 'UPDATE t SET a = 1');
      await ora._run(fakeConn, 'COMMIT');
      await ora._run(fakeConn, TXN_END);
      await ora._run(fakeConn, 'UPDATE t SET a = 2');
      check('Oracle 事务哨兵不发往服务端',
        executed.length === 3 && !executed.some((x) => /dbpanda/.test(x.sql)), executed.map((x) => x.sql));
      check('Oracle 事务期间关闭 autoCommit、结束后恢复',
        executed[0].autoCommit === false && executed[1].autoCommit === false
        && executed[2].autoCommit === true,
        executed.map((x) => `${x.sql}:${x.autoCommit}`));
    }

    // 结果映射：有 metaData 视为结果集，无则视为 DML
    {
      const fakeConn = {
        execute: async (sql) => (/^SELECT/i.test(sql)
          ? { metaData: [{ name: 'ID' }, { name: 'NAME' }], rows: [[1, 'a']] }
          : { rowsAffected: 7 }),
      };
      const q = await ora._run(fakeConn, 'SELECT 1 FROM dual');
      check('Oracle 结果集映射列与行',
        q.columns.map((c) => c.name).join() === 'ID,NAME' && q.rows[0][1] === 'a', JSON.stringify(q));
      const d = await ora._run(fakeConn, 'DELETE FROM t');
      check('Oracle DML 返回影响行数', d.affected === 7, JSON.stringify(d));
    }
  }

  // ---- MySQL 协议族新类型（TiDB / StarRocks / Doris）的降级路径 ----
  //
  // 这些类型没有测试环境，无法连真实实例。但"我对服务端的假设万一错了"这件事本身可以验：
  // 用假的 _q / pool 模拟服务端拒绝某条 SHOW 或 KILL，断言功能降级而不是整块失效。
  // 这是没有环境时唯一有意义的验证——保证猜错的代价是"少点信息"而不是"打不开库"。
  {
    const { TiDBAdapter } = require('./db/tidb');
    const { StarRocksAdapter } = require('./db/starrocks');
    const { DorisAdapter } = require('./db/doris');

    // TiDB：KILL TIDB 不被识别时退回普通 KILL
    {
      const ad = new TiDBAdapter({});
      const issued = [];
      ad.pool = { query: async (sql) => {
        issued.push(sql);
        if (/^KILL TIDB/.test(sql)) throw new Error("You have an error in your SQL syntax near 'TIDB'");
        return [[], []];
      } };
      await ad.killProcess(42);
      check('TiDB KILL TIDB 不支持时退回普通 KILL',
        issued.length === 2 && issued[0] === 'KILL TIDB 42' && issued[1] === 'KILL 42', issued.join(' | '));

      // 非语法类错误必须原样抛出，不能悄悄改用普通 KILL 掩盖权限问题
      const ad2 = new TiDBAdapter({});
      ad2.pool = { query: async () => { throw new Error('Access denied for user'); } };
      let denied = false;
      try { await ad2.killProcess(1); } catch (e) { denied = /Access denied/.test(e.message); }
      check('TiDB 权限类错误不被降级掩盖', denied);
    }

    // StarRocks：SHOW FULL TABLES 不被识别时退回 SHOW TABLES
    {
      const ad = new StarRocksAdapter({});
      const asked = [];
      ad._q = async (sql) => {
        asked.push(sql);
        if (/SHOW FULL TABLES/.test(sql)) throw new Error("Unexpected input 'FULL'");
        if (/^SHOW TABLES/.test(sql)) return [{ Tables_in_db: 'orders' }, { Tables_in_db: 'items' }];
        throw new Error('unexpected: ' + sql);
      };
      const objs = await ad.listObjects('db');
      check('StarRocks SHOW FULL TABLES 失败时退回 SHOW TABLES',
        objs.tables.length === 2 && objs.tables[0].name === 'items' && objs.tables[1].name === 'orders',
        JSON.stringify(objs.tables));
    }

    // StarRocks：SHOW FULL PROCESSLIST 不被识别时退回 SHOW PROCESSLIST
    {
      const ad = new StarRocksAdapter({});
      ad._q = async (sql) => {
        if (/FULL PROCESSLIST/.test(sql)) throw new Error("Unexpected input 'FULL'");
        return [{ Id: 7, User: 'root', db: 'demo', Command: 'Query', Time: 3, Info: 'SELECT 1' }];
      };
      const procs = await ad.listProcesses();
      check('StarRocks 会话列表在 FULL 不支持时仍可用',
        procs.length === 1 && procs[0].id === '7' && procs[0].timeSec === 3, JSON.stringify(procs));
    }

    // 版本识别：取不到 current_version() 时不报错，如实标注为兼容版本
    {
      const ad = new StarRocksAdapter({});
      ad.serverVersion = 'MySQL 5.1.0';
      ad._q = async () => { throw new Error('no such function'); };
      const v = await ad._detectVersion();
      check('StarRocks 取不到 current_version 时如实降级', /StarRocks（MySQL 兼容 5\.1\.0）/.test(v), v);

      const dor = new DorisAdapter({});
      dor._q = async () => [{ Value: 'Doris version doris-2.1.0' }];
      const dv = await dor._detectVersion();
      check('Doris 从 version_comment 取版本', dv === 'Doris version doris-2.1.0', dv);
    }

    // Doris 继承 StarRocks 的 OLAP 约束，不能因为继承链而丢掉
    {
      const dor = new DorisAdapter({});
      check('Doris 网格只读', !!dor.readonlyReason);
      check('Doris 禁用表设计器', !!dor.designerReason);
      check('Doris 不支持显式事务', dor.transactionSupport.supported === false);
      check('Doris 无存储过程/触发器/序列/用户节点',
        dor.objectCaps.routines === false && dor.objectCaps.triggers === false
        && dor.objectCaps.sequences === false && dor.objectCaps.users === false);
      const sr = new StarRocksAdapter({});
      check('StarRocks 与 Doris 的只读原因各自点名产品',
        /StarRocks/.test(sr.readonlyReason) && /Doris/.test(dor.readonlyReason));
    }

    // TiDB 的能力裁剪
    {
      const ad = new TiDBAdapter({});
      check('TiDB 无存储过程/触发器/事件但有序列',
        ad.objectCaps.routines === false && ad.objectCaps.triggers === false
        && ad.objectCaps.events === false && ad.objectCaps.sequences === true);
      check('TiDB 网格可编辑（不是只读 OLAP）', !ad.readonlyReason);
      check('TiDB 支持表设计器', !ad.designerReason);
    }
  }

  // ---- PostgreSQL 协议族（KingbaseES / openGauss / Greenplum）----
  //
  // 这三种类型没法在自检里连真实实例，但两件不依赖连接的事必须保证正确：
  //   1. 版本串识别：产品标识藏在 version() 原串里，父类为了显示会截断，识别不能受影响
  //   2. 认证失败翻译：openGauss / KingbaseES 用非标准认证时，pg 驱动抛出的原始报错
  //      用户完全看不懂，必须换成写明改哪个参数的指引；而其它错误绝不能被吞掉
  {
    const { OpenGaussAdapter } = require('./db/opengauss');
    const { KingbaseAdapter } = require('./db/kingbase');
    const { GreenplumAdapter } = require('./db/greenplum');
    const og = new OpenGaussAdapter({});
    const kb = new KingbaseAdapter({});
    const gp = new GreenplumAdapter({});

    check('openGauss 版本识别',
      og._formatVersion('(openGauss 5.0.0 build 12345) compiled at 2024') === 'openGauss 5.0.0',
      og._formatVersion('(openGauss 5.0.0 build 12345) compiled at 2024'));
    check('GaussDB 版本识别',
      og._formatVersion('GaussDB Kernel 505.1.0 build abc') === 'GaussDB 505.1.0',
      og._formatVersion('GaussDB Kernel 505.1.0 build abc'));
    check('openGauss 连到非 openGauss 时如实标注',
      /未检出 openGauss 标识/.test(og._formatVersion('PostgreSQL 16.2 on x86_64')));
    check('KingbaseES 版本识别',
      kb._formatVersion('KingbaseES V008R006C005B0023 on x86_64') === 'KingbaseES V008R006C005B0023',
      kb._formatVersion('KingbaseES V008R006C005B0023 on x86_64'));
    check('Greenplum 版本识别带出内核版本',
      gp._formatVersion('PostgreSQL 9.4.24 (Greenplum Database 6.25.3 build commit:abc) on x86_64')
        === 'Greenplum 6.25.3（PostgreSQL 9.4.24 内核）',
      gp._formatVersion('PostgreSQL 9.4.24 (Greenplum Database 6.25.3 build commit:abc) on x86_64'));

    // 认证失败翻译：pg 驱动实际会抛出的三种签名
    const authErrors = [
      'Unknown authenticationOk message type 10',
      'SASL: Only mechanism(s) SCRAM-SHA-256 are supported',
      'SASL: SCRAM-SERVER-FIRST-MESSAGE: server nonce is too short',
    ];
    let allTranslated = true;
    for (const message of authErrors) {
      const out = og._translateAuthError(new Error(message));
      if (!/password_encryption_type/.test(out.message) || !out.message.includes(message)) allTranslated = false;
    }
    check('openGauss 认证失败翻译成可操作指引，且保留原始报错', allTranslated);

    const other = new Error('connect ECONNREFUSED 10.0.0.1:5432');
    check('openGauss 非认证错误原样抛出，不被吞掉',
      og._translateAuthError(other) === other);
  }

  // ---- PG 数组 / JSON、MySQL JSON：驱动会把它们解析成 JS 数组或对象。
  //      之前一律报错，导致 PostgreSQL 只要有这类列就无法转储和备份。 ----
  const pgLit = new (require('./db/postgres').PostgresAdapter)({});
  const lit = (value, type) => transfer.valueLiteral(pgLit, value, type);
  check('pg 整型数组字面量', lit([1, 2, 3], 'integer[]') === "'{1,2,3}'");
  check('pg 文本数组转义分隔符与引号',
    lit(['a', 'b,c', 'd"e', ''], 'text[]') === `'{a,"b,c","d\\"e",""}'`, lit(['a', 'b,c', 'd"e', ''], 'text[]'));
  check('pg 数组中的 NULL 与字面量 NULL 能区分',
    lit([null, 'NULL'], 'text[]') === `'{NULL,"NULL"}'`, lit([null, 'NULL'], 'text[]'));
  check('pg 数组反斜杠加倍', lit(['a\\b'], 'text[]') === `'{"a\\\\b"}'`, lit(['a\\b'], 'text[]'));
  check('pg 多维数组', lit([[1, 2], [3, 4]], 'integer[]') === "'{{1,2},{3,4}}'");
  check('pg 布尔数组', lit([true, false, null], 'boolean[]') === "'{true,false,NULL}'");
  check('pg 带类型修饰的数组也识别',
    lit(['x'], 'character varying(50)[]') === "'{x}'");
  check('pg jsonb 对象', lit({ a: 1, b: '中' }, 'jsonb') === `'{"a":1,"b":"中"}'`);
  check('pg json 数组值按 JSON 而非数组文本生成',
    lit([1, 2], 'json') === "'[1,2]'", lit([1, 2], 'json'));
  check('mysql json 对象', transfer.valueLiteral(my, { a: 1 }, 'json')
    === `_utf8mb4 X'${Buffer.from('{"a":1}', 'utf8').toString('hex')}'`);
  // 类型不明或元素无法确定表示时，仍然报错而不是猜一个可能错的字面量
  let unknownTypeStillThrows = false;
  try { lit([1, 2], ''); } catch (e) { unknownTypeStillThrows = /无法可靠生成/.test(e.message); }
  check('pg 列类型未知时仍然报错', unknownTypeStillThrows);
  let byteaArrayStillThrows = false;
  try { lit([Buffer.from([1])], 'bytea[]'); } catch (e) { byteaArrayStillThrows = /无法可靠生成/.test(e.message); }
  check('pg 二进制数组不猜表示，仍然报错', byteaArrayStillThrows);

  // ---- 多列排序的 ORDER BY 构建（所有适配器共用 base.js 的这一处） ----
  const ordInfo = { columns: [{ name: 'id' }, { name: 'name' }, { name: 'city' }] };
  const ord = (orderBy, dir) => pgLit.orderClause(orderBy, dir, ordInfo).trim();
  check('orderClause 单列（旧调用方式）', ord('name', 'desc') === 'ORDER BY "name" DESC');
  check('orderClause 无排序返回空', ord('', 'asc') === '' && ord(null) === '' && ord([]) === '');
  check('orderClause 多列按数组顺序决定优先级',
    ord([{ col: 'city', dir: 'asc' }, { col: 'name', dir: 'desc' }])
    === 'ORDER BY "city" ASC, "name" DESC', ord([{ col: 'city', dir: 'asc' }, { col: 'name', dir: 'desc' }]));
  check('orderClause 丢弃不存在的列', ord([{ col: 'nope' }, { col: 'id' }]) === 'ORDER BY "id" ASC');
  check('orderClause 拒绝注入式列名',
    ord([{ col: 'id; DROP TABLE t' }]) === '', ord([{ col: 'id; DROP TABLE t' }]));
  check('orderClause 同列只取一次', ord([{ col: 'id' }, { col: 'id', dir: 'desc' }]) === 'ORDER BY "id" ASC');
  check('orderClause 非法方向按升序处理', ord([{ col: 'id', dir: 'sideways' }]) === 'ORDER BY "id" ASC');
  check('orderClause 排序列数有上限',
    (pgLit.orderClause(Array.from({ length: 20 }, () => ({ col: 'id' })), 'asc', ordInfo).match(/"id"/g) || []).length === 1);

  // 端到端复现：PostgreSQL 的驱动结果集不带类型名（type 恒为空串），
  // 只有 tableInfo 的 format_type 有类型。转储必须回落到表元数据，
  // 否则含 json/数组列的 PG 库整个备份不了。
  const pgDump = new (require('./db/postgres').PostgresAdapter)({});
  pgDump.tableInfo = async () => ({
    columns: [
      { name: 'id', type: 'integer' },
      { name: 'tags', type: 'text[]' },
      { name: 'meta', type: 'jsonb' },
    ],
    indexes: [],
    pk: ['id'],
    ddl: 'CREATE TABLE public.t (id integer, tags text[], meta jsonb)',
  });
  let pgPage = 0;
  pgDump.exec = async () => (pgPage++ === 0
    ? {
      // 关键：这里的 type 全是空串，和真实 pg 驱动一致
      columns: [{ name: 'id', type: '' }, { name: 'tags', type: '' }, { name: 'meta', type: '' }],
      rows: [[1, ['a', 'b,c'], { k: 1 }]],
    }
    : { columns: [], rows: [] });
  const pgDumpFile = path.join(os.tmpdir(), `dbc-pgdump-${Date.now()}.sql`);
  let pgDumpErr = null;
  try {
    await transfer.dumpSql(pgDump, {
      db: 'db', schema: 'public', tables: ['t'], file: pgDumpFile, includeData: true,
    }, () => {});
  } catch (e) { pgDumpErr = e.message; }
  const pgDumpText = pgDumpErr ? '' : fs.readFileSync(pgDumpFile, 'utf8');
  fs.rmSync(pgDumpFile, { force: true });
  check('pg 含数组/JSON 列的表可以转储', !pgDumpErr, pgDumpErr);
  check('pg 转储的数组字面量正确', pgDumpText.includes(`'{a,"b,c"}'`), pgDumpText.split('\n').find((l) => l.startsWith('INSERT')));
  check('pg 转储的 JSON 字面量正确', pgDumpText.includes(`'{"k":1}'`));

  // 传输端到端：sqlite → sqlite（结构 + 数据 + BLOB 保真）
  const fSrc = path.join(os.tmpdir(), `dbc-tr-src-${Date.now()}.db`);
  const fDst = path.join(os.tmpdir(), `dbc-tr-dst-${Date.now()}.db`);
  const adSrc = new SQLiteAdapter({ id: 's', type: 'sqlite', file: fSrc });
  const adDst = new SQLiteAdapter({ id: 'd', type: 'sqlite', file: fDst });
  await adSrc.connect();
  await adDst.connect();
  await adSrc.runScript('main', `
    CREATE TABLE goods (id INTEGER PRIMARY KEY, name TEXT, data BLOB, price REAL);
    INSERT INTO goods VALUES (1, '苹果''s', X'00ff10', 3.5);
    INSERT INTO goods VALUES (2, NULL, NULL, NULL);
    CREATE TABLE empty_t (a INT);
  `);
  const trReport = await transfer.runTransfer(adSrc, adDst, {
    srcDb: 'main', dstDb: 'main',
    tables: [{ name: 'goods' }, { name: 'empty_t' }],
    createTable: true, copyData: true, batchSize: 1,
  }, () => {});
  check('传输报告', trReport.tables.length === 2 && trReport.tables[0].rows === 2 && !trReport.errors.length, trReport);
  const dstRows = await adDst.exec('main', 'SELECT id, name, hex(data), price FROM goods ORDER BY id');
  check('传输数据保真', dstRows.rows[0][1] === "苹果's" && dstRows.rows[0][2] === '00FF10' && dstRows.rows[1][1] === null, dstRows.rows);

  // 转储 → 运行 SQL 文件回环
  const dumpFile = path.join(os.tmpdir(), `dbc-dump-${Date.now()}.sql`);
  const dumpRes = await transfer.dumpSql(adSrc, {
    db: 'main', tables: [{ name: 'goods' }], file: dumpFile, includeDrop: true, includeData: true,
  }, () => {});
  check('转储统计', dumpRes.tables === 1 && dumpRes.rows === 2, dumpRes);
  const dumpTxt = fs.readFileSync(dumpFile, 'utf8');
  check('转储内容', dumpTxt.includes('DROP TABLE IF EXISTS') && dumpTxt.includes('CREATE TABLE') && dumpTxt.includes("X'00ff10'"), dumpTxt.slice(0, 120));
  const fRt = path.join(os.tmpdir(), `dbc-rt-${Date.now()}.db`);
  const adRt = new SQLiteAdapter({ id: 'r', type: 'sqlite', file: fRt });
  await adRt.connect();
  let runFileSessionOptions = null;
  const originalRunFileSession = adRt.withSession.bind(adRt);
  adRt.withSession = (database, fn, options) => {
    runFileSessionOptions = options;
    return originalRunFileSession(database, fn, options);
  };
  const runRes = await transfer.runSqlFile(adRt, {
    db: 'main', schema: 'selected_schema', file: dumpFile, stopOnError: false,
  }, () => {});
  check('SQL 文件执行', runRes.failed === 0 && runRes.executed >= 4, runRes);
  check('SQL 文件执行继承当前模式',
    runFileSessionOptions && runFileSessionOptions.schema === 'selected_schema', runFileSessionOptions);

  // 导出定义后在同方言的另一连接重新创建，目标文件只包含指定视图。
  await adSrc.runScript('main', `
    CREATE VIEW v_goods AS SELECT id, name FROM goods;
    CREATE VIEW v_count AS SELECT count(*) AS total FROM v_goods;
    CREATE VIEW v_unselected AS SELECT 999 AS id;
  `);
  const viewsFile = path.join(os.tmpdir(), `dbc-views-${Date.now()}.sql`);
  const viewArgs = { db: 'main', views: [{ name: 'v_goods' }, { name: 'v_count' }], file: viewsFile };
  try {
    const exported = await transfer.dumpViewDefinitions(adSrc, viewArgs, () => {});
    const viewSql = fs.readFileSync(viewsFile, 'utf8');
    const restoredViews = await transfer.runSqlFile(adRt, { db: 'main', file: viewsFile }, () => {});
    const countView = await adRt.exec('main', 'SELECT total FROM v_count');
    check('视图定义批量导出可还原，范围只包含选定视图', exported.views === 2 && restoredViews.failed === 0
      && Number(countView.rows[0][0]) === 2 && !/CREATE TABLE|INSERT INTO|v_unselected/i.test(viewSql));

    let failure;
    try {
      await transfer.dumpViewDefinitions(adSrc, {
        ...viewArgs, views: [{ name: 'v_goods' }, { name: 'v_missing' }, { name: 'goods' }],
      }, () => {});
    } catch (error) { failure = error.message; }
    check('视图定义读取失败列出对象，保留原输出文件', failure?.includes('v_missing')
      && failure.includes('goods：对象已不是视图') && fs.readFileSync(viewsFile, 'utf8') === viewSql, failure);

    const { OracleBaseAdapter } = require('./db/oracleBase');
    const oracleViews = new OracleBaseAdapter({});
    oracleViews._q = async (sql) => {
      if (sql.includes('all_dependencies')) return [{ NAME: 'A_CHILD', REFERENCED_NAME: 'Z_PARENT' }];
      if (sql.includes("'A_CHILD'")) return [{ DDL: 'CREATE VIEW OWNER.A_CHILD AS SELECT * FROM OWNER.Z_PARENT' }];
      return [{ DDL: 'CREATE VIEW OWNER.Z_PARENT AS SELECT 1 AS ID FROM dual' }];
    };
    const ordered = await transfer.dumpViewDefinitions(oracleViews, {
      db: 'OWNER', views: [{ name: 'A_CHILD' }, { name: 'Z_PARENT' }], file: viewsFile,
    }, () => {});
    const oracleViewSql = fs.readFileSync(viewsFile, 'utf8');
    check('Oracle 模式按依赖顺序导出视图', !ordered.warnings.length
      && oracleViewSql.indexOf('CREATE VIEW OWNER.Z_PARENT') < oracleViewSql.indexOf('CREATE VIEW OWNER.A_CHILD'));
  } finally {
    fs.rmSync(viewsFile, { force: true });
  }
  const mssqlFileTransaction = new (require('./db/mssql').MSSQLAdapter)({}).sqlFileTransactionPlan();
  check('SQL Server 文件事务使用 BEGIN TRANSACTION',
    mssqlFileTransaction.begin.length === 1 && mssqlFileTransaction.begin[0] === 'BEGIN TRANSACTION',
    mssqlFileTransaction);
  const rtCount = await adRt.exec('main', 'SELECT COUNT(*) FROM goods');
  check('回环行数', Number(rtCount.rows[0][0]) === 2);
  await adRt.exec('main', 'CREATE TABLE file_tx_test (id INTEGER PRIMARY KEY, note TEXT)');
  const txFile = path.join(os.tmpdir(), `dbc-file-tx-${Date.now()}.sql`);
  fs.writeFileSync(txFile, [
    "INSERT INTO file_tx_test VALUES (1, 'will rollback');",
    'INSERT INTO missing_file_table VALUES (1);',
    "INSERT INTO file_tx_test VALUES (2, 'must not run');",
  ].join('\n'), 'utf8');
  const txRun = await transfer.runSqlFile(adRt, {
    db: 'main', file: txFile, stopOnError: false, transactionMode: 'single', taskId: 'file-tx-test',
  }, () => {});
  const txRows = await adRt.exec('main', 'SELECT COUNT(*) FROM file_tx_test');
  check('SQL 文件单一事务遇错回滚',
    txRun.failed === 1 && txRun.rolledBack && Number(txRows.rows[0][0]) === 0, txRun);
  check('SQL 文件返回每条语句完整日志',
    txRun.logs.length === 2 && txRun.logs[0].status === 'success' && txRun.logs[1].status === 'error', txRun.logs);

  const cancelFile = path.join(os.tmpdir(), `dbc-file-cancel-${Date.now()}.sql`);
  fs.writeFileSync(cancelFile, [
    "INSERT INTO file_tx_test VALUES (3, 'cancel and rollback');",
    "INSERT INTO file_tx_test VALUES (4, 'must not run');",
  ].join('\n'), 'utf8');
  const cancelTaskId = 'file-cancel-test';
  const cancelRun = await transfer.runSqlFile(adRt, {
    db: 'main', file: cancelFile, stopOnError: true, transactionMode: 'single', taskId: cancelTaskId,
  }, (event) => {
    if (event.done === 1) adRt.cancelOperation(cancelTaskId).catch(() => {});
  });
  const cancelRows = await adRt.exec('main', 'SELECT COUNT(*) FROM file_tx_test');
  check('SQL 文件停止后不再执行后续语句',
    cancelRun.cancelled && cancelRun.executed === 1 && cancelRun.logs.length === 2, cancelRun);
  check('SQL 文件单一事务停止后回滚',
    cancelRun.rolledBack && Number(cancelRows.rows[0][0]) === 0, cancelRun);
  await adSrc.close(); await adDst.close(); await adRt.close();
  for (const f of [fSrc, fDst, fRt, dumpFile, txFile, cancelFile]) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } }

  // 进程监控能力
  check('processes caps', my.objectCaps.processes === true && pgA.objectCaps.processes === true
    && !new SQLiteAdapter({}).objectCaps.processes);

  // ---- 结构同步 / 数据同步 ----
  const sync = require('./sync');
  check('cmpNum 基本', sync.cmpNum(2, 10) < 0 && sync.cmpNum('10', '9') > 0 && sync.cmpNum(5, 5) === 0);
  check('cmpNum 大整数', sync.cmpNum('9007199254740993', '9007199254740992') > 0
    && sync.cmpNum('-100', '99') < 0);
  check('cmpNum 高精度小数',
    sync.cmpNum('12345678901234567890.123456789012345679', '12345678901234567890.123456789012345678') > 0
    && sync.cmpNum('-0.000000000000000002', '-0.000000000000000001') < 0
    && sync.cmpNum('1e-30', '0.000000000000000000000000000002') < 0);
  check('normVal 数字归一', sync.normVal('3.50') === sync.normVal(3.5)
    && sync.normVal('007') === sync.normVal(7)
    && sync.normVal(null) !== sync.normVal(''));
  check('normVal 日期归一', sync.normVal('2025-01-02T10:00:00') === sync.normVal('2025-01-02 10:00:00'));

  // 结构同步端到端（SQLite 双库）
  const fS1 = path.join(os.tmpdir(), `dbc-ss-src-${Date.now()}.db`);
  const fS2 = path.join(os.tmpdir(), `dbc-ss-dst-${Date.now()}.db`);
  const adS1 = new SQLiteAdapter({ id: 'x', type: 'sqlite', file: fS1 });
  const adS2 = new SQLiteAdapter({ id: 'y', type: 'sqlite', file: fS2 });
  await adS1.connect();
  await adS2.connect();
  await adS1.runScript('main', `
    CREATE TABLE t1 (id INTEGER PRIMARY KEY, name TEXT, extra_col TEXT);
    CREATE INDEX ix_t1_name ON t1(name);
    CREATE TABLE t2 (id INTEGER PRIMARY KEY, v REAL);
  `);
  await adS2.runScript('main', 'CREATE TABLE t1 (id INTEGER PRIMARY KEY, name TEXT)');
  const sd = await sync.diffStructure(adS1, adS2, {
    srcDb: 'main', dstDb: 'main',
    tables: [{ name: 't1' }, { name: 't2' }],
  }, () => {});
  const t1d = sd.tables.find((x) => x.table === 't1');
  const t2d = sd.tables.find((x) => x.table === 't2');
  check('结构比对 修改+新建', t1d.status === 'alter' && t2d.status === 'create',
    sd.tables.map((x) => `${x.table}:${x.status}`));
  check('结构比对 加列加索引', t1d.sqls.some((s) => s.includes('ADD COLUMN "extra_col"'))
    && t1d.sqls.some((s) => s.includes('CREATE INDEX "ix_t1_name"')), t1d.sqls);
  const allSyncSqls = [...t1d.sqls, ...t2d.sqls];
  await sync.execMany(adS2, 'main', allSyncSqls, () => {});
  const sd2 = await sync.diffStructure(adS1, adS2, {
    srcDb: 'main', dstDb: 'main', tables: [{ name: 't1' }, { name: 't2' }],
  }, () => {});
  check('结构同步收敛', sd2.tables.every((x) => x.status === 'same'),
    sd2.tables.map((x) => `${x.table}:${x.status}(${x.sqls.join('|')})`));

  // 数据同步端到端（数字主键归并 + 应用）
  await adS1.runScript('main', `
    INSERT INTO t1 (id, name, extra_col) VALUES (1, '甲', 'a');
    INSERT INTO t1 (id, name, extra_col) VALUES (2, '乙', 'b');
    INSERT INTO t1 (id, name, extra_col) VALUES (3, '丙', NULL);
  `);
  await adS2.runScript('main', `
    INSERT INTO t1 (id, name, extra_col) VALUES (2, '乙旧', 'b');
    INSERT INTO t1 (id, name, extra_col) VALUES (9, '多余', NULL);
  `);
  const ds = await sync.syncData(adS1, adS2, {
    srcDb: 'main', dstDb: 'main', tables: [{ name: 't1' }],
    mode: 'apply', doInsert: true, doUpdate: true, doDelete: true, batchSize: 2,
  }, () => {});
  const dst1 = ds.tables[0];
  check('数据同步计数', dst1.inserts === 2 && dst1.updates === 1 && dst1.deletes === 1 && !dst1.skipped, dst1);
  const after1 = await adS2.exec('main', 'SELECT id, name FROM t1 ORDER BY id');
  check('数据同步应用结果', after1.rows.length === 3 && after1.rows[1][1] === '乙'
    && Number(after1.rows[2][0]) === 3, after1.rows);
  // 再次同步应无差异
  const ds2 = await sync.syncData(adS1, adS2, {
    srcDb: 'main', dstDb: 'main', tables: [{ name: 't1' }], mode: 'count',
  }, () => {});
  check('数据同步收敛', ds2.tables[0].inserts === 0 && ds2.tables[0].updates === 0 && ds2.tables[0].deletes === 0, ds2.tables[0]);
  await adS1.close(); await adS2.close();
  for (const f of [fS1, fS2]) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } }

  // ---- 外键 / 在库中查找 / BLOB（第二档） ----
  try {
  const fkFile = path.join(os.tmpdir(), `dbc-fk-${Date.now()}.db`);
  const adFk = new SQLiteAdapter({ id: 'fk', type: 'sqlite', file: fkFile });
  await adFk.connect();
  await adFk.runScript('main', `
    CREATE TABLE dept (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE emp (id INTEGER PRIMARY KEY, name TEXT, dept_id INTEGER REFERENCES dept(id), avatar BLOB);
    INSERT INTO dept VALUES (1, '研发部'), (2, '市场部');
    INSERT INTO emp (id, name, dept_id, avatar) VALUES (1, '张三', 1, X'89504E470D0A1A0A'), (2, '李四', 2, NULL);
    INSERT INTO emp (id, name, dept_id) VALUES (3, '王五的备注里有研发关键字', 1);
  `);
  const fks = await adFk.listForeignKeys('main', null, 'emp');
  check('sqlite 外键读取', fks.length === 1 && fks[0].columns[0] === 'dept_id' && fks[0].refTable === 'dept' && fks[0].refColumns[0] === 'id', fks);
  check('sqlite 无外键表', (await adFk.listForeignKeys('main', null, 'dept')).length === 0);

  // cellBlob：取完整 BLOB（PNG magic）
  const blob = await adFk.cellBlob('main', { schema: null, table: 'emp', column: 'avatar', pk: { id: 1 } });
  check('cellBlob 完整内容', Buffer.isBuffer(blob) && blob.length === 8 && blob[0] === 0x89 && blob[1] === 0x50, blob && blob.length);
  check('cellBlob NULL', (await adFk.cellBlob('main', { schema: null, table: 'emp', column: 'avatar', pk: { id: 2 } })) === null);

  // 在库中查找
  const search = require('./search');
  const byName = await search.searchDatabase(adFk, { db: 'main', keyword: 'dept', mode: 'name' }, () => {});
  check('查找 对象名(表)', byName.results.some((r) => r.kind === 'table' && r.table === 'dept'), byName.results);
  check('查找 对象名(列)', byName.results.some((r) => r.kind === 'column' && r.column === 'dept_id'), byName.results.filter((r) => r.kind === 'column'));
  const byData = await search.searchDatabase(adFk, { db: 'main', keyword: '研发', mode: 'data' }, () => {});
  const hitEmp = byData.results.find((r) => r.table === 'emp' && r.column === 'name');
  check('查找 数据内容', !!hitEmp && hitEmp.pk && Number(hitEmp.pk.id) === 3, byData.results);
  check('查找 数据片段', hitEmp && hitEmp.snippet.includes('研发'), hitEmp && hitEmp.snippet);
  // ER 模型
  const er = await adFk.erModel('main', null, {});
  check('ER 表数', er.tables.length === 2, er.tables.map((t) => t.name));
  const erEmp = er.tables.find((t) => t.name === 'emp');
  check('ER 列标记 pk/fk', erEmp && erEmp.columns.find((c) => c.name === 'id').pk
    && erEmp.columns.find((c) => c.name === 'dept_id').fk, erEmp && erEmp.columns);
  check('ER 关系', er.relations.length === 1 && er.relations[0].from === 'emp'
    && er.relations[0].to === 'dept' && er.relations[0].known === true, er.relations);

  // EXPLAIN（SQLite 树）
  const plan = await adFk.explainPlan('main', 'SELECT e.name, d.name FROM emp e JOIN dept d ON e.dept_id = d.id WHERE e.id > 1');
  check('explain 格式 tree', plan.format === 'tree' && plan.root && Array.isArray(plan.root.children), plan.format);
  const flat = [];
  (function walk(n) { flat.push(n.title); (n.children || []).forEach(walk); })(plan.root);
  check('explain 含扫描节点', flat.some((t) => /SCAN|SEARCH/i.test(t)), flat);

  await adFk.close();
  try { fs.unlinkSync(fkFile); } catch (e) { /* ignore */ }
  } catch (e2) { fail++; console.log('  ✗ 第二档块异常:', e2 && e2.stack || e2); }

  // ---- Table SQL generator (pure metadata-to-template tests) ----
  try {
    const { generateFromInfo } = require('./sqlGenerator');
    const fakeAdapter = (dialect) => ({
      dialect,
      quoteIdent: (name) => dialect === 'mysql' || dialect === 'clickhouse'
        ? `\`${name}\`` : (dialect === 'mssql' ? `[${name}]` : `"${name}"`),
      qualify(db, schema, table) {
        if (dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'oracle') {
          return db ? `${this.quoteIdent(db)}.${this.quoteIdent(table)}` : this.quoteIdent(table);
        }
        if (dialect === 'sqlite') return this.quoteIdent(table);
        return schema ? `${this.quoteIdent(schema)}.${this.quoteIdent(table)}` : this.quoteIdent(table);
      },
    });
    const generatorInfo = {
      columns: [
        { name: 'id', type: 'int', extra: 'auto_increment' },
        { name: 'name', type: 'varchar(80)', extra: '' },
        { name: 'note', type: 'text', extra: '' },
      ],
      pk: ['id'],
      ddl: 'CREATE TABLE demo (id int)',
    };
    const generatedSelect = generateFromInfo(fakeAdapter('mysql'),
      { db: 'app', table: 'demo', kind: 'select' }, generatorInfo);
    check('generated SQL SELECT qualifies and expands columns',
      /FROM `app`\.`demo`;/.test(generatedSelect.sql)
      && /`id`,\n\s+`name`,\n\s+`note`/.test(generatedSelect.sql), generatedSelect.sql);
    const generatedStarSelect = generateFromInfo(fakeAdapter('mysql'),
      { db: 'app', table: 'demo', kind: 'select', options: { explicitColumns: false } }, generatorInfo);
    check('generated SQL SELECT star keeps valid spacing',
      /SELECT \*\nFROM `app`\.`demo`;/.test(generatedStarSelect.sql), generatedStarSelect.sql);
    const generatedInsert = generateFromInfo(fakeAdapter('mysql'),
      { db: 'app', table: 'demo', kind: 'insert' }, generatorInfo);
    check('generated SQL INSERT excludes generated columns',
      !/\(\s*`id`/.test(generatedInsert.sql) && /<name>/.test(generatedInsert.sql), generatedInsert.sql);
    const generatedUpdate = generateFromInfo(fakeAdapter('postgres'),
      { db: 'app', schema: 'public', table: 'demo', kind: 'update' }, generatorInfo);
    check('generated SQL UPDATE uses primary-key guard',
      /WHERE "id" = <id>;/.test(generatedUpdate.sql), generatedUpdate.sql);
    const generatedNoPkDelete = generateFromInfo(fakeAdapter('mysql'),
      { db: 'app', table: 'demo', kind: 'delete' }, { ...generatorInfo, pk: [] });
    check('generated SQL DELETE without PK is safe',
      /WHERE 1 = 0;/.test(generatedNoPkDelete.sql) && generatedNoPkDelete.warnings.length === 1,
      generatedNoPkDelete);
    const generatedClickHouseUpdate = generateFromInfo(fakeAdapter('clickhouse'),
      { db: 'app', table: 'demo', kind: 'update' }, generatorInfo);
    check('generated SQL uses ClickHouse mutation syntax',
      /^ALTER TABLE `app`\.`demo` UPDATE/.test(generatedClickHouseUpdate.sql), generatedClickHouseUpdate.sql);
    const generatedMerge = generateFromInfo(fakeAdapter('mssql'),
      { db: 'app', schema: 'dbo', table: 'demo', kind: 'merge' }, generatorInfo);
    check('generated SQL creates SQL Server MERGE template',
      /^MERGE INTO \[dbo\]\.\[demo\] AS target_row/.test(generatedMerge.sql)
      && /AS source_row \(\[id\], \[name\], \[note\]\)/.test(generatedMerge.sql)
      && /INSERT \(\[name\], \[note\]\)/.test(generatedMerge.sql), generatedMerge.sql);
    check('generated SQL rejects unsupported MERGE dialects', (() => {
      try {
        generateFromInfo(fakeAdapter('sqlite'),
          { db: 'main', table: 'demo', kind: 'merge' }, generatorInfo);
        return false;
      } catch (error) { return /不支持/.test(error.message); }
    })());
    const generatedDdl = generateFromInfo(fakeAdapter('postgres'),
      { db: 'app', schema: 'public', table: 'demo', kind: 'ddl' }, generatorInfo);
    check('generated SQL returns DDL with synthesis warning',
      /CREATE TABLE demo/.test(generatedDdl.sql) && generatedDdl.warnings.length === 1, generatedDdl);
    const generatedViewDdl = generateFromInfo(fakeAdapter('postgres'),
      { db: 'app', schema: 'public', table: 'demo_view', kind: 'ddl', isView: true },
      { ...generatorInfo, ddl: 'CREATE VIEW demo_view AS SELECT 1' });
    check('generated SQL returns native view DDL without table synthesis warning',
      /CREATE VIEW demo_view/.test(generatedViewDdl.sql) && generatedViewDdl.warnings.length === 0,
      generatedViewDdl);
    const generatedOracleMerge = generateFromInfo(fakeAdapter('oracle'),
      { db: 'APP', table: 'DEMO', kind: 'merge' }, generatorInfo);
    check('generated SQL uses Oracle MERGE alias syntax',
      /^MERGE INTO "APP"\."DEMO" target_row/.test(generatedOracleMerge.sql)
      && /FROM dual\) source_row/.test(generatedOracleMerge.sql)
      && !/\bAS target_row\b/.test(generatedOracleMerge.sql), generatedOracleMerge.sql);
  } catch (eGenerator) {
    fail++;
    console.log('  ✗ SQL generator block failed:', eGenerator && eGenerator.stack || eGenerator);
  }

  // ---- AI 助手（纯函数：URL 推导 + SSE 解析） ----
  try {
    const ai = require('./ai');
    check('ai buildUrl 追加路径', ai.buildUrl('https://api.deepseek.com/v1') === 'https://api.deepseek.com/v1/chat/completions');
    check('ai buildUrl 去尾斜杠', ai.buildUrl('https://api.deepseek.com/v1/') === 'https://api.deepseek.com/v1/chat/completions');
    check('ai buildUrl 已完整', ai.buildUrl('http://x/y/chat/completions') === 'http://x/y/chat/completions');
    check('ai buildUrl 空报错', (() => { try { ai.buildUrl(''); return false; } catch (e) { return true; } })());
    check('ai SSE 增量', ai.parseSSELine('data: {"choices":[{"delta":{"content":"你好"}}]}') === '你好');
    check('ai SSE message 兜底', ai.parseSSELine('data: {"choices":[{"message":{"content":"hi"}}]}') === 'hi');
    check('ai SSE DONE', ai.parseSSELine('data: [DONE]') === null);
    check('ai SSE 非data行', ai.parseSSELine(': keep-alive') === '');
    check('ai SSE 空delta', ai.parseSSELine('data: {"choices":[{"delta":{}}]}') === '');
    const store2 = require('./store');
    check('ai 默认配置', (() => { const c = store2.getAiConfig(); return c && c.baseUrl && c.model && c.provider; })());
    store2.saveAiConfig({ provider: 'custom', baseUrl: 'https://example.invalid/v1', model: 'test-model', apiKey: 'ai-secret' });
    const aiPublic = store2.getAiConfigPublic();
    check('ai 公共配置不暴露 API Key', aiPublic.hasApiKey === true && !Object.prototype.hasOwnProperty.call(aiPublic, 'apiKey'));
    store2.saveAiConfig({ provider: 'custom', baseUrl: 'https://example.invalid/v1', model: 'test-model-2' });
    check('ai 脱敏编辑保留 API Key', store2.getAiConfig().apiKey === 'ai-secret'
      && store2.hydrateAiConfig(aiPublic).apiKey === 'ai-secret');
    let aiHydrateScopeDenied = false;
    try { store2.hydrateAiConfig({ ...aiPublic, baseUrl: 'https://other.invalid/v1' }); } catch (e) { aiHydrateScopeDenied = /重新输入 API Key/.test(e.message); }
    check('ai 禁止将旧 Key 代填到新接口', aiHydrateScopeDenied);
    let aiSaveScopeDenied = false;
    try {
      store2.saveAiConfig({ provider: 'custom', baseUrl: 'https://other.invalid/v1', model: 'test-model-2' });
    } catch (e) { aiSaveScopeDenied = /重新输入 API Key/.test(e.message); }
    check('ai 禁止将旧 Key 保存到新接口', aiSaveScopeDenied);
    let aiProtocolDenied = false;
    try { store2.normalizeAiBaseUrl('file:///tmp/key'); } catch (e) { aiProtocolDenied = /HTTP\/HTTPS/.test(e.message); }
    check('ai 拒绝非 HTTP 接口', aiProtocolDenied);
  } catch (eAi) { fail++; console.log('  ✗ AI 块异常:', eAi && eAi.stack || eAi); }

  // ---- 多连接并发执行器（v2.7.0 共用地基 M1） ----
  try {
    const multiExec = require('./multiExec');
    const order = [];
    let peak = 0, live = 0;
    const slow = (key, ms) => ({ key, run: async () => {
      live++; peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, ms));
      live--; order.push(key);
      return key;
    } });
    const conc = await multiExec.runAll(
      [slow('a', 40), slow('b', 40), slow('c', 40), slow('d', 40), slow('e', 40)],
      { concurrency: 2 });
    check('multiExec 遵守并发上限', peak <= 2 && conc.results.length === 5 && conc.ok, { peak });
    check('multiExec 结果与任务顺序一致', conc.results.map((x) => x.key).join('') === 'abcde',
      conc.results.map((x) => x.key));

    const mixed = await multiExec.runAll([
      { key: 'ok', run: async () => 1 },
      { key: 'bad', run: async () => { throw new Error('这个库挂了'); } },
      { key: 'ok2', run: async () => 2 },
    ], { concurrency: 3 });
    check('multiExec 单个任务失败不影响其它任务',
      mixed.results[0].ok && mixed.results[2].ok && !mixed.results[1].ok
      && mixed.results[1].error === '这个库挂了' && mixed.failed === 1 && !mixed.ok, mixed.results);

    let abortSeen = false;
    const timed = await multiExec.runAll([
      { key: 'fast', run: async () => 'ok' },
      { key: 'slow', run: async ({ signal }) => {
        signal.addEventListener('abort', () => { abortSeen = true; });
        await new Promise((r) => setTimeout(r, 3000));
        return 'never';
      } },
    ], { concurrency: 2, taskTimeoutMs: 60 });
    check('multiExec 超时是逐任务隔离的', timed.results[0].ok && !timed.results[1].ok
      && timed.results[1].timedOut === true, timed.results);
    check('multiExec 超时会 abort 任务信号（让适配器有机会真正取消）', abortSeen);

    const cancelRun = multiExec.createRun({ concurrency: 1, token: 'selftest-cancel' });
    const cancelPromise = cancelRun.run([
      { key: 'one', run: async () => { await new Promise((r) => setTimeout(r, 200)); return 1; } },
      { key: 'two', run: async () => 2 },
      { key: 'three', run: async () => 3 },
    ]);
    const cancelHit = multiExec.cancelRun('selftest-cancel', '自检取消');
    const cancelled = await cancelPromise;
    multiExec.releaseRun(cancelRun);
    check('multiExec 可按令牌统一取消', cancelHit && cancelled.cancelled
      && cancelled.results.length === 3
      && cancelled.results.slice(1).every((x) => x.cancelled), cancelled.results);
    check('multiExec 取消后令牌失效', multiExec.cancelRun('selftest-cancel') === false);
  } catch (eMulti) { fail++; console.log('  ✗ multiExec 块异常:', eMulti && eMulti.stack || eMulti); }

  // ---- Schema 版本时光机（v2.8.0） ----
  try {
    const schemaHistory = require('./schemaHistory');
    const localStore = require('./localStore');
    localStore.clear(schemaHistory.BUCKET);

    const shFile = path.join(os.tmpdir(), `dbpanda-schema-${process.pid}.db`);
    fs.rmSync(shFile, { force: true });
    const sh = new SQLiteAdapter({ id: 'sh', type: 'sqlite', file: shFile });
    await sh.connect();
    const ctx = { connId: 'sh', connName: '时光机自检', db: 'main', schema: null, table: 'evolve', dialect: 'sqlite' };
    const modelNow = async () => {
      const info = await sh.tableInfo('main', null, 'evolve');
      return ddl.infoToModel(info, 'evolve', sh.dialect);
    };

    // ---- 验收场景：加列 → 改类型 → 删列 ----
    await sh.exec('main', 'CREATE TABLE evolve (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    const v0 = schemaHistory.observe(ctx, await modelNow());
    check('时光机 首次观察即记一版', v0.tracked && v0.changed && v0.first && v0.versions === 1, v0);
    const again = schemaHistory.observe(ctx, await modelNow());
    check('时光机 结构没变时不重复记版', again.tracked && !again.changed && again.versions === 1, again);

    await sh.exec('main', 'ALTER TABLE evolve ADD COLUMN score REAL');           // 加列
    schemaHistory.observe(ctx, await modelNow());
    await sh.exec('main', 'ALTER TABLE evolve RENAME TO evolve_tmp');            // 改类型（SQLite 靠重建）
    await sh.exec('main', 'CREATE TABLE evolve (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score TEXT)');
    await sh.exec('main', 'INSERT INTO evolve SELECT id, name, CAST(score AS TEXT) FROM evolve_tmp');
    await sh.exec('main', 'DROP TABLE evolve_tmp');
    schemaHistory.observe(ctx, await modelNow());
    await sh.exec('main', 'ALTER TABLE evolve DROP COLUMN score');               // 删列
    const v3 = schemaHistory.observe(ctx, await modelNow());
    check('时光机 三次变更记成四版', v3.versions === 4, v3.versions);

    const tracked = schemaHistory.listTracked({ connId: 'sh' });
    check('时光机 表清单只解头信息就能列出',
      tracked.length === 1 && tracked[0].table === 'evolve' && tracked[0].versions === 4
      && tracked[0].connName === '时光机自检', tracked[0]);
    const line = schemaHistory.timeline(tracked[0].id);
    check('时光机 时间线按序给出每一版的摘要',
      line.versions.length === 4
      && line.versions.map((v) => v.summary.columns).join(',') === '2,3,3,2'
      && line.versions.every((v, i) => i === 0 || v.at >= line.versions[i - 1].at),
      line.versions.map((v) => v.summary && v.summary.columns));

    // 变更清单说人话
    const c01 = schemaHistory.compare(sh, tracked[0].id, 0, 1);
    check('时光机 变更清单是人话不是 SQL',
      c01.changes.length === 1 && c01.changes[0].kind === 'add' && /新增栏位 score/.test(c01.changes[0].text),
      c01.changes);
    const c12 = schemaHistory.compare(sh, tracked[0].id, 1, 2);
    check('时光机 认得出类型变化',
      c12.changes.some((x) => x.kind === 'type' && /score/.test(x.text) && /REAL/i.test(x.text)),
      c12.changes);
    const c23 = schemaHistory.compare(sh, tracked[0].id, 2, 3);
    check('时光机 认得出删列',
      c23.changes.length === 1 && c23.changes[0].kind === 'remove' && /score/.test(c23.changes[0].text),
      c23.changes);

    // ---- 验收核心：回放出任意中间版本，并且生成的 DDL 真的能跑出目标结构 ----
    // 只比对 SQL 文本不算数——必须把生成的语句真执行一遍，再比结构指纹。
    const replay = async (fromIndex, toIndex) => {
      const result = schemaHistory.compare(sh, tracked[0].id, fromIndex, toIndex);
      if (result.migrationError) return { error: result.migrationError };
      const versions = schemaHistory.timeline(tracked[0].id).versions;
      // 造一张与 from 版结构相同的临时表，把迁移脚本套上去，再看是否等于 to 版
      const probe = new SQLiteAdapter({ id: 'shp', type: 'sqlite', file: ':memory:' });
      await probe.connect();
      const fromModel = JSON.parse(JSON.stringify(
        localStore.read(schemaHistory.BUCKET, tracked[0].id).rows[fromIndex].model));
      const toModel = localStore.read(schemaHistory.BUCKET, tracked[0].id).rows[toIndex].model;
      const created = ddl.buildCreateTable(probe, 'main', null, fromModel);
      for (const sql of created.sqls) await probe.exec('main', sql);
      for (const sql of result.migration) await probe.exec('main', sql);
      const after = ddl.infoToModel(await probe.tableInfo('main', null, 'evolve'), 'evolve', 'sqlite');
      const same = schemaHistory.fingerprint(after) === schemaHistory.fingerprint(toModel);
      await probe.close();
      return { same, sqls: result.migration.length, versions: versions.length };
    };
    const r02 = await replay(0, 2);
    check('时光机 【验收】跨两次变更回放：迁移脚本执行后结构与目标版完全一致',
      r02.same === true, r02);
    const r03 = await replay(0, 3);
    check('时光机 【验收】跨三次变更回放同样一致', r03.same === true, r03);

    // 回滚方向：把两个模型对调再生成一遍，而不是把 SQL 倒着写
    const rollbackWorks = await (async () => {
      const result = schemaHistory.compare(sh, tracked[0].id, 0, 2);
      if (result.rollbackError) return { error: result.rollbackError };
      const probe = new SQLiteAdapter({ id: 'shr', type: 'sqlite', file: ':memory:' });
      await probe.connect();
      const rows = localStore.read(schemaHistory.BUCKET, tracked[0].id).rows;
      const created = ddl.buildCreateTable(probe, 'main', null, JSON.parse(JSON.stringify(rows[2].model)));
      for (const sql of created.sqls) await probe.exec('main', sql);
      for (const sql of result.rollback) await probe.exec('main', sql);
      const after = ddl.infoToModel(await probe.tableInfo('main', null, 'evolve'), 'evolve', 'sqlite');
      const same = schemaHistory.fingerprint(after) === schemaHistory.fingerprint(rows[0].model);
      await probe.close();
      return { same, sqls: result.rollback.length };
    })();
    check('时光机 【验收】回滚脚本执行后结构退回起始版', rollbackWorks.same === true, rollbackWorks);

    // 某一刻的整库结构
    const rows = localStore.read(schemaHistory.BUCKET, tracked[0].id).rows;
    const stateMid = schemaHistory.schemaAt({ connId: 'sh' }, rows[1].at);
    check('时光机 能取出某一刻的整库结构',
      stateMid.length === 1 && stateMid[0].table === 'evolve'
      && stateMid[0].model.columns.length === 3, stateMid.map((x) => x.table));
    const stateBefore = schemaHistory.schemaAt({ connId: 'sh' }, rows[0].at - 1000);
    check('时光机 那之前还没观察到时返回空', stateBefore.length === 0);

    // 删表：记墓碑，并从「当时的整库结构」里消失
    schemaHistory.markDropped(ctx);
    const afterDrop = schemaHistory.listTracked({ connId: 'sh' })[0];
    check('时光机 删表记墓碑', afterDrop.dropped === true && afterDrop.versions === 5, afterDrop);
    check('时光机 已删的表不出现在当前结构里',
      schemaHistory.schemaAt({ connId: 'sh' }, Date.now()).length === 0);

    // 导出
    const exportable = schemaHistory.compare(sh, tracked[0].id, 0, 2);
    const flyway = schemaHistory.exportScript(exportable, 'flyway', 'migration');
    check('时光机 Flyway 导出的文件名带版本号与描述',
      /^V\d{14}__evolve_migrate\.sql$/.test(flyway.fileName)
      && /新增栏位 score/.test(flyway.text) && /;\s*$/.test(flyway.text.trim()), flyway.fileName);
    const liquibase = schemaHistory.exportScript(exportable, 'liquibase', 'migration');
    check('时光机 Liquibase 导出带 changeSet 与 rollback',
      /^\d{14}-evolve_migrate\.xml$/.test(liquibase.fileName)
      && /<changeSet id="\d{14}" author="dbpanda">/.test(liquibase.text)
      && /<rollback>/.test(liquibase.text)
      && !/[<>&](?![a-z]+;)/.test(liquibase.text.split('<!--')[1].split('-->')[0] || ''),
      liquibase.fileName);
    const rollbackFile = schemaHistory.exportScript(exportable, 'flyway', 'rollback');
    check('时光机 回滚方向单独导出', /_rollback\.sql$/.test(rollbackFile.fileName)
      && /回滚/.test(rollbackFile.text), rollbackFile.fileName);

    // 从自由 SQL 里认出被动过结构的表——查询编辑器里跑 DDL 是最常见的改结构方式，
    // 光靠「打开设计表才记录」会漏掉它，而且时间戳还会错
    const targets = (sql) => schemaHistory.ddlTargets(sql).join(',');
    check('时光机 认得出 ALTER / CREATE / DROP TABLE',
      targets('ALTER TABLE products ADD COLUMN sku TEXT') === 'products'
      && targets('CREATE TABLE IF NOT EXISTS shop.t1 (id int)') === 'shop.t1'
      && targets('DROP TABLE IF EXISTS old_t;') === 'old_t');
    check('时光机 索引变化也认到所属表',
      targets('CREATE INDEX idx_a ON orders (uid)') === 'orders');
    check('时光机 改名时新旧名字都看一眼',
      targets('ALTER TABLE a RENAME TO b') === 'a,b');
    check('时光机 字符串与注释里的 DDL 不算数',
      targets("SELECT * FROM t WHERE note = 'create table fake'") === ''
      && targets('-- alter table commented' + String.fromCharCode(10) + 'SELECT 1') === ''
      && targets('UPDATE t SET a = 1') === '');

    // 指纹只认结构上有意义的东西
    const base = { table: 't', columns: [{ name: 'a', type: 'int', notNull: true }], indexes: [], constraints: [], foreignKeys: [] };
    const noise = JSON.parse(JSON.stringify(base));
    noise.rows = 12345;
    noise.autoIncrement = 99;
    check('时光机 行数等噪音不产生新版本',
      schemaHistory.fingerprint(base) === schemaHistory.fingerprint(noise));
    const real = JSON.parse(JSON.stringify(base));
    real.columns[0].notNull = false;
    check('时光机 可空性变化会产生新版本',
      schemaHistory.fingerprint(base) !== schemaHistory.fingerprint(real));

    localStore.clear(schemaHistory.BUCKET);
    await sh.close();
    fs.rmSync(shFile, { force: true });
  } catch (eSchema) { fail++; console.log('  ✗ 时光机块异常:', eSchema && eSchema.stack || eSchema); }

  // ---- 列画像（v2.8.0） ----
  try {
    const profile = require('./profile');

    // 每列该怎么画，由类型决定
    const planKind = (type) => profile.planFor({ name: 'x', type }, 'mysql').kind;
    check('画像 按类型决定统计口径',
      planKind('int') === 'numeric' && planKind('decimal(10,2)') === 'numeric'
      && planKind('varchar(50)') === 'simple' && planKind('text') === 'simple'
      && planKind('blob') === 'opaque' && planKind('json') === 'opaque',
      [planKind('int'), planKind('varchar(50)'), planKind('blob')]);

    const pfFile = path.join(os.tmpdir(), `dbpanda-profile-${process.pid}.db`);
    fs.rmSync(pfFile, { force: true });
    const pa = new SQLiteAdapter({ id: 'pf', type: 'sqlite', file: pfFile });
    await pa.connect();
    await pa.exec('main', `CREATE TABLE t (
      id INTEGER PRIMARY KEY, status TEXT, amount REAL, note TEXT, blob_col BLOB)`);
    // 1000 行：status 只有 3 种取值（枚举），note 九成为空，amount 0..999
    const rows = [];
    const statuses = ['已完成', '待付款', '已取消'];
    for (let i = 1; i <= 1000; i++) {
      const st = statuses[i % 3 === 0 ? 0 : (i % 3 === 1 ? 1 : 2)];
      rows.push(`(${i}, '${st}', ${i - 1}, ${i % 10 === 0 ? `'n${i}'` : 'NULL'}, NULL)`);
    }
    for (let i = 0; i < rows.length; i += 200) {
      await pa.exec('main', `INSERT INTO t VALUES ${rows.slice(i, i + 200).join(',')}`);
    }

    const pf = await profile.profileTable(pa, { db: 'main', table: 't' });
    const byName = new Map(pf.columns.map((c) => [c.name, c]));
    check('画像 全表统计时如实标注「基于全表」',
      pf.scope.sampled === false && pf.scope.label === '基于全表'
      && pf.totalRows === 1000 && pf.scanned === 1000, pf.scope);
    check('画像 空值率算得对',
      Math.abs(byName.get('note').nullRate - 0.9) < 0.001
      && byName.get('note').nulls === 900
      && byName.get('status').nullRate === 0, {
        note: byName.get('note').nullRate, status: byName.get('status').nullRate,
      });
    check('画像 去重数与「唯一」判定',
      byName.get('status').distinct === 3 && !byName.get('status').unique
      && byName.get('id').distinct === 1000 && byName.get('id').unique === true,
      { status: byName.get('status').distinct, id: byName.get('id').unique });
    check('画像 枚举列给出 Top N 分布且比例正确', (() => {
      const top = byName.get('status').top;
      if (!top || top.length !== 3) return false;
      const total = top.reduce((sum, item) => sum + item.count, 0);
      return total === 1000 && Math.abs(top[0].rate - top[0].count / 1000) < 1e-9
        && top[0].count >= top[1].count;
    })(), byName.get('status').top);
    check('画像 数值列给出最值与平均',
      byName.get('amount').min === 0 && byName.get('amount').max === 999
      && Math.abs(byName.get('amount').avg - 499.5) < 0.001,
      { min: byName.get('amount').min, max: byName.get('amount').max, avg: byName.get('amount').avg });
    check('画像 数值列的直方图分桶数与总数都对', (() => {
      const h = byName.get('amount').histogram;
      return Array.isArray(h) && h.length === profile.HISTOGRAM_BUCKETS
        && h.reduce((sum, n) => sum + n, 0) === 1000;
    })(), byName.get('amount').histogram);
    check('画像 二进制列只统计空值率，不算去重也不取分布',
      byName.get('blob_col').kind === 'opaque'
      && byName.get('blob_col').distinct === null
      && byName.get('blob_col').top === null
      && byName.get('blob_col').nullRate === 1, byName.get('blob_col'));
    check('画像 唯一列不取分布（那是标识不是枚举）',
      byName.get('id').top === null && /每行取值都不同/.test(byName.get('id').note),
      byName.get('id').note);

    // ---- 采样：必须如实说明是「前 N 行」而不是含糊的「采样」 ----
    const sampled = await profile.profileTable(pa, { db: 'main', table: 't', sampleThreshold: 100 });
    check('画像 超过阈值时改用前 N 行并标注清楚',
      sampled.scope.sampled === true
      && /基于前 100 行（非随机）/.test(sampled.scope.label)
      && /不是随机样本/.test(sampled.scope.note)
      && sampled.scanned === 100, sampled.scope);
    check('画像 采样结果确实只统计了那 N 行',
      sampled.columns.find((c) => c.name === 'id').distinct === 100,
      sampled.columns.find((c) => c.name === 'id').distinct);
    const forced = await profile.profileTable(pa, {
      db: 'main', table: 't', sampleThreshold: 100, scope: 'full',
    });
    check('画像 可以强制改回全表统计',
      forced.scope.sampled === false && forced.scanned === 1000, forced.scope);

    // 「后加的列」正是前 N 行会给出错误结论的场景——所以标注必须精确
    await pa.exec('main', 'ALTER TABLE t ADD COLUMN added_later TEXT');
    await pa.exec('main', "UPDATE t SET added_later = 'x' WHERE id > 500");
    const biased = await profile.profileTable(pa, { db: 'main', table: 't', sampleThreshold: 100 });
    const full2 = await profile.profileTable(pa, { db: 'main', table: 't', scope: 'full' });
    check('画像 前 N 行对后加的列确实会偏（因此标注不能含糊）',
      biased.columns.find((c) => c.name === 'added_later').nullRate === 1
      && Math.abs(full2.columns.find((c) => c.name === 'added_later').nullRate - 0.5) < 0.001,
      {
        sampled: biased.columns.find((c) => c.name === 'added_later').nullRate,
        full: full2.columns.find((c) => c.name === 'added_later').nullRate,
      });

    // 非 SQL 数据源明确拒绝，而不是给一套语义不同的数字
    let nonSql = '';
    try {
      await profile.profileTable({
        dialect: 'redis', fetchTablePage: async () => ({ columns: [], rows: [] }),
      }, { db: '0', table: 'k' });
    } catch (e) { nonSql = e.message; }
    check('画像 非 SQL 数据源明确不支持', /不支持列画像/.test(nonSql) && /统计口径/.test(nonSql), nonSql);

    await pa.close();
    fs.rmSync(pfFile, { force: true });
  } catch (ePf) { fail++; console.log('  ✗ 列画像块异常:', ePf && ePf.stack || ePf); }

  // ---- 多库广播执行（v2.7.0 M2） ----
  try {
    const broadcast = require('./broadcast');

    // 通配展开
    check('广播 通配转正则', broadcast.globToRegExp('order_db_*').test('order_db_07')
      && !broadcast.globToRegExp('order_db_*').test('user_db_07')
      && broadcast.globToRegExp('shop').test('SHOP'));
    check('广播 通配里的正则元字符按字面处理',
      broadcast.globToRegExp('a.b').test('a.b') && !broadcast.globToRegExp('a.b').test('axb'));

    const bcConns = [
      { id: 'c1', name: '订单库-01', type: 'mysql', env: '' },
      { id: 'c2', name: '订单库-02', type: 'mysql', env: 'prod' },
      { id: 'c3', name: '用户库', type: 'postgres', env: '' },
      { id: 'c4', name: '没打开的库', type: 'mysql', env: '' },
    ];
    const bcDbs = { c1: ['shop_01', 'shop_02', 'other'], c2: ['shop_09'], c3: ['users'] };
    const bcDeps = {
      connections: () => bcConns,
      isOpen: (id) => id !== 'c4',
      databases: (id) => bcDbs[id] || [],
      adapter: () => { throw new Error('本用例不执行'); },
    };
    const expanded = broadcast.expandTargets([{ conn: '订单库-*', db: 'shop_*' }], bcDeps);
    check('广播 连接与库都支持通配',
      expanded.targets.map((t) => `${t.connName}/${t.db}`).join(',')
        === '订单库-01/shop_01,订单库-01/shop_02,订单库-02/shop_09', expanded.targets);
    const missed = broadcast.expandTargets([{ conn: '没打开的库' }, { conn: '压根不存在' }], bcDeps);
    check('广播 未打开与不存在的连接如实报告，不静默跳过',
      missed.targets.length === 0 && missed.misses.length === 2
      && missed.misses.some((m) => /尚未打开/.test(m))
      && missed.misses.some((m) => /没有匹配/.test(m)), missed.misses);
    const deduped = broadcast.expandTargets(
      [{ conn: '订单库-01', db: 'shop_01' }, { conn: '订单库-01', db: 'shop_0*' }], bcDeps);
    check('广播 同一个目标被选中多次只保留一个',
      deduped.targets.map((t) => t.db).join(',') === 'shop_01,shop_02', deduped.targets);

    // ---- 验收：32 个 SQLite 库广播 SELECT ----
    const bcAdapters = {};
    const bcTargets = [];
    for (let i = 1; i <= 32; i++) {
      const id = `bc${i}`;
      const adapter = new SQLiteAdapter({ id, type: 'sqlite', file: ':memory:' });
      await adapter.connect();
      await adapter.exec('main', 'CREATE TABLE t (id INTEGER PRIMARY KEY, shard INTEGER, name TEXT)');
      await adapter.exec('main', `INSERT INTO t VALUES (1, ${i}, 'n${i}a'), (2, ${i}, 'n${i}b')`);
      bcAdapters[id] = adapter;
      bcTargets.push({ connId: id, connName: `分库${i}`, db: 'main', env: '' });
    }
    const runDeps = { ...bcDeps, adapter: (id) => bcAdapters[id] };
    const broadcasted = await broadcast.run(
      { targets: bcTargets, sql: 'SELECT id, shard, name FROM t ORDER BY id', concurrency: 8 },
      runDeps);
    check('广播 【验收】32 个库的结果纵向合并，且带来源列',
      broadcasted.kind === 'select'
      && broadcasted.columns.slice(0, 2).map((c) => c.name).join(',') === '来源连接,来源库'
      && broadcasted.rows.length === 64
      && broadcasted.rows[0][0] === '分库1' && broadcasted.rows[0][1] === 'main'
      && broadcasted.matrix.length === 32 && broadcasted.matrix.every((m) => m.ok),
      { kind: broadcasted.kind, rows: broadcasted.rows.length, cols: broadcasted.columns.map((c) => c.name) });
    check('广播 来源列指向的确实是那个库的数据', (() => {
      const row = broadcasted.rows.find((r) => r[0] === '分库7');
      return row && Number(row[3]) === 7;
    })(), broadcasted.rows.find((r) => r[0] === '分库7'));
    check('广播 如实标注不是原子操作', broadcasted.atomic === false);

    // ---- 验收：一个库故意报错，其余成功且错误可见 ----
    await bcAdapters.bc5.exec('main', 'DROP TABLE t');
    const partial = await broadcast.run(
      { targets: bcTargets, sql: 'SELECT id FROM t', concurrency: 8 }, runDeps);
    const bad = partial.matrix.filter((m) => !m.ok);
    check('广播 【验收】单库失败不影响其余，失败项可见且带原因',
      bad.length === 1 && bad[0].connName === '分库5' && /t/.test(bad[0].error)
      && partial.matrix.filter((m) => m.ok).length === 31
      && partial.rows.length === 62 && partial.failed === 1 && !partial.ok,
      { failed: bad.map((m) => [m.connName, m.error]) });
    // 失败项单独重试：把失败的目标挑出来再跑一次即可，接口不变
    await bcAdapters.bc5.exec('main', 'CREATE TABLE t (id INTEGER PRIMARY KEY, shard INTEGER, name TEXT)');
    await bcAdapters.bc5.exec('main', "INSERT INTO t VALUES (1,5,'x'),(2,5,'y')");
    const retried = await broadcast.run(
      { targets: bcTargets.filter((t) => bad.some((m) => m.connId === t.connId)), sql: 'SELECT id FROM t' },
      runDeps);
    check('广播 失败项可以单独重试', retried.ok && retried.matrix.length === 1
      && retried.rows.length === 2, retried.matrix);

    // 列不一致：按列名取并集并如实报告，绝不按位置对齐
    await bcAdapters.bc9.exec('main', 'ALTER TABLE t ADD COLUMN extra TEXT');
    const uneven = await broadcast.run(
      { targets: bcTargets.slice(0, 10), sql: 'SELECT * FROM t', concurrency: 4 }, runDeps);
    check('广播 各库列不一致时取并集并标注出来',
      uneven.mismatched === true
      && uneven.columns.map((c) => c.name).includes('extra')
      && uneven.rows.filter((r) => r[r.length - 1] !== null).length === 0,
      uneven.columns.map((c) => c.name));

    // ---- 验收：执行中取消 ----
    const slowAdapters = {};
    const slowTargets = [];
    for (let i = 1; i <= 6; i++) {
      const id = `slow${i}`;
      slowAdapters[id] = {
        dialect: 'sqlite',
        runScript: async () => { await new Promise((r) => setTimeout(r, 3000)); return [{ columns: [{ name: 'a' }], rows: [[1]] }]; },
        cancelOperation: async () => true,
      };
      slowTargets.push({ connId: id, connName: `慢库${i}`, db: 'main' });
    }
    const cancelStarted = Date.now();
    const cancelPromise = broadcast.run(
      { targets: slowTargets, sql: 'SELECT 1', concurrency: 6, token: 'selftest-bc-cancel' },
      { ...runDeps, adapter: (id) => slowAdapters[id] });
    await new Promise((r) => setTimeout(r, 120));
    const cancelHit = require('./multiExec').cancelRun('selftest-bc-cancel', '自检取消');
    const cancelled = await cancelPromise;
    const cancelMs = Date.now() - cancelStarted;
    check('广播 【验收】执行中取消，2 秒内全部结束',
      cancelHit && cancelled.cancelled && cancelMs < 2000
      && cancelled.matrix.every((m) => !m.ok && m.cancelled),
      { ms: cancelMs, states: cancelled.matrix.map((m) => m.cancelled) });

    // 逐库超时隔离
    const mixedAdapters = {
      fast: { dialect: 'sqlite', runScript: async () => [{ columns: [{ name: 'a' }], rows: [[1]] }] },
      slow: { dialect: 'sqlite', runScript: async () => { await new Promise((r) => setTimeout(r, 3000)); return []; } },
    };
    const timedOut = await broadcast.run({
      targets: [{ connId: 'fast', connName: '快库', db: 'main' }, { connId: 'slow', connName: '慢库', db: 'main' }],
      sql: 'SELECT 1', concurrency: 2, taskTimeoutMs: 150,
    }, { ...runDeps, adapter: (id) => mixedAdapters[id] });
    check('广播 逐库超时隔离：慢库超时不拖累快库',
      timedOut.matrix[0].ok && !timedOut.matrix[1].ok && timedOut.matrix[1].timedOut,
      timedOut.matrix.map((m) => [m.connName, m.ok, m.timedOut]));

    // 多环境对比
    const compareAdapters = {
      dev: { dialect: 'sqlite', runScript: async () => [{ columns: [{ name: 'k' }], rows: [['a'], ['b']] }] },
      test: { dialect: 'sqlite', runScript: async () => [{ columns: [{ name: 'k' }], rows: [['a'], ['b']] }] },
      prod: { dialect: 'sqlite', runScript: async () => [{ columns: [{ name: 'k' }], rows: [['a'], ['c']] }] },
    };
    const compared = await broadcast.run({
      targets: [
        { connId: 'dev', connName: 'dev', db: 'main' },
        { connId: 'test', connName: 'test', db: 'main' },
        { connId: 'prod', connName: 'prod', db: 'main' },
      ],
      sql: 'SELECT k FROM cfg', compare: true,
    }, { ...runDeps, adapter: (id) => compareAdapters[id] });
    check('广播 多环境对比找出配置漂移',
      compared.diff.comparable && compared.diff.baseline === 'dev / main'
      && compared.diff.items[0].same === true
      && compared.diff.items[1].same === false
      && compared.diff.items[1].onlyBase === 1 && compared.diff.items[1].onlyThis === 1,
      compared.diff);

    let noTarget = '';
    try { await broadcast.run({ targets: [], sql: 'SELECT 1' }, runDeps); } catch (e) { noTarget = e.message; }
    check('广播 没选目标时明确报错', /没有选择任何目标库/.test(noTarget), noTarget);

    for (const adapter of Object.values(bcAdapters)) await adapter.close();
  } catch (eBc) { fail++; console.log('  ✗ 广播块异常:', eBc && eBc.stack || eBc); }

  // ---- 跨库联邦查询（v2.7.0 M4） ----
  try {
    const fed = require('./federated');

    // SQL 扫描：字符串与注释里的方括号不是引用
    const scanned = fed.scanRefs(
      "SELECT * FROM [a.b.c] WHERE note = '[not.a.ref]' -- [nor.this.one]\n"
      + '/* [nor.this] */ JOIN [d.e.f] ON 1=1');
    check('联邦 扫描只认真正的跨源引用', scanned.length === 2
      && scanned[0].inner === 'a.b.c' && scanned[1].inner === 'd.e.f',
      scanned.map((x) => x.inner));
    let unclosed = false;
    try { fed.scanRefs('SELECT * FROM [a.b.c'); } catch (e) { unclosed = /右方括号/.test(e.message); }
    check('联邦 未闭合的引用明确报错', unclosed);
    check('联邦 引用内双引号保护含点的名字',
      fed.splitRefParts('"华东.订单".app.orders').join('|') === '华东.订单|app|orders',
      fed.splitRefParts('"华东.订单".app.orders'));

    // 引用解析
    const conns = [
      { id: 'c1', name: '订单库', type: 'mysql', database: 'shop' },
      { id: 'c2', name: '华东.用户', type: 'postgres', database: 'users' },
      { id: 'c3', name: '重名', type: 'mysql' },
      { id: 'c4', name: '重名', type: 'mysql' },
    ];
    const r1 = fed.resolveRef('订单库.shop.orders', conns);
    check('联邦 解析 连接.库.表', r1.conn.id === 'c1' && r1.db === 'shop' && r1.table === 'orders', r1);
    const r2 = fed.resolveRef('"华东.用户".users.public.profile', conns);
    check('联邦 连接名含点时按最长前缀匹配', r2.conn.id === 'c2' && r2.db === 'users'
      && r2.schema === 'public' && r2.table === 'profile', r2);
    const r3 = fed.resolveRef('订单库.orders', conns);
    check('联邦 省略库名时用连接的默认库', r3.conn.id === 'c1' && r3.db === 'shop' && r3.table === 'orders', r3);
    const r4 = fed.resolveRef('c2.users.profile', conns);
    check('联邦 允许直接用连接 ID', r4.conn.id === 'c2' && r4.table === 'profile', r4);
    let dupErr = '';
    try { fed.resolveRef('重名.db.t', conns); } catch (e) { dupErr = e.message; }
    check('联邦 连接重名时拒绝猜测并给出可操作出路', /对应 2 个连接/.test(dupErr) && /连接 ID/.test(dupErr), dupErr);
    let missErr = '';
    try { fed.resolveRef('不存在的连接.db.t', conns); } catch (e) { missErr = e.message; }
    check('联邦 连接不存在时列出已知连接', /找不到名为/.test(missErr) && /订单库/.test(missErr), missErr);

    // 只读判定
    const selectOk = (sql) => { try { fed.assertSingleSelect(sql); return true; } catch (e) { return false; } };
    check('联邦 允许 SELECT 与 CTE', selectOk('SELECT 1') && selectOk('WITH x AS (SELECT 1) SELECT * FROM x'));
    check('联邦 拒绝写操作与多语句',
      !selectOk('UPDATE t SET a = 1') && !selectOk('DELETE FROM t')
      && !selectOk('SELECT 1; SELECT 2') && !selectOk('CREATE TABLE t (a int)'));

    // 值绑定：搬运的是明文原值，不能套用出境用的 sanitizeValue
    check('联邦 值绑定 布尔转 0/1、Date 转字符串、对象转 JSON',
      fed.bindValue(true) === 1 && fed.bindValue(false) === 0
      && fed.bindValue(new Date(2026, 0, 2, 3, 4, 5)) === '2026-01-02 03:04:05'
      && fed.bindValue({ a: 1 }) === '{"a":1}'
      && fed.bindValue(null) === null && fed.bindValue(undefined) === null);
    check('联邦 值绑定 保留 Buffer 原样（不转十六进制预览）',
      Buffer.isBuffer(fed.bindValue(Buffer.alloc(1000, 7)))
      && fed.bindValue(Buffer.alloc(1000, 7)).length === 1000);
    check('联邦 读回时把 BigInt 收窄回 number，超安全范围的保持原样',
      fed.narrowInt(42n) === 42 && typeof fed.narrowInt(42n) === 'number'
      && typeof fed.narrowInt(9223372036854775807n) === 'bigint'
      && fed.narrowInt('x') === 'x');

    // ---- 端到端：两个独立连接 join ----
    // 用两个内存 SQLite 冒充两个连接。走的是和真实 MySQL×PostgreSQL 完全相同的代码路径
    // （readTablePages 取数 → 类型映射 → 本地建表 → 改写 SQL → 本地执行），
    // 差别只在适配器实例，因此这条链路的正确性不依赖任何外部数据库即可回归。
    const srcA = new SQLiteAdapter({ id: 'fa', type: 'sqlite', file: ':memory:' });
    const srcB = new SQLiteAdapter({ id: 'fb', type: 'sqlite', file: ':memory:' });
    await srcA.connect();
    await srcB.connect();
    await srcA.exec('main', 'CREATE TABLE orders (id INTEGER PRIMARY KEY, uid INTEGER, amount REAL)');
    await srcA.exec('main', 'INSERT INTO orders VALUES (1,10,99.5),(2,11,20.0),(3,10,5.25),(4,99,1.0)');
    await srcB.exec('main', 'CREATE TABLE users (uid INTEGER PRIMARY KEY, name TEXT, vip INTEGER)');
    await srcB.exec('main', "INSERT INTO users VALUES (10,'张三',1),(11,'李四',0),(12,'王五',1)");

    const fedConns = [
      { id: 'fa', name: '订单源', type: 'sqlite', database: 'main' },
      { id: 'fb', name: '用户源', type: 'sqlite', database: 'main' },
    ];
    const adapters = { fa: srcA, fb: srcB };
    const deps = {
      connections: () => fedConns,
      isOpen: (id) => !!adapters[id],
      adapter: (id) => adapters[id],
    };

    const opened = await fed.openSession('selftest');
    const sid = opened.sessionId;
    const joinSql = 'SELECT u.name, COUNT(*) AS cnt, SUM(o.amount) AS total\n'
      + 'FROM [订单源.main.orders] o JOIN [用户源.main.users] u ON o.uid = u.uid\n'
      + 'GROUP BY u.name ORDER BY u.name';
    const joined = await fed.runQuery({ sessionId: sid, sql: joinSql }, 'selftest', { deps });
    // 手工算出的期望值：uid=99 在用户表里没有，必须被 join 掉
    const expected = [['张三', 2, 104.75], ['李四', 1, 20]];
    check('联邦 跨两个连接的 join 结果与手工比对一致',
      JSON.stringify(joined.rows) === JSON.stringify(expected), joined.rows);
    check('联邦 报告每个源表的拉取情况', joined.sources.length === 2
      && joined.sources.every((s) => s.rows > 0 && s.ms >= 0)
      && joined.sources.map((s) => s.rows).sort().join(',') === '3,4', joined.sources);
    check('联邦 如实标注非一致性快照', joined.snapshotConsistent === false);
    check('联邦 结果集不可就地编辑', joined.editable === undefined);

    // 自连接：同一张表出现两次只拉一次
    const selfJoin = await fed.runQuery({
      sessionId: sid,
      sql: 'SELECT a.id FROM [订单源.main.orders] a JOIN [订单源.main.orders] b ON a.uid = b.uid AND a.id < b.id ORDER BY a.id',
    }, 'selftest', { deps });
    check('联邦 同一张表被引用两次只拉取一次',
      selfJoin.sources.length === 1 && JSON.stringify(selfJoin.rows) === JSON.stringify([[1]]),
      { sources: selfJoin.sources.length, rows: selfJoin.rows });

    // 行数上限：明确拒绝而不是静默截断
    let capErr = '';
    try {
      await fed.runQuery({ sessionId: sid, sql: 'SELECT * FROM [订单源.main.orders]', maxRowsPerSource: 2 },
        'selftest', { deps });
    } catch (e) { capErr = e.message; }
    check('联邦 超过单源行数上限时明确拒绝', /拉取上限/.test(capErr) && /数据传输/.test(capErr), capErr);
    check('联邦 拒绝时说明为什么不截断', /截断/.test(capErr), capErr);

    // 连接没打开时给出可操作提示，而不是「连接未打开或已断开」
    const closedDeps = { ...deps, isOpen: () => false };
    let notOpenErr = '';
    try {
      await fed.runQuery({ sessionId: sid, sql: 'SELECT * FROM [订单源.main.orders]' }, 'selftest', { deps: closedDeps });
    } catch (e) { notOpenErr = e.message; }
    check('联邦 连接未打开时提示先打开连接', /尚未打开/.test(notOpenErr) && /连接树/.test(notOpenErr), notOpenErr);

    // 无损：长文本与大 BLOB 必须按原值存进本地引擎
    await srcA.exec('main', 'CREATE TABLE big (id INTEGER PRIMARY KEY, txt TEXT, bin BLOB)');
    const longText = 'x'.repeat(300000);
    const stmtBig = srcA.db.prepare('INSERT INTO big VALUES (?,?,?)');
    stmtBig.run([1, longText, Buffer.alloc(1000, 7)]);
    const lossless = await fed.runQuery({
      sessionId: sid,
      sql: 'SELECT length(txt) AS tlen, length(bin) AS blen FROM [订单源.main.big]',
    }, 'selftest', { deps });
    check('联邦 长文本与大 BLOB 按原值搬运（不套用出境截断）',
      JSON.stringify(lossless.rows) === JSON.stringify([[300000, 1000]]), lossless.rows);

    // 把上一个结果集当表继续查
    let noResultErr = '';
    const fresh = await fed.openSession('selftest');
    try { await fed.saveResult({ sessionId: fresh.sessionId, name: 't' }, 'selftest'); }
    catch (e) { noResultErr = e.message; }
    fed.closeSession(fresh.sessionId, 'selftest');
    check('联邦 没有结果时拒绝保存结果表', /还没有可保存的结果/.test(noResultErr), noResultErr);

    await fed.runQuery({ sessionId: sid, sql: joinSql }, 'selftest', { deps });
    const saved = await fed.saveResult({ sessionId: sid, name: '按人汇总' }, 'selftest');
    check('联邦 结果表名允许中文，保存的就是刚才那份结果',
      saved.name === '按人汇总' && saved.rows === 2, saved);
    const reuse = await fed.runQuery({
      sessionId: sid, sql: 'SELECT name FROM 按人汇总 WHERE cnt > 1',
    }, 'selftest', { deps });
    check('联邦 结果表可以被后续查询当普通表引用（无需再回源库）',
      reuse.sources.length === 0 && JSON.stringify(reuse.rows) === JSON.stringify([['张三']]),
      { sources: reuse.sources.length, rows: reuse.rows });
    let badName = '';
    try { await fed.saveResult({ sessionId: sid, name: '1bad' }, 'selftest'); }
    catch (e) { badName = e.message; }
    check('联邦 拒绝非法结果表名', /只能是字母、数字、下划线或中文/.test(badName), badName);
    let reservedName = '';
    try { await fed.saveResult({ sessionId: sid, name: '_src_x' }, 'selftest'); }
    catch (e) { reservedName = e.message; }
    check('联邦 结果表名不能占用源表快照的前缀', /保留给源表快照/.test(reservedName), reservedName);

    const described = fed.describeSession({ sessionId: sid }, 'selftest');
    check('联邦 会话能列出已拉取的源表与结果表',
      described.sources.length >= 1 && described.results.some((r) => r.name === '按人汇总'), described);

    // 会话关闭即释放（受限版承诺「本地内存计算」，关掉就什么都不剩）
    check('联邦 关闭会话返回成功', fed.closeSession(sid, 'selftest') === true);
    let goneErr = '';
    try { fed.describeSession({ sessionId: sid }, 'selftest'); } catch (e) { goneErr = e.message; }
    check('联邦 会话关闭后不可再用', /不存在或已关闭/.test(goneErr), goneErr);
    check('联邦 重复关闭是幂等的', fed.closeSession(sid, 'selftest') === false);

    // ---- 谓词下推与列裁剪 ----
    // 下推的价值在于「少拉行」，风险在于「推错了不报错、只给出看着正常的错结果」。
    // 因此每条用例都同时验两件事：拉回来的行数确实少了，且结果与不下推时完全一致。
    const pushA = new SQLiteAdapter({ id: 'pa', type: 'sqlite', file: ':memory:' });
    const pushB = new SQLiteAdapter({ id: 'pb', type: 'sqlite', file: ':memory:' });
    await pushA.connect();
    await pushB.connect();
    await pushA.exec('main',
      'CREATE TABLE big (id INTEGER PRIMARY KEY, uid INTEGER, amount REAL, note TEXT, created TEXT)');
    const chunk = [];
    for (let i = 1; i <= 10000; i++) {
      chunk.push(`(${i}, ${(i % 20) + 1}, ${i}, 'note-${i}', '2026-01-${String((i % 28) + 1).padStart(2, '0')}')`);
    }
    for (let i = 0; i < chunk.length; i += 2000) {
      await pushA.exec('main', `INSERT INTO big VALUES ${chunk.slice(i, i + 2000).join(',')}`);
    }
    await pushB.exec('main', 'CREATE TABLE dim (uid INTEGER PRIMARY KEY, label TEXT)');
    await pushB.exec('main',
      "INSERT INTO dim SELECT 1, 'L1' UNION SELECT 2, 'L2' UNION SELECT 3, 'L3'");
    const pushConns = [
      { id: 'pa', name: '大表源', type: 'sqlite', database: 'main' },
      { id: 'pb', name: '维表源', type: 'sqlite', database: 'main' },
    ];
    const pushAdapters = { pa: pushA, pb: pushB };
    const pushDeps = {
      connections: () => pushConns,
      isOpen: (cid) => !!pushAdapters[cid],
      adapter: (cid) => pushAdapters[cid],
    };
    const pushSession = (await fed.openSession('selftest')).sessionId;
    const runFed = (sql, extra) => fed.runQuery(
      { sessionId: pushSession, sql, resultMaxRows: 100000, ...(extra || {}) },
      'selftest', { deps: pushDeps },
    );

    // 数字列上的范围条件：能推，且必须少拉行
    const pushed = await runFed(
      'SELECT b.id, b.amount FROM [大表源.main.big] b WHERE b.amount > 9990 ORDER BY b.id');
    check('下推 数字列范围条件推给源库，拉回的行数大幅减少',
      pushed.sources[0].rows === 10 && pushed.pushdown.pushed === 1
      && /b\.amount > 9990/.test(pushed.sources[0].pushed[0]),
      { rows: pushed.sources[0].rows, pushed: pushed.sources[0].pushed });

    // 同一条查询，把条件写成函数调用让它推不动；结果必须一模一样
    const notPushed = await runFed(
      'SELECT b.id, b.amount FROM [大表源.main.big] b WHERE abs(b.amount) > 9990 ORDER BY b.id');
    check('下推 推不动时整表拉取，结果与下推版完全一致',
      notPushed.sources[0].rows === 10000 && notPushed.pushdown.pushed === 0
      && JSON.stringify(notPushed.rows) === JSON.stringify(pushed.rows),
      { pulled: notPushed.sources[0].rows, same: JSON.stringify(notPushed.rows) === JSON.stringify(pushed.rows) });

    // 多表 join：两边的条件各推各的
    const pushJoined = await runFed(
      'SELECT b.id, d.label FROM [大表源.main.big] b JOIN [维表源.main.dim] d ON b.uid = d.uid '
      + "WHERE b.amount > 9990 AND d.label = 'L1' ORDER BY b.id");
    check('下推 join 两侧的条件各自推给各自的源库',
      pushJoined.sources.length === 2 && pushJoined.pushdown.pushed === 2
      && pushJoined.sources.every((s) => s.rows <= 10), pushJoined.sources.map((s) => [s.ref, s.rows]));

    // 字符串列上的范围比较不能推：各家排序规则不同，推过去可能少捞行
    const strRange = await runFed(
      "SELECT b.id FROM [大表源.main.big] b WHERE b.note > 'note-9990' ORDER BY b.id");
    check('下推 字符串列的范围比较拒绝下推并说明原因',
      strRange.pushdown.pushed === 0 && strRange.sources[0].rows === 10000
      && strRange.pushdown.skipped.some((s) => /排序规则/.test(s.reason)),
      strRange.pushdown.skipped);
    // 但字符串列的等值是安全的（源库只会更宽松，本地那份条件会把多的滤掉）
    const strEq = await runFed(
      "SELECT b.id FROM [大表源.main.big] b WHERE b.note = 'note-777'");
    check('下推 字符串列的等值可以推', strEq.pushdown.pushed === 1 && strEq.sources[0].rows === 1,
      { rows: strEq.sources[0].rows });

    // 顶层 OR：条件不是合取式，任何一段都不能单独推
    const orQuery = await runFed(
      'SELECT b.id FROM [大表源.main.big] b WHERE b.amount > 9990 OR b.uid = 1');
    check('下推 顶层 OR 时整体不推', orQuery.pushdown.pushed === 0
      && orQuery.sources[0].rows === 10000);

    // 外连接：提前过滤空侧会改变结果，整体不推
    const outer = await runFed(
      'SELECT b.id FROM [大表源.main.big] b LEFT JOIN [维表源.main.dim] d ON b.uid = d.uid '
      + 'WHERE b.amount > 9990');
    check('下推 出现外连接时整体不推', outer.pushdown.pushed === 0
      && !outer.pushdown.ok && /外连接/.test(outer.pushdown.reason), outer.pushdown.reason);

    // 列裁剪：全限定写法时只取用得上的列（主键始终保留，keyset 翻页要用）
    check('下推 全限定查询会裁剪列，但保留主键',
      pushed.sources[0].columns.includes('id') && pushed.sources[0].columns.includes('amount')
      && !pushed.sources[0].columns.includes('note'), pushed.sources[0].columns);
    const starQuery = await runFed('SELECT * FROM [维表源.main.dim]');
    check('下推 SELECT * 时不裁剪列',
      starQuery.sources[0].columns.length === 2, starQuery.sources[0].columns);

    // ---- 这才是「摘掉受限」的证据：下推之后，原本超限的查询能跑通 ----
    let cappedErr = '';
    try {
      await runFed('SELECT b.id FROM [大表源.main.big] b WHERE abs(b.amount) > 9990',
        { maxRowsPerSource: 100 });
    } catch (e) { cappedErr = e.message; }
    check('下推 推不动时仍会撞上行数上限', /拉取上限/.test(cappedErr), cappedErr);
    const withinCap = await runFed('SELECT b.id FROM [大表源.main.big] b WHERE b.amount > 9990',
      { maxRowsPerSource: 100 });
    check('下推 【关键】同样的 100 行上限下，可下推的等价查询顺利跑通',
      withinCap.rows.length === 10 && withinCap.sources[0].rows === 10,
      { rows: withinCap.rows.length });

    fed.closeSession(pushSession, 'selftest');
    await pushA.close();
    await pushB.close();

    await srcA.close();
    await srcB.close();
  } catch (eFed) { fail++; console.log('  ✗ 联邦查询块异常:', eFed && eFed.stack || eFed); }

  // ---- 本地加密快照存储（v2.7.0 共用地基 M1） ----
  try {
    const localStore = require('./localStore');
    if (!localStore.available()) {
      check('localStore 安全存储不可用时明确拒绝而不是明文落盘', (() => {
        try { localStore.put('selftest', { a: 1 }, [[1]]); return false; }
        catch (e) { return /安全存储不可用/.test(e.message); }
      })());
    } else {
      const secret = '自检口令-1cb3f7d9-不应明文出现在磁盘上';
      const putResult = localStore.put('selftest', { table: 't', note: secret }, [[secret, 42], [null, 0]]);
      check('localStore 写入返回 id 与占用字节', /^[a-z0-9]+-[0-9a-f]{12}$/.test(putResult.id)
        && putResult.bytes > 0, putResult);
      const listed = localStore.list('selftest');
      check('localStore 列表只需解头信息就能拿到元数据',
        listed.length === 1 && listed[0].table === 't' && listed[0].rowCount === 2
        && listed[0].createdAt > 0, listed[0]);
      const back = localStore.read('selftest', putResult.id);
      check('localStore 读回的行数据与写入完全一致',
        JSON.stringify(back.rows) === JSON.stringify([[secret, 42], [null, 0]]), back.rows);
      // 硬约束：磁盘上不得出现明文
      const dir = path.join(localStore.rootDir(), 'selftest');
      const bytes = Buffer.concat(fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f))));
      check('localStore 落盘内容确实是密文（明文不出现在任何文件里）',
        !bytes.includes(Buffer.from(secret, 'utf8')) && !bytes.includes(Buffer.from('selftest', 'utf8')));
      const usage = localStore.usage('selftest');
      check('localStore 占用可见', usage.entries === 1 && usage.bytes === putResult.bytes, usage);
      // 份数配额：只留 2 份
      for (let i = 0; i < 4; i++) localStore.put('selftest', { seq: i }, [[i]], { keep: 2 });
      check('localStore 按份数自动清理最老的',
        localStore.list('selftest').length === 2, localStore.list('selftest').map((x) => x.seq));
      check('localStore 按天数清理', (() => {
        localStore.put('selftest', { old: true }, [[1]]);
        return localStore.prune('selftest', { days: -1 }) >= 1 && localStore.list('selftest').length === 0;
      })());
      check('localStore 清空返回条数', (() => {
        localStore.put('selftest', { x: 1 }, [[1]]);
        localStore.put('selftest', { x: 2 }, [[2]]);
        return localStore.clear('selftest') === 2 && localStore.list('selftest').length === 0;
      })());
      let badId = false;
      try { localStore.read('selftest', '../../etc/passwd'); } catch (e) { badId = /无效的快照 ID/.test(e.message); }
      check('localStore 拒绝非法快照 ID（不能拿它做路径穿越）', badId);
      let badBucket = false;
      try { localStore.list('../evil'); } catch (e) { badBucket = /无效的存储分区名/.test(e.message); }
      check('localStore 拒绝非法分区名', badBucket);
    }
  } catch (eLocal) { fail++; console.log('  ✗ localStore 块异常:', eLocal && eLocal.stack || eLocal); }

  // ---- SQL 后悔药 / 回滚中心（v2.7.0 M3） ----
  try {
    const undo = require('./undo');
    const localStore = require('./localStore');

    // INSERT 解析：只认能确定行身份的形态
    const okInsert = undo.analyzeInsert("INSERT INTO t (id, name) VALUES (1, 'a'), (2, 'b')");
    check('后悔药 解析显式 VALUES 的 INSERT', okInsert && okInsert.supported
      && okInsert.table.trim() === 't' && okInsert.columns.join(',') === 'id,name'
      && okInsert.tuples.length === 2 && okInsert.tuples[1][1] === "'b'", okInsert);
    check('后悔药 拒绝 INSERT … SELECT',
      /无法确定插入了哪些行/.test((undo.analyzeInsert('INSERT INTO t SELECT * FROM s') || {}).reason || ''));
    check('后悔药 拒绝 ON CONFLICT / ON DUPLICATE',
      /无法确定/.test((undo.analyzeInsert("INSERT INTO t (id) VALUES (1) ON CONFLICT DO NOTHING") || {}).reason || ''));
    check('后悔药 非 INSERT 返回 null', undo.analyzeInsert('UPDATE t SET a = 1') === null);
    check('后悔药 字符串里的括号不会骗过解析',
      (undo.analyzeInsert("INSERT INTO t (id, name) VALUES (1, 'a),(b')") || {}).tuples.length === 1);

    // 值编解码：反向 SQL 的字面量靠它还原类型
    const samples = [null, 'x', 42, -1.5, true, 9007199254740993n, new Date('2026-01-02T03:04:05.000Z'),
      Buffer.from('二进制内容'), { a: [1, 2] }, NaN];
    const roundTripped = samples.map((v) => undo.decodeValue(undo.encodeValue(v)));
    check('后悔药 值编解码保住 BigInt / Date / Buffer / 非有限浮点',
      roundTripped[5] === 9007199254740993n
      && roundTripped[6] instanceof Date && roundTripped[6].getTime() === Date.parse('2026-01-02T03:04:05.000Z')
      && Buffer.isBuffer(roundTripped[7]) && roundTripped[7].toString() === '二进制内容'
      && JSON.stringify(roundTripped[8]) === '{"a":[1,2]}'
      && Number.isNaN(roundTripped[9]) && roundTripped[0] === null && roundTripped[4] === true,
      roundTripped.map((x) => typeof x));
    check('后悔药 用户数据里的 __t 字段不会被误当成类型标签',
      JSON.stringify(undo.decodeValue(undo.encodeValue({ __t: 'buf', v: 'not-really' })))
        === '{"__t":"buf","v":"not-really"}');

    const undoFile = path.join(os.tmpdir(), `dbpanda-undo-${process.pid}.db`);
    fs.rmSync(undoFile, { force: true });
    const ua = new SQLiteAdapter({ id: 'undo-src', type: 'sqlite', file: undoFile });
    await ua.connect();
    const runSelect = (sql) => ua.exec('main', sql);
    const ctx = { connId: 'undo-src', connName: '自检库', dialect: ua.dialect };
    await ua.exec('main', 'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, score REAL, bin BLOB)');
    await ua.exec('main', 'CREATE TABLE nopk (a INTEGER, b TEXT)');
    const seed = [];
    for (let i = 1; i <= 10000; i++) seed.push(`(${i}, 'n${i}', ${(i % 97) + 0.5})`);
    for (let i = 0; i < seed.length; i += 1000) {
      await ua.exec('main', `INSERT INTO t (id, name, score) VALUES ${seed.slice(i, i + 1000).join(',')}`);
    }
    const bigBlob = Buffer.alloc(2000, 9);
    ua.db.prepare('UPDATE t SET bin = ? WHERE id = 1').run([bigBlob]);

    // 不做快照的几种情况都要说清楚原因
    const noPk = await undo.planFor(ua, { db: 'main', schema: null, sql: 'UPDATE nopk SET b = 1' });
    check('后悔药 无主键表明确拒绝并给出理由',
      !noPk.supported && /没有主键/.test(noPk.reason) && /备份/.test(noPk.reason), noPk.reason);
    const multi = await undo.planFor(ua, { db: 'main', schema: null, sql: 'UPDATE t SET score=1; UPDATE t SET score=2' });
    check('后悔药 多语句脚本拒绝快照', !multi.supported && /多条语句/.test(multi.reason), multi.reason);
    const notDml = await undo.planFor(ua, { db: 'main', schema: null, sql: 'SELECT 1' });
    check('后悔药 非 DML 无需快照', !notDml.supported && /无需快照/.test(notDml.reason), notDml.reason);
    const aliased = await undo.planFor(ua, { db: 'main', schema: null, sql: 'UPDATE t AS x SET score = 1' });
    check('后悔药 带别名的语句拒绝快照', !aliased.supported && /别名/.test(aliased.reason), aliased.reason);
    const overLimitPlan = await undo.planFor(ua, { db: 'main', schema: null, sql: 'UPDATE t SET score = 0', maxRows: 100 });
    let overLimitErr = '';
    try { await undo.captureBefore(ua, overLimitPlan, runSelect); } catch (e) { overLimitErr = e.message; }
    check('后悔药 超过行数阈值时明确拒绝并指向备份',
      /超过快照上限/.test(overLimitErr) && /备份/.test(overLimitErr), overLimitErr);

    // ---- 验收：1 万行表上漏写 WHERE 的 UPDATE，回滚后逐行比对完全一致 ----
    const snapshotBefore = (await runSelect('SELECT id, name, score, bin FROM t ORDER BY id')).rows
      .map((r) => [String(r[0]), r[1], r[2], r[3] === null ? null : Buffer.from(r[3]).toString('hex')]);
    const accidentSql = 'UPDATE t SET score = 0, name = \'oops\'';   // 漏写 WHERE
    const plan = await undo.planFor(ua, { db: 'main', schema: null, sql: accidentSql });
    check('后悔药 能为漏写 WHERE 的 UPDATE 建立计划',
      plan.supported && plan.kind === 'update' && plan.target.table === 't'
      && plan.pk.join(',') === 'id' && plan.columns.length === 4, plan.reason || plan.pk);
    const beforeRows = await undo.captureBefore(ua, plan, runSelect);
    check('后悔药 取到全部受影响行的原值', beforeRows.length === 10000, beforeRows.length);
    await ua.exec('main', accidentSql);
    const keys = undo.keyLiteralsOf(ua, plan, beforeRows);
    const afterRows = await undo.captureAfter(ua, plan, keys, runSelect);
    const recorded = undo.record(ctx, plan, beforeRows, afterRows);
    check('后悔药 快照已加密落盘', recorded.bytes > 0 && !!recorded.id, recorded);

    const damaged = (await runSelect("SELECT COUNT(*) FROM t WHERE name = 'oops'")).rows[0][0];
    check('后悔药 事故确实发生了（10000 行被改）', Number(damaged) === 10000, damaged);

    const snap = localStore.read(undo.BUCKET, recorded.id);
    check('后悔药 快照头记录了连接 / 表 / 语句 / 行数',
      snap.kind === 'update' && snap.table === 't' && snap.connName === '自检库'
      && snap.affected === 10000 && /漏|UPDATE t SET/.test(snap.sql), {
        kind: snap.kind, table: snap.table, affected: snap.affected,
      });
    const conflicts = await undo.detectConflicts(ua, snap, snap.rows, runSelect);
    check('后悔药 无人改动时不报冲突', conflicts.every((c) => !c.conflict));
    const sqls = undo.reverseSql(ua, snap, snap.rows);
    check('后悔药 生成逐行反向 UPDATE', sqls.length === 10000 && /^UPDATE /.test(sqls[0]), sqls[0]);
    await ua.execTxn('main', sqls);
    const restored = (await runSelect('SELECT id, name, score, bin FROM t ORDER BY id')).rows
      .map((r) => [String(r[0]), r[1], r[2], r[3] === null ? null : Buffer.from(r[3]).toString('hex')]);
    check('后悔药 【验收】1 万行回滚后逐行比对与快照前完全一致',
      JSON.stringify(restored) === JSON.stringify(snapshotBefore),
      { first: restored[0], expectFirst: snapshotBefore[0] });
    check('后悔药 大 BLOB 也被原样还原（没有被出境用的 256 字节预览截断）',
      restored[0][3] === bigBlob.toString('hex'));

    // ---- 冲突：回滚前别人又改了一行 ----
    await ua.exec('main', "UPDATE t SET score = 5 WHERE id <= 3");
    const plan2 = await undo.planFor(ua, { db: 'main', schema: null, sql: "UPDATE t SET score = 6 WHERE id <= 3" });
    const before2 = await undo.captureBefore(ua, plan2, runSelect);
    await ua.exec('main', "UPDATE t SET score = 6 WHERE id <= 3");
    const after2 = await undo.captureAfter(ua, plan2, undo.keyLiteralsOf(ua, plan2, before2), runSelect);
    const rec2 = undo.record(ctx, plan2, before2, after2);
    // 第三方在我们之后改了 id=2
    await ua.exec('main', "UPDATE t SET score = 999 WHERE id = 2");
    const snap2 = localStore.read(undo.BUCKET, rec2.id);
    const conflicts2 = await undo.detectConflicts(ua, snap2, snap2.rows, runSelect);
    const conflicted = conflicts2.filter((c) => c.conflict);
    check('后悔药 回滚前检出「本次操作之后又被改动过」的行',
      conflicted.length === 1 && /之后又被改动过/.test(conflicted[0].reason), conflicted);
    const safeRows = snap2.rows.filter((_r, i) => !conflicts2[i].conflict);
    await ua.execTxn('main', undo.reverseSql(ua, snap2, safeRows));
    const afterPartial = (await runSelect('SELECT id, score FROM t WHERE id <= 3 ORDER BY id')).rows
      .map((r) => [Number(r[0]), Number(r[1])]);
    check('后悔药 冲突行默认跳过，其余正常回滚',
      JSON.stringify(afterPartial) === JSON.stringify([[1, 5], [2, 999], [3, 5]]), afterPartial);

    // ---- DELETE → 反向 INSERT ----
    const planDel = await undo.planFor(ua, { db: 'main', schema: null, sql: 'DELETE FROM t WHERE id > 9995' });
    const beforeDel = await undo.captureBefore(ua, planDel, runSelect);
    await ua.exec('main', 'DELETE FROM t WHERE id > 9995');
    const afterDel = await undo.captureAfter(ua, planDel, undo.keyLiteralsOf(ua, planDel, beforeDel), runSelect);
    const recDel = undo.record(ctx, planDel, beforeDel, afterDel);
    const snapDel = localStore.read(undo.BUCKET, recDel.id);
    check('后悔药 DELETE 的反向是 INSERT',
      undo.reverseSql(ua, snapDel, snapDel.rows).every((s) => /^INSERT INTO/.test(s)));
    const gone = Number((await runSelect('SELECT COUNT(*) FROM t')).rows[0][0]);
    await ua.execTxn('main', undo.reverseSql(ua, snapDel, snapDel.rows));
    const backAgain = Number((await runSelect('SELECT COUNT(*) FROM t')).rows[0][0]);
    check('后悔药 DELETE 回滚后行数恢复', gone === 9995 && backAgain === 10000, { gone, backAgain });
    const delConflict = await undo.detectConflicts(ua, snapDel, snapDel.rows, runSelect);
    check('后悔药 已经回滚过的 DELETE 再回滚会报主键冲突',
      delConflict.every((c) => c.conflict && /主键冲突/.test(c.reason)));

    // ---- INSERT → 反向 DELETE ----
    const insSql = "INSERT INTO t (id, name, score) VALUES (20001, 'x', 1), (20002, 'y', 2)";
    const planIns = await undo.planFor(ua, { db: 'main', schema: null, sql: insSql });
    check('后悔药 显式主键的 INSERT 可以快照',
      planIns.supported && planIns.kind === 'insert' && planIns.insertKeys.length === 2, planIns.reason);
    await ua.exec('main', insSql);
    const afterIns = await undo.captureAfter(ua, planIns, undo.keyLiteralsOf(ua, planIns, []), runSelect);
    const recIns = undo.record(ctx, planIns, [], afterIns);
    const snapIns = localStore.read(undo.BUCKET, recIns.id);
    const insReverse = undo.reverseSql(ua, snapIns, snapIns.rows);
    check('后悔药 INSERT 的反向是按主键 DELETE',
      insReverse.length === 2 && insReverse.every((s) => /^DELETE FROM .* WHERE /.test(s)), insReverse[0]);
    await ua.execTxn('main', insReverse);
    check('后悔药 INSERT 回滚后新行消失',
      Number((await runSelect('SELECT COUNT(*) FROM t WHERE id >= 20001')).rows[0][0]) === 0);
    const autoInc = await undo.planFor(ua, {
      db: 'main', schema: null, sql: "INSERT INTO t (name, score) VALUES ('z', 1)",
    });
    check('后悔药 主键靠自增的 INSERT 明确拒绝', !autoInc.supported
      && /没有显式给出全部主键列/.test(autoInc.reason), autoInc.reason);

    localStore.clear(undo.BUCKET);
    await ua.close();
    fs.rmSync(undoFile, { force: true });
  } catch (eUndo) { fail++; console.log('  ✗ 后悔药块异常:', eUndo && eUndo.stack || eUndo); }

  console.log(`[SELFTEST] 通过 ${pass} 项, 失败 ${fail} 项`);
  return fail === 0 ? 0 : 1;
}

module.exports = { runSelfTest };
