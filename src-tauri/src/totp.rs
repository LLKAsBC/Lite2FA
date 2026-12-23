use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Sha256, Sha512};
use std::time::{SystemTime, UNIX_EPOCH};
use url::{form_urlencoded, Url};

type HmacSha1 = Hmac<Sha1>;
type HmacSha256 = Hmac<Sha256>;
type HmacSha512 = Hmac<Sha512>;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum Algorithm {
    Sha1,
    Sha256,
    Sha512,
}

impl Default for Algorithm {
    fn default() -> Self {
        Self::Sha1
    }
}

impl Algorithm {
    pub fn as_str(&self) -> &'static str {
        match self {
            Algorithm::Sha1 => "SHA1",
            Algorithm::Sha256 => "SHA256",
            Algorithm::Sha512 => "SHA512",
        }
    }

    pub fn from_str_loose(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_uppercase().as_str() {
            "" | "SHA1" | "SHA-1" => Ok(Algorithm::Sha1),
            "SHA256" | "SHA-256" => Ok(Algorithm::Sha256),
            "SHA512" | "SHA-512" => Ok(Algorithm::Sha512),
            other => Err(format!("不支持的哈希算法: {other}")),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub issuer: String,
    pub label: String,
    pub secret: String,
    #[serde(default)]
    pub algorithm: Algorithm,
    #[serde(default = "default_digits")]
    pub digits: u32,
    #[serde(default = "default_period")]
    pub period: u64,
    #[serde(default)]
    pub created_at: u64,
}

fn default_digits() -> u32 {
    6
}

fn default_period() -> u64 {
    30
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpView {
    pub id: String,
    pub issuer: String,
    pub label: String,
    pub code: String,
    pub remaining: u64,
    pub period: u64,
    pub digits: u32,
    pub algorithm: Algorithm,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedAccountInput {
    pub issuer: String,
    pub label: String,
    pub secret: String,
    pub algorithm: Algorithm,
    pub digits: u32,
    pub period: u64,
}

pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn normalize_base32(input: &str) -> Result<String, String> {
    let cleaned: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '=')
        .map(|c| c.to_ascii_uppercase())
        .collect();

    if cleaned.is_empty() {
        return Err("密钥不能为空".into());
    }

    BASE32_NOPAD
        .decode(cleaned.as_bytes())
        .map_err(|_| "无效的 Base32 密钥格式，请检查是否抄写有误".to_string())?;

    Ok(cleaned)
}

pub fn decode_base32(secret: &str) -> Result<Vec<u8>, String> {
    let cleaned = normalize_base32(secret)?;
    BASE32_NOPAD
        .decode(cleaned.as_bytes())
        .map_err(|_| "Base32 密钥解码失败".to_string())
}

pub fn generate_totp_at(
    secret: &str,
    timestamp: u64,
    period: u64,
    digits: u32,
    algorithm: Algorithm,
) -> Result<(String, u64), String> {
    if period < 5 {
        return Err("刷新周期不能小于 5 秒".into());
    }
    if !(6..=8).contains(&digits) {
        return Err("验证码位数仅支持 6 到 8 位".into());
    }

    let key = decode_base32(secret)?;
    let counter = timestamp / period;
    let remaining = period - (timestamp % period);
    let msg = counter.to_be_bytes();

    let digest: Vec<u8> = match algorithm {
        Algorithm::Sha1 => {
            let mut mac =
                HmacSha1::new_from_slice(&key).map_err(|_| "HMAC-SHA1 初始化失败".to_string())?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        Algorithm::Sha256 => {
            let mut mac = HmacSha256::new_from_slice(&key)
                .map_err(|_| "HMAC-SHA256 初始化失败".to_string())?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        Algorithm::Sha512 => {
            let mut mac = HmacSha512::new_from_slice(&key)
                .map_err(|_| "HMAC-SHA512 初始化失败".to_string())?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
    };

    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = ((digest[offset] as u32 & 0x7f) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | (digest[offset + 3] as u32);

    let modulo = 10u32.pow(digits);
    let otp = binary % modulo;
    let formatted = format!("{:0width$}", otp, width = digits as usize);

    Ok((formatted, remaining))
}

pub fn generate_view(account: &Account, timestamp: u64) -> Result<TotpView, String> {
    let (code, remaining) = generate_totp_at(
        &account.secret,
        timestamp,
        account.period,
        account.digits,
        account.algorithm,
    )?;

    Ok(TotpView {
        id: account.id.clone(),
        issuer: account.issuer.clone(),
        label: account.label.clone(),
        code,
        remaining,
        period: account.period,
        digits: account.digits,
        algorithm: account.algorithm,
    })
}

pub fn parse_otpauth_uri(raw: &str) -> Result<ParsedAccountInput, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("输入内容为空".into());
    }

    if !trimmed.to_ascii_lowercase().starts_with("otpauth://") {
        let normalized = normalize_base32(trimmed)?;
        return Ok(ParsedAccountInput {
            issuer: String::new(),
            label: String::new(),
            secret: normalized,
            algorithm: Algorithm::Sha1,
            digits: 6,
            period: 30,
        });
    }

    let url = Url::parse(trimmed).map_err(|_| "无法解析 otpauth:// 链接格式".to_string())?;
    let otp_type = url.host_str().unwrap_or("").to_ascii_lowercase();
    if otp_type != "totp" {
        return Err(format!(
            "暂仅支持 TOTP（基于时间的一次性密码），检测到类型: {otp_type}"
        ));
    }

    let raw_path = url.path().trim_start_matches('/');
    let decoded_path = percent_decode(raw_path);
    let (path_issuer, path_label) = match decoded_path.split_once(':') {
        Some((iss, acc)) => (iss.trim().to_string(), acc.trim().to_string()),
        None => (String::new(), decoded_path.trim().to_string()),
    };

    let mut secret = String::new();
    let mut query_issuer = String::new();
    let mut algorithm = Algorithm::Sha1;
    let mut digits: u32 = 6;
    let mut period: u64 = 30;

    for (k, v) in url.query_pairs() {
        match k.to_ascii_lowercase().as_str() {
            "secret" => secret = v.into_owned(),
            "issuer" => query_issuer = v.trim().to_string(),
            "algorithm" => algorithm = Algorithm::from_str_loose(&v)?,
            "digits" => {
                digits = v
                    .parse::<u32>()
                    .map_err(|_| "无效的 digits 参数".to_string())?;
                if !(6..=8).contains(&digits) {
                    return Err("验证码位数仅支持 6 到 8 位".into());
                }
            }
            "period" => {
                period = v
                    .parse::<u64>()
                    .map_err(|_| "无效的 period 参数".to_string())?;
                if period < 5 {
                    return Err("刷新周期不能小于 5 秒".into());
                }
            }
            _ => {}
        }
    }

    let normalized_secret = normalize_base32(&secret)?;
    let issuer = if !query_issuer.is_empty() {
        query_issuer
    } else {
        path_issuer
    };

    Ok(ParsedAccountInput {
        issuer,
        label: path_label,
        secret: normalized_secret,
        algorithm,
        digits,
        period,
    })
}

pub fn build_otpauth_uri(account: &Account) -> String {
    let label_raw = if account.issuer.is_empty() {
        account.label.clone()
    } else if account.label.is_empty() {
        account.issuer.clone()
    } else {
        format!("{}:{}", account.issuer, account.label)
    };
    let encoded_label = percent_encode_path(&label_raw);

    let mut serializer = form_urlencoded::Serializer::new(String::new());
    serializer.append_pair("secret", &account.secret);
    if !account.issuer.is_empty() {
        serializer.append_pair("issuer", &account.issuer);
    }
    if account.algorithm != Algorithm::Sha1 {
        serializer.append_pair("algorithm", account.algorithm.as_str());
    }
    if account.digits != 6 {
        serializer.append_pair("digits", &account.digits.to_string());
    }
    if account.period != 30 {
        serializer.append_pair("period", &account.period.to_string());
    }

    format!("otpauth://totp/{}?{}", encoded_label, serializer.finish())
}

fn percent_decode(input: &str) -> String {
    let mut bytes = Vec::with_capacity(input.len());
    let raw = input.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' && i + 2 < raw.len() {
            if let Ok(hex_str) = std::str::from_utf8(&raw[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    bytes.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        bytes.push(raw[i]);
        i += 1;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn percent_encode_path(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'@' | b':');
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // Official RFC 6238 test vectors (Appendix B)
    // SHA1 seed = "12345678901234567890" -> Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    #[test]
    fn rfc6238_sha1_vectors() {
        let secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        let cases = [
            (59u64, "94287082"),
            (1111111109u64, "07081804"),
            (1111111111u64, "14050471"),
            (1234567890u64, "89005924"),
            (2000000000u64, "69279037"),
        ];
        for (ts, expected) in cases {
            let (code, _) = generate_totp_at(secret, ts, 30, 8, Algorithm::Sha1).unwrap();
            assert_eq!(code, expected, "failed at timestamp {ts}");
        }
    }

    #[test]
    fn parse_github_uri_and_roundtrip() {
        let uri = "otpauth://totp/GitHub:octocat?secret=jbsw%20y3dp%20ehpk%203pxp&issuer=GitHub";
        // Test standard URI without spaces in secret
        let std_uri = "otpauth://totp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP&issuer=GitHub";
        let parsed = parse_otpauth_uri(std_uri).unwrap();
        assert_eq!(parsed.issuer, "GitHub");
        assert_eq!(parsed.label, "octocat");
        assert_eq!(parsed.secret, "JBSWY3DPEHPK3PXP");
        assert_eq!(parsed.digits, 6);
        assert_eq!(parsed.period, 30);

        // Spaces inside secret query param should also be cleaned
        let parsed2 = parse_otpauth_uri(uri).unwrap();
        assert_eq!(parsed2.secret, "JBSWY3DPEHPK3PXP");

        let acc = Account {
            id: "1".into(),
            issuer: parsed.issuer,
            label: parsed.label,
            secret: parsed.secret,
            algorithm: parsed.algorithm,
            digits: parsed.digits,
            period: parsed.period,
            created_at: 0,
        };
        let rebuilt = build_otpauth_uri(&acc);
        let reparsed = parse_otpauth_uri(&rebuilt).unwrap();
        assert_eq!(reparsed.issuer, "GitHub");
        assert_eq!(reparsed.label, "octocat");
        assert_eq!(reparsed.secret, "JBSWY3DPEHPK3PXP");
    }
}
