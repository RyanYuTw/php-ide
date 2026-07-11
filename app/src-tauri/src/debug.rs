//! Xdebug（DBGp）橋接：TCP 監聽 + 封包 framing，協定內容由前端解析。
//!
//! DBGp 線上格式：engine → IDE 為 `LENGTH\0XML\0`；IDE → engine 為 `command\0`。

use std::io::{BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
pub struct DbgState {
    writer: Mutex<Option<TcpStream>>,
    listening: AtomicBool,
}

/// 讀一個 `LENGTH\0XML\0` 封包，回傳 XML 字串；連線結束回 None。
fn read_packet(reader: &mut impl Read) -> Option<String> {
    let mut length = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        if reader.read_exact(&mut byte).is_err() {
            return None;
        }
        if byte[0] == 0 {
            break;
        }
        length.push(byte[0]);
    }
    let len: usize = std::str::from_utf8(&length).ok()?.parse().ok()?;
    let mut xml = vec![0u8; len];
    reader.read_exact(&mut xml).ok()?;
    reader.read_exact(&mut byte).ok()?; // 尾端 \0
    String::from_utf8(xml).ok()
}

#[tauri::command]
pub fn dbg_listen(app: AppHandle, state: State<'_, DbgState>, port: u16) -> Result<(), String> {
    if state.listening.swap(true, Ordering::SeqCst) {
        return Ok(()); // 已在監聽
    }
    let listener = TcpListener::bind(("127.0.0.1", port)).map_err(|e| {
        state.listening.store(false, Ordering::SeqCst);
        format!("無法監聽 port {port}：{e}")
    })?;

    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let Ok(write_half) = stream.try_clone() else { continue };
            // 一次一個 session；新連線直接取代舊的
            *app.state::<DbgState>().writer.lock().unwrap() = Some(write_half);
            let _ = app.emit("dbg-open", ());

            let mut reader = BufReader::new(stream);
            while let Some(xml) = read_packet(&mut reader) {
                let _ = app.emit("dbg-packet", xml);
            }
            *app.state::<DbgState>().writer.lock().unwrap() = None;
            let _ = app.emit("dbg-close", ());
        }
    });
    Ok(())
}

#[tauri::command]
pub fn dbg_send(state: State<'_, DbgState>, command: String) -> Result<(), String> {
    let mut guard = state.writer.lock().unwrap();
    let stream = guard.as_mut().ok_or("沒有進行中的除錯連線")?;
    stream
        .write_all(command.as_bytes())
        .and_then(|_| stream.write_all(&[0]))
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dbgp_packets() {
        let xml = r#"<?xml version="1.0"?><init appid="x"/>"#;
        let mut wire = format!("{}\0{}\0", xml.len(), xml).into_bytes();
        wire.extend(format!("{}\0{}\0", 9, "<stream/>").into_bytes());
        let mut cursor = std::io::Cursor::new(wire);
        assert_eq!(read_packet(&mut cursor).as_deref(), Some(xml));
        assert_eq!(read_packet(&mut cursor).as_deref(), Some("<stream/>"));
        assert_eq!(read_packet(&mut cursor), None);
    }
}
