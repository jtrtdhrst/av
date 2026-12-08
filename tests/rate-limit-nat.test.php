<?php
declare(strict_types=1);
/**
 * Authenticated save quotas: per-user 180/min + shared-IP overload breaker.
 * Only run against ephemeral CI database with isolated fixture credentials.
 */
$root = dirname(__DIR__);
require_once $root . '/app/Config.php';
require_once $root . '/app/Db.php';
require_once $root . '/app/Auth.php';
require_once $root . '/app/Http.php';

$config = \AlphaVault\Config::load($root);
if ($config->isProd || ($config->db['host'] ?? '') !== '127.0.0.1') {
    throw new RuntimeException('Refuse limiter test outside disposable local MySQL');
}
$db = new \AlphaVault\Db($config->db);
$_SERVER['REMOTE_ADDR'] = '192.0.2.77'; // TEST-NET-1
unset($_SERVER['HTTP_X_FORWARDED_FOR']);
$auth = new \AlphaVault\Auth($config, $db);
$ip = $auth->clientIp();
$runId = 970000000; // no real database user rows created
$minute = 60;
// The 200-write assertion tests one fixed minute, not a split across :00.
// Start the disposable CI fixture in a fresh window when near the boundary.
$secondsIntoMinute = time() % $minute;
if ($secondsIntoMinute >= 55) {
    sleep($minute - $secondsIntoMinute);
}
$window = time() - (time() % $minute);
$scope = 'u:';
$mode = $argv[1] ?? '';
if ($mode === 'overflow-user') {
    $auth->rateLimit('state-save', 180, 60000, $runId);
    echo 'not_limited';
    exit(0);
}
if ($mode === 'overflow-ip') {
    $auth->rateLimit('state-save', 180, 60000, $runId + 201);
    echo 'not_limited';
    exit(0);
}
if ($mode === 'overflow-login') {
    $auth->rateLimit('discord-start', 30, 60000);
    echo 'not_limited';
    exit(0);
}
if ($mode !== '') throw new RuntimeException('Unknown test mode');
$check = static function (bool $valid, string $message): void {
    if (!$valid) throw new RuntimeException($message);
};
$child = static function (string $which): string {
    $lines = [];
    $exitCode = 0;
    exec(escapeshellarg(PHP_BINARY) . ' ' . escapeshellarg(__FILE__) . ' '
        . escapeshellarg($which) . ' 2>&1', $lines, $exitCode);
    if ($exitCode !== 0) throw new RuntimeException("Child $which failed: $exitCode");
    return implode("\n", $lines);
};
try {
    for ($i = 0; $i < 200; $i++) {
        $auth->rateLimit('state-save', 180, 60000, $runId + $i);
    }
    $ipRow = $db->queryOne('SELECT count FROM rate_limits WHERE bucket=? AND ip=?',
        ['state-save-ip', $ip]);
    $first = $db->queryOne('SELECT count FROM rate_limits WHERE bucket=? AND ip=?',
        ['state-save-user', 'u:' . $runId]);
    $last = $db->queryOne('SELECT count FROM rate_limits WHERE bucket=? AND ip=?',
        ['state-save-user', 'u:' . ($runId + 199)]);
    $check((int) ($ipRow['count'] ?? 0) === 200, 'Shared NAT must count 200 writes');
    $check((int) ($first['count'] ?? 0) === 1 && (int) ($last['count'] ?? 0) === 1,
        'Distinct authenticated identities must each have separate quota');
    $db->execute('UPDATE rate_limits SET count=180, window_start=? WHERE bucket=? AND ip=?',
        [$window, 'state-save-user', 'u:' . $runId]);
    $check(str_contains($child('overflow-user'), '"error":"rate_limited"'),
        'A single user must still get HTTP 429 after 180 writes/min');
    $db->execute('UPDATE rate_limits SET count=1200, window_start=? WHERE bucket=? AND ip=?',
        [$window, 'state-save-ip', $ip]);
    $check(str_contains($child('overflow-ip'), '"error":"rate_limited"'),
        'Aggregate IP circuit breaker must reject requests above 1200/min');
    $db->execute('INSERT INTO rate_limits (bucket, ip, window_start, count)
                  VALUES (?,?,?,30)
                  ON DUPLICATE KEY UPDATE window_start=VALUES(window_start), count=30',
        ['discord-start', $ip, $window]);
    $check(str_contains($child('overflow-login'), '"error":"rate_limited"'),
        'Existing login IP limit must not be changed');
    $db->execute('UPDATE rate_limits SET count=1200, window_start=? WHERE bucket=? AND ip=?',
        [$window - 60, 'state-save-ip', $ip]);
    $auth->rateLimit('state-save', 180, 60000, $runId + 250);
    $resets = $db->queryOne('SELECT count FROM rate_limits WHERE bucket=? AND ip=?',
        ['state-save-ip', $ip]);
    $check((int) ($resets['count'] ?? 0) === 1,
        'New time window must reset global-IP quota');
    echo "PASS: 200 users behind one NAT, per-user 180, IP 1200, login unchanged, window reset\n";
} finally {
    $db->execute("DELETE FROM rate_limits WHERE (bucket='state-save-ip' AND ip=?)
       OR (bucket='state-save-user' AND ip LIKE 'u:970000%')
       OR (bucket='discord-start' AND ip=?)", [$ip, $ip]);
}
