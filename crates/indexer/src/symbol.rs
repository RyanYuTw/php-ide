use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub enum SymbolKind {
    Class,
    Interface,
    Trait,
    Enum,
    EnumCase,
    Function,
    Method,
    Constant,
    Property,
}

impl SymbolKind {
    pub fn label(&self) -> &'static str {
        match self {
            SymbolKind::Class => "class",
            SymbolKind::Interface => "interface",
            SymbolKind::Trait => "trait",
            SymbolKind::Enum => "enum",
            SymbolKind::EnumCase => "case",
            SymbolKind::Function => "function",
            SymbolKind::Method => "method",
            SymbolKind::Constant => "const",
            SymbolKind::Property => "property",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Symbol {
    /// 短名稱，例如 `UserController`
    pub name: String,
    /// 完整限定名稱，例如 `App\Http\Controllers\UserController::show`
    pub fqn: String,
    pub kind: SymbolKind,
    /// 0-based
    pub line: u32,
    /// 0-based
    pub column: u32,
    /// 屬性型別或方法/函式回傳型別，索引時已解析成 FQN
    /// （`self`/`static`/`parent` 保留原樣，純量不記錄）
    pub type_hint: Option<String>,
}

/// 類別（含 interface/trait/enum）的繼承關係，名稱皆為 FQN。
#[derive(Debug, Clone, Default, Serialize)]
pub struct ClassInfo {
    pub fqn: String,
    /// extends（interface 可多重繼承）
    pub parents: Vec<String>,
    /// implements
    pub interfaces: Vec<String>,
    /// use TraitName;
    pub traits: Vec<String>,
    /// docblock `@mixin ClassName`（Laravel Facade 常用），視同繼承來源
    pub mixins: Vec<String>,
}

/// 單一檔案的解析結果。
#[derive(Debug, Clone, Default)]
pub struct FileData {
    pub symbols: Vec<Symbol>,
    pub classes: Vec<ClassInfo>,
}
