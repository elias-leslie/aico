//! An approval can accept a legacy tray credential or a verified YubiKey registered
//! on Aico. They have different relying parties, but both decisions originate here.
use crate::{fido, proto};
use serde_json::Value;
use std::os::unix::fs::MetadataExt;

const GRANTS_POLICY: &str = "/usr/local/lib/host-steward/host_steward/data/grants.toml";

fn aico_host() -> Option<String> {
    let meta = std::fs::symlink_metadata(GRANTS_POLICY).ok()?;
    if !meta.is_file() || meta.uid() != 0 || meta.mode() & 0o022 != 0 {
        return None;
    }
    policy_host(&std::fs::read_to_string(GRANTS_POLICY).ok()?).map(str::to_owned)
}

// Accept just the signed policy's single plain top-level HTTPS URL. An unrecognized
// format leaves the original tray path available. Never use a URL from a card.
fn policy_host(policy: &str) -> Option<&str> {
    let mut values = policy.lines().map(str::trim).take_while(|l| !l.starts_with('['))
        .filter_map(|l| l.split_once('='))
        .filter(|(key, _)| key.trim() == "public_url");
    let url = values.next()?.1.trim().strip_prefix("\"https://")?.strip_suffix('"')?;
    let (host, _) = url.split_once('/')?;
    (values.next().is_none() && !host.is_empty()
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')).then_some(host)
}

pub struct Target {
    pub host: String,
    pub creds: Vec<Vec<u8>>,
    pub client_data: Vec<u8>,
}

impl Target {
    fn read(card: &Value, host: String, decision: &str) -> Option<Self> {
        let origin = format!("nightshift-desktop://{host}");
        if host.is_empty() || card["rp"] != host || card["origin"] != origin {
            return None;
        }
        let challenge = proto::unhex(card["challenges"][decision].as_str()?)?;
        let creds = card["creds"].as_array()?.iter().map(|c| {
            let id = c.as_str()?;
            let raw = proto::unb64url(id)?;
            (!raw.is_empty() && proto::b64url(&raw) == id).then_some(raw)
        }).collect::<Option<Vec<_>>>()?;
        if creds.is_empty() || challenge.len() != 32 {
            return None;
        }
        Some(Self { host, creds, client_data: proto::client_data(&challenge, &origin) })
    }

    // A successful silent assertion is only a routing hint. Approval always
    // needs a fresh assertion with verification and a physical touch.
    pub fn matches(&self, device: &fido::Device<'_>) -> bool {
        device.assert(&self.host, &[0; 32], &self.creds, None, false, false, None).is_ok()
    }
}

pub struct TrayKeys {
    pub original: Target,
    pub hardware: Option<Target>,
}

impl TrayKeys {
    pub fn for_card(ask: &Value, decision: &str) -> Option<Self> {
        Self::read(ask, decision, crate::approve_host(), aico_host)
    }

    fn read(ask: &Value, decision: &str, host: String, pinned_host: impl FnOnce() -> Option<String>) -> Option<Self> {
        let original = Target::read(ask, host, decision)?;
        let hardware = if ask["kind"] == "elevate" && ask["grant"].is_string()
            && ask["prf"].is_null() && ask["hardware"].is_object()
        {
            pinned_host().and_then(|rp| Target::read(&ask["hardware"], rp, decision))
        } else {
            None
        };
        Some(Self { original, hardware })
    }

    // The two calls always use the same opened device. Some keys hide all
    // credentials until UV. Only NO_CREDENTIALS permits trying the other RP.
    pub fn sign<T>(&self, matches: impl Fn(&Target) -> bool,
                   mut sign: impl FnMut(&Target) -> Result<T, fido::Error>) -> Result<(T, &[u8]), fido::Error> {
        let original = &self.original;
        let (first, second) = match &self.hardware {
            None => (original, None),
            Some(hw) if matches(hw) => (hw, None),
            Some(_) if matches(original) => (original, None),
            Some(hw) => (hw, Some(original)),
        };
        match (sign(first), second) {
            (Err(fido::Error::Code(fido::ERR_NO_CREDENTIALS, _)), Some(other)) =>
                sign(other).map(|result| (result, other.client_data.as_slice())),
            (result, _) => result.map(|result| (result, first.client_data.as_slice())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn card() -> Value {
        json!({
            "kind":"elevate", "grant":"test", "rp":"tray.local", "origin":"nightshift-desktop://tray.local",
            "creds":["AQ"], "challenges":{"approve":"ab".repeat(32), "deny":"cd".repeat(32)},
            "hardware":{
                "rp":"aico.local", "origin":"nightshift-desktop://aico.local", "creds":["Ag","Aw"],
                "challenges":{"approve":"ef".repeat(32), "deny":"ff".repeat(32)}
            }
        })
    }

    fn read(ask: &Value) -> TrayKeys {
        TrayKeys::read(ask, "deny", "tray.local".into(), || Some("aico.local".into())).unwrap()
    }

    #[test]
    fn only_use_the_installed_top_level_host() {
        let line = "public_url = \"https://aico.local/grants\"";
        assert_eq!(policy_host(&format!("owner = \"user\"\n{line}\n[site]\npublic_url = \"https://other.local/\"")), Some("aico.local"));
        for wrong in ["http://aico.local/grants", "https://user@other.local/grants", "https://aico.local:8000/grants"] {
            assert_eq!(policy_host(&format!("public_url = \"{wrong}\"")), None);
        }
        assert_eq!(policy_host(&format!("{line}\n{line}")), None);
        assert_eq!(policy_host(&format!("[site]\n{line}")), None);
        for (name, value) in [("origin", json!("https://aico.local")), ("rp", json!("other.local")),
                             ("creds", json!([])), ("challenges", json!({"deny":"aa"}))] {
            let mut bad = card();
            bad["hardware"][name] = value;
            assert!(read(&bad).hardware.is_none());
        }
        let mut bad = card();
        bad["rp"] = "other.local".into();
        assert!(TrayKeys::read(&bad, "deny", "tray.local".into(), || Some("aico.local".into())).is_none());
    }

    #[test]
    fn prf_and_legacy_cards_keep_their_original_credentials() {
        for (name, value) in [("kind", json!("sign")), ("prf", json!({})), ("hardware", Value::Null)] {
            let mut ask = card();
            ask[name] = value;
            let keys = read(&ask);
            let (_, client_data) = keys.sign(|_| panic!("no probe needed"), |t| {
                assert_eq!(t.host, "tray.local");
                Ok(())
            }).unwrap();
            assert_eq!(client_data, proto::client_data(&[0xcd; 32], "nightshift-desktop://tray.local"));
        }
    }

    #[test]
    fn either_connected_key_selects_its_own_denial_and_has_one_touch() {
        let keys = read(&card());
        for (connected, choice, challenge) in [
            ("tray.local", "tray.local", 0xcd),
            ("aico.local", "aico.local", 0xff),
            ("both", "aico.local", 0xff),
        ] {
            let mut touched = Vec::new();
            let (_, client_data) = keys.sign(|t| connected == "both" || t.host == connected, |t| {
                touched.push(t.host.clone());
                Ok(())
            }).unwrap();
            assert_eq!(touched, [choice]);
            assert_eq!(client_data, proto::client_data(&[challenge; 32], &format!("nightshift-desktop://{choice}")));
        }
    }

    #[test]
    fn hidden_credentials_fall_back_only_on_no_matching_credential() {
        let keys = read(&card());
        for error in [fido::ERR_NO_CREDENTIALS, fido::ERR_PIN_INVALID, fido::ERR_PIN_REQUIRED,
                      fido::ERR_PIN_BLOCKED, fido::ERR_OPERATION_DENIED, fido::ERR_RX] {
            let mut attempted = Vec::new();
            let result = keys.sign(|_| false, |t| {
                attempted.push(t.host.clone());
                if t.host == "aico.local" { Err(fido::Error::Code(error, String::new())) } else { Ok(()) }
            });
            if error == fido::ERR_NO_CREDENTIALS {
                assert_eq!(attempted, ["aico.local", "tray.local"]);
                assert_eq!(result.unwrap().1, keys.original.client_data);
            } else {
                assert_eq!(attempted, ["aico.local"]);
                assert!(result.is_err());
            }
        }
    }
}
