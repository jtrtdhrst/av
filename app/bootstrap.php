<?php
declare(strict_types=1);

if (!defined('AV_START')) {
    define('AV_START', microtime(true));
}

$root = dirname(__DIR__);

// Production app intentionally ships without Composer vendor/. Use the same
// PSR-4 mapping as composer.json so each request loads only classes it needs.
// This leaves CLI, API and MCP method contracts unchanged.
$vendorAutoload = $root . '/vendor/autoload.php';
if (is_file($vendorAutoload)) {
    require_once $vendorAutoload;
}
spl_autoload_register(static function (string $class) use ($root): void {
    $prefix = 'AlphaVault\\';
    if (!str_starts_with($class, $prefix)) {
        return;
    }
    $relative = substr($class, strlen($prefix));
    if ($relative === '') {
        return;
    }
    $path = $root . '/app/' . str_replace('\\', '/', $relative) . '.php';
    if (is_file($path)) {
        require_once $path;
    }
}, true, true);

// The four small hot-path classes are needed by every authenticated request.
require_once $root . '/app/Config.php';
require_once $root . '/app/Db.php';
require_once $root . '/app/Auth.php';
require_once $root . '/app/Discord.php';

$config = \AlphaVault\Config::load($root);
$db = new \AlphaVault\Db($config->db);
$auth = new \AlphaVault\Auth($config, $db);
$discord = new \AlphaVault\Discord($config);

return [$config, $db, $auth, $discord];
