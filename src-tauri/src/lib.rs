mod totp;
mod vault;

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{Manager, State};
use totp::{
    build_otpauth_uri, generate_view, normalize_base32, now_unix_secs, parse_otpauth_uri, Account,
    Algorithm, ParsedAccountInput, TotpView,
};
use uuid::Uuid;
use vault::{
    decrypt_vault, encrypt_vault, export_encrypted_backup, import_encrypted_backup,
    load_vault_file, resolve_storage_location, save_vault_file, VaultFile,
};

struct VaultState {
    storage_path: PathBuf,
    storage_mode: String,
    encrypted: bool,
    locked: bool,
    master_password: Option<String>,
    accounts: Vec<Account>,
}

impl VaultState {
    fn status(&self) -> VaultStatus {
        VaultStatus {
            encrypted: self.encrypted,
            locked: self.locked,
            storage_mode: self.storage_mode.clone(),
            storage_path: self.storage_path.to_string_lossy().into_owned(),
            platform: current_platform().to_string(),
            account_count: self.accounts.len(),
        }
    }

    fn persist(&self) -> Result<(), String> {
        if self.locked {
            return Err("密钥库已锁定，请先解锁".into());
        }
        let file = if self.encrypted {
            let pwd = self
                .master_password
                .as_deref()
                .ok_or_else(|| "主密码状态异常，请重新解锁".to_string())?;
            encrypt_vault(&self.accounts, pwd)?
        } else {
            VaultFile::Plain {
                version: 1,
                accounts: self.accounts.clone(),
            }
        };
        save_vault_file(&self.storage_path, &file)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultStatus {
    encrypted: bool,
    locked: bool,
    storage_mode: String,
    storage_path: String,
    platform: String,
    account_count: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddAccountInput {
    issuer: String,
    label: String,
    secret: String,
    #[serde(default)]
    algorithm: Option<Algorithm>,
    #[serde(default)]
    digits: Option<u32>,
    #[serde(default)]
    period: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportResult {
    added: usize,
    skipped: usize,
    total: usize,
}

fn current_platform() -> &'static str {
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(target_os = "ios")]
    {
        "ios"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "linux")]
    {
        "linux"
    }
}

#[tauri::command]
fn get_status(state: State<'_, Mutex<VaultState>>) -> Result<VaultStatus, String> {
    let guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    Ok(guard.status())
}

#[tauri::command]
fn unlock_vault(
    password: String,
    state: State<'_, Mutex<VaultState>>,
) -> Result<VaultStatus, String> {
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if !guard.encrypted {
        guard.locked = false;
        return Ok(guard.status());
    }
    let file = load_vault_file(&guard.storage_path)?;
    let accounts = decrypt_vault(&file, &password)?;
    guard.accounts = accounts;
    guard.master_password = Some(password);
    guard.locked = false;
    Ok(guard.status())
}

#[tauri::command]
fn lock_vault(state: State<'_, Mutex<VaultState>>) -> Result<VaultStatus, String> {
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if !guard.encrypted {
        return Err("尚未开启主密码保护".into());
    }
    guard.accounts.clear();
    guard.master_password = None;
    guard.locked = true;
    Ok(guard.status())
}

#[tauri::command]
fn enable_master_password(
    password: String,
    state: State<'_, Mutex<VaultState>>,
) -> Result<VaultStatus, String> {
    if password.len() < 4 {
        return Err("主密码至少需要 4 位字符".into());
    }
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if guard.locked {
        return Err("请先解锁密钥库".into());
    }
    if guard.encrypted {
        return Err("已开启主密码保护，请使用修改密码功能".into());
    }
    guard.encrypted = true;
    guard.master_password = Some(password);
    guard.persist()?;
    Ok(guard.status())
}

#[tauri::command]
fn change_master_password(
    current_password: String,
    new_password: String,
    state: State<'_, Mutex<VaultState>>,
) -> Result<VaultStatus, String> {
    if new_password.len() < 4 {
        return Err("新密码至少需要 4 位字符".into());
    }
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if !guard.encrypted || guard.locked {
        return Err("请先解锁已加密的密钥库".into());
    }
    if guard.master_password.as_deref() != Some(current_password.as_str()) {
        return Err("当前主密码不正确".into());
    }
    guard.master_password = Some(new_password);
    guard.persist()?;
    Ok(guard.status())
}

#[tauri::command]
fn disable_master_password(
    current_password: String,
    state: State<'_, Mutex<VaultState>>,
) -> Result<VaultStatus, String> {
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if !guard.encrypted || guard.locked {
        return Err("当前未处于已解锁的加密状态".into());
    }
    if guard.master_password.as_deref() != Some(current_password.as_str()) {
        return Err("当前主密码不正确".into());
    }
    guard.encrypted = false;
    guard.master_password = None;
    guard.persist()?;
    Ok(guard.status())
}

#[tauri::command]
fn list_codes(state: State<'_, Mutex<VaultState>>) -> Result<Vec<TotpView>, String> {
    let guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if guard.locked {
        return Err("密钥库已锁定".into());
    }
    let now = now_unix_secs();
    let mut views = Vec::with_capacity(guard.accounts.len());
    for acc in &guard.accounts {
        views.push(generate_view(acc, now)?);
    }
    Ok(views)
}

#[tauri::command]
fn parse_otpauth(uri: String) -> Result<ParsedAccountInput, String> {
    parse_otpauth_uri(&uri)
}

#[tauri::command]
fn add_account(
    input: AddAccountInput,
    state: State<'_, Mutex<VaultState>>,
) -> Result<TotpView, String> {
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if guard.locked {
        return Err("密钥库已锁定，请先解锁".into());
    }

    let trimmed_secret = input.secret.trim();
    let (issuer, label, secret, algorithm, digits, period) =
        if trimmed_secret.to_ascii_lowercase().starts_with("otpauth://") {
            let parsed = parse_otpauth_uri(trimmed_secret)?;
            (
                if input.issuer.trim().is_empty() {
                    parsed.issuer
                } else {
                    input.issuer.trim().to_string()
                },
                if input.label.trim().is_empty() {
                    parsed.label
                } else {
                    input.label.trim().to_string()
                },
                parsed.secret,
                input.algorithm.unwrap_or(parsed.algorithm),
                input.digits.unwrap_or(parsed.digits),
                input.period.unwrap_or(parsed.period),
            )
        } else {
            let secret = normalize_base32(trimmed_secret)?;
            (
                input.issuer.trim().to_string(),
                input.label.trim().to_string(),
                secret,
                input.algorithm.unwrap_or(Algorithm::Sha1),
                input.digits.unwrap_or(6),
                input.period.unwrap_or(30),
            )
        };

    let final_issuer = if issuer.is_empty() && label.is_empty() {
        "未命名服务".to_string()
    } else if issuer.is_empty() {
        label.clone()
    } else {
        issuer
    };

    let account = Account {
        id: Uuid::new_v4().to_string(),
        issuer: final_issuer,
        label,
        secret,
        algorithm,
        digits,
        period,
        created_at: now_unix_secs(),
    };

    // Validate TOTP generation before persisting
    let view = generate_view(&account, now_unix_secs())?;
    guard.accounts.push(account);
    guard.persist()?;
    Ok(view)
}

#[tauri::command]
fn update_account(
    id: String,
    issuer: String,
    label: String,
    state: State<'_, Mutex<VaultState>>,
) -> Result<(), String> {
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if guard.locked {
        return Err("密钥库已锁定".into());
    }
    let acc = guard
        .accounts
        .iter_mut()
        .find(|a| a.id == id)
        .ok_or_else(|| "未找到该账号".to_string())?;
    let trimmed_issuer = issuer.trim();
    let trimmed_label = label.trim();
    if trimmed_issuer.is_empty() && trimmed_label.is_empty() {
        return Err("服务名和账号名不能同时为空".into());
    }
    acc.issuer = if trimmed_issuer.is_empty() {
        trimmed_label.to_string()
    } else {
        trimmed_issuer.to_string()
    };
    acc.label = trimmed_label.to_string();
    guard.persist()?;
    Ok(())
}

#[tauri::command]
fn delete_account(id: String, state: State<'_, Mutex<VaultState>>) -> Result<(), String> {
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if guard.locked {
        return Err("密钥库已锁定".into());
    }
    let before = guard.accounts.len();
    guard.accounts.retain(|a| a.id != id);
    if guard.accounts.len() == before {
        return Err("未找到要删除的账号".into());
    }
    guard.persist()?;
    Ok(())
}

#[tauri::command]
fn get_account_uri(id: String, state: State<'_, Mutex<VaultState>>) -> Result<String, String> {
    let guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if guard.locked {
        return Err("密钥库已锁定".into());
    }
    let acc = guard
        .accounts
        .iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "未找到该账号".to_string())?;
    Ok(build_otpauth_uri(acc))
}

#[tauri::command]
fn export_backup(passphrase: String, state: State<'_, Mutex<VaultState>>) -> Result<String, String> {
    let guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if guard.locked {
        return Err("密钥库已锁定".into());
    }
    export_encrypted_backup(&guard.accounts, &passphrase)
}

#[tauri::command]
fn import_backup(
    content: String,
    passphrase: String,
    state: State<'_, Mutex<VaultState>>,
) -> Result<ImportResult, String> {
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_string())?;
    if guard.locked {
        return Err("密钥库已锁定，请先解锁".into());
    }
    let incoming = import_encrypted_backup(&content, &passphrase)?;
    let mut added = 0usize;
    let mut skipped = 0usize;

    for mut acc in incoming {
        let exists = guard.accounts.iter().any(|existing| {
            existing.secret == acc.secret
                && existing.issuer.eq_ignore_ascii_case(&acc.issuer)
                && existing.label.eq_ignore_ascii_case(&acc.label)
        });
        if exists {
            skipped += 1;
        } else {
            if acc.id.is_empty() || guard.accounts.iter().any(|e| e.id == acc.id) {
                acc.id = Uuid::new_v4().to_string();
            }
            guard.accounts.push(acc);
            added += 1;
        }
    }

    if added > 0 {
        guard.persist()?;
    }

    Ok(ImportResult {
        added,
        skipped,
        total: guard.accounts.len(),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init());

    #[cfg(mobile)]
    {
        builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    }

    builder
        .setup(|app| {
            let location = resolve_storage_location(app.handle())?;
            let vault_file = load_vault_file(&location.path)?;
            let state = match vault_file {
                VaultFile::Plain { accounts, .. } => VaultState {
                    storage_path: location.path,
                    storage_mode: location.mode,
                    encrypted: false,
                    locked: false,
                    master_password: None,
                    accounts,
                },
                VaultFile::Encrypted { .. } => VaultState {
                    storage_path: location.path,
                    storage_mode: location.mode,
                    encrypted: true,
                    locked: true,
                    master_password: None,
                    accounts: Vec::new(),
                },
            };
            app.manage(Mutex::new(state));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_status,
            unlock_vault,
            lock_vault,
            enable_master_password,
            change_master_password,
            disable_master_password,
            list_codes,
            parse_otpauth,
            add_account,
            update_account,
            delete_account,
            get_account_uri,
            export_backup,
            import_backup,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lite2FA");
}
