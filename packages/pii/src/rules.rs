use napi_derive::napi;

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SegmentExclusion {
    pub segment_index: u32,
    pub keys: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SensitiveRule {
    pub path: Vec<String>,
    pub entity_type: String,
    pub exclusions: Option<Vec<SegmentExclusion>>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeFinding {
    pub entity_type: String,
    pub path: String,
    pub redacted_token: String,
}

fn is_valid_entity_type(entity_type: &str) -> bool {
    let mut bytes = entity_type.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_uppercase()
        && bytes.all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

pub fn validate_rules(rules: &[SensitiveRule]) -> Result<(), String> {
    for rule in rules {
        if rule.path.is_empty() {
            return Err("GATE_PII_FAIL_CLOSED: sensitive rule path cannot be empty".to_string());
        }
        if !is_valid_entity_type(&rule.entity_type) {
            return Err(format!(
                "GATE_PII_FAIL_CLOSED: invalid sensitive rule entity_type '{}'; expected ^[A-Z][A-Z0-9_]*$",
                rule.entity_type
            ));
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
