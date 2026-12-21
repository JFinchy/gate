use napi_derive::napi;

#[napi]
pub fn pii_engine_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[cfg(test)]
mod tests {
    use super::pii_engine_version;

    #[test]
    fn reports_crate_version() {
        assert_eq!(pii_engine_version(), "0.1.0");
    }
}
