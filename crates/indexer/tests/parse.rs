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
    assert_eq!(stats.files, 13);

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

    // vendor/ 內的 Composer 套件類別（不遵循 .gitignore，必須進索引）
    assert_one("Model", SymbolKind::Class, "Acme\\Orm\\Model");
    // Facade 的 @method 註解成為合成符號、vendor 全域 helper 函式
    assert_one("get", SymbolKind::Method, "Acme\\Support\\Facades\\Route::get");
    assert_one("config", SymbolKind::Function, "config");
    assert_one(
        "getAttribute",
        SymbolKind::Method,
        "Acme\\Orm\\Model::getAttribute",
    );

    // 括號式多 namespace
    assert_one("Invoice", SymbolKind::Class, "Legacy\\Billing\\Invoice");
    assert_one("Parcel", SymbolKind::Class, "Legacy\\Shipping\\Parcel");
    assert_one("total", SymbolKind::Method, "Legacy\\Billing\\Invoice::total");
}

#[test]
fn tracks_inheritance_and_type_hints() {
    let index = Index::new();
    index.index_dir(&fixtures_dir());

    // extends 與 use trait 在索引時解析成 FQN
    let info = index.class_info("App\\Models\\User").unwrap();
    assert_eq!(info.parents, vec!["App\\Models\\BaseModel"]);
    let base = index.class_info("App\\Models\\BaseModel").unwrap();
    assert_eq!(base.traits, vec!["App\\Concerns\\HasUuid"]);

    // 繼承鏈：User → BaseModel → HasUuid
    let ancestors = index.ancestors("App\\Models\\User");
    assert!(ancestors.contains(&"App\\Models\\BaseModel".to_string()));
    assert!(ancestors.contains(&"App\\Concerns\\HasUuid".to_string()));

    // 跨 vendor 邊界的繼承鏈：Post extends Acme\Orm\Model（fixtures/vendor/）
    let post = index.class_info("App\\Models\\Post").unwrap();
    assert_eq!(post.parents, vec!["Acme\\Orm\\Model"]);
    let post_members = index.members_of_inherited("App\\Models\\Post");
    let post_names: Vec<&str> = post_members.iter().map(|(_, s)| s.name.as_str()).collect();
    assert!(post_names.contains(&"persist"), "{post_names:?}");
    assert!(post_names.contains(&"getAttribute"), "{post_names:?}");

    // @mixin 視同繼承來源：Facade 補全拿得到底層 Router 的真實方法
    let facade = index.class_info("Acme\\Support\\Facades\\Route").unwrap();
    assert_eq!(facade.mixins, vec!["Acme\\Routing\\Router"]);
    let facade_members = index.members_of_inherited("Acme\\Support\\Facades\\Route");
    let facade_names: Vec<&str> = facade_members.iter().map(|(_, s)| s.name.as_str()).collect();
    assert!(facade_names.contains(&"name"), "{facade_names:?}");

    // 含繼承的成員：User 拿得到 save()（BaseModel）與 generateUuid()（trait）
    let members = index.members_of_inherited("App\\Models\\User");
    let names: Vec<&str> = members.iter().map(|(_, s)| s.name.as_str()).collect();
    assert!(names.contains(&"save"));
    assert!(names.contains(&"generateUuid"));
    assert!(names.contains(&"getName"));

    // 型別提示：屬性與回傳型別已解析
    let (_, save) = &index.find_by_fqn("App\\Models\\BaseModel::save")[0];
    assert_eq!(save.type_hint, None); // bool 是純量，不記錄
    let (_, fresh) = &index.find_by_fqn("App\\Models\\BaseModel::fresh")[0];
    assert_eq!(fresh.type_hint.as_deref(), Some("static"));
}

#[test]
fn finds_references_by_word() {
    let index = Index::new();
    index.index_dir(&fixtures_dir());
    let refs = index.find_references("getName", &Default::default(), 100);
    assert!(!refs.is_empty());
    assert!(refs.iter().all(|(p, _, _)| p.exists()));
    // "getNameX" 這種不算 word boundary 相符
    let none = index.find_references("etNam", &Default::default(), 100);
    assert!(none.is_empty());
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
