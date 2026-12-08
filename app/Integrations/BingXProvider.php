<?php
declare(strict_types=1);

namespace AlphaVault\Integrations;

/**
 * BingX. Uprawnienia klucza są weryfikowane przez /openApi/v1/account/apiPermissions.
 * Historia: income (symbole) + positionHistory (zamknięte pozycje swap).
 */
final class BingXProvider extends AbstractProvider
{
    // Exhaust full position pages; never persist a partial import as complete.
    private const POSITION_PAGE_SIZE = 100;
    private const MAX_POSITION_PAGES = 20;
    private const MAX_SYMBOLS = 25;
    private const MAX_INCOME_ROWS = 1000;

    public function key(): string
    {
        return 'bingx';
    }

    public function label(): string
    {
        return 'BingX';
    }

    public function connect(array $input, int $userId): array
    {
        $this->requireFields($input, ['apiKey', 'secretKey']);
        $credentials = [
            'apiKey' => trim((string) $input['apiKey']),
            'secretKey' => trim((string) $input['secretKey']),
        ];
        $res = $this->signedGet('/openApi/v1/account/apiPermissions', $credentials, []);
        $this->assertOk($res, 'Nie można zweryfikować klucza BingX.');
        $data = $res['data'] ?? [];
        if (isset($data[0]) && is_array($data[0])) {
            $data = $data[0];
        }
        if (!is_array($data)) {
            $this->providerError('BingX nie zwrócił uprawnień klucza.');
        }
        $blocked = [
            'enableSpotAndMarginTrading' => 'spot',
            'enableFutures' => 'futures',
            'enableWithdrawals' => 'wypłaty',
            'enableInternalTransfer' => 'przelewy wewnętrzne',
            'permitsUniversalTransfer' => 'przelewy uniwersalne',
            'enableVanillaOptions' => 'opcje',
        ];
        foreach ($blocked as $field => $name) {
            if (!empty($data[$field])) {
                throw new IntegrationException(
                    'read_only_required',
                    'Ten klucz BingX ma uprawnienie: ' . $name . '. Utwórz klucz tylko z uprawnieniem Odczyt.',
                    422
                );
            }
        }
        if (array_key_exists('enableReading', $data) && empty($data['enableReading'])) {
            throw new IntegrationException('read_only_required', 'Klucz BingX nie ma uprawnienia Odczyt.', 422);
        }

        return [
            'credentials' => $credentials,
            'accountRef' => Normalizer::mask($credentials['apiKey']),
            'keyMask' => Normalizer::mask($credentials['apiKey']),
            'permissions' => 'read-only',
            'label' => 'BingX',
        ];
    }

    public function fetchTrades(array $credentials, int $fromMs, int $toMs): array
    {
        $symbols = $this->symbolsWithRealizedPnl($credentials, $fromMs, $toMs);
        if (count($symbols) > self::MAX_SYMBOLS) {
            throw new IntegrationException(
                'history_page_limit',
                'Historia BingX obejmuje ponad 25 par. Synchronizacja nie może pominąć pozostałych pozycji.',
                502
            );
        }
        $out = [];
        foreach ($symbols as $symbol) {
            foreach ($this->positionHistory($credentials, $symbol, $fromMs, $toMs) as $trade) {
                $out[] = $trade;
            }
        }
        return $out;
    }

    public function disconnect(array $credentials): void
    {
        // BingX nie wymaga usuwania klucza po stronie API.
    }

    /** @return array<int,string> */
    private function symbolsWithRealizedPnl(array $credentials, int $fromMs, int $toMs): array
    {
        $res = $this->signedGet('/openApi/swap/v2/user/income', $credentials, [
            'incomeType' => 'REALIZED_PNL',
            'startTime' => (string) $fromMs,
            'endTime' => (string) $toMs,
            'limit' => '1000',
        ]);
        $this->assertOk($res, 'BingX odrzucił historię rozliczeń.');
        $rows = $res['data'] ?? null;
        if (!is_array($rows) || !array_is_list($rows)) {
            throw new IntegrationException(
                'invalid_response',
                'BingX nie zwrócił prawidłowej listy rozliczeń. Nie zapisano niepełnego importu.',
                502
            );
        }
        if (count($rows) >= self::MAX_INCOME_ROWS) {
            throw new IntegrationException(
                'history_page_limit',
                'Historia rozliczeń BingX osiągnęła limit 1000 rekordów. Zmniejsz zakres synchronizacji.',
                502
            );
        }
        $symbols = [];
        foreach ($rows as $row) {
            if (!is_array($row)) {
                continue;
            }
            $symbol = strtoupper(trim((string) ($row['symbol'] ?? '')));
            if ($symbol !== '') {
                $symbols[$symbol] = $symbol;
            }
        }
        return array_values($symbols);
    }

    /** @return array<int,array<string,mixed>> */
    private function positionHistory(array $credentials, string $symbol, int $fromMs, int $toMs): array
    {
        // BingX positionHistory uses zero-based pageIndex, unlike fillHistory.
        // Collect the entire window before returning anything to ExchangeSync.
        $out = [];
        for ($pageIndex = 0; $pageIndex < self::MAX_POSITION_PAGES; $pageIndex++) {
            $res = $this->signedGet('/openApi/swap/v1/trade/positionHistory', $credentials, [
                'symbol' => $symbol,
                'startTs' => (string) $fromMs,
                'endTs' => (string) $toMs,
                'pageIndex' => (string) $pageIndex,
                'pageSize' => (string) self::POSITION_PAGE_SIZE,
            ]);
            $this->assertOk($res, 'BingX odrzucił historię pozycji dla ' . $symbol . '.');
            $rows = $res['data']['positionHistory'] ?? null;
            if (!is_array($rows) || !array_is_list($rows)) {
                throw new IntegrationException(
                    'invalid_response',
                    'BingX zwrócił brakującą lub niepoprawną stronę historii pozycji. Nie zapisano niepełnego importu.',
                    502
                );
            }
            foreach ($rows as $row) {
                if (!is_array($row)) {
                    continue;
                }
                $closeAt = Normalizer::toMs($row['updateTime'] ?? null);
                $openAt = Normalizer::toMs($row['openTime'] ?? null);
                $pair = Normalizer::pair((string) ($row['symbol'] ?? $symbol));
                $qty = Normalizer::num($row['closePositionAmt'] ?? $row['positionAmt'] ?? null) ?? 0.0;
                if ($closeAt === null || $pair === '' || $qty <= 0) {
                    continue;
                }
                $realised = Normalizer::num($row['realisedProfit'] ?? null);
                $netProfit = Normalizer::num($row['netProfit'] ?? null);
                $commission = Normalizer::num($row['positionCommission'] ?? null);
                $funding = Normalizer::num($row['totalFunding'] ?? null);
                $result = $netProfit ?? (
                    $realised !== null && $commission !== null && $funding !== null
                        ? $realised + $commission + $funding
                        : null
                );
                $posSide = (string) ($row['positionSide'] ?? 'LONG');
                $side = strtoupper($posSide) === 'SHORT' ? 'sell' : 'buy';
    
                $out[] = [
                    'extId' => 'bingx:pos:' . (string) ($row['positionId'] ?? $closeAt),
                    'date' => Normalizer::iso($closeAt),
                    'pair' => $pair,
                    'dir' => Normalizer::direction($side, $posSide),
                    'entry' => Normalizer::price(Normalizer::num($row['avgPrice'] ?? null)),
                    'exit' => Normalizer::price(Normalizer::num($row['avgClosePrice'] ?? null)),
                    'size' => Normalizer::size($qty),
                    'result' => $result === null ? null : round($result, 8),
                    'fee' => $commission !== null && $funding !== null ? round(abs($commission + $funding), 8) : null,
                    'durationMin' => $openAt !== null ? max(0, (int) round(($closeAt - $openAt) / 60000)) : null,
                    'source' => $this->label(),
                    'account' => $this->label(),
                ];
            }
            if (count($rows) < self::POSITION_PAGE_SIZE) {
                return $out;
            }
        }
        throw new IntegrationException(
            'history_page_limit',
            'BingX przekroczył limit stron historii pozycji. Nie zapisano niepełnego importu.',
            502
        );
    }

    /**
     * @param array<string,mixed> $credentials
     * @param array<string,string> $query
     * @return array<string,mixed>
     */
    private function signedGet(string $path, array $credentials, array $query): array
    {
        $params = $query;
        $params['timestamp'] = (string) (int) round(microtime(true) * 1000);
        ksort($params);
        $queryString = http_build_query($params, '', '&', PHP_QUERY_RFC3986);
        $signature = hash_hmac('sha256', $queryString, (string) $credentials['secretKey']);
        $url = $this->base('bingx', 'https://open-api.bingx.com') . $path . '?' . $queryString . '&signature=' . $signature;
        $res = $this->requestRaw('GET', $url, [
            'X-BX-APIKEY' => (string) $credentials['apiKey'],
            'X-SOURCE-KEY' => 'AlphaVault',
        ]);
        if ($res['json'] === null) {
            $this->providerError('BingX zwrócił niepoprawną odpowiedź (HTTP ' . $res['status'] . ').');
        }
        return $res['json'];
    }

    /** @param array<string,mixed> $res */
    private function assertOk(array $res, string $message): void
    {
        $code = (string) ($res['code'] ?? '');
        if ($code !== '0' && $code !== '') {
            $msg = (string) ($res['msg'] ?? '');
            $this->providerError($message . ($msg !== '' ? ' ' . substr($msg, 0, 160) : ''));
        }
    }
}
