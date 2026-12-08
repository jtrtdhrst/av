<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/vendor/autoload.php';

use AlphaVault\Integrations\BingXProvider;
use AlphaVault\Integrations\HttpClient;
use AlphaVault\Integrations\IntegrationException;

$port = filter_var($argv[1] ?? '4191', FILTER_VALIDATE_INT);
if ($port === false || $port < 1 || $port > 65535) {
    throw new RuntimeException('Invalid mock port.');
}
$provider = new BingXProvider(new HttpClient(), [
    'bingx' => 'http://127.0.0.1:' . $port . '/bingx',
]);
$end = (int) round(microtime(true) * 1000);
$start = $end - 86_400_000;

function fetchCase(BingXProvider $provider, string $key, int $start, int $end): array
{
    return $provider->fetchTrades(['apiKey' => $key, 'secretKey' => 'bingx-secret'], $start, $end);
}

function expectHistoryLimit(BingXProvider $provider, string $key, int $start, int $end): void
{
    try {
        fetchCase($provider, $key, $start, $end);
    } catch (IntegrationException $error) {
        if ($error->errorCode !== 'history_page_limit' || $error->httpStatus !== 502) {
            throw new RuntimeException('Wrong error for ' . $key . ': ' . $error->errorCode, 0, $error);
        }
        echo 'PASS ' . $key . ' refuses incomplete history' . PHP_EOL;
        return;
    }
    throw new RuntimeException('Incomplete BingX history was silently accepted: ' . $key);
}

expectHistoryLimit($provider, 'bingx-income-1000', $start, $end);
expectHistoryLimit($provider, 'bingx-symbols-26', $start, $end);
expectHistoryLimit($provider, 'bingx-page-overflow', $start, $end);

foreach (['bingx-income-null', 'bingx-page-missing'] as $fixture) {
    try {
        fetchCase($provider, $fixture, $start, $end);
    } catch (IntegrationException $error) {
        if ($error->errorCode !== 'invalid_response' || $error->httpStatus !== 502) {
            throw new RuntimeException('Unexpected invalid-page status: ' . $fixture . ' ' . $error->errorCode, 0, $error);
        }
        echo 'PASS ' . $fixture . ' refuses malformed API data' . PHP_EOL;
        continue;
    }
    throw new RuntimeException('BingX accepted missing history data: ' . $fixture);
}

$trades = fetchCase($provider, 'bingx-page-101', $start, $end);
if (count($trades) !== 101
    || ($trades[0]['extId'] ?? null) !== 'bingx:pos:4000'
    || ($trades[100]['extId'] ?? null) !== 'bingx:pos:4100'
    || ($trades[100]['result'] ?? null) !== 1.25) {
    throw new RuntimeException('PositionHistory 0-based pagination lost or corrupted trades.');
}
echo 'PASS BingX retrieves all 101 records across 0-based pages' . PHP_EOL;

$ordinary = fetchCase($provider, 'bingx-read', $start, $end);
if (count($ordinary) !== 3 || ($ordinary[0]['extId'] ?? null) !== 'bingx:pos:333') {
    throw new RuntimeException('Ordinary BingX history regression.');
}
echo 'PASS ordinary single-page BingX history remains unchanged' . PHP_EOL;
