mod analyze;
mod backend;
mod inspections;
mod refactor;

use backend::Backend;
use tower_lsp::{LspService, Server};

#[tokio::main]
async fn main() {
    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();
    let (service, socket) = LspService::build(Backend::new)
        .custom_method("phpls/moveClass", Backend::move_class)
        .custom_method("phpls/prepareChangeSignature", Backend::prepare_change_signature)
        .custom_method("phpls/changeSignature", Backend::change_signature)
        .custom_method("phpls/safeDeleteCheck", Backend::safe_delete_check)
        .custom_method("phpls/introduce", Backend::introduce)
        .custom_method("phpls/typeHierarchy", Backend::type_hierarchy)
        .custom_method("phpls/callHierarchy", Backend::call_hierarchy)
        .finish();
    Server::new(stdin, stdout, socket).serve(service).await;
}
