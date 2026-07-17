//! HTTP Client：執行 .http 檔案裡的請求（解析在前端，這裡只負責送出）。

use std::io::Read;
use std::time::Instant;

use serde::Serialize;

const BODY_LIMIT: usize = 2 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
    pub elapsed_ms: u64,
    pub truncated: bool,
}

#[tauri::command]
pub fn http_request(
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
) -> Result<HttpResponse, String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("URL 必須以 http:// 或 https:// 開頭".into());
    }
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(30))
        .build();
    let mut req = agent.request(&method, &url);
    for (k, v) in &headers {
        req = req.set(k, v);
    }
    let start = Instant::now();
    let result = match body {
        Some(b) if !b.is_empty() => req.send_string(&b),
        _ => req.call(),
    };
    let resp = match result {
        Ok(r) => r,
        // 4xx/5xx 也是有效回應，照樣顯示內容
        Err(ureq::Error::Status(_, r)) => r,
        Err(e) => return Err(e.to_string()),
    };
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let status = resp.status();
    let status_text = resp.status_text().to_string();
    let resp_headers: Vec<(String, String)> = resp
        .headers_names()
        .into_iter()
        .filter_map(|n| resp.header(&n).map(|v| (n.clone(), v.to_string())))
        .collect();

    let mut buf = Vec::new();
    resp.into_reader()
        .take(BODY_LIMIT as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    let truncated = buf.len() > BODY_LIMIT;
    buf.truncate(BODY_LIMIT);
    Ok(HttpResponse {
        status,
        status_text,
        headers: resp_headers,
        body: String::from_utf8_lossy(&buf).into_owned(),
        elapsed_ms,
        truncated,
    })
}
