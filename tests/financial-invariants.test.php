<?php
declare(strict_types=1);

/**
 * Independent finance oracles: localized amounts, missing FX, PIT-38 parity.
 * Pure unit test: no database, no network and no production side effects.
 */
require_once __DIR__ . '/../vendor/autoload.php';

use AlphaVault\Mcp\Analytics\TaxService;
use AlphaVault\Mcp\Support\Numbers;
use AlphaVault\Mcp\Support\Metrics;

function approx(mixed $actual, float $expected, string $message): void
{
    if (!is_numeric($actual) || abs((float) $actual - $expected) > 0.000001) {
        throw new RuntimeException("$message: expected $expected, got " . var_export($actual, true));
    }
}

foreach ([
    '1.234,56 zł' => 1234.56,
    '1,234.56 USD' => 1234.56,
    "\u{2212}1 234,56" => -1234.56,
    '-0,75%' => -0.75,
    '1.234' => 1.234,
    '0,25' => 0.25,
    '0' => 0.0,
] as $input => $expected) {
    approx(Numbers::pnum($input), $expected, "PHP number parser ($input)");
}

$state = [
    'tax' => ['year' => 2026, 'carryLoss' => 0],
    'trades' => [],
    'flows' => [
        ['id' => 'no-fx', 'date' => '2026-03-01', 'account' => 'A',
            'type' => 'Wypłata', 'currency' => 'EUR', 'fiat' => 100, 'amount' => 100],
        ['id' => 'valid-eur', 'date' => '2026-03-02', 'account' => 'A',
            'type' => 'Wypłata', 'currency' => 'EUR', 'fiat' => 100, 'amount' => 100,
            'fx' => 4.25],
        ['id' => 'cost-pln', 'date' => '2026-03-03', 'account' => 'A',
            'type' => 'Wpłata', 'currency' => 'PLN', 'fiat' => 200, 'amount' => 200],
        ['id' => 'zero-fx', 'date' => '2026-03-04', 'account' => 'A',
            'type' => 'Wypłata', 'currency' => 'USD', 'fiat' => 300, 'amount' => 300,
            'fx' => 0],
    ],
];
$service = new TaxService();
$transactions = $service->transactions($state, ['limit' => 100]);
$byId = [];
foreach ($transactions['items'] as $item) {
    $byId[$item['id']] = $item;
}
if ($byId['no-fx']['fx'] !== null || $byId['no-fx']['valuePln'] !== null
    || $byId['zero-fx']['valuePln'] !== null) {
    throw new RuntimeException('An unknown FX rate was fabricated as 1:1 PLN.');
}
approx($byId['valid-eur']['valuePln'], 425.0, 'Valid EUR conversion');
approx($byId['cost-pln']['valuePln'], 200.0, 'PLN amount');
if ($transactions['totals']['withdrawalsPln'] !== null
    || (int) $transactions['totals']['unknownPlnCount'] !== 2) {
    throw new RuntimeException('Withdrawals PLN aggregate must be unknown when FX is missing.');
}
approx($transactions['totals']['depositsPln'], 200.0, 'Complete PLN deposit aggregate');

$summary = $service->summary($state, 2026);
if ((int) $summary['flows']['skippedFlows'] !== 2
    || (int) $summary['flows']['count'] !== 2) {
    throw new RuntimeException('PIT-38 must omit both unpriced FX flows.');
}
approx($summary['pit38']['revenue'], 425.0, 'PIT-38 independent revenue oracle');
approx($summary['pit38']['costs'], 200.0, 'PIT-38 independent cost oracle');
approx($summary['pit38']['taxableIncome'], 225.0, 'PIT-38 taxable income');
approx($summary['pit38']['taxDue19Pct'], 42.75, 'PIT-38 tax 19%');

// A cumulative +100 close with an undated -500 leg must be attributed to
// two separate realized days, not forgotten or double-counted.
$legacyPartial = [
    'id' => 'legacy-partial', 'account' => 'A',
    'date' => '2026-11-11T09:00:00+01:00',
    'closedAt' => '2026-11-12T10:00:00+01:00',
    'result' => 100,
    'partials' => [['at' => 'invalid-date', 'result' => -500]],
];
$entryWindow = Metrics::window(['trades' => [$legacyPartial]], '2026-11-11', '2026-11-11');
$closeWindow = Metrics::window(['trades' => [$legacyPartial]], '2026-11-12', '2026-11-12');
$allWindow = Metrics::window(['trades' => [$legacyPartial]], '2026-11-11', '2026-11-12');
if (count($entryWindow['trades']) !== 1 || count($closeWindow['trades']) !== 1
    || count($allWindow['trades']) !== 1) {
    throw new RuntimeException('Each date window must retain its realized partial events.');
}
approx($entryWindow['trades'][0]['result'], -500, 'Entry-day undated partial loss');
approx($closeWindow['trades'][0]['result'], 600, 'Closing-day remaining result');
approx($allWindow['trades'][0]['result'], 100, 'Two-day cumulative realized result');
$events = Metrics::range([$legacyPartial], '2026-11-11', '2026-11-12');
if (count($events) !== 2) {
    throw new RuntimeException('Separate partial-close event projection lost a leg.');
}
approx(array_sum(array_column($events, 'result')), 100, 'Cross-window event sum');

echo "FINANCIAL INVARIANTS PASS (localized parser, FX unknown, two-endpoint PIT-38)\n";
