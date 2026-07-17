//! PHP-CS-Fixer 格式化：把緩衝區內容寫進暫存檔跑 fixer，讀回結果。
//! 找不到 fixer 時回 Err，前端退回內建 LSP 格式化。

use std::path::{Path, PathBuf};
use std::process::Command;

/// 從檔案往上找專案根（第一個含 composer.json 的目錄）。
fn project_root(file: &str) -> Option<PathBuf> {
    let mut dir = Path::new(file).parent()?;
    loop {
        if dir.join("composer.json").exists() {
            return Some(dir.to_path_buf());
        }
        dir = dir.parent()?;
    }
}

fn fixer_bin(root: Option<&Path>) -> String {
    if let Some(root) = root {
        let local = root.join("vendor/bin/php-cs-fixer");
        if local.exists() {
            return local.to_string_lossy().into_owned();
        }
    }
    "php-cs-fixer".into()
}

/// 專案的 fixer 設定檔；沒有就用 @PSR12 規則。
fn config_arg(root: Option<&Path>) -> Vec<String> {
    if let Some(root) = root {
        for name in [".php-cs-fixer.php", ".php-cs-fixer.dist.php"] {
            let cfg = root.join(name);
            if cfg.exists() {
                return vec!["--config".into(), cfg.to_string_lossy().into_owned()];
            }
        }
    }
    vec!["--rules=@PSR12".into()]
}

#[tauri::command]
pub fn csfixer_format(path: String, content: String) -> Result<String, String> {
    let root = project_root(&path);
    let tmp = std::env::temp_dir().join(format!("phpfmt-{}.php", std::process::id()));
    std::fs::write(&tmp, &content).map_err(|e| e.to_string())?;

    let mut args: Vec<String> = vec![
        "fix".into(),
        tmp.to_string_lossy().into_owned(),
        "--using-cache=no".into(),
        "--path-mode=override".into(),
        "-q".into(),
    ];
    args.extend(config_arg(root.as_deref()));

    let out = Command::new(fixer_bin(root.as_deref()))
        .args(&args)
        .env("PHP_CS_FIXER_IGNORE_ENV", "1")
        .output();
    let result = match out {
        Err(_) => Err("找不到 php-cs-fixer".to_string()),
        // 0 = 完成（含無變更）；其他碼視為失敗
        Ok(o) if !o.status.success() && o.status.code() != Some(8) => {
            Err(String::from_utf8_lossy(&o.stderr).trim().to_string())
        }
        Ok(_) => std::fs::read_to_string(&tmp).map_err(|e| e.to_string()),
    };
    std::fs::remove_file(&tmp).ok();
    result
}

#[cfg(test)]
mod tests {
    #[test]
    fn formats_when_fixer_available() {
        // 環境沒有 php-cs-fixer 就跳過（CI/本機皆可跑）
        if std::process::Command::new("php-cs-fixer").arg("--version").output().is_err() {
            eprintln!("略過：沒有 php-cs-fixer");
            return;
        }
        let messy = "<?php\nclass A{public function b(  ){return 1 ;}}\n";
        let out = super::csfixer_format("/nonexistent/x.php".into(), messy.into()).unwrap();
        assert!(out.contains("class A"), "{out}");
        assert_ne!(out, messy); // PSR-12 至少會拆行
    }
}
