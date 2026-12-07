<?php
declare(strict_types=1);

/**
 * Testy decyzji dostępu i interpretacji odpowiedzi Discord.
 * Uruchom: php tests/role-guard.test.php
 */

$root = dirname(__DIR__);
if (getenv('ALPHA_VAULT_CONFIG') === false && is_file($root . '/tests/config.test.json')) {
    putenv('ALPHA_VAULT_CONFIG=' . $root . '/tests/config.test.json');
}

[$config, $db, $auth, $discord] = require $root . '/app/bootstrap.php';

use AlphaVault\RoleGuard;

function check(bool $condition, string $label): void
{
    echo ($condition ? 'PASS' : 'FAIL') . '  ' . $label . "\n";
    if (!$condition) {
        $GLOBALS['failed'] = true;
    }
}

function isolatedRoleConfig(string $root, ?string $vaultRoleId = null): ?array
{
    $script = 'require ' . var_export($root . '/app/Config.php', true) . ';'
        . '$config = \\AlphaVault\\Config::load(' . var_export($root, true) . ');'
        . 'echo json_encode(['
        . '\'requiredRoleId\' => $config->discord[\'requiredRoleId\'],'
        . '\'vaultAccessRoleId\' => $config->discord[\'vaultAccessRoleId\'],'
        . '\'roleCheckConfigured\' => $config->roleCheckConfigured'
        . '], JSON_THROW_ON_ERROR);';
    $environment = getenv();
    $environment = is_array($environment) ? $environment : [];
    $environment['ALPHA_VAULT_CONFIG'] = $root . '/tests/config.test.example.json';
    $environment['DISCORD_GUILD_ID'] = 'guild-config-fixture';
    $environment['DISCORD_REQUIRED_ROLE_ID'] = 'community-role-fixture';
    if ($vaultRoleId === null) {
        unset($environment['DISCORD_VAULT_ACCESS_ROLE_ID']);
    } else {
        $environment['DISCORD_VAULT_ACCESS_ROLE_ID'] = $vaultRoleId;
    }

    $pipes = [];
    $process = proc_open(
        [PHP_BINARY, '-r', $script],
        [['pipe', 'r'], ['pipe', 'w'], ['pipe', 'w']],
        $pipes,
        $root,
        $environment,
        ['bypass_shell' => true]
    );
    if (!is_resource($process)) {
        return null;
    }
    fclose($pipes[0]);
    $stdout = stream_get_contents($pipes[1]);
    $stderr = stream_get_contents($pipes[2]);
    fclose($pipes[1]);
    fclose($pipes[2]);
    $exitCode = proc_close($process);
    if ($exitCode !== 0 || !is_string($stdout)) {
        throw new RuntimeException('config_probe_failed: ' . trim((string) $stderr));
    }
    $decoded = json_decode($stdout, true);
    return is_array($decoded) ? $decoded : null;
}

$GLOBALS['failed'] = false;
$guard = new RoleGuard($config, $db, $discord);

$defaultRoleConfig = isolatedRoleConfig($root);
$overriddenRoleConfig = isolatedRoleConfig($root, 'vault-role-fixture');
check(
    is_array($defaultRoleConfig)
        && $defaultRoleConfig['requiredRoleId'] === 'community-role-fixture'
        && $defaultRoleConfig['vaultAccessRoleId'] === '1579120001934172300'
        && $defaultRoleConfig['roleCheckConfigured'] === true,
    'konfiguracja roli community i domyślnej roli Vault działa w izolowanym procesie'
);
check(
    is_array($overriddenRoleConfig)
        && $overriddenRoleConfig['requiredRoleId'] === 'community-role-fixture'
        && $overriddenRoleConfig['vaultAccessRoleId'] === 'vault-role-fixture'
        && $overriddenRoleConfig['roleCheckConfigured'] === true,
    'DISCORD_VAULT_ACCESS_ROLE_ID nadpisuje domyślne ID bez zmiany środowiska procesu testowego'
);

$roleOk = $discord->interpretMember(['status' => 200, 'body' => ['roles' => ['test-role']]]);
check($roleOk['ok'] === true && $roleOk['status'] === 'ok', 'rola obecna = ok');

$vaultOnly = $discord->interpretMember(['status' => 200, 'body' => ['roles' => ['1579120001934172300']]]);
check($vaultOnly['ok'] === true, 'paid Alpha Vault role grants access without legacy community role');

$roleMissing = $discord->interpretMember(['status' => 200, 'body' => ['roles' => []]]);
check($roleMissing['ok'] === false && $roleMissing['status'] === 'missing', 'brak roli = missing');

$roleNoMember = $discord->interpretMember(['status' => 404, 'body' => ['message' => 'Unknown Member']]);
check($roleNoMember['status'] === 'not_member', '404 = not_member');

$roleRateLimit = $discord->interpretMember(['status' => 429, 'body' => ['message' => 'rate limited']]);
check($roleRateLimit['status'] === 'unavailable', '429 = unavailable');

$roleServerError = $discord->interpretMember(['status' => 500, 'body' => ['message' => 'boom']]);
check($roleServerError['status'] === 'unavailable', '500 = unavailable');

$roleForbidden = $discord->interpretMember(['status' => 403, 'body' => ['message' => 'Missing Access']]);
check($roleForbidden['status'] === 'unavailable', '403 bota = unavailable (nie odbiera dostępu)');

$verifiedUser = ['role_verified' => 1];
$unverifiedUser = ['role_verified' => 0];
$academyUser = [
    'is_demo' => 0,
    'plan' => 'full',
    'access_until' => null,
    'role_verified' => 0,
];

$d1 = $guard->loginDecision(null, $roleOk);
check($d1['allow'] === true && $d1['grace'] === false, 'login: rola ok');

$d2 = $guard->loginDecision(null, $roleMissing);
check($d2['allow'] === false && $d2['http'] === 403, 'login: brak roli = 403');

$d3 = $guard->loginDecision($verifiedUser, $roleRateLimit);
check($d3['allow'] === true && $d3['grace'] === true, 'login: 429 + wcześniej zweryfikowany = dostęp z grace');

$d4 = $guard->loginDecision($unverifiedUser, $roleRateLimit);
check($d4['allow'] === false && $d4['http'] === 503, 'login: 429 + nigdy niezweryfikowany = 503');

$d5 = $guard->loginDecision(null, $roleServerError);
check($d5['allow'] === false && $d5['http'] === 503, 'login: 500 bez konta = 503');

$notConfigured = ['status' => 'not_configured', 'ok' => false];
$d6 = $guard->loginDecision($verifiedUser, $notConfigured);
check($d6['allow'] === false && $d6['http'] === 503, 'login: brak konfiguracji = fail closed');

$d7 = $guard->loginDecision($academyUser, $roleMissing);
check($d7['allow'] === true && $d7['http'] === 200, 'login: aktywny plan full pozwala bez roli Alpha');

$expiredAcademyUser = [...$academyUser, 'access_until' => '2000-01-01'];
$d8 = $guard->loginDecision($expiredAcademyUser, $roleMissing);
check($d8['allow'] === false && $d8['http'] === 403, 'login: wygasły plan full bez roli = 403');

$soloUser = [...$academyUser, 'plan' => 'solo'];
$d9 = $guard->loginDecision($soloUser, $roleMissing);
check($d9['allow'] === false && $d9['http'] === 403, 'login: plan solo bez roli = 403');

$d10 = $guard->loginDecision($academyUser, $roleRateLimit);
check($d10['allow'] === true && $d10['http'] === 200, 'login: aktywna Akademia zachowuje dostęp przy chwilowym błędzie Discorda');

$demoUser = [
    'isDemo' => true,
    'roleVerified' => false,
    'plan' => 'full',
    'accessUntil' => null,
];
$demoEnabledConfig = new \AlphaVault\Config(...array_merge(
    get_object_vars($config),
    ['allowDemoLogin' => true]
));
$demoDisabledConfig = new \AlphaVault\Config(...array_merge(
    get_object_vars($config),
    ['allowDemoLogin' => false]
));
$demoEnabledAuth = new \AlphaVault\Auth($demoEnabledConfig, $db);
$demoDisabledAuth = new \AlphaVault\Auth($demoDisabledConfig, $db);
check(
    $demoEnabledAuth->hasPanelAccess($demoUser)
        && !$demoDisabledAuth->hasPanelAccess($demoUser),
    'konto demo omija bramkę wyłącznie przy allowDemoLogin=true'
);

echo "\n" . ($GLOBALS['failed'] ? 'FAIL' : 'PASS') . "\n";
exit($GLOBALS['failed'] ? 1 : 0);
