mod error;
mod input;
mod service;
pub use error::{ConfigError, ConfigResult};
pub use input::{ConfigId, ConfigPage, CreateConfig, UpdateConfig};
use serde::{Deserialize, Serialize};
pub use service::*;

#[cfg(test)]
mod tests;

/// Internal storage projection. Contains ciphertext, never an HTTP DTO.
pub struct ConfigRecord {
    pub id: i64,
    pub name: String,
    pub key: String,
    pub provider: super::Provider,
    pub encrypted_platform: String,
    pub enabled: bool,
    pub description: String,
    /// No explicit policy means all notification levels are enabled.
    pub push_policy: Option<PushPolicy>,
}

pub struct ConfigView {
    pub id: i64,
    pub name: String,
    pub key: String,
    pub platform: super::PlatformSummary,
    pub enabled: bool,
    pub description: String,
    pub push_policy: PushPolicy,
}

/// Project-level notification policy shared by all devices of the account.
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PushPolicy {
    pub low: bool,
    pub normal: bool,
    pub high: bool,
    pub urgent: bool,
}

impl Default for PushPolicy {
    fn default() -> Self {
        Self {
            low: true,
            normal: true,
            high: true,
            urgent: true,
        }
    }
}

/// Decode only trusted encrypted storage. Never expose parse errors or plaintext.
pub(crate) fn decode_platform(
    ciphertext: &str,
    provider: super::Provider,
    key: &[u8; 32],
) -> Result<super::PlatformConfig, ()> {
    let plaintext = crate::security::decrypt(ciphertext, key).map_err(|_| ())?;
    let platform: super::PlatformConfig = serde_json::from_str(&plaintext).map_err(|_| ())?;
    platform.validate().map_err(|_| ())?;
    if platform.provider() != provider {
        return Err(());
    }
    Ok(platform)
}
