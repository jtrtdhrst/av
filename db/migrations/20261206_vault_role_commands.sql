
-- Scoped JWT replay ledger for native AlphaVault Discord access role writes.
CREATE TABLE IF NOT EXISTS vault_role_commands (
  token_id_sha256 CHAR(64) NOT NULL,
  discord_user_id VARCHAR(24) NOT NULL,
  action VARCHAR(6) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (token_id_sha256),
  KEY idx_vault_role_commands_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
