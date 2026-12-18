use session_hub_adapters::default_adapters;
use session_hub_core::discover_all_clis;
use session_hub_indexer::SessionIndex;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let adapters = default_adapters();
    let tmp = tempfile::TempDir::new()?;
    let index = SessionIndex::open(&tmp.path().join("smoke.sqlite"))?;
    let report = index.sync_all(&adapters)?;

    let counts = index.counts_by_source()?;
    let scan = discover_all_clis(&counts).await;

    println!("=== Auto-Detected CLIs ({}) ===", scan.clis.len());
    for cli in &scan.clis {
        println!(
            "  {:12} ({:10}) | installed={:<5} | supported={:<5} | sessions={:<2} | bin={:?} | ver={:?}",
            cli.display_name,
            cli.vendor,
            cli.installed,
            cli.session_supported,
            cli.session_count,
            cli.binary_path,
            cli.version
        );
    }

    println!("\n=== Sync Report ===");
    println!(
        "  scanned={} indexed={} skipped={} removed={} errors={}",
        report.scanned_files,
        report.indexed_sessions,
        report.skipped_unchanged,
        report.removed_sessions,
        report.errors.len()
    );

    let stats = index.compute_token_stats(None)?;
    println!("\n=== Token Stats (All Time) ===");
    println!(
        "  sessions={} messages={} total_tokens={} cache_hit={:.1}% est_cost=${:.4}",
        stats.total_sessions,
        stats.total_messages,
        stats.total_tokens,
        stats.cache_hit_rate,
        stats.estimated_cost_usd
    );
    for src in &stats.by_source {
        println!(
            "  - {:12}: {} sessions | {} tokens | ${:.4}",
            src.display_name, src.session_count, src.total_tokens, src.estimated_cost_usd
        );
    }
    println!("  Models: {}", stats.by_model.len());
    for m in &stats.by_model {
        println!(
            "    * {:28} | {} sessions | {} tokens | ${:.4}",
            m.model, m.session_count, m.total_tokens, m.estimated_cost_usd
        );
    }

    Ok(())
}
