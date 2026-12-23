export type Algorithm = "SHA1" | "SHA256" | "SHA512";

export interface VaultStatus {
  encrypted: boolean;
  locked: boolean;
  storageMode: "portable" | "system";
  storagePath: string;
  platform: "linux" | "windows" | "macos" | "android" | "ios";
  accountCount: number;
}

export interface TotpView {
  id: string;
  issuer: string;
  label: string;
  code: string;
  remaining: number;
  period: number;
  digits: number;
  algorithm: Algorithm;
}

export interface ParsedAccountInput {
  issuer: string;
  label: string;
  secret: string;
  algorithm: Algorithm;
  digits: number;
  period: number;
}

export interface AddAccountInput {
  issuer: string;
  label: string;
  secret: string;
  algorithm?: Algorithm;
  digits?: number;
  period?: number;
}

export interface ImportResult {
  added: number;
  skipped: number;
  total: number;
}
