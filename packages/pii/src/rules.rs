use napi_derive::napi;

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SensitiveRule {
    pub path: Vec<String>,
    pub entity_type: String,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeFinding {
    pub entity_type: String,
    pub path: String,
    pub redacted_token: String,
}

pub fn validate_rules(rules: &[SensitiveRule]) -> Result<(), String> {
    for rule in rules {
        if rule.path.is_empty() {
            return Err("GATE_PII_FAIL_CLOSED: sensitive rule path cannot be empty".to_string());
        }
        if rule.entity_type.trim().is_empty() {
            return Err("GATE_PII_FAIL_CLOSED: sensitive rule entity_type cannot be empty".to_string());
        }
        for segment in &rule.path {
            if segment.trim().is_empty() {
                return Err(
                    "GATE_PII_FAIL_CLOSED: sensitive rule path contains an empty segment"
                        .to_string(),
                );
            }
        }
    }
    Ok(())
}
