<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/vendor/autoload.php';

use AlphaVault\Integrations\HttpClient;
use AlphaVault\Integrations\IntegrationException;
use AlphaVault\Integrations\OKXProvider;

$port = filter_var($argv[1] ?? '4191', FILTER_VALIDATE_INT);
if ($port === false || $port < 1 || $port > 65535) {
    throw new RuntimeException('Invalid mock port.');
}
$host = 'http://127.0.0.1:' . $port;
$provider = new OKXProvider(new HttpClient(), [
    'okx' => $host . '/okx',
    'okx_eea' => $host . '/okx-eea',
    'okx_us' => $host . '/okx-us',
]);

foreach ([
    'okx-read' => 'global',
    'okx-regional-eea' => 'eea',
    'okx-regional-us' => 'us',
] as $key => $region) {
    $result = $provider->connect([
        'apiKey' => $key, 'secretKey' => 'okx-secret', 'passphrase' => 'p',
    ], 1);
    $credentials = $result['credentials'] ?? [];
    if (($credentials['region'] ?? null) !== $region || ($result['permissions'] ?? null) !== 'read-only') {
        throw new RuntimeException('Wrong OKX region or permission for ' . $key);
    }
    $now = (int) round(microtime(true) * 1000);
    $trades = $provider->fetchTrades($credentials, $now - 86_400_000, $now);
    if ($trades === []) {
        throw new RuntimeException('Regional OKX history was not fetched: ' . $region);
    }
    echo 'PASS OKX region ' . $region . ' validates and reads history' . PHP_EOL;
}

foreach ([
    'okx-regional-missing' => ['okx_region_not_found', 422],
    'okx-key-incompatible' => ['okx_key_type_incompatible', 422],
] as $key => [$expectedCode, $expectedStatus]) {
    try {
        $provider->connect(['apiKey' => $key, 'secretKey' => 'okx-secret', 'passphrase' => 'p'], 1);
    } catch (IntegrationException $error) {
        if ($error->errorCode !== $expectedCode || $error->httpStatus !== $expectedStatus) {
            throw new RuntimeException('Unexpected OKX error for ' . $key, 0, $error);
        }
        if (str_contains($error->getMessage(), 'okx-secret')) {
            throw new RuntimeException('OKX error leaked secret');
        }
        if ($expectedCode === 'okx_key_type_incompatible'
            && (!str_contains($error->getMessage(), 'IP') || !str_contains($error->getMessage(), 'Odczyt'))) {
            throw new RuntimeException('OKX 50110 must explain IP allowlist and preserve read-only guidance');
        }
        echo 'PASS OKX typed safe error ' . $expectedCode . PHP_EOL;
        continue;
    }
    throw new RuntimeException('OKX unexpectedly accepted ' . $key);
}
