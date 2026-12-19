-- UU远程风格 9 位本机设备码 + 哈希动态访问密码目录（绝不存储明文密码）
CREATE TABLE IF NOT EXISTS device_access_codes (
  device_code TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  route_hints_json TEXT NOT NULL DEFAULT '[]',
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_device_access_codes_account_device
  ON device_access_codes (account_id, device_id);
