#!/usr/bin/env php
<?php
declare(strict_types=1);

/**
 * Seed disposable synthetic sessions for a GitHub Actions-only performance lab.
 * NEVER run on shared/production infrastructure or against customer records.
 */
$root = dirname(__DIR__);
$configFile = (string) (getenv('ALPHA_VAULT_CONFIG') ?: '');
if (getenv('AV_PERF_TESTS') !== '1'
    || !str_ends_with($configFile, '/tests/config.perf.json')
    || getenv('APP_ENV') === 'production') {
    fwrite(STDERR, "REFUSED: disposable performance-test config and AV_PERF_TESTS=1 required\n");
    exit(2);
}
require_once $root . '/app/Config.php';
require_once $root . '/app/Db.php';
require_once $root . '/app/Auth.php';
$config = \AlphaVault\Config::load($root);
if ($config->isProd || $config->db['host'] !== '127.0.0.1') {
    fwrite(STDERR, "REFUSED: performance seed may target localhost MySQL only\n");
    exit(2);
}
$db = new \AlphaVault\Db($config->db);
$auth = new \AlphaVault\Auth($config, $db);
$count = min(200, max(10, (int) ($argv[1] ?? 200)));
$users = [];
$run = bin2hex(random_bytes(5));
// Make state reads representative of a moderately populated local profile.
// The synthetic content is not submitted to any real customer account.
$state = json_encode([
    'version' => 2,
    'user' => ['name' => 'Performance fixture'],
    'trades' => [],
    'checkins' => [],
    'meta' => [],
    'syntheticData' => str_repeat('x', 60 * 1024),
], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
if ($state === false) {
    throw new RuntimeException('JSON fixture failed');
}
for ($i = 0; $i < $count; $i++) {
    $discordId = 'perf-' . $run . '-' . $i;
    $db->execute(
        "INSERT INTO users (discord_id, username, is_demo, plan, role_verified, last_login_at)
         VALUES (?, ?, 0, 'full', 1, UTC_TIMESTAMP())",
        [$discordId, 'Perf ' . $i]
    );
    $id = $db->lastInsertId();
    $db->execute(
        'INSERT INTO user_states (user_id, state, revision, bytes) VALUES (?, ?, 1, ?)',
        [$id, $state, strlen($state)]
    );
    $session = $auth->createSession($id, true);
    $users[] = ['id' => $id, 'cookie' => $config->sessionCookie . '=' . $session['token']];
}
$filename = $root . '/tests/.perf-users.json';
$written = file_put_contents($filename, json_encode($users, JSON_THROW_ON_ERROR), LOCK_EX);
if ($written === false) {
    throw new RuntimeException('Unable to write ephemeral session fixture');
}
chmod($filename, 0600);
echo 'Seeded ' . count($users) . " synthetic users; credentials stored only in local ignored fixture\n";
