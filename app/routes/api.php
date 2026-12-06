<?php
declare(strict_types=1);

namespace AlphaVault;

use AlphaVault\Integrations\IntegrationException;
use AlphaVault\Integrations\Integrations;

function av_integration_sync_state(Config $config, Db $db): ?array
{
    if (!$config->integrationsConfigured) {
        return null;
    }
    try {
        $row = $db->queryOne('SELECT last_attempt_at, last_success_at, last_status, last_error, connections_count, imported_count FROM exchange_sync_state WHERE id = 1');
        if ($row === null) {
            return null;
        }
        return [
            'status' => (string) ($row['last_status'] ?? 'never'),
            'lastAttemptAt' => $row['last_attempt_at'] ?? null,
            'lastSuccessAt' => $row['last_success_at'] ?? null,
            'connections' => (int) ($row['connections_count'] ?? 0),
            'imported' => (int) ($row['imported_count'] ?? 0),
            'lastError' => $row['last_error'] ?? null,
        ];
    } catch (\Throwable) {
        return null;
    }
}

function av_state_updated_at(mixed $value): ?string
{
    if (!is_string($value) || trim($value) === '') {
        return null;
    }
    try {
        return (new \DateTimeImmutable($value, new \DateTimeZone('UTC')))
            ->setTimezone(new \DateTimeZone('UTC'))
            ->format('Y-m-d\TH:i:s\Z');
    } catch (\Throwable) {
        return null;
    }
}

function av_handle_api(Config $config, Db $db, Auth $auth, ?array $user, string $method, string $path): void
{
    if (str_starts_with($path, '/api/mcp')) {
        require_once __DIR__ . '/mcp.php';
        av_handle_mcp_api($config, $db, $auth, $user, $method, $path);
        return;
    }

    try {
        // A fixed-role command endpoint: signed, short-lived JWT from n8n,
        // never the Discord bot token. Action/user are part of the signature.
        if ($path === '/api/vault/role/execute' && $method === 'POST') {
            $auth->rateLimit('vault-role-command', 60, 60000);
            try {
                $claims = VaultRoleJwt::verifyBearer((string) ($_SERVER['HTTP_AUTHORIZATION'] ?? ''));
            } catch (\InvalidArgumentException) {
                Http::json(['error' => 'invalid_role_authorization'], 403);
            }
            $id = (string) $claims['discord_id'];
            $action = (string) $claims['action'];
            $jtiHash = hash('sha256', (string) $claims['jti']);
            try {
                $db->execute('DELETE FROM vault_role_commands WHERE expires_at < UTC_TIMESTAMP()');
                $db->execute(
                    'INSERT INTO vault_role_commands (token_id_sha256, discord_user_id, action, expires_at) VALUES (?, ?, ?, ?)',
                    [$jtiHash, $id, $action, gmdate('Y-m-d H:i:s', (int) $claims['exp'])]
                );
            } catch (\PDOException $error) {
                if ((string) $error->getCode() === '23000') {
                    Http::json(['error' => 'role_command_replay'], 409);
                }
                throw $error;
            }
            $nativeDiscord = new Discord($config);
            $mutated = $nativeDiscord->mutatePaidVaultRoleByBot($id, $action === 'PUT');
            $status = (int) ($mutated['status'] ?? 0);
            if ($status === 404) {
                Http::json(['error' => 'member_not_joined', 'pendingJoin' => true], 409);
            }
            if ($status !== 204) {
                Http::json(['error' => 'native_role_write_failed', 'discordStatus' => $status], 502);
            }
            $check = $nativeDiscord->fetchMemberByBot($id);
            $roles = $check['body']['roles'] ?? null;
            if ((int) ($check['status'] ?? 0) !== 200 || !is_array($roles)) {
                Http::json(['error' => 'native_role_readback_failed'], 502);
            }
            $present = in_array('1579120001934172300', $roles, true);
            if ($present !== ($action === 'PUT')) {
                Http::json(['error' => 'native_role_readback_mismatch'], 502);
            }
            Http::json(['ok' => true, 'verified' => true, 'action' => $action, 'discordId' => $id,
                'rolePresent' => $present]);
        }
        // One-use bearer proof of an OAuth2-verified Discord identity.
        // Consumers must independently verify a paid Stripe subscription.
        if ($path === '/api/vault/claim/consume' && $method === 'POST') {
            $auth->rateLimit('vault-claim-consume', 100, 60000);
            $payload = Http::readJsonBody(1024);
            $claim = (string) ($payload['claim'] ?? '');
            if (!preg_match('/^[A-Za-z0-9_-]{40,90}$/D', $claim)) {
                Http::json(['error' => 'invalid_claim'], 403);
            }
            $hash = $auth->hashToken($claim);
            $proof = $db->withTransaction(static function (Db $tx) use ($hash): ?array {
                $row = $tx->queryOne(
                    'SELECT checkout_session_id, discord_user_id FROM vault_oauth_claims WHERE token_hash = ? AND expires_at > UTC_TIMESTAMP() LIMIT 1 FOR UPDATE',
                    [$hash]
                );
                if ($row === null) {
                    return null;
                }
                return $tx->execute('DELETE FROM vault_oauth_claims WHERE token_hash = ?', [$hash]) === 1 ? $row : null;
            });
            if ($proof === null) {
                Http::json(['error' => 'invalid_claim'], 403);
            }
            Http::json([
                'checkoutSessionId' => (string) $proof['checkout_session_id'],
                'discordUserId' => (string) $proof['discord_user_id'],
            ]);
        }
        if ($path === '/api/health' && $method === 'GET') {
            try {
                $health = $db->health();
            } catch (\Throwable $err) {
                Http::json([
                    'ok' => false,
                    'service' => 'alpha-vault',
                    'error' => 'db_unavailable',
                    'message' => $config->isProd ? 'Baza danych jest niedostępna.' : $err->getMessage(),
                ], 503);
            }
            $sync = null;
            try {
                $events = new DiscordEvents($config, $db);
                $syncState = $events->syncState();
                $sync = [
                    'status' => $syncState['status'],
                    'lastSuccessAt' => $syncState['lastSuccessAt'],
                    'eventsCount' => $syncState['eventsCount'],
                    'stale' => $syncState['stale'],
                ];
            } catch (\Throwable $err) {
                // Brak tabeli stanu nie może wywalić publicznego health checku.
                $sync = null;
            }
            $roleRecheck = null;
            try {
                $guard = new RoleGuard($config, $db, new Discord($config));
                $roleRecheck = $guard->state();
            } catch (\Throwable) {
                // Brak tabeli stanu nie może wywalić publicznego health checku.
                $roleRecheck = null;
            }
            $academyMaterials = null;
            try {
                $academyMaterials = (new AcademyMaterials($config, $db))->syncState();
            } catch (\Throwable) {
                // Brak migracji/stanu Akademii nie może wywrócić health checku.
                $academyMaterials = null;
            }
            Http::json([
                'ok' => $health['ok'],
                'service' => 'alpha-vault',
                'version' => $config->version,
                'db' => $health,
                'uptime' => (int) round(microtime(true) - AV_START),
                'now' => gmdate('Y-m-d\TH:i:s\Z'),
                'discordConfigured' => $config->discordConfigured,
                'roleCheckConfigured' => $config->roleCheckConfigured,
                'roleRecheckConfigured' => $config->roleRecheckConfigured,
                'roleRecheck' => $roleRecheck,
                'academyMaterials' => $academyMaterials,
                'eventsConfigured' => $config->eventsConfigured,
                'demoAllowed' => $config->allowDemoLogin,
                'sync' => $sync,
                'integrations' => [
                    'configured' => $config->integrationsConfigured,
                    'metaApiConfigured' => $config->metaApiToken !== '',
                    'sync' => av_integration_sync_state($config, $db),
                ],
            ]);
        }

        if ($path === '/api/me' && $method === 'GET') {
            $events = new DiscordEvents($config, $db);
            $base = [
                'authenticated' => $user !== null,
                'discordConfigured' => $config->discordConfigured,
                'roleCheckConfigured' => $config->roleCheckConfigured,
                'roleRecheckConfigured' => $config->roleRecheckConfigured,
                'roleRecheckSeconds' => (int) $config->discord['roleRecheckSeconds'],
                'eventsConfigured' => $config->eventsConfigured,
                'demoAllowed' => $config->allowDemoLogin,
                'isAdmin' => $events->isAdmin($user),
                'db' => $config->db['database'],
            ];
            if ($user === null) {
                Http::json($base);
            }
            Http::json([...$base, 'user' => $auth->publicUser($user)]);
        }

        if ($path === '/api/quotes' && $method === 'GET') {
            $requested = [];
            foreach (explode(',', (string) ($_GET['symbols'] ?? '')) as $label) {
                $label = trim($label);
                if ($label !== '') {
                    $requested[] = $label;
                }
            }
            $quotes = new Quotes($config->quotesCacheFile, $config->quotesBase, $config->quotesTtl);
            Http::json($quotes->get($requested));
        }

        if ($path === '/api/academy/materials') {
            if (!AcademyMaterials::supportsMethod($method)) {
                header('Allow: GET');
                Http::json(['error' => 'method_not_allowed', 'mes

... [26511 characters truncated]