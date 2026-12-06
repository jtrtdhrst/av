
-- OAuth2 identity proof for subscription checkout activation. Never a role grant.
CREATE TABLE IF NOT EXISTS vault_oauth_claims (
  token_hash CHAR(64) NOT NULL,
  checkout_session_id VARCHAR(255) NOT NULL,
  discord_user_id VARCHAR(24) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (token_hash),
  KEY idx_vault_claim_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

