pub mod adapter;
pub mod discovery;
pub mod models;
pub mod pricing;

pub use adapter::{CliAdapter, ParsedSession};
pub use discovery::{
    detect_cli_binary, discover_all_clis, invalidate_path_cache, join_paths_prioritizing,
    prepare_cli_command, resolve_executable, resolve_login_path, watchable_bin_dirs,
};
pub use models::*;
pub use pricing::estimate_cost_usd;
