use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use zeroize::Zeroize;

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

pub struct SessionInner {
    pub session_id: String,
    pub disposed: bool,
    counters: HashMap<String, usize>,
    value_to_token: HashMap<(String, String), String>,
    token_to_value: HashMap<String, String>,
}

impl Default for SessionInner {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionInner {
    pub fn new() -> Self {
        let id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
        Self {
            session_id: format!("pii_sess_{id}"),
            disposed: false,
            counters: HashMap::new(),
            value_to_token: HashMap::new(),
            token_to_value: HashMap::new(),
        }
    }

    pub fn token_count(&self) -> u32 {
        self.token_to_value.len() as u32
    }

    pub fn get_or_create_token(
        &mut self,
        entity_type: &str,
        raw_value: &str,
    ) -> Result<String, String> {
        if self.disposed {
            return Err("GATE_PII_FAIL_CLOSED: PII session is already disposed".to_string());
        }
        let mut key = (entity_type.to_string(), raw_value.to_string());
        if let Some(existing) = self.value_to_token.get(&key) {
            let token = existing.clone();
            key.0.zeroize();
            key.1.zeroize();
            return Ok(token);
        }

        let next_index = self
            .counters
            .get(entity_type)
            .copied()
            .unwrap_or(0)
            .saturating_add(1);
        self.counters.insert(entity_type.to_string(), next_index);

        let token = format!("[{entity_type}_{next_index}]");
        self.value_to_token.insert(key, token.clone());
        self.token_to_value.insert(token.clone(), raw_value.to_string());
        Ok(token)
    }

    /// Single-pass left-to-right token scanner so substituted values containing
    /// bracketed token strings are never double-expanded.
    pub fn rehydrate_str(&self, text: &str) -> Result<String, String> {
        if self.disposed {
            return Err("GATE_PII_FAIL_CLOSED: PII session is already disposed".to_string());
        }

        let mut out = String::with_capacity(text.len());
        let bytes = text.as_bytes();
        let mut i = 0;

        while i < bytes.len() {
            if bytes[i] == b'[' {
                let mut end = i + 1;
                while end < bytes.len() && bytes[end] != b']' && bytes[end] != b'[' {
                    end += 1;
                }
                if end < bytes.len() && bytes[end] == b']' {
                    let candidate = &text[i..=end];
                    if let Some(raw_val) = self.token_to_value.get(candidate) {
                        out.push_str(raw_val);
                        i = end + 1;
                        continue;
                    }
                }
            }

            if let Some(ch) = text[i..].chars().next() {
                out.push(ch);
                i += ch.len_utf8();
            } else {
                break;
            }
        }

        Ok(out)
    }

    pub fn dispose(&mut self) {
        if self.disposed {
            return;
        }
        for (_, mut raw_val) in self.token_to_value.drain() {
            raw_val.zeroize();
        }
        for ((mut entity, mut raw_val), mut token) in self.value_to_token.drain() {
            entity.zeroize();
            raw_val.zeroize();
            token.zeroize();
        }
        self.counters.clear();
        self.disposed = true;
    }
}

impl Drop for SessionInner {
    fn drop(&mut self) {
        self.dispose();
    }
}
