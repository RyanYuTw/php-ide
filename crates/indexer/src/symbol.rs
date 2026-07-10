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
}
