use crate::models::TokenUsage;

/// USD price per 1,000,000 tokens (approximate API-equivalent reference pricing).
#[derive(Debug, Clone, Copy)]
pub struct ModelPricing {
    pub input_per_m: f64,
    pub cache_read_per_m: f64,
    pub cache_write_per_m: f64,
    pub output_per_m: f64,
}

pub fn lookup_pricing(model: Option<&str>) -> ModelPricing {
    let m = model.unwrap_or("").to_lowercase();

    // Anthropic Claude
    if m.contains("opus") {
        return ModelPricing {
            input_per_m: 15.0,
            cache_read_per_m: 1.5,
            cache_write_per_m: 18.75,
            output_per_m: 75.0,
        };
    }
    if m.contains("haiku") {
        return ModelPricing {
            input_per_m: 0.80,
            cache_read_per_m: 0.08,
            cache_write_per_m: 1.0,
            output_per_m: 4.0,
        };
    }
    if m.contains("sonnet") || m.contains("claude") {
        return ModelPricing {
            input_per_m: 3.0,
            cache_read_per_m: 0.30,
            cache_write_per_m: 3.75,
            output_per_m: 15.0,
        };
    }

    // OpenAI GPT / Codex / o-series
    if m.contains("gpt-5") || m.contains("codex") {
        return ModelPricing {
            input_per_m: 2.5,
            cache_read_per_m: 0.25,
            cache_write_per_m: 2.5,
            output_per_m: 10.0,
        };
    }
    if m.contains("o3") || m.contains("o4") || m.contains("gpt-4o") {
        return ModelPricing {
            input_per_m: 2.5,
            cache_read_per_m: 1.25,
            cache_write_per_m: 2.5,
            output_per_m: 10.0,
        };
    }

    // Google Gemini / Antigravity
    if m.contains("flash") {
        return ModelPricing {
            input_per_m: 0.30,
            cache_read_per_m: 0.075,
            cache_write_per_m: 0.30,
            output_per_m: 2.50,
        };
    }
    if m.contains("gemini") || m.contains("neon") || m.contains("hydrogen") || m.contains("carbon") {
        return ModelPricing {
            input_per_m: 1.25,
            cache_read_per_m: 0.31,
            cache_write_per_m: 1.25,
            output_per_m: 10.0,
        };
    }

    // DeepSeek
    if m.contains("deepseek") {
        return ModelPricing {
            input_per_m: 0.27,
            cache_read_per_m: 0.07,
            cache_write_per_m: 0.27,
            output_per_m: 1.10,
        };
    }

    // Conservative fallback
    ModelPricing {
        input_per_m: 2.0,
        cache_read_per_m: 0.25,
        cache_write_per_m: 2.5,
        output_per_m: 8.0,
    }
}

pub fn estimate_cost_usd(model: Option<&str>, usage: &TokenUsage) -> f64 {
    let p = lookup_pricing(model);
    let m = 1_000_000.0;
    (usage.input_tokens as f64 / m) * p.input_per_m
        + (usage.cache_read_tokens as f64 / m) * p.cache_read_per_m
        + (usage.cache_write_tokens as f64 / m) * p.cache_write_per_m
        + (usage.output_tokens as f64 / m) * p.output_per_m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimates_claude_sonnet_cost() {
        let usage = TokenUsage {
            input_tokens: 1_000_000,
            output_tokens: 100_000,
            cache_read_tokens: 1_000_000,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
        };
        let cost = estimate_cost_usd(Some("claude-sonnet-4-6"), &usage);
        // 3.0 + 1.5 + 0.3 = 4.8
        assert!((cost - 4.8).abs() < 1e-6);
    }

    #[test]
    fn estimates_claude_haiku_cost_before_generic_claude_fallback() {
        let usage = TokenUsage {
            input_tokens: 1_000_000,
            output_tokens: 1_000_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
        };
        let cost = estimate_cost_usd(Some("claude-haiku-4-5"), &usage);
        // 0.80 + 4.00 = 4.80 (not Sonnet's 3.0 + 15.0 = 18.0)
        assert!((cost - 4.8).abs() < 1e-6);
    }
}
