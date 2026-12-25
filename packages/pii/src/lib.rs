mod rules;
mod session;
mod walker;

use std::sync::Mutex;

use napi::bindgen_prelude::External;
use napi_derive::napi;
use zeroize::Zeroize;

pub use rules::{NativeFinding, SegmentExclusion, SensitiveRule};
use session::SessionInner;
use walker::{redact_value, scan_value};

struct ZeroizeStringGuard(String);

impl Drop for ZeroizeStringGuard {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[napi(object)]
pub struct NativeRedactOutput {
    pub redacted_json: String,
    pub findings: Vec<NativeFinding>,
    pub session_id: String,
    pub token_count: u32,
    pub handle: External<Mutex<SessionInner>>,
}

#[napi]
pub fn pii_engine_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[napi]
pub fn redact_json(json_str: String, rules: Vec<SensitiveRule>) -> napi::Result<NativeRedactOutput> {
    let json_guard = ZeroizeStringGuard(json_str);
    let mut value: serde_json::Value = serde_json::from_str(&json_guard.0).map_err(|err| {
        napi::Error::from_reason(format!("GATE_PII_FAIL_CLOSED: invalid JSON payload: {err}"))
    })?;

    let mut session = SessionInner::new();
    let findings = redact_value(&mut value, &rules, &mut session)
        .map_err(napi::Error::from_reason)?;

    let redacted_json = serde_json::to_string(&value).map_err(|err| {
        napi::Error::from_reason(format!(
            "GATE_PII_FAIL_CLOSED: failed to serialize redacted JSON: {err}"
        ))
    })?;

    let session_id = session.session_id.clone();
    let token_count = session.token_count();
    let handle = External::new(Mutex::new(session));

    Ok(NativeRedactOutput {
        redacted_json,
        findings,
        session_id,
        token_count,
        handle,
    })
}

#[napi]
pub fn scan_json(json_str: String, rules: Vec<SensitiveRule>) -> napi::Result<Vec<NativeFinding>> {
    let json_guard = ZeroizeStringGuard(json_str);
    let mut value: serde_json::Value = serde_json::from_str(&json_guard.0).map_err(|err| {
        napi::Error::from_reason(format!("GATE_PII_FAIL_CLOSED: invalid JSON payload: {err}"))
    })?;

    let mut session = SessionInner::new();
    let result = scan_value(&mut value, &rules, &mut session).map_err(napi::Error::from_reason);
    session.dispose();
    result
}

#[napi]
pub fn rehydrate_text(text: String, handle: External<Mutex<SessionInner>>) -> napi::Result<String> {
    let guard = handle
        .lock()
        .map_err(|_| napi::Error::from_reason("GATE_PII_FAIL_CLOSED: session lock poisoned"))?;
    guard
        .rehydrate_str(&text)
        .map_err(napi::Error::from_reason)
}

#[napi]
pub fn dispose_session(handle: External<Mutex<SessionInner>>) -> napi::Result<()> {
    let mut guard = handle
        .lock()
        .map_err(|_| napi::Error::from_reason("GATE_PII_FAIL_CLOSED: session lock poisoned"))?;
    guard.dispose();
    Ok(())
}

#[napi]
pub fn session_token_count(handle: External<Mutex<SessionInner>>) -> napi::Result<u32> {
    let guard = handle
        .lock()
        .map_err(|_| napi::Error::from_reason("GATE_PII_FAIL_CLOSED: session lock poisoned"))?;
    Ok(guard.token_count())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::pii_engine_version;
    use crate::rules::{SegmentExclusion, SensitiveRule};
    use crate::session::SessionInner;
    use crate::walker::{redact_value, scan_value};

    #[test]
    fn reports_crate_version() {
        assert_eq!(pii_engine_version(), "0.1.0");
    }

    #[test]
    fn redacts_nested_and_wildcard_paths_with_consistent_tokens() {
        let mut payload = json!({
            "id": "ord_1",
            "customer": {
                "fullName": "Jane Doe",
                "email": "jane.doe@example.com"
            },
            "contacts": [
                { "email": "jane.doe@example.com" },
                { "email": "bob@example.com" }
            ]
        });

        let rules = vec![
            SensitiveRule {
                path: vec!["customer".into(), "fullName".into()],
                entity_type: "PERSON".into(),
                exclusions: None,
            },
            SensitiveRule {
                path: vec!["customer".into(), "email".into()],
                entity_type: "EMAIL".into(),
                exclusions: None,
            },
            SensitiveRule {
                path: vec!["contacts".into(), "*".into(), "email".into()],
                entity_type: "EMAIL".into(),
                exclusions: None,
            },
        ];

        let mut session = SessionInner::new();
        let findings = redact_value(&mut payload, &rules, &mut session).expect("should redact");

        assert_eq!(payload["customer"]["fullName"], "[PERSON_1]");
        assert_eq!(payload["customer"]["email"], "[EMAIL_1]");
        assert_eq!(payload["contacts"][0]["email"], "[EMAIL_1]");
        assert_eq!(payload["contacts"][1]["email"], "[EMAIL_2]");
        assert_eq!(findings.len(), 4);
        assert_eq!(session.token_count(), 3);

        let restored = session
            .rehydrate_str("Sent to [PERSON_1] ([EMAIL_1]) and [EMAIL_2].")
            .expect("should rehydrate");
        assert_eq!(
            restored,
            "Sent to Jane Doe (jane.doe@example.com) and bob@example.com."
        );
    }

    #[test]
    fn single_pass_rehydrate_never_double_expands_tokens() {
        let mut payload = json!({
            "first": "Alice [PERSON_2]",
            "second": "Bob"
        });
        let rules = vec![
            SensitiveRule {
                path: vec!["first".into()],
                entity_type: "PERSON".into(),
                exclusions: None,
            },
            SensitiveRule {
                path: vec!["second".into()],
                entity_type: "PERSON".into(),
                exclusions: None,
            },
        ];
        let mut session = SessionInner::new();
        redact_value(&mut payload, &rules, &mut session).expect("should redact");

        let restored = session
            .rehydrate_str("Primary=[PERSON_1], Backup=[PERSON_2]")
            .expect("should rehydrate");
        assert_eq!(restored, "Primary=Alice [PERSON_2], Backup=Bob");
    }

    #[test]
    fn fails_closed_after_dispose_or_on_container_rule() {
        let mut session = SessionInner::new();
        let _ = session.get_or_create_token("EMAIL", "a@b.com").unwrap();
        session.dispose();
        assert!(session.disposed);
        assert_eq!(session.token_count(), 0);
        assert!(session.rehydrate_str("[EMAIL_1]").is_err());

        let mut container_payload = json!({ "customer": { "email": "a@b.com" } });
        let bad_rules = vec![SensitiveRule {
            path: vec!["customer".into()],
            entity_type: "EMAIL".into(),
            exclusions: None,
        }];
        let mut fresh = SessionInner::new();
        let err = redact_value(&mut container_payload, &bad_rules, &mut fresh).unwrap_err();
        assert!(err.contains("GATE_PII_FAIL_CLOSED"));
    }

    #[test]
    fn redact_never_skips_spoofed_tokens_and_prevents_cross_field_leak() {
        let mut payload = json!({
            "fullName": "[EMAIL_1]",
            "email": "victim@example.com"
        });
        let rules = vec![
            SensitiveRule {
                path: vec!["fullName".into()],
                entity_type: "PERSON".into(),
                exclusions: None,
            },
            SensitiveRule {
                path: vec!["email".into()],
                entity_type: "EMAIL".into(),
                exclusions: None,
            },
        ];
        let mut session = SessionInner::new();
        let findings = redact_value(&mut payload, &rules, &mut session).expect("should redact");

        assert_eq!(payload["fullName"], "[PERSON_1]");
        assert_eq!(payload["email"], "[EMAIL_1]");
        assert_eq!(findings.len(), 2);

        let restored = session
            .rehydrate_str("Name=[PERSON_1], Email=[EMAIL_1]")
            .expect("should rehydrate");
        assert_eq!(restored, "Name=[EMAIL_1], Email=victim@example.com");

        // scan_value skips exact entity tokens (idempotent) but flags cross-entity spoofs.
        let mut already_redacted = json!({
            "fullName": "[PERSON_1]",
            "email": "[EMAIL_1]"
        });
        let mut s1 = SessionInner::new();
        assert!(scan_value(&mut already_redacted, &rules, &mut s1)
            .unwrap()
            .is_empty());

        let mut spoofed = json!({
            "fullName": "[EMAIL_1]",
            "email": "[EMAIL_1]"
        });
        let mut s2 = SessionInner::new();
        let spoof_findings = scan_value(&mut spoofed, &rules, &mut s2).unwrap();
        assert_eq!(spoof_findings.len(), 1);
        assert_eq!(spoof_findings[0].path, "$.fullName");
    }

    #[test]
    fn supports_union_leaf_vs_container_rules_and_validates_entity_type() {
        let rules = vec![
            SensitiveRule {
                path: vec!["contact".into()],
                entity_type: "EMAIL".into(),
                exclusions: None,
            },
            SensitiveRule {
                path: vec!["contact".into(), "email".into()],
                entity_type: "EMAIL".into(),
                exclusions: None,
            },
        ];
        let mut obj_payload = json!({
            "contact": { "email": "alice@example.com" }
        });
        let mut session = SessionInner::new();
        let findings = redact_value(&mut obj_payload, &rules, &mut session).expect("should walk object branch");
        assert_eq!(obj_payload["contact"]["email"], "[EMAIL_1]");
        assert_eq!(findings.len(), 1);

        let mut bad_entity_payload = json!({ "email": "a@b.com" });
        let bad_entity_rules = vec![SensitiveRule {
            path: vec!["email".into()],
            entity_type: "EMAIL[1]".into(),
            exclusions: None,
        }];
        let mut s2 = SessionInner::new();
        assert!(redact_value(&mut bad_entity_payload, &bad_entity_rules, &mut s2).is_err());

        let lower_entity_rules = vec![SensitiveRule {
            path: vec!["email".into()],
            entity_type: "email".into(),
            exclusions: None,
        }];
        assert!(redact_value(&mut bad_entity_payload, &lower_entity_rules, &mut s2).is_err());
    }

    #[test]
    fn catchall_exclusions_skip_explicit_keys_and_redact_extra_keys() {
        let mut payload = json!({
            "id": "ord_1",
            "meta": { "note": "keep me" },
            "extra": "secret value"
        });
        let rules = vec![SensitiveRule {
            path: vec!["*".into()],
            entity_type: "PII".into(),
            exclusions: Some(vec![SegmentExclusion {
                segment_index: 0,
                keys: vec!["id".into(), "meta".into()],
            }]),
        }];
        let mut session = SessionInner::new();
        let findings = redact_value(&mut payload, &rules, &mut session).expect("should skip explicit keys");
        assert_eq!(payload["id"], "ord_1");
        assert_eq!(payload["meta"]["note"], "keep me");
        assert_eq!(payload["extra"], "[PII_1]");
        assert_eq!(findings.len(), 1);
    }
}
