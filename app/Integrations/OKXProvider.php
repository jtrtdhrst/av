<?php
declare(strict_types=1);

namespace AlphaVault\Integrations;

/**
 * OKX v5. Klucz tylko-do-odczytu jest weryfikowany przez pole `perm`
 * z /api/v5/account/config (odrzucamy trade/withdraw).
 */
final class OKXProvider extends AbstractProvider
{
    public function key(): string
    {
        return 'okx';
    }

    public function label(): string
    {
        return 'OKX';
    }

    public function connect(array $input, int $userId): array
    {
        $this->requireFields($input, ['apiKey', 'secretKey', 'passphrase']);
        $credentials = [
            'apiKey' => trim((string) $input['apiKey']),
            'secretKey' => trim((string) $input['secretKey']),
            'passphrase' => trim((string) $input['passphrase']),
        ];

        // OKX returns 50119 for otherwise valid keys sent to the wrong regional domain.
        // Discover the region only on that code, and persist it for later sync calls.
        $credentials['region'] = 'global';
        $res = $this->signedGet('/api/v5/account/config', $credentials, []);
        if ((string) ($res['code'] ?? '') === '50119') {
            foreach (['eea', 'us'] as $region) {
                $credentials['region'] = $region;
                $res = $this->signedGet('/api/v5/account/config', $credentials, []);
                if ((string) ($res['code'] ?? '') !== '50119') {
                    break;
                }
            }
        }
        $this->assertOk($res, 'Nie można zweryfikować klucza OKX.');
        $data = $res['data'][0] ?? [];
        $perm = strtolower((string) ($data['perm'] ?? ''));
        // A missing or unrecognized permission must never be treated as read-only.
        if ($perm !== 'read_only') {
            throw new IntegrationException(
                'read_only_required',
                'Ten klucz OKX ma prawo do handlu lub wypłat. Utwórz klucz tylko z uprawnieniem Odczyt.',
                422
            );
        }

        $credentials['uid'] = (string) ($data['uid'] ?? '');
        return [
            'credentials' => $credentials,
            'accountRef' => $credentials['uid'] !== '' ? $credentials['uid'] : Normalizer::mask($credentials['apiKey']),
            'keyMask' => Normalizer::mask($credentials['apiKey']),
            'permissions' => 'read-only',
            'label' => 'OKX',
        ];
    }

    public function fetchTrades(array $credentials, int $fromMs, int $toMs): array
    {
        if ($toMs <= $fromMs) {
            return [];
        }
        // Never import a partial source when the other OKX endpoint fails.
        // Otherwise the backfill cursor could advance past missed trades.
        return array_merge(
            $this->fetchPositions($credentials, $fromMs, $toMs),
            $this->fetchSpotFills($credentials, $fromMs, $toMs)
        );
    }

    public function disconnect(array $credentials): void
    {
        // OKX nie wymaga usuwania klucza po stronie API.
    }

    /** @return array<int,array<string,mixed>> */
    private function fetchPositions(array $credentials, int $fromMs, int $toMs): array
    {
        // OKX positions-history has NO begin/end filters. "after" is an
        // exclusive uTime (milliseconds), not a position ID. It returns
        // newest first, including ALL rows sharing the same uTime.
        $query = [
            'instType' => 'SWAP',
            'limit' => '100',
        ];
        $after = (string) ($toMs + 1);
        $seen = [];
        $out = [];
        for ($page = 0; $page < 10; $page++) {
            $query['after'] = $after;
            $res = $this->signedGet('/api/v5/account/positions-history', $credentials, $query);
            $this->assertOk($res, 'OKX odrzucił historię pozycji.');
            if (!isset($res['data']) || !is_array($res['data'])) {
                throw new IntegrationException('invalid_response', 'OKX: niepoprawne pole data w historii pozycji.', 502);
            }
            $rows = $res['data'];
            $reachedStart = false;
            foreach ($rows as $row) {
                if (!is_array($row)) {
                    throw new IntegrationException('invalid_response', 'Niepoprawny rekord historii pozycji OKX.', 502);
                }
                $updatedAt = Normalizer::toMs($row['uTime'] ?? null);
                if ($updatedAt === null) {
                    throw new IntegrationException('history_cursor_missing', 'OKX nie zwrócił uTime dla pozycji. Import został wstrzymany.', 502);
                }
                if ($updatedAt < $fromMs) {
                    $reachedStart = true;
                    continue;
                }
                if ($updatedAt > $toMs) {
                    continue;
                }
                $trade = $this->mapPosition($row);
                if ($trade !== null) {
                    $out[] = $trade;
                }
            }
            if (count($rows) < 100 || $reachedStart) {
                break;
            }
            if ($page === 9) {
                throw new IntegrationException(
                    'history_page_limit',
                    'Historia pozycji OKX przekroczyła limit stron. Synchronizacja nie zapisała niepełnych danych.',
                    502
                );
            }
            $last = $rows[count($rows) - 1];
            $nextAfter = trim((string) ($last['uTime'] ?? ''));
            if ($nextAfter === '' || !ctype_digit($nextAfter)
                || (int) $nextAfter >= (int) $after || isset($seen[$nextAfter])) {
                throw new IntegrationException(
                    'history_cursor_missing',
                    'OKX zwrócił historię pozycji bez poprawnego kursora uTime. Import został wstrzymany.',
                    502
                );
            }
            $seen[$nextAfter] = true;
            $after = $nextAfter;
            // OKX rate limit: 10 requests/2s per UID.
            usleep(220000);
        }
        return $out;
    }

    /** @return array<int,array<string,mixed>> */
    private function fetchSpotFills(array $credentials, int $fromMs, int $toMs): array
    {
        $query = [
            'instType' => 'SPOT',
            'begin' => (string) $fromMs,
            'end' => (string) $toMs,
            'limit' => '100',
        ];
        $after = '';
        $fills = [];
        for ($page = 0; $page < 10; $page++) {
            if ($after !== '') {
                $query['after'] = $after;
            }
            $res = $this->signedGet('/api/v5/trade/fills-history', $credentials, $query);
            $this->assertOk($res, 'OKX odrzucił historię transakcji spot.');
            if (!isset($res['data']) || !is_array($res['data'])) {
                throw new IntegrationException('invalid_response', 'OKX: niepoprawne pole data w historii spot.', 502);
            }
            $rows = $res['data'];
            foreach ($rows as $row) {
                if (!is_array($row)) {
                    throw new IntegrationException('invalid_response', 'OKX: niepoprawny rekord transakcji spot.', 502);
                }
                $qty = Normalizer::num($row['fillSz'] ?? null);
                $price = Normalizer::num($row['fillPx'] ?? null);
                // fillTime is execution time; ts is record generation time.
                $time = Normalizer::toMs($row['fillTime'] ?? $row['ts'] ?? null);
                if ($qty === null || $qty <= 0 || $price === null || $price <= 0 || $time === null) {
                    throw new IntegrationException('invalid_response', 'OKX: transakcja spot bez poprawnej ceny, ilości lub czasu.', 502);
                }
                $fee = Normalizer::num($row['fee'] ?? null);
                $feeCcy = strtoupper((string) ($row['feeCcy'] ?? ''));
                $symbol = strtoupper((string) ($row['instId'] ?? ''));
                $parts = explode('-', $symbol);
                $baseCcy = $parts[0] ?? '';
                $quoteCcy = $parts[1] ?? '';
                if (!in_array($quoteCcy, ['USDT', 'USDC', 'USD'], true)) {
                    // Without FX conversion this P&L is denominated in BTC,
                    // ETH or another quote asset, not the journal currency.
                    throw new IntegrationException('unsupported_pnl_currency',
                        'OKX: pary spot bez kwotowania USD/USDT/USDC wymagają osobnego przeliczenia PnL.', 422);
                }
                $side = strtolower((string) ($row['side'] ?? ''));
                if (!in_array($side, ['buy', 'sell'], true)) {
                    throw new IntegrationException('invalid_response', 'OKX: nieznany kierunek zlecenia spot.', 502);
                }
                if ($fee !== null && $fee !== 0.0) {
                    if ($feeCcy === $baseCcy) {
                        // Effective change of base-coin holdings includes the
                        // fee: buy adds fillSz + fee, sell removes fillSz - fee.
                        // Convert the signed base fee to quote for net P&L;
                        // the adjusted quantity and fee cancel artificial P&L.
                        $netQty = $side === 'buy' ? $qty + $fee : $qty - $fee;
                        if ($netQty <= 0) {
                            throw new IntegrationException('invalid_response',
                                'OKX: opłata spot jest większa niż ilość transakcji.', 502);
                        }
                        $qty = $netQty;
                        $fee *= $price;
                    } elseif ($feeCcy !== $quoteCcy) {
                        // Fees paid in third-party tokens need an FX quote.
                        // Do not silently drop a trade and advance backfill.
                        throw new IntegrationException('unsupported_fee_currency',
                            'OKX: prowizja spot w innej walucie wymaga osobnego przeliczenia.', 422);
                    }
                }
                $fills[] = [
                    'id' => Normalizer::fillId(
                        $row['billId'] ?? $row['tradeId'] ?? null,
                        $symbol,
                        $time,
                        $qty,
                        $price,
                        $side
                    ),
                    'symbol' => $symbol,
                    'side' => $side,
                    'positionSide' => null,
                    'qty' => $qty,
                    'price' => $price,
                    'fee' => $fee,
                    'pnl' => null,
                    'time' => $time,
                ];
            }
            if (count($rows) < 100) {
                break;
            }
            if ($page === 9) {
                throw new IntegrationException(
                    'history_page_limit',
                    'Historia transakcji spot OKX przekroczyła limit stron. Zawęź zakres dat i uruchom synchronizację ponownie.',
                    502
                );
            }
            $last = $rows[count($rows) - 1];
            $nextAfter = trim((string) ($last['billId'] ?? ''));
            if ($nextAfter === '' || $nextAfter === $after) {
                throw new IntegrationException(
                    'history_cursor_missing',
                    'OKX zwrócił pełną stronę historii transakcji spot bez poprawnego kursora. Synchronizacja nie zapisała niepełnych danych.',
                    502
                );
            }
            $after = $nextAfter;
            usleep(220000);
        }
        return PositionReconstructor::build(array_values($this->uniqueFills($fills)), 'okx', $this->label());
    }

    /** @param array<int,array<string,mixed>> $fills
     *  @return array<string,array<string,mixed>>
     */
    private function uniqueFills(array $fills): array
    {
        $unique = [];
        foreach ($fills as $fill) {
            $key = (string) ($fill['id'] ?? '');
            if ($key === '') {
                $key = (string) ($fill['symbol'] ?? '') . '|' . (string) ($fill['time'] ?? '') . '|' . (string) ($fill['qty'] ?? '');
            }
            $unique[$key] = $fill;
        }
        return $unique;
    }

    /** @param array<string,mixed> $row */
    private function mapPosition(array $row): ?array
    {
        // The API documents cTime/uTime, not openTime/closeTime.
        $closeAt = Normalizer::toMs($row['uTime'] ?? null);
        $openAt = Normalizer::toMs($row['cTime'] ?? null);
        $pair = Normalizer::pair((string) ($row['instId'] ?? ''));
        if ($closeAt === null || $pair === '') {
            return null;
        }
        $realized = Normalizer::num($row['realizedPnl'] ?? null);
        $fee = Normalizer::num($row['fee'] ?? null);
        $funding = Normalizer::num($row['fundingFee'] ?? null);
        $penalty = Normalizer::num($row['liqPenalty'] ?? null);
        $qty = Normalizer::num($row['closeTotalPos'] ?? $row['openMaxPos'] ?? null) ?? 0.0;
        if ($qty <= 0 || $realized === null) {
            return null;
        }

        // Each posId is cumulative. Import only the final close, otherwise a
        // partial close followed by the final close is double-counted or stale.
        $type = (string) ($row['type'] ?? '');
        if ($type !== '' && !in_array($type, ['2', '3', '6'], true)) {
            return null;
        }

        // Coin-margined inverse contracts report P&L in the margin coin.
        // Do not silently report BTC/ETH amounts as USD-denominated P&L.
        $instrument = strtoupper((string) ($row['instId'] ?? ''));
        $marginCcy = strtoupper((string) ($row['ccy'] ?? ''));
        if (str_contains($instrument, '-USD-SWAP') && $marginCcy !== 'USD') {
            throw new IntegrationException(
                'unsupported_pnl_currency',
                'OKX: kontrakt coin-margined wymaga przeliczenia PnL na walutę dziennika. Import został wstrzymany.',
                422
            );
        }

        $direction = strtolower((string) ($row['direction'] ?? ''));
        $posSide = strtolower((string) ($row['posSide'] ?? ''));
        if (in_array($direction, ['long', 'short'], true)) {
            $side = $direction === 'short' ? 'sell' : 'buy';
        } elseif (in_array($posSide, ['long', 'short'], true)) {
            $side = $posSide === 'short' ? 'sell' : 'buy';
        } else {
            // Net-mode direction cannot be inferred safely from PnL sign.
            throw new IntegrationException('unknown_direction', 'OKX nie zwrócił kierunku pozycji net.', 422);
        }

        $costKnown = $fee !== null && $funding !== null && $penalty !== null;
        return [
            'extId' => 'okx:pos:' . (string) ($row['posId'] ?? $row['uTime'] ?? $closeAt),
            'date' => Normalizer::iso($closeAt),
            'pair' => $pair,
            'dir' => Normalizer::direction($side, $posSide),
            'entry' => Normalizer::price(Normalizer::num($row['openAvgPx'] ?? null)),
            'exit' => Normalizer::price(Normalizer::num($row['closeAvgPx'] ?? null)),
            'size' => Normalizer::size($qty),
            // realizedPnl already INCLUDES fee + fundingFee + liqPenalty
            // + settledPnl. Adding them again double-charges the user.
            'result' => round($realized, 8),
            'fee' => $costKnown ? round(abs($fee + $funding + $penalty), 8) : null,
            'durationMin' => $openAt !== null ? max(0, (int) round(($closeAt - $openAt) / 60000)) : null,
            'source' => $this->label(),
            'account' => $this->label(),
        ];
    }

    /**
     * @param array<string,mixed> $credentials
     * @param array<string,string> $query
     * @return array<string,mixed>
     */
    private function signedGet(string $path, array $credentials, array $query): array
    {
        $queryString = $query === [] ? '' : '?' . http_build_query($query, '', '&', PHP_QUERY_RFC3986);
        $requestPath = $path . $queryString;
        $timestamp = gmdate('Y-m-d\TH:i:s.000\Z');
        $prehash = $timestamp . 'GET' . $requestPath;
        $sign = base64_encode(hash_hmac('sha256', $prehash, (string) $credentials['secretKey'], true));
        $headers = [
            'OK-ACCESS-KEY' => (string) $credentials['apiKey'],
            'OK-ACCESS-SIGN' => $sign,
            'OK-ACCESS-TIMESTAMP' => $timestamp,
            'OK-ACCESS-PASSPHRASE' => (string) $credentials['passphrase'],
            'Content-Type' => 'application/json',
        ];
        for ($attempt = 0; $attempt < 3; $attempt++) {
            $region = (string) ($credentials['region'] ?? 'global');
            $base = match ($region) {
                'global' => $this->base('okx', 'https://www.okx.com'),
                'eea' => $this->base('okx_eea', 'https://eea.okx.com'),
                'us' => $this->base('okx_us', 'https://us.okx.com'),
                default => throw new IntegrationException('invalid_region', 'Nieobsługiwany region API OKX.', 422),
            };
            $res = $this->requestRaw('GET', $base . $requestPath, $headers);
            $retryable = $res['status'] === 429 || (string) ($res['json']['code'] ?? '') === '50011';
            if ($retryable) {
                if ($attempt === 2) {
                    throw new IntegrationException('rate_limited', 'OKX przekroczył limit zapytań. Spróbuj ponownie później.', 429);
                }
                usleep(350000 * ($attempt + 1));
                continue;
            }
            if ($res['json'] === null) {
                $this->providerError('OKX zwrócił niepoprawną odpowiedź (HTTP ' . $res['status'] . ').');
            }
            return $res['json'];
        }
        throw new IntegrationException('rate_limited', 'OKX przekroczył limit zapytań.', 429);
    }

    /** @param array<string,mixed> $res */
    private function assertOk(array $res, string $message): void
    {
        $code = (string) ($res['code'] ?? '');
        if ($code === '50119') {
            throw new IntegrationException(
                'okx_region_not_found',
                'OKX nie rozpoznaje klucza w regionach Global, EEA ani USA (50119). Sprawdź region konta i poprawność API Key.',
                422
            );
        }
        if ($code === '50110') {
            throw new IntegrationException(
                'okx_key_type_incompatible',
                'OKX odrzucił połączenie (50110). Sprawdź listę dozwolonych adresów IP klucza API i zgodność typu klucza z aplikacją zewnętrzną. Pozostaw tylko uprawnienie Odczyt.',
                422
            );
        }
        if ($code !== '0') {
            $msg = (string) ($res['msg'] ?? '');
            $this->providerError($message . ($msg !== '' ? ' ' . substr($msg, 0, 160) : ''));
        }
    }
}
