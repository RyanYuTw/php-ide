//! Database Tools：MySQL / PostgreSQL / SQLite 連線、table 瀏覽與 SQL 查詢。
//! 密碼只存在記憶體中的連線，不寫入任何檔案或指令列。

use crate::ssh_tunnel::{self, SshTunnel};
use mysql::prelude::Queryable;
use serde::Serialize;
use std::sync::Mutex;

pub enum DbConn {
    MySql(mysql::Pool),
    Postgres(postgres::Client),
    Sqlite(rusqlite::Connection),
}

/// tunnel 只是保活用（Drop 時關 ssh 子行程），本身不會被讀取。
pub struct DbSession {
    conn: DbConn,
    _tunnel: Option<SshTunnel>,
}

#[derive(Default)]
pub struct DbState(pub Mutex<Option<DbSession>>);

const ROW_LIMIT: usize = 500;

#[derive(Serialize, Debug)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
    /// 非 SELECT 的受影響列數
    pub affected: u64,
    /// 超過 ROW_LIMIT 被截斷
    pub truncated: bool,
}

/// 建立連線並回傳可見的資料庫清單（SQLite 回單一檔名當佔位項）。
/// ssh_host 有給值時先建本地埠轉發，DB 連線改打 127.0.0.1:<轉發埠>（SQLite 是本機檔案，不受影響）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn db_connect(
    state: tauri::State<'_, DbState>,
    engine: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: Option<String>,
    path: Option<String>,
    ssh_host: Option<String>,
    ssh_port: Option<u16>,
    ssh_user: Option<String>,
    ssh_identity: Option<String>,
) -> Result<Vec<String>, String> {
    let tunnel = match ssh_host.filter(|h| !h.is_empty()) {
        Some(sh) if engine != "sqlite" => Some(ssh_tunnel::open(
            &sh,
            ssh_port.unwrap_or(22),
            &ssh_user.filter(|u| !u.is_empty()).unwrap_or_else(|| "root".to_string()),
            ssh_identity.as_deref(),
            &host,
            port,
        )?),
        _ => None,
    };
    let (db_host, db_port) = match &tunnel {
        Some(t) => ("127.0.0.1".to_string(), t.local_port),
        None => (host, port),
    };

    let (conn, dbs) = match engine.as_str() {
        "postgres" => {
            let dbname = database.filter(|d| !d.is_empty()).unwrap_or_else(|| "postgres".to_string());
            let conninfo = format!(
                "host={db_host} port={db_port} user={user} password={password} dbname={dbname} connect_timeout=5"
            );
            let mut client =
                postgres::Client::connect(&conninfo, postgres::NoTls).map_err(|e| e.to_string())?;
            let dbs = pg_strings(
                &mut client,
                "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
            )?;
            (DbConn::Postgres(client), dbs)
        }
        "sqlite" => {
            let path = path.filter(|p| !p.is_empty()).ok_or("請指定 SQLite 檔案路徑")?;
            let conn = rusqlite::Connection::open(&path).map_err(|e| e.to_string())?;
            let name = std::path::Path::new(&path)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.clone());
            (DbConn::Sqlite(conn), vec![name])
        }
        _ => {
            let opts = mysql::OptsBuilder::new()
                .ip_or_hostname(Some(db_host))
                .tcp_port(db_port)
                .user(Some(user))
                .pass(Some(password))
                .db_name(database.filter(|d| !d.is_empty()));
            let pool = mysql::Pool::new(opts).map_err(|e| e.to_string())?;
            let mut conn = pool.get_conn().map_err(|e| e.to_string())?;
            let dbs: Vec<String> = conn.query("SHOW DATABASES").map_err(|e| e.to_string())?;
            (DbConn::MySql(pool), dbs)
        }
    };
    // 換上新連線：舊 session（含舊 tunnel）在這裡被 drop，ssh 子行程自動關閉
    *state.0.lock().unwrap() = Some(DbSession { conn, _tunnel: tunnel });
    Ok(dbs)
}

#[tauri::command]
pub fn db_disconnect(state: tauri::State<'_, DbState>) {
    *state.0.lock().unwrap() = None;
}

#[tauri::command]
pub fn db_tables(state: tauri::State<'_, DbState>, database: String) -> Result<Vec<String>, String> {
    let mut guard = state.0.lock().unwrap();
    match &mut guard.as_mut().ok_or("尚未連線資料庫")?.conn {
        DbConn::MySql(pool) => {
            let mut conn = pool.get_conn().map_err(|e| e.to_string())?;
            conn.query(format!("SHOW TABLES FROM {}", quote_ident(&database)))
                .map_err(|e| e.to_string())
        }
        DbConn::Postgres(client) => pg_strings(
            client,
            "SELECT table_name FROM information_schema.tables \
             WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY table_name",
        ),
        DbConn::Sqlite(conn) => {
            let mut stmt = conn
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
                .map_err(|e| e.to_string())?;
            let names = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            Ok(names)
        }
    }
}

/// 執行任意 SQL。`database` 只有 MySQL 用得到（`USE` 切庫）；
/// Postgres 一個連線綁定一個 db（換庫要重連），SQLite 一檔一庫，兩者都忽略此參數。
#[tauri::command]
pub fn db_query(
    state: tauri::State<'_, DbState>,
    sql: String,
    database: Option<String>,
) -> Result<QueryResult, String> {
    let mut guard = state.0.lock().unwrap();
    match &mut guard.as_mut().ok_or("尚未連線資料庫")?.conn {
        DbConn::MySql(pool) => {
            let mut conn = pool.get_conn().map_err(|e| e.to_string())?;
            if let Some(db) = database.filter(|d| !d.is_empty()) {
                conn.query_drop(format!("USE {}", quote_ident(&db)))
                    .map_err(|e| e.to_string())?;
            }
            mysql_query(&mut conn, &sql)
        }
        DbConn::Postgres(client) => pg_query(client, &sql),
        DbConn::Sqlite(conn) => sqlite_query(conn, &sql),
    }
}

fn mysql_query(conn: &mut mysql::PooledConn, sql: &str) -> Result<QueryResult, String> {
    let result = conn.query_iter(sql).map_err(|e| e.to_string())?;
    let columns: Vec<String> = result
        .columns()
        .as_ref()
        .iter()
        .map(|c| c.name_str().into_owned())
        .collect();
    let affected = result.affected_rows();
    let mut rows = Vec::new();
    let mut truncated = false;
    for row in result {
        let row = row.map_err(|e| e.to_string())?;
        if rows.len() >= ROW_LIMIT {
            truncated = true;
            break;
        }
        rows.push(row.unwrap().into_iter().map(mysql_value_to_string).collect());
    }
    Ok(QueryResult { columns, rows, affected, truncated })
}

/// simple query protocol：所有欄位值都是字串，不用逐型別 FromSql 對應。
fn pg_query(client: &mut postgres::Client, sql: &str) -> Result<QueryResult, String> {
    let messages = client.simple_query(sql).map_err(|e| e.to_string())?;
    let mut columns: Vec<String> = Vec::new();
    let mut rows = Vec::new();
    let mut affected = 0u64;
    let mut truncated = false;
    for msg in messages {
        match msg {
            postgres::SimpleQueryMessage::Row(row) => {
                if columns.is_empty() {
                    columns = row.columns().iter().map(|c| c.name().to_string()).collect();
                }
                if rows.len() >= ROW_LIMIT {
                    truncated = true;
                    continue;
                }
                rows.push((0..row.len()).map(|i| row.get(i).unwrap_or("NULL").to_string()).collect());
            }
            postgres::SimpleQueryMessage::CommandComplete(n) => affected = n,
            _ => {}
        }
    }
    Ok(QueryResult { columns, rows, affected, truncated })
}

fn pg_strings(client: &mut postgres::Client, sql: &str) -> Result<Vec<String>, String> {
    let messages = client.simple_query(sql).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for msg in messages {
        if let postgres::SimpleQueryMessage::Row(row) = msg {
            if let Some(v) = row.get(0) {
                out.push(v.to_string());
            }
        }
    }
    Ok(out)
}

fn sqlite_query(conn: &rusqlite::Connection, sql: &str) -> Result<QueryResult, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let column_count = stmt.column_count();
    if column_count == 0 {
        let affected = stmt.execute([]).map_err(|e| e.to_string())? as u64;
        return Ok(QueryResult { columns: vec![], rows: vec![], affected, truncated: false });
    }
    let columns: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut rows_out = Vec::new();
    let mut truncated = false;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        if rows_out.len() >= ROW_LIMIT {
            truncated = true;
            break;
        }
        let mut r = Vec::with_capacity(column_count);
        for i in 0..column_count {
            let v: rusqlite::types::Value = row.get(i).map_err(|e| e.to_string())?;
            r.push(sqlite_value_to_string(v));
        }
        rows_out.push(r);
    }
    Ok(QueryResult { columns, rows: rows_out, affected: 0, truncated })
}

fn sqlite_value_to_string(v: rusqlite::types::Value) -> String {
    use rusqlite::types::Value;
    match v {
        Value::Null => "NULL".into(),
        Value::Integer(i) => i.to_string(),
        Value::Real(f) => f.to_string(),
        Value::Text(s) => s,
        Value::Blob(b) => String::from_utf8_lossy(&b).into_owned(),
    }
}

/// 識別字加反引號（把內嵌反引號跳脫），防 SHOW/USE 拼接注入。
fn quote_ident(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

fn mysql_value_to_string(v: mysql::Value) -> String {
    use mysql::Value;
    match v {
        Value::NULL => "NULL".into(),
        Value::Bytes(b) => String::from_utf8_lossy(&b).into_owned(),
        Value::Int(i) => i.to_string(),
        Value::UInt(u) => u.to_string(),
        Value::Float(f) => f.to_string(),
        Value::Double(d) => d.to_string(),
        d @ Value::Date(..) | d @ Value::Time(..) => {
            // as_sql 會包單引號，去掉外層引號當顯示字串
            d.as_sql(false).trim_matches('\'').to_string()
        }
    }
}

// ── 列編輯（結果格點雙擊改值 / 新增 / 刪除）────────────
#[derive(Clone, Copy, PartialEq)]
enum Eng {
    Mysql,
    Pg,
    Sqlite,
}

fn engine_of(c: &DbConn) -> Eng {
    match c {
        DbConn::MySql(_) => Eng::Mysql,
        DbConn::Postgres(_) => Eng::Pg,
        DbConn::Sqlite(_) => Eng::Sqlite,
    }
}

/// 識別字加引號：Postgres 雙引號，MySQL/SQLite 反引號。
fn qi(e: Eng, name: &str) -> String {
    if e == Eng::Pg {
        format!("\"{}\"", name.replace('"', "\"\""))
    } else {
        format!("`{}`", name.replace('`', "``"))
    }
}

/// 字串字面值：單引號成對跳脫；MySQL 預設反斜線也是跳脫字元，額外加倍。
fn lit(e: Eng, v: &Option<String>) -> String {
    match v {
        None => "NULL".into(),
        Some(s) => {
            let mut t = s.clone();
            if e == Eng::Mysql {
                t = t.replace('\\', "\\\\");
            }
            t = t.replace('\'', "''");
            format!("'{t}'")
        }
    }
}

fn build_where(e: Eng, cols: &[String], vals: &[Option<String>]) -> Result<String, String> {
    if cols.is_empty() {
        return Err("缺少可定位資料列的鍵（此表無主鍵，無法安全編輯）".into());
    }
    if cols.len() != vals.len() {
        return Err("WHERE 欄位與值數量不符".into());
    }
    Ok(cols
        .iter()
        .zip(vals)
        .map(|(c, v)| match v {
            None => format!("{} IS NULL", qi(e, c)),
            Some(_) => format!("{} = {}", qi(e, c), lit(e, v)),
        })
        .collect::<Vec<_>>()
        .join(" AND "))
}

/// 改動語句共用執行路徑（重用各引擎的 query 函式，只取受影響列數）。
fn run_write(conn: &mut DbConn, database: &str, sql: &str) -> Result<u64, String> {
    match conn {
        DbConn::MySql(pool) => {
            let mut c = pool.get_conn().map_err(|e| e.to_string())?;
            if !database.is_empty() {
                c.query_drop(format!("USE {}", quote_ident(database)))
                    .map_err(|e| e.to_string())?;
            }
            mysql_query(&mut c, sql).map(|r| r.affected)
        }
        DbConn::Postgres(client) => pg_query(client, sql).map(|r| r.affected),
        DbConn::Sqlite(conn) => sqlite_query(conn, sql).map(|r| r.affected),
    }
}

/// 表的主鍵欄位（前端編輯時用來組 WHERE，抓不到就回空清單）。
#[tauri::command]
pub fn db_primary_keys(
    state: tauri::State<'_, DbState>,
    database: String,
    table: String,
) -> Result<Vec<String>, String> {
    let mut guard = state.0.lock().unwrap();
    match &mut guard.as_mut().ok_or("尚未連線資料庫")?.conn {
        DbConn::MySql(pool) => {
            let mut conn = pool.get_conn().map_err(|e| e.to_string())?;
            if !database.is_empty() {
                conn.query_drop(format!("USE {}", quote_ident(&database)))
                    .map_err(|e| e.to_string())?;
            }
            let rows: Vec<mysql::Row> = conn
                .query(format!("SHOW KEYS FROM {} WHERE Key_name = 'PRIMARY'", quote_ident(&table)))
                .map_err(|e| e.to_string())?;
            Ok(rows.iter().filter_map(|r| r.get::<String, _>("Column_name")).collect())
        }
        DbConn::Postgres(client) => {
            let sql = format!(
                "SELECT a.attname FROM pg_index i \
                 JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) \
                 WHERE i.indrelid = {}::regclass AND i.indisprimary ORDER BY a.attnum",
                lit(Eng::Pg, &Some(table.clone()))
            );
            pg_strings(client, &sql)
        }
        DbConn::Sqlite(conn) => {
            let mut stmt = conn
                .prepare(&format!("PRAGMA table_info({})", qi(Eng::Sqlite, &table)))
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, i64>(5)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            Ok(rows.into_iter().filter(|(pk, _)| *pk > 0).map(|(_, n)| n).collect())
        }
    }
}

/// 更新單一儲存格：`value` 為 None 表示設成 NULL；WHERE 由主鍵欄位組成。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn db_update_cell(
    state: tauri::State<'_, DbState>,
    database: String,
    table: String,
    column: String,
    value: Option<String>,
    where_cols: Vec<String>,
    where_vals: Vec<Option<String>>,
) -> Result<u64, String> {
    let mut guard = state.0.lock().unwrap();
    let session = guard.as_mut().ok_or("尚未連線資料庫")?;
    let e = engine_of(&session.conn);
    let cond = build_where(e, &where_cols, &where_vals)?;
    let sql = format!("UPDATE {} SET {} = {} WHERE {cond}", qi(e, &table), qi(e, &column), lit(e, &value));
    run_write(&mut session.conn, &database, &sql)
}

/// 刪除一列（WHERE 由主鍵欄位組成）。
#[tauri::command]
pub fn db_delete_row(
    state: tauri::State<'_, DbState>,
    database: String,
    table: String,
    where_cols: Vec<String>,
    where_vals: Vec<Option<String>>,
) -> Result<u64, String> {
    let mut guard = state.0.lock().unwrap();
    let session = guard.as_mut().ok_or("尚未連線資料庫")?;
    let e = engine_of(&session.conn);
    let cond = build_where(e, &where_cols, &where_vals)?;
    let sql = format!("DELETE FROM {} WHERE {cond}", qi(e, &table));
    run_write(&mut session.conn, &database, &sql)
}

/// 新增一列：columns/values 逐一對應，值為 None 寫入 NULL。
#[tauri::command]
pub fn db_insert_row(
    state: tauri::State<'_, DbState>,
    database: String,
    table: String,
    columns: Vec<String>,
    values: Vec<Option<String>>,
) -> Result<u64, String> {
    if columns.is_empty() || columns.len() != values.len() {
        return Err("欄位與值數量不符".into());
    }
    let mut guard = state.0.lock().unwrap();
    let session = guard.as_mut().ok_or("尚未連線資料庫")?;
    let e = engine_of(&session.conn);
    let cols = columns.iter().map(|c| qi(e, c)).collect::<Vec<_>>().join(", ");
    let vals = values.iter().map(|v| lit(e, v)).collect::<Vec<_>>().join(", ");
    let sql = format!("INSERT INTO {} ({cols}) VALUES ({vals})", qi(e, &table));
    run_write(&mut session.conn, &database, &sql)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn value_display() {
        assert_eq!(mysql_value_to_string(mysql::Value::NULL), "NULL");
        assert_eq!(mysql_value_to_string(mysql::Value::Bytes(b"caf\xc3\xa9".to_vec())), "café");
        assert_eq!(mysql_value_to_string(mysql::Value::Int(-3)), "-3");
        assert_eq!(
            mysql_value_to_string(mysql::Value::Date(2026, 7, 13, 10, 0, 0, 0)),
            "2026-07-13 10:00:00"
        );
    }

    #[test]
    fn ident_quoting_escapes_backticks() {
        assert_eq!(quote_ident("app"), "`app`");
        assert_eq!(quote_ident("a`b"), "`a``b`");
    }

    #[test]
    fn sqlite_end_to_end_select_and_mutate() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE t (id INTEGER, name TEXT)").unwrap();

        let insert = sqlite_query(&conn, "INSERT INTO t VALUES (1, 'a')").unwrap();
        assert_eq!(insert.affected, 1);
        assert!(insert.columns.is_empty());

        let select = sqlite_query(&conn, "SELECT id, name FROM t").unwrap();
        assert_eq!(select.columns, vec!["id", "name"]);
        assert_eq!(select.rows, vec![vec!["1".to_string(), "a".to_string()]]);
    }

    #[test]
    fn sqlite_value_conversions() {
        use rusqlite::types::Value;
        assert_eq!(sqlite_value_to_string(Value::Null), "NULL");
        assert_eq!(sqlite_value_to_string(Value::Integer(42)), "42");
        assert_eq!(sqlite_value_to_string(Value::Text("hi".into())), "hi");
    }

    #[test]
    fn literal_escaping_per_engine() {
        assert_eq!(lit(Eng::Sqlite, &None), "NULL");
        assert_eq!(lit(Eng::Sqlite, &Some("it's".into())), "'it''s'");
        // Postgres 反斜線是字面（standard_conforming_strings）
        assert_eq!(lit(Eng::Pg, &Some("a\\b".into())), "'a\\b'");
        // MySQL 反斜線需加倍
        assert_eq!(lit(Eng::Mysql, &Some("a\\b".into())), "'a\\\\b'");
        assert_eq!(qi(Eng::Pg, "col"), "\"col\"");
        assert_eq!(qi(Eng::Mysql, "col"), "`col`");
    }

    #[test]
    fn where_clause_handles_null_and_arity() {
        let c = build_where(Eng::Sqlite, &["id".into(), "name".into()], &[Some("1".into()), None]).unwrap();
        assert_eq!(c, "`id` = '1' AND `name` IS NULL");
        assert!(build_where(Eng::Sqlite, &[], &[]).is_err()); // 無鍵
        assert!(build_where(Eng::Sqlite, &["id".into()], &[]).is_err()); // 數量不符
    }

    #[test]
    fn sqlite_update_delete_insert_roundtrip() {
        let mut conn = DbConn::Sqlite(rusqlite::Connection::open_in_memory().unwrap());
        if let DbConn::Sqlite(c) = &conn {
            c.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)").unwrap();
        }
        // insert
        let e = engine_of(&conn);
        let sql = format!(
            "INSERT INTO {} ({}, {}) VALUES ({}, {})",
            qi(e, "t"), qi(e, "id"), qi(e, "name"),
            lit(e, &Some("1".into())), lit(e, &Some("a".into())),
        );
        assert_eq!(run_write(&mut conn, "", &sql).unwrap(), 1);
        // update by pk
        let cond = build_where(e, &["id".into()], &[Some("1".into())]).unwrap();
        let sql = format!("UPDATE {} SET {} = {} WHERE {cond}", qi(e, "t"), qi(e, "name"), lit(e, &Some("b".into())));
        assert_eq!(run_write(&mut conn, "", &sql).unwrap(), 1);
        if let DbConn::Sqlite(c) = &conn {
            let got = sqlite_query(c, "SELECT name FROM t WHERE id = 1").unwrap();
            assert_eq!(got.rows, vec![vec!["b".to_string()]]);
        }
        // delete
        let sql = format!("DELETE FROM {} WHERE {cond}", qi(e, "t"));
        assert_eq!(run_write(&mut conn, "", &sql).unwrap(), 1);
    }
}
