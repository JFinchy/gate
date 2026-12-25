use serde_json::Value;
use zeroize::Zeroize;

use crate::rules::{validate_rules, NativeFinding, SensitiveRule};
use crate::session::SessionInner;

#[derive(Clone, Debug)]
enum PathSegment {
    Key(String),
    Index(usize),
}

impl PathSegment {
    fn matches_rule_segment(&self, rule_seg: &str) -> bool {
        match self {
            PathSegment::Key(key) => rule_seg == "*" || rule_seg == key,
            PathSegment::Index(idx) => rule_seg == "*" || rule_seg == idx.to_string(),
        }
    }
}

fn segment_matches_rule_at(rule: &SensitiveRule, idx: usize, actual: &PathSegment) -> bool {
    let Some(expected) = rule.path.get(idx) else {
        return false;
    };
    if !actual.matches_rule_segment(expected) {
        return false;
    }
    if let (PathSegment::Key(key), Some(exclusions)) = (actual, rule.exclusions.as_ref()) {
        for excl in exclusions {
            if excl.segment_index as usize == idx && excl.keys.iter().any(|k| k == key) {
                return false;
            }
        }
    }
    true
}

fn rule_matches_exact(rule: &SensitiveRule, path: &[PathSegment]) -> bool {
    if rule.path.len() != path.len() {
        return false;
    }
    path.iter()
        .enumerate()
        .all(|(idx, actual)| segment_matches_rule_at(rule, idx, actual))
}

fn any_rule_has_prefix(rules: &[SensitiveRule], path: &[PathSegment]) -> bool {
    rules.iter().any(|rule| {
        rule.path.len() > path.len()
            && path
                .iter()
                .enumerate()
                .all(|(idx, actual)| segment_matches_rule_at(rule, idx, actual))
    })
}

fn is_redacted_token_for_entity(s: &str, entity_type: &str) -> bool {
    let Some(inner) = s.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) else {
        return false;
    };
    let Some(digits) = inner
        .strip_prefix(entity_type)
        .and_then(|rest| rest.strip_prefix('_'))
    else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn walk_value(
    value: &mut Value,
    path_segments: &mut Vec<PathSegment>,
    json_path: &str,
    rules: &[SensitiveRule],
    session: &mut SessionInner,
    findings: &mut Vec<NativeFinding>,
    skip_existing_tokens: bool,
) -> Result<(), String> {
    if let Some(matched_rule) = rules.iter().find(|r| rule_matches_exact(r, path_segments)) {
        match value {
            Value::Null => return Ok(()),
            Value::String(s) => {
                if s.is_empty()
                    || (skip_existing_tokens
                        && is_redacted_token_for_entity(s, &matched_rule.entity_type))
                {
                    return Ok(());
                }
                let token = session.get_or_create_token(&matched_rule.entity_type, s)?;
                s.zeroize();
                *value = Value::String(token.clone());
                findings.push(NativeFinding {
                    entity_type: matched_rule.entity_type.clone(),
                    path: json_path.to_string(),
                    redacted_token: token,
                });
                return Ok(());
            }
            Value::Number(_) | Value::Bool(_) => {
                let mut raw = value.to_string();
                let token = session.get_or_create_token(&matched_rule.entity_type, &raw)?;
                raw.zeroize();
                *value = Value::String(token.clone());
                findings.push(NativeFinding {
                    entity_type: matched_rule.entity_type.clone(),
                    path: json_path.to_string(),
                    redacted_token: token,
                });
                return Ok(());
            }
            Value::Object(_) | Value::Array(_) => {
                if !any_rule_has_prefix(rules, path_segments) {
                    return Err(format!(
                        "GATE_PII_FAIL_CLOSED: rule path '{json_path}' resolved to non-leaf container"
                    ));
                }
                // Valid union/discriminatedUnion container branch: fall through to descend into nested rules.
            }
        }
    }

    if !any_rule_has_prefix(rules, path_segments) {
        return Ok(());
    }

    match value {
        Value::Object(map) => {
            for (key, child) in map.iter_mut() {
                path_segments.push(PathSegment::Key(key.clone()));
                let child_path = format!("{json_path}.{key}");
                walk_value(
                    child,
                    path_segments,
                    &child_path,
                    rules,
                    session,
                    findings,
                    skip_existing_tokens,
                )?;
                path_segments.pop();
            }
        }
        Value::Array(items) => {
            for (idx, child) in items.iter_mut().enumerate() {
                path_segments.push(PathSegment::Index(idx));
                let child_path = format!("{json_path}[{idx}]");
                walk_value(
                    child,
                    path_segments,
                    &child_path,
                    rules,
                    session,
                    findings,
                    skip_existing_tokens,
                )?;
                path_segments.pop();
            }
        }
        _ => {}
    }

    Ok(())
}

pub fn redact_value(
    value: &mut Value,
    rules: &[SensitiveRule],
    session: &mut SessionInner,
) -> Result<Vec<NativeFinding>, String> {
    validate_rules(rules)?;
    if rules.is_empty() {
        return Ok(Vec::new());
    }
    let mut path_segments = Vec::new();
    let mut findings = Vec::new();
    walk_value(
        value,
        &mut path_segments,
        "$",
        rules,
        session,
        &mut findings,
        false,
    )?;
    Ok(findings)
}

pub fn scan_value(
    value: &mut Value,
    rules: &[SensitiveRule],
    session: &mut SessionInner,
) -> Result<Vec<NativeFinding>, String> {
    validate_rules(rules)?;
    if rules.is_empty() {
        return Ok(Vec::new());
    }
    let mut path_segments = Vec::new();
    let mut findings = Vec::new();
    walk_value(
        value,
        &mut path_segments,
        "$",
        rules,
        session,
        &mut findings,
        true,
    )?;
    Ok(findings)
}
