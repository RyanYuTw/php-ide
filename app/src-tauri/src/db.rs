//! Database Tools：MySQL 連線、table 瀏覽與 SQL 查詢。
//! 密碼只存在記憶體中的連線池，不寫入任何檔案或指令列。

use mysql::prelude::Queryable;
use mysql::{OptsBuilder, Pool, Value};
use serde::Serialize;
use std::sync::Mutex;

#[derive(Default)]
pub struct DbState(pub Mutex<Option<Pool>>);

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

/// 建立連線池並回傳可見的資料庫清單。
#[tauri::command]
pub fn db_connect(
    state: tauri::State<'_, DbState>,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: Option<String>,
) -> Result<Vec<String>, String> {
    let opts = OptsBuilder::new()
        .ip_or_hostname(Some(host))
        .tcp_port(port)
        .user(Some(user))
        .pass(Some(password))
        .db_name(database.filter(|d| !d.is_empty()));
    let pool = Pool::new(opts).map_err(|e| e.to_string())?;
    let mut conn = pool.get_conn().map_err(|e| e.to_string())?;
    let dbs: Vec<String> = conn.query("SHOW DATABASES").map_err(|e| e.to_string())?;
    *state.0.lock().unwrap() = Some(pool);
    Ok(dbs)
}

#[tauri::command]
pub fn db_disconnect(state: tauri::State<'_, DbState>) {
    *state.0.lock().unwrap() = None;
}

#[tauri::command]
pub fn db_tables(state: tauri::State<'_, DbState>, database: String) -> Result<Vec<String>, String> {
    let pool = current_pool(&state)?;
    let mut conn = pool.get_conn().map_err(|e| e.to_string())?;
    conn.query(format!("SHOW TABLES FROM {}", quote_ident(&database)))
        .map_err(|e| e.to_string())
}

/// 執行任意 SQL。`database` 有值就先 USE 過去。
#[tauri::command]
pub fn db_query(
    state: tauri::State<'_, DbState>,
    sql: String,
    database: Option<String>,
) -> Result<QueryResult, String> {
    let pool = current_pool(&state)?;
    let mut conn = pool.get_conn().map_err(|e| e.to_string())?;
    if let Some(db) = database.filter(|d| !d.is_empty()) {
        conn.query_drop(format!("USE {}", quote_ident(&db)))
            .map_err(|e| e.to_string())?;
    }
    let result = conn.query_iter(&sql).map_err(|e| e.to_string())?;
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
        rows.push(row.unwrap().into_iter().map(value_to_string).collect());
    }
    Ok(QueryResult { columns, rows, affected, truncated })
}

fn current_pool(state: &tauri::State<'_, DbState>) -> Result<Pool, String> {
    state
        .0
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "尚未連線資料庫".to_string())
}

/// 識別字加反引號（把內嵌反引號跳脫），防 SHOW/USE 拼接注入。
fn quote_ident(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

fn value_to_string(v: Value) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn value_display() {
        assert_eq!(value_to_string(Value::NULL), "NULL");
        assert_eq!(value_to_string(Value::Bytes(b"caf\xc3\xa9".to_vec())), "café");
        assert_eq!(value_to_string(Value::Int(-3)), "-3");
        assert_eq!(value_to_string(Value::Date(2026, 7, 13, 10, 0, 0, 0)), "2026-07-13 10:00:00");
    }

    #[test]
    fn ident_quoting_escapes_backticks() {
        assert_eq!(quote_ident("app"), "`app`");
        assert_eq!(quote_ident("a`b"), "`a``b`");
    }
}
