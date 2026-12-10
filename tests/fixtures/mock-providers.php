<?php
declare(strict_types=1);

/**
 * Mock dostawców dla testów E2E integracji.
 * Uruchom: php -S 127.0.0.1:4191 tests/fixtures/mock-providers.php
 *
 * Serwer weryfikuje podpisy HMAC, żeby test wykrywał błędy w kliencie,
 * a nie tylko szczęśliwe odpowiedzi.
 */

$uri = (string) ($_SERVER['REQUEST_URI'] ?? '/');
$path = parse_url($uri, PHP_URL_PATH) ?: '/';
$method = strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));
$now = (int) round(microtime(true) * 1000);

function out(mixed $data, int $status = 200): never
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function headerValue(string $name): string
{
    $key = 'HTTP_' . strtoupper(str_replace('-', '_', $name));
    return (string) ($_SERVER[$key] ?? '');
}

function okxSignValid(string $secret): bool
{
    $timestamp = headerValue('OK-ACCESS-TIMESTAMP');
    $sign = headerValue('OK-ACCESS-SIGN');
    if ($timestamp === '' || $sign === '') {
        return false;
    }
    $requestPath = (string) ($_SERVER['REQUEST_URI'] ?? '');
    $requestPath = preg_replace('#^/okx(?:-eea|-us)?#', '', $requestPath) ?? $requestPath;
    $prehash = $timestamp . 'GET' . $requestPath;
    return hash_equals(base64_encode(hash_hmac('sha256', $prehash, $secret, true)), $sign);
}

function weexSignValid(string $secret): bool
{
    $timestamp = headerValue('ACCESS-TIMESTAMP');
    $sign = headerValue('ACCESS-SIGN');
    if ($timestamp === '' || $sign === '') {
        return false;
    }
    $requestPath = (string) ($_SERVER['REQUEST_URI'] ?? '');
    $requestPath = preg_replace('#^/weex#', '', $requestPath) ?? $requestPath;
    $body = (string) file_get_contents('php://input');
    $prehash = $timestamp . strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET')) . $requestPath . $body;
    return hash_equals(base64_encode(hash_hmac('sha256', $prehash, $secret, true)), $sign);
}

function bingxSignValid(string $secret): bool
{
    $params = $_GET;
    $signature = (string) ($params['signature'] ?? '');
    unset($params['signature']);
    ksort($params);
    $query = http_build_query($params, '', '&', PHP_QUERY_RFC3986);
    return hash_equals(hash_hmac('sha256', $query, $secret), $signature);
}

// ---------- OKX ----------
if (preg_match('#^/okx(?:-eea|-us)?/#', $path)) {
    $okxRegion = str_starts_with($path, '/okx-eea/') ? 'eea'
        : (str_starts_with($path, '/okx-us/') ? 'us' : 'global');
    $path = preg_replace('#^/okx(?:-eea|-us)?/#', '/okx/', $path) ?? $path;
    if (!okxSignValid('okx-secret')) {
        out(['code' => '50113', 'msg' => 'Invalid Sign', 'data' => []], 401);
    }
    $apiKey = headerValue('OK-ACCESS-KEY');
    $requiredRegion = match ($apiKey) {
        'okx-regional-eea', 'okx-atomic-invalid' => 'eea',
        'okx-regional-us', 'okx-over-500' => 'us',
        'okx-regional-missing' => 'missing',
        default => $okxRegion,
    };
    if ($requiredRegion !== $okxRegion) {
        out(['code' => '50119', 'msg' => 'API key does not exist on this domain', 'data' => []], 401);
    }
    if ($apiKey === 'okx-key-incompatible') {
        out(['code' => '50110', 'msg' => 'API key type not supported', 'data' => []], 401);
    }
    if ($path === '/okx/api/v5/account/config') {
        $perm = match ($apiKey) {
            'okx-trade' => 'read_only,trade',
            'okx-withdraw' => 'read_only,withdraw',
            'okx-no-permission' => '',
            default => 'read_only',
        };
        out(['code' => '0', 'msg' => '', 'data' => [[
            'uid' => match ($apiKey) {
                'okx-regional-eea' => 'okx-uid-regional-eea',
                'okx-regional-us' => 'okx-uid-regional-us',
                'okx-atomic-invalid' => 'okx-uid-atomic',
                'okx-over-500' => 'okx-uid-over-500',
                'okx-over-page-limit' => 'okx-uid-over-page-limit',
                'okx-missing-position-cursor' => 'okx-uid-missing-position-cursor',
                'okx-missing-spot-cursor' => 'okx-uid-missing-spot-cursor',
                'okx-spot-base-fee' => 'okx-uid-spot-base-fee',
                'okx-spot-base-fee-sell' => 'okx-uid-spot-base-fee-sell',
                'okx-malformed-positions' => 'okx-uid-malformed-positions',
                'okx-malformed-spot' => 'okx-uid-malformed-spot',
                'okx-spot-third-fee' => 'okx-uid-spot-third-fee',
                'okx-spot-non-stable' => 'okx-uid-spot-non-stable',
                'okx-inverse' => 'okx-uid-inverse',
                'okx-spot-error' => 'okx-uid-spot-error',
                'okx-partial-final' => 'okx-uid-partial-final',
                'okx-rate-limited' => 'okx-uid-rate-limited',
                default => 'okx-uid-1',
            },
            'perm' => $perm, 'acctLv' => '2',
        ]]]);
    }
    if ($path === '/okx/api/v5/account/positions-history') {
        // Match the documented V5 contract: NO begin/end, and after is an
        // exclusive uTime (not a posId). The page is newest-first.
        if (isset($_GET['begin']) || isset($_GET['end'])) {
            out(['code' => '51000', 'msg' => 'positions-history does not accept begin/end', 'data' => []], 400);
        }
        $after = (string) ($_GET['after'] ?? '');
        if ($after === '' || !ctype_digit($after)) {
            out(['code' => '51000', 'msg' => 'after must be a uTime millisecond timestamp', 'data' => []], 400);
        }
        if ($apiKey === 'okx-rate-limited') {
            out(['code' => '50011', 'msg' => 'Rate limit reached', 'data' => []], 429);
        }
        if ($apiKey === 'okx-malformed-positions') {
            out(['code' => '0', 'msg' => '', 'data' => null]);
        }
        if (in_array($apiKey, ['okx-spot-base-fee', 'okx-spot-base-fee-sell', 'okx-spot-non-stable', 'okx-spot-third-fee', 'okx-missing-spot-cursor'], true)) {
            out(['code' => '0', 'msg' => '', 'data' => []]);
        }
        if ($apiKey === 'okx-partial-final') {
            $base = intdiv($now, 3600000) * 3600000;
            $rows = [
                ['posId' => 'okx-final', 'instId' => 'BTC-USDT-SWAP', 'instType' => 'SWAP', 'posSide' => 'net',
                    'direction' => 'short', 'type' => '2', 'openAvgPx' => '110', 'closeAvgPx' => '100',
                    'closeTotalPos' => '1', 'pnl' => '10', 'realizedPnl' => '9.7',
                    'fee' => '-0.3', 'fundingFee' => '0', 'liqPenalty' => '0',
                    'cTime' => (string) ($base - 9000000), 'uTime' => (string) ($base - 1800000)],
                ['posId' => 'okx-final', 'instId' => 'BTC-USDT-SWAP', 'instType' => 'SWAP', 'posSide' => 'net',
                    'direction' => 'short', 'type' => '1', 'openAvgPx' => '110', 'closeAvgPx' => '100',
                    'closeTotalPos' => '0.5', 'pnl' => '5', 'realizedPnl' => '4.9',
                    'fee' => '-0.1', 'fundingFee' => '0', 'liqPenalty' => '0',
                    'cTime' => (string) ($base - 9000000), 'uTime' => (string) ($base - 5400000)],
            ];
            out(['code' => '0', 'msg' => '', 'data' => array_values(array_filter($rows,
                static fn (array $row): bool => (int) $row['uTime'] < (int) $after))]);
        }
        if (in_array($apiKey, ['okx-over-500', 'okx-over-page-limit', 'okx-missing-position-cursor'], true)) {
            $total = $apiKey === 'okx-over-page-limit' ? 1001 : ($apiKey === 'okx-over-500' ? 501 : 100);
            $base = intdiv($now, 3600000) * 3600000;
            $prefix = $apiKey === 'okx-over-page-limit' ? 'overflow-' : ($apiKey === 'okx-over-500' ? 'bulk-' : 'position-page1-');
            $rows = [];
            for ($i = 0; $i < $total && count($rows) < 100; $i++) {
                $uTime = $base - 1800000 - $i * 1000;
                if ($uTime >= (int) $after) {
                    continue;
                }
                $row = [
                    'posId' => $prefix . sprintf('%04d', $i), 'instId' => 'SOL-USDT-SWAP',
                    'instType' => 'SWAP', 'posSide' => 'long', 'direction' => 'long', 'type' => '2',
                    'openAvgPx' => '100', 'closeAvgPx' => '101', 'closeTotalPos' => '1',
                    'realizedPnl' => '1', 'pnl' => '1', 'fee' => '0', 'fundingFee' => '0', 'liqPenalty' => '0',
                    'cTime' => (string) ($uTime - 3600000), 'uTime' => (string) $uTime,
                ];
                if ($apiKey === 'okx-missing-position-cursor' && $i === 99) {
                    unset($row['uTime']);
                }
                $rows[] = $row;
            }
            out(['code' => '0', 'msg' => '', 'data' => $rows]);
        }
        if ($apiKey === 'okx-inverse') {
            $base = intdiv($now, 3600000) * 3600000;
            out(['code' => '0', 'msg' => '', 'data' => [[
                'posId' => 'inverse-coin', 'instId' => 'BTC-USD-SWAP',
                'ccy' => 'BTC', 'posSide' => 'long', 'direction' => 'long', 'type' => '2',
                'openAvgPx' => '60000', 'closeAvgPx' => '61000', 'closeTotalPos' => '1',
                'realizedPnl' => '0.001', 'fee' => '-0.0001',
                'fundingFee' => '0', 'liqPenalty' => '0',
                'cTime' => (string) ($base - 7200000), 'uTime' => (string) ($base - 3600000),
            ]]]);
        }
        if ($apiKey === 'okx-spot-error') {
            $base = intdiv($now, 3600000) * 3600000;
            out(['code' => '0', 'msg' => '', 'data' => [[
                'posId' => 'spot-error-unique', 'instId' => 'BTC-USDT-SWAP',
                'instType' => 'SWAP', 'posSide' => 'long', 'direction' => 'long', 'type' => '2',
                'openAvgPx' => '100', 'closeAvgPx' => '110', 'closeTotalPos' => '1',
                'realizedPnl' => '9.9', 'fee' => '-0.1', 'fundingFee' => '0', 'liqPenalty' => '0',
                'cTime' => (string) ($base - 7200000), 'uTime' => (string) ($base - 3600000),
            ]]]);
        }
        if ($apiKey === 'okx-atomic-invalid') {
            $base = intdiv($now, 3600000) * 3600000;
            out(['code' => '0', 'msg' => '', 'data' => [
                ['posId' => 'atomic-good', 'instId' => 'SOL-USDT-SWAP', 'posSide' => 'long',
                    'direction' => 'long', 'type' => '2', 'openAvgPx' => '150', 'closeAvgPx' => '155',
                    'closeTotalPos' => '1', 'realizedPnl' => '4.9', 'fee' => '-0.1',
                    'fundingFee' => '0', 'liqPenalty' => '0',
                    'cTime' => (string) ($base - 7200000), 'uTime' => (string) ($base - 3600000)],
                ['posId' => 'atomic-bad', 'instId' => 'SOL-USDT-SWAP', 'posSide' => 'long',
                    'direction' => 'long', 'type' => '2', 'openAvgPx' => '0', 'closeAvgPx' => '155',
                    'closeTotalPos' => '1', 'realizedPnl' => '4.9', 'fee' => '-0.1',
                    'fundingFee' => '0', 'liqPenalty' => '0',
                    'cTime' => (string) ($base - 7200000), 'uTime' => (string) ($base - 3600000)],
            ]]);
        }
        $base = intdiv($now, 3600000) * 3600000;
        $rows = [
            [
                'posId' => '111', 'instId' => 'BTC-USDT-SWAP', 'instType' => 'SWAP',
                'posSide' => 'long', 'direction' => 'long', 'type' => '2',
                'openAvgPx' => '60000', 'closeAvgPx' => '61000', 'closeTotalPos' => '0.1',
                'pnl' => '100', 'realizedPnl' => '99.4', 'fee' => '-0.5',
                'fundingFee' => '-0.1', 'liqPenalty' => '0',
                'cTime' => (string) ($base - 7200000), 'uTime' => (string) ($base - 3600000),
            ],
            [
                'posId' => '222', 'instId' => 'ETH-USDT-SWAP', 'instType' => 'SWAP',
                'posSide' => 'short', 'direction' => 'short', 'type' => '2',
                'openAvgPx' => '3000', 'closeAvgPx' => '2950', 'closeTotalPos' => '1',
                'pnl' => '50', 'realizedPnl' => '49.8', 'fee' => '-0.2',
                'fundingFee' => '0', 'liqPenalty' => '0',
                'cTime' => (string) ($base - 10800000), 'uTime' => (string) ($base - 7200000),
            ],
            [
                'posId' => '333', 'instId' => 'SOL-USDT-SWAP', 'instType' => 'SWAP',
                'posSide' => 'long', 'direction' => 'long', 'type' => '2',
                'openAvgPx' => '100', 'closeAvgPx' => '101', 'closeTotalPos' => '1',
                'fee' => '0', 'fundingFee' => '0', 'liqPenalty' => '0',
                'cTime' => (string) ($base - 5400000), 'uTime' => (string) ($base - 3600000),
            ],
        ];
        out(['code' => '0', 'msg' => '', 'data' => array_values(array_filter($rows,
            static fn (array $row): bool => (int) $row['uTime'] < (int) $after))]);
    }
    if ($path === '/okx/api/v5/trade/fills-history') {
        if ($apiKey === 'okx-spot-error') {
            out(['code' => '50001', 'msg' => 'Spot history unavailable', 'data' => []], 503);
        }
        if ($apiKey === 'okx-malformed-spot') {
            out(['code' => '0', 'msg' => '', 'data' => 'not-an-array']);
        }
        if ($apiKey === 'okx-spot-third-fee') {
            $base = intdiv($now, 3600000) * 3600000;
            out(['code' => '0', 'msg' => '', 'data' => [[
                'billId' => 'third-fee', 'instId' => 'BTC-USDT', 'side' => 'buy',
                'fillSz' => '1', 'fillPx' => '100', 'fee' => '-0.2', 'feeCcy' => 'OKB',
                'fillTime' => (string) ($base - 1800000), 'ts' => (string) ($base - 1800000),
            ]]]);
        }
        if ($apiKey === 'okx-spot-non-stable') {
            $base = intdiv($now, 3600000) * 3600000;
            out(['code' => '0', 'msg' => '', 'data' => [[
                'billId' => 'coin-spot-buy', 'instId' => 'ETH-BTC', 'side' => 'buy',
                'fillSz' => '1', 'fillPx' => '0.03', 'fee' => '0', 'feeCcy' => 'BTC',
                'fillTime' => (string) ($base - 1800000), 'ts' => (string) ($base - 1800000),
            ]]]);
        }
        if ($apiKey === 'okx-spot-base-fee-sell') {
            $base = intdiv($now, 3600000) * 3600000;
            out(['code' => '0', 'msg' => '', 'data' => [
                ['billId' => 'spot-base-sell', 'instId' => 'BTC-USDT', 'side' => 'sell',
                    'fillSz' => '0.999', 'fillPx' => '101',
                    'fee' => '-0.001', 'feeCcy' => 'BTC',
                    'fillTime' => (string) ($base - 1200000), 'ts' => (string) ($base - 1200000)],
                ['billId' => 'spot-base-buy', 'instId' => 'BTC-USDT', 'side' => 'buy',
                    'fillSz' => '1', 'fillPx' => '100',
                    'fee' => '0', 'feeCcy' => 'USDT',
                    'fillTime' => (string) ($base - 2400000), 'ts' => (string) ($base - 2400000)],
            ]]);
        }
        if ($apiKey === 'okx-spot-base-fee') {
            $base = intdiv($now, 3600000) * 3600000;
            // Deliberately reverse ts ordering relative to fillTime:
            // the journal must use execution time instead of generation time.
            out(['code' => '0', 'msg' => '', 'data' => [
                ['billId' => 'spot-bill-sell', 'instId' => 'BTC-USDT', 'side' => 'sell',
                    'fillSz' => '0.9999', 'fillPx' => '101', 'fee' => '-0.1', 'feeCcy' => 'USDT',
                    'fillTime' => (string) ($base - 1200000), 'ts' => (string) ($base - 1200000)],
                ['billId' => 'spot-bill-buy', 'instId' => 'BTC-USDT', 'side' => 'buy',
                    'fillSz' => '1', 'fillPx' => '100', 'fee' => '-0.0001', 'feeCcy' => 'BTC',
                    'fillTime' => (string) ($base - 2400000), 'ts' => (string) ($base - 1000000)],
            ]]);
        }
        if ($apiKey === 'okx-missing-spot-cursor') {
            $data = [];
            for ($i = 0; $i < 100; $i++) {
                $row = [
                    'billId' => 'missing-spot-cursor-' . sprintf('%03d', $i),
                    'instId' => 'SOL-USDT',
                    'side' => $i === 1 ? 'sell' : 'buy',
                    'fillSz' => '1',
                    'fillPx' => $i === 1 ? '101' : '100',
                    'fee' => '0',
                    'feeCcy' => 'USDT',
                    'ts' => (string) ($now - 1800000 + $i),
                ];
                if ($i === 0) $row['billId'] = 'spot-closed-open';
                if ($i === 1) $row['billId'] = 'spot-closed-close';
                if ($i === 99) unset($row['billId']);
                $data[] = $row;
            }
            out(['code' => '0', 'msg' => '', 'data' => $data]);
        }
        out(['code' => '0', 'msg' => '', 'data' => []]);
    }
    out(['code' => '404', 'msg' => 'Not found', 'data' => []], 404);
}

// ---------- BingX ----------
if (str_starts_with($path, '/bingx/')) {
    if (!bingxSignValid('bingx-secret')) {
        out(['code' => 100001, 'msg' => 'Signature error', 'data' => []], 401);
    }
    $apiKey = headerValue('X-BX-APIKEY');
    if ($path === '/bingx/openApi/v1/account/apiPermissions') {
        $trade = $apiKey === 'bingx-trade';
        out(['code' => 0, 'msg' => '', 'data' => [
            'enableReading' => true,
            'enableSpotAndMarginTrading' => $trade,
            'enableFutures' => $trade,
            'enableWithdrawals' => false,
            'enableInternalTransfer' => false,
            'permitsUniversalTransfer' => false,
            'enableVanillaOptions' => false,
        ]]);
    }
    if ($path === '/bingx/openApi/swap/v2/user/income') {
        if ($apiKey === 'bingx-income-null') {
            out(['code' => 0, 'msg' => '', 'data' => null]);
        }
        if ($apiKey === 'bingx-income-1000') {
            $rows = [];
            for ($i = 0; $i < 1000; $i++) {
                $rows[] = ['symbol' => 'BTC-USDT', 'time' => $now - $i * 1000, 'incomeType' => 'REALIZED_PNL'];
            }
            out(['code' => 0, 'msg' => '', 'data' => $rows]);
        }
        if ($apiKey === 'bingx-symbols-26') {
            $rows = [];
            for ($i = 0; $i < 26; $i++) {
                $rows[] = ['symbol' => 'COIN' . $i . '-USDT', 'time' => $now - $i * 1000, 'incomeType' => 'REALIZED_PNL'];
            }
            out(['code' => 0, 'msg' => '', 'data' => $rows]);
        }
        out(['code' => 0, 'msg' => '', 'data' => [[
            'symbol' => 'BTC-USDT', 'incomeType' => 'REALIZED_PNL', 'income' => '50',
            'asset' => 'USDT', 'time' => $now - 3600000, 'tranId' => 'inc-1', 'tradeId' => 'inc-1',
        ]]]);
    }
     if ($path === '/bingx/openApi/swap/v1/trade/positionHistory') {
        if (in_array($apiKey, ['bingx-page-101', 'bingx-page-overflow', 'bingx-page-missing'], true)) {
            $page = (int) ($_GET['pageIndex'] ?? -1);
            if ($apiKey === 'bingx-page-missing' && $page === 1) {
                out(['code' => 0, 'msg' => '', 'data' => []]);
            }
            // Reject incorrect 1-based or missing pagination in the adapter.
            if ($page < 0) {
                out(['code' => 100400, 'msg' => 'Missing zero-based page index', 'data' => []]);
            }
            $count = $apiKey === 'bingx-page-overflow' || $page === 0 ? 100 : ($page === 1 ? 1 : 0);
            $rows = [];
            for ($i = 0; $i < $count; $i++) {
                $rows[] = [
                    'positionId' => (string) (4000 + $page * 100 + $i),
                    'symbol' => 'BTC-USDT', 'positionSide' => 'LONG',
                    'openTime' => $now - 7200000, 'updateTime' => $now - 3600000,
                    'avgPrice' => '60000', 'avgClosePrice' => '60500',
                    'netProfit' => '1.25', 'positionAmt' => '0.1', 'closePositionAmt' => '0.1',
                ];
            }
            out(['code' => 0, 'msg' => '', 'data' => ['positionHistory' => $rows]]);
        }
        out(['code' => 0, 'msg' => '', 'data' => ['positionHistory' => [[
            'positionId' => '333', 'symbol' => 'BTC-USDT', 'positionSide' => 'LONG',
            'openTime' => $now - 7200000, 'updateTime' => $now - 3600000,
            'avgPrice' => '60000', 'avgClosePrice' => '60500',
            'realisedProfit' => '50', 'netProfit' => '49.5',
            'positionAmt' => '0.1', 'closePositionAmt' => '0.1',
            'positionCommission' => '-0.4', 'totalFunding' => '-0.1',
        ], [
            'positionId' => '444', 'symbol' => 'ETH-USDT', 'positionSide' => 'LONG',
            'updateTime' => $now - 1800000, 'avgPrice' => '3000', 'avgClosePrice' => '3001',
            'netProfit' => '0', 'positionAmt' => '0.2', 'closePositionAmt' => '0.2',
        ], [
            'positionId' => '555', 'symbol' => 'SOL-USDT', 'positionSide' => 'LONG',
            'updateTime' => $now - 900000, 'avgPrice' => '100', 'avgClosePrice' => '101',
            'positionAmt' => '1', 'closePositionAmt' => '1',
        ]]]]);
    }
    out(['code' => 404, 'msg' => 'Not found', 'data' => []], 404);
}

// ---------- WEEX ----------
if (str_starts_with($path, '/weex/')) {
    if (!weexSignValid('weex-secret')) {
        out(['code' => -1001, 'msg' => 'Invalid signature'], 401);
    }
    $apiKey = headerValue('ACCESS-KEY');
    if ($path === '/weex/api/v3/account') {
        out(['uid' => 999, 'permissions' => ['SPOT'], 'canTrade' => $apiKey === 'weex-trade']);
    }
    if ($path === '/weex/capi/v3/account/balance') {
        out([['asset' => 'USDT', 'balance' => '1000', 'availableBalance' => '1000', 'frozen' => '0']]);
    }
    if ($path === '/weex/api/v3/order' || $path === '/weex/capi/v3/order') {
        if ($apiKey === 'weex-trade') {
            out(['code' => -1100, 'msg' => 'Invalid symbol']);
        }
        out(['code' => -1052, 'msg' => 'INSUFFICIENT_PERMISSIONS']);
    }
    if ($path === '/weex/capi/v3/userTrades') {
        out([
            [
                'id' => 501, 'orderId' => 1, 'symbol' => 'BTCUSDT', 'buyer' => true,
                'commission' => '-0.1', 'commissionAsset' => 'USDT', 'maker' => false,
                'price' => '100', 'qty' => '1', 'quoteQty' => '100', 'realizedPnl' => '0',
                'side' => 'BUY', 'positionSide' => 'LONG', 'time' => $now - 7200000,
            ],
            [
                'id' => 502, 'orderId' => 2, 'symbol' => 'BTCUSDT', 'buyer' => false,
                'commission' => '-0.1', 'commissionAsset' => 'USDT', 'maker' => false,
                'price' => '110', 'qty' => '1', 'quoteQty' => '110', 'realizedPnl' => '10',
                'side' => 'SELL', 'positionSide' => 'LONG', 'time' => $now - 3600000,
            ],
            [
                'id' => 503, 'orderId' => 3, 'symbol' => 'ETHUSDT', 'buyer' => true,
                'commission' => '-0.1', 'commissionAsset' => 'USDT', 'maker' => false,
                'price' => '100', 'qty' => '1', 'quoteQty' => '100', 'realizedPnl' => '0',
                'side' => 'BUY', 'positionSide' => 'LONG', 'time' => $now - 5400000,
            ],
            [
                'id' => 504, 'orderId' => 4, 'symbol' => 'ETHUSDT', 'buyer' => false,
                'commission' => '-0.1', 'commissionAsset' => 'USDT', 'maker' => false,
                'price' => '100', 'qty' => '1', 'quoteQty' => '100', 'realizedPnl' => '0',
                'side' => 'SELL', 'positionSide' => 'LONG', 'time' => $now - 1800000,
            ],
        ]);
    }
    out(['code' => 404, 'msg' => 'Not found'], 404);
}

// ---------- MetaApi ----------
if ($path === '/metaapi/users/current/accounts' && $method === 'POST') {
    if (headerValue('auth-token') !== 'test-metaapi-token') {
        out(['error' => 'Unauthorized', 'message' => 'bad token'], 401);
    }
    $body = json_decode((string) file_get_contents('php://input'), true);
    $password = (string) ($body['password'] ?? '');
    $id = $password === 'master' ? 'meta-master' : 'meta-investor';
    out(['id' => $id, 'state' => 'DEPLOYED', 'region' => 'us-east-1'], 201);
}
if (preg_match('#^/metaapi/users/current/accounts/([^/]+)$#', $path, $m)) {
    if ($method === 'DELETE') {
        http_response_code(204);
        exit;
    }
    out(['id' => $m[1], 'state' => 'DEPLOYED', 'connectionStatus' => 'CONNECTED', 'region' => 'us-east-1']);
}
if (preg_match('#^/metaapi-client/[^/]+/users/current/accounts/([^/]+)/account-information$#', $path, $m)) {
    out([
        'login' => 81234567,
        'platform' => 'mt5',
        'investorMode' => $m[1] !== 'meta-master',
        'balance' => 10000,
        'equity' => 10000,
        'currency' => 'USD',
    ]);
}
if (preg_match('#^/metaapi-client/[^/]+/users/current/accounts/([^/]+)/history-deals/time/#', $path, $m)) {
    out([
        [
            'id' => 'd1', 'positionId' => 'mt-pos-1', 'symbol' => 'XAUUSD',
            'type' => 'DEAL_TYPE_BUY', 'entryType' => 'DEAL_ENTRY_IN',
            'volume' => 0.1, 'price' => 2000, 'profit' => 0, 'commission' => -0.2, 'swap' => 0,
            'time' => gmdate('Y-m-d\TH:i:s.000\Z', time() - 7200),
        ],
        [
            'id' => 'd2', 'positionId' => 'mt-pos-1', 'symbol' => 'XAUUSD',
            'type' => 'DEAL_TYPE_SELL', 'entryType' => 'DEAL_ENTRY_OUT',
            'volume' => 0.1, 'price' => 2010, 'profit' => 100, 'commission' => -0.2, 'swap' => -0.1,
            'time' => gmdate('Y-m-d\TH:i:s.000\Z', time() - 3600),
        ],
    ]);
}

out(['error' => 'mock_not_found', 'path' => $path], 404);
