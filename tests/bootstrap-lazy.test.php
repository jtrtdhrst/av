<?php
declare(strict_types=1);

/** Standalone proof of PHP lazy initialization and complete PSR-4 autoload. */
$root = dirname(__DIR__);
[$config, $db, $auth, $discord] = require $root . '/app/bootstrap.php';
if (!$config instanceof \AlphaVault\Config
    || !$db instanceof \AlphaVault\Db
    || !$auth instanceof \AlphaVault\Auth
    || !$discord instanceof \AlphaVault\Discord) {
    throw new RuntimeException('Bootstrap return contract changed');
}
foreach ([
    \AlphaVault\TradeRules::class,
    \AlphaVault\Quotes::class,
    \AlphaVault\AcademyMaterials::class,
    \AlphaVault\MacroEvents::class,
    \AlphaVault\Wearables::class,
] as $class) {
    if (class_exists($class, false)) {
        throw new RuntimeException('Class eagerly loaded: ' . $class);
    }
}
$rootFiles = array_values(array_filter(get_included_files(), static fn ($path): bool =>
    str_starts_with($path, $root . '/app/')));
if (count($rootFiles) > 8) {
    throw new RuntimeException('Too many modules loaded on bootstrap: ' . count($rootFiles));
}
foreach ([
    \AlphaVault\Http::class,
    \AlphaVault\TradeRules::class,
    \AlphaVault\Quotes::class,
    \AlphaVault\AcademyMaterials::class,
    \AlphaVault\MacroEvents::class,
    \AlphaVault\Wearables::class,
    \AlphaVault\Integrations\BingXProvider::class,
    \AlphaVault\Mcp\Support\RecordDiff::class,
    \AlphaVault\Mcp\OAuth\TokenValidator::class,
] as $class) {
    if (!class_exists($class, true)) {
        throw new RuntimeException('PSR-4 class could not be loaded: ' . $class);
    }
}
if (\AlphaVault\Quotes::normalize('BTC · Bitcoin') !== 'BTC') {
    throw new RuntimeException('Quotes module behavior changed');
}
echo 'PASS lazy bootstrap + classes + interfaces; eagerly loaded app files=' . count($rootFiles) . "\n";
