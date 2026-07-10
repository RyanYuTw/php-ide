use std::path::PathBuf;

use indexer::{Index, SymbolKind};

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures")
}

#[test]
fn indexes_all_fixture_symbols() {
    let index = Index::new();
    let stats = index.index_dir(&fixtures_dir());
    assert_eq!(stats.errors, 0);
    assert_eq!(stats.files, 6);

    let assert_one = |query: &str, kind: SymbolKind, fqn: &str| {
        let hits = index.query(query);
        let hit = hits
            .iter()
            .find(|(_, s)| s.kind == kind && s.fqn == fqn)
            .unwrap_or_else(|| panic!("找不到 {fqn}，查詢結果：{hits:?}"));
        assert!(hit.0.exists());
    };

    // class 與成員
    assert_one("User", SymbolKind::Class, "App\\Models\\User");
    assert_one("getName", SymbolKind::Method, "App\\Models\\User::getName");
    assert_one(
        "STATUS_ACTIVE",
        SymbolKind::Constant,
        "App\\Models\\User::STATUS_ACTIVE",
    );
    assert_one("$email", SymbolKind::Property, "App\\Models\\User::$email");

    // interface / trait / enum
    assert_one("Repository", SymbolKind::Interface, "App\\Contracts\\Repository");
    assert_one("HasUuid", SymbolKind::Trait, "App\\Concerns\\HasUuid");
    assert_one("Status", SymbolKind::Enum, "App\\Enums\\Status");
    assert_one("Active", SymbolKind::EnumCase, "App\\Enums\\Status::Active");

    // 全域函式與常數（無 namespace）
    assert_one("str_slugify", SymbolKind::Function, "str_slugify");
    assert_one("APP_VERSION", SymbolKind::Constant, "APP_VERSION");

    // 括號式多 namespace
    assert_one("Invoice", SymbolKind::Class, "Legacy\\Billing\\Invoice");
    assert_one("Parcel", SymbolKind::Class, "Legacy\\Shipping\\Parcel");
    assert_one("total", SymbolKind::Method, "Legacy\\Billing\\Invoice::total");
}

#[test]
fn incremental_update_replaces_old_symbols() {
    let dir = std::env::temp_dir().join(format!("phpls-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("Foo.php");

    std::fs::write(&file, "<?php namespace X; class Foo {}").unwrap();
    let index = Index::new();
    index.index_file(&file).unwrap();
    assert_eq!(index.query("Foo").len(), 1);

    std::fs::write(&file, "<?php namespace X; class Bar {}").unwrap();
    index.index_file(&file).unwrap();
    assert!(index.query("Foo").is_empty());
    assert_eq!(index.query("Bar").len(), 1);

    assert!(index.remove_file(&file));
    assert_eq!(index.symbol_count(), 0);

    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn exact_name_match_ranks_first() {
    let index = Index::new();
    index.index_dir(&fixtures_dir());
    // "user" 同時 substring 符合 FQN 內多個符號，短名稱完全相符者要排最前
    let hits = index.query("user");
    assert_eq!(hits[0].1.name, "User");
}
