use crate::totp::Account;
use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use argon2::Argon2;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

const VAULT_FILE_NAME: &str = "vault.json";
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const PORTABLE_DIR_NAME: &str = "lite2fa-data";

#[derive(Debug, Clone)]
pub struct StorageLocation {
    pub path: PathBuf,
    pub mode: String, // "portable" or "system"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum VaultFile {
    Plain {
        version: u32,
        accounts: Vec<Account>,
    },
    Encrypted {
        version: u32,
        kdf: String,
        salt: String,
        nonce: String,
        ciphertext: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupEnvelope {
    pub app: String,
    pub version: u32,
    pub kdf: String,
    pub salt: String,
    pub nonce: String,
    pub ciphertext: String,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn dir_is_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".lite2fa_write_probe");
    match fs::write(&probe, b"ok") {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn resolve_storage_location(app: &tauri::AppHandle) -> Result<StorageLocation, String> {
    // On Android/iOS always use app-private data directory.
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建应用数据目录: {e}"))?;
        return Ok(StorageLocation {
            path: dir.join(VAULT_FILE_NAME),
            mode: "system".to_string(),
        });
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        // Optional explicit portable override for power users or testing
        if let Ok(custom_dir) = std::env::var("LITE2FA_DATA_DIR") {
            let dir = PathBuf::from(custom_dir);
            if dir_is_writable(&dir) {
                return Ok(StorageLocation {
                    path: dir.join(VAULT_FILE_NAME),
                    mode: "portable".to_string(),
                });
            }
        }

        // Priority 1: Next to Linux AppImage file when running via AppImage
        let portable_base: Option<PathBuf> = if let Ok(appimage_path) = std::env::var("APPIMAGE") {
            Path::new(&appimage_path).parent().map(Path::to_path_buf)
        } else if !cfg!(debug_assertions) {
            // Priority 2: Next to Windows .exe / Linux release binary
            std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(Path::to_path_buf))
        } else {
            None
        };

        if let Some(base) = portable_base {
            let candidate = base.join(PORTABLE_DIR_NAME);
            if dir_is_writable(&candidate) {
                return Ok(StorageLocation {
                    path: candidate.join(VAULT_FILE_NAME),
                    mode: "portable".to_string(),
                });
            }
        }

        // Fallback: Standard OS user data directory
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("无法获取系统应用数据目录: {e}"))?;
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建数据目录: {e}"))?;
        Ok(StorageLocation {
            path: dir.join(VAULT_FILE_NAME),
            mode: "system".to_string(),
        })
    }
}

fn derive_key(password: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let mut key = [0u8; 32];
    Argon2::default()
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|e| format!("密钥派生失败: {e}"))?;
    Ok(key)
}

fn encrypt_payload(plaintext: &[u8], password: &str) -> Result<(String, String, String), String> {
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    let mut rng = rand::thread_rng();
    rng.fill_bytes(&mut salt);
    rng.fill_bytes(&mut nonce_bytes);

    let key = derive_key(password, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "加密器初始化失败".to_string())?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, plaintext)
        .map_err(|_| "数据加密失败".to_string())?;

    Ok((
        B64.encode(salt),
        B64.encode(nonce_bytes),
        B64.encode(ciphertext),
    ))
}

fn decrypt_payload(
    salt_b64: &str,
    nonce_b64: &str,
    ciphertext_b64: &str,
    password: &str,
) -> Result<Vec<u8>, String> {
    let salt = B64
        .decode(salt_b64)
        .map_err(|_| "加密数据损坏（salt 无效）".to_string())?;
    let nonce_bytes = B64
        .decode(nonce_b64)
        .map_err(|_| "加密数据损坏（nonce 无效）".to_string())?;
    let ciphertext = B64
        .decode(ciphertext_b64)
        .map_err(|_| "加密数据损坏（密文无效）".to_string())?;

    if nonce_bytes.len() != 12 {
        return Err("加密数据损坏（nonce 长度错误）".into());
    }

    let key = derive_key(password, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "解密器初始化失败".to_string())?;
    let nonce = Nonce::from_slice(&nonce_bytes);

    cipher
        .decrypt(nonce, ciphertext.as_ref())
        .map_err(|_| "密码错误或数据已损坏".to_string())
}

pub fn load_vault_file(path: &Path) -> Result<VaultFile, String> {
    if !path.exists() {
        return Ok(VaultFile::Plain {
            version: 1,
            accounts: Vec::new(),
        });
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("读取密钥库失败: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("密钥库 JSON 格式异常: {e}"))
}

pub fn save_vault_file(path: &Path, vault: &VaultFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败: {e}"))?;
    }
    let serialized =
        serde_json::to_string_pretty(vault).map_err(|e| format!("序列化密钥库失败: {e}"))?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, serialized).map_err(|e| format!("写入临时文件失败: {e}"))?;
    fs::rename(&tmp_path, path).map_err(|e| format!("保存密钥库失败: {e}"))?;
    Ok(())
}

pub fn encrypt_vault(accounts: &[Account], password: &str) -> Result<VaultFile, String> {
    if password.is_empty() {
        return Err("主密码不能为空".into());
    }
    let plaintext = serde_json::to_vec(accounts).map_err(|e| format!("序列化账号失败: {e}"))?;
    let (salt, nonce, ciphertext) = encrypt_payload(&plaintext, password)?;
    Ok(VaultFile::Encrypted {
        version: 1,
        kdf: "argon2id".into(),
        salt,
        nonce,
        ciphertext,
    })
}

pub fn decrypt_vault(vault: &VaultFile, password: &str) -> Result<Vec<Account>, String> {
    match vault {
        VaultFile::Plain { accounts, .. } => Ok(accounts.clone()),
        VaultFile::Encrypted {
            salt,
            nonce,
            ciphertext,
            ..
        } => {
            let plaintext = decrypt_payload(salt, nonce, ciphertext, password)?;
            serde_json::from_slice(&plaintext).map_err(|_| "解密成功但账号数据格式异常".into())
        }
    }
}

pub fn export_encrypted_backup(accounts: &[Account], passphrase: &str) -> Result<String, String> {
    if passphrase.len() < 4 {
        return Err("备份密码至少需要 4 位字符".into());
    }
    let plaintext = serde_json::to_vec(accounts).map_err(|e| format!("序列化备份失败: {e}"))?;
    let (salt, nonce, ciphertext) = encrypt_payload(&plaintext, passphrase)?;
    let envelope = BackupEnvelope {
        app: "Lite2FA".into(),
        version: 1,
        kdf: "argon2id".into(),
        salt,
        nonce,
        ciphertext,
    };
    serde_json::to_string_pretty(&envelope).map_err(|e| format!("生成备份 JSON 失败: {e}"))
}

pub fn import_encrypted_backup(content: &str, passphrase: &str) -> Result<Vec<Account>, String> {
    let envelope: BackupEnvelope =
        serde_json::from_str(content).map_err(|_| "不是有效的 Lite2FA 加密备份文件".to_string())?;
    if envelope.app != "Lite2FA" {
        return Err("备份文件标识不匹配".into());
    }
    let plaintext = decrypt_payload(
        &envelope.salt,
        &envelope.nonce,
        &envelope.ciphertext,
        passphrase,
    )?;
    serde_json::from_slice(&plaintext).map_err(|_| "备份内容解析失败".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::totp::Algorithm;

    fn sample_accounts() -> Vec<Account> {
        vec![Account {
            id: "acc-1".into(),
            issuer: "GitHub".into(),
            label: "octocat".into(),
            secret: "JBSWY3DPEHPK3PXP".into(),
            algorithm: Algorithm::Sha1,
            digits: 6,
            period: 30,
            created_at: 1700000000,
        }]
    }

    #[test]
    fn vault_encrypt_decrypt_roundtrip() {
        let accounts = sample_accounts();
        let encrypted = encrypt_vault(&accounts, "s3cr3t-pass").unwrap();
        let decrypted = decrypt_vault(&encrypted, "s3cr3t-pass").unwrap();
        assert_eq!(decrypted.len(), 1);
        assert_eq!(decrypted[0].secret, "JBSWY3DPEHPK3PXP");

        let wrong = decrypt_vault(&encrypted, "wrong-pass");
        assert!(wrong.is_err());
    }

    #[test]
    fn backup_export_import_roundtrip() {
        let accounts = sample_accounts();
        let exported = export_encrypted_backup(&accounts, "backup-2026").unwrap();
        let imported = import_encrypted_backup(&exported, "backup-2026").unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].issuer, "GitHub");
        assert!(import_encrypted_backup(&exported, "bad-pass").is_err());
    }
}
