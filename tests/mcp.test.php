<?php
declare(strict_types=1);

/**
 * Testy integracyjne MCP 3.2: propozycje, idempotencja, konflikt rewizji,
 * ochrona danych giełdowych i izolacja użytkowników.
 *
 * Uruchom: php tests/mcp.test.php (wymaga tests/config.test.json i migracji).
 */

putenv('ALPHA_VAULT_CONFIG=' . __DIR__ . '/config.test.json');
putenv('MCP_ENABLED=true');
putenv('MCP_WRITES_ENABLED=true');

require_once __DIR__ . '/../vendor/autoload.php';

use AlphaVault\Db;
use AlphaVault\Mcp\Analytics\ReadinessService;
use AlphaVault\Mcp\Proposals\ProposalBuilder;
use AlphaVault\Mcp\Proposals\ProposalException;
use AlphaVault\Mcp\Proposals\ProposalService;
use AlphaVault\Mcp\Support\Dates;
use AlphaVault\Mcp\Support\DashboardService;
use AlphaVault\Mcp\Support\DayPlanRecords;
use AlphaVault\Mcp\Support\EventsService;
use AlphaVault\Mcp\Support\PropChallengeService;
use AlphaVault\Mcp\Support\StatsService;
use AlphaVault\Mcp\Support\TradeService;
use AlphaVault\Mcp\Write\WriteEngine;

require_once __DIR__ . '/mcp-test-environment.php';
mcpLoadIsolatedCiConfig(dirname(__DIR__));

[$config, $db] = require __DIR__ . '/../app/bootstrap.php';

$pass = 0;
$fail = 0;
function check(string $name, bool $ok, string $info = ''): void
{
    global $pass, $fail;
    if ($ok) {
        $pass++;
        echo "PASS  {$name}" . ($info !== '' ? "  · {$info}" : '') . "\n";
    } else {
        $fail++;
        echo "FAIL  {$name}" . ($info !== '' ? "  · {$info}" : '') . "\n";
    }
}

function expectError(callable $fn): string
{
    try {
        $fn();
    } catch (ProposalException $err) {
        return $err->errorCode;
    } catch (\Throwable $err) {
        return 'unexpected:' . $err->getMessage();
    }

    return 'none';
}

$ids = [];
try {
    $db->execute("DELETE u FROM users u WHERE u.discord_id LIKE 'mcp2-test-%'");
    $createUser = static function (string $suffix) use ($db): int {
        $db->execute(
            'INSERT INTO users (discord_id, username, global_name, is_demo, plan, role_verified) VALUES (?, ?, ?, 1, ?, 1)',
            ['mcp2-test-' . $suffix, 'mcp2_' . $suffix, 'MCP2 ' . $suffix, 'full']
        );
        return (int) $db->lastInsertId();
    };
    $userA = $createUser('a-' . bin2hex(random_bytes(3)));
    $userB = $createUser('b-' . bin2hex(random_bytes(3)));
    $ids = [$userA, $userB];
    $today = Dates::todayKey();
    $state = [
        'user' => ['name' => 'MCP2 Test', 'currency' => 'USDT'],
        'settings' => [
            'maxLosses' => 2, 'maxDailyLoss' => 3, 'maxRisk' => 1, 'safetyEnabled' => true,
            'checklist' => ['Trend', 'Poziom', 'Potwierdzenie', 'SL', 'R:R', 'Makro', 'Głowa'],
        ],
        'plans' => [],
        'trades' => [
            ['id' => 'ex1', 'pair' => 'BTC/USDT', 'dir' => 'l', 'entry' => '100', 'size' => '1', 'sl' => '90', 'tp' => '120', 'exit' => '110', 'result' => 10, 'r' => 1, 'date' => gmdate('c'), 'source' => 'OKX', 'grade' => 'A', 'setup' => 'Breakout', 'checklist' => 7, 'checkTotal' => 7, 'account' => 'Main'],
            ['id' => 'man1', 'pair' => 'ETH/USDT', 'dir' => 'long', 'entry' => '2000', 'size' => '0.1', 'sl' => '1900', 'tp' => '2200', 'exit' => 'otwarta', 'result' => null, 'r' => null, 'date' => gmdate('c'), 'source' => 'Ręcznie', 'grade' => 'B', 'setup' => 'Pullback', 'account' => 'Main'],
            ['id' => 'man2', 'pair' => 'SOL/USDT', 'dir' => 'l', 'entry' => '2000', 'size' => '0.1', 'sl' => '1900', 'tp' => '2200', 'exit' => 'otwarta', 'result' => null, 'r' => null, 'date' => gmdate('c'), 'source' => 'Ręcznie', 'grade' => 'B', 'setup' => 'Pullback', 'account' => 'Main'],
            ['id' => 'man3', 'pair' => 'BTC/USDT', 'dir' => 'short', 'entry' => '2000', 'size' => '0.1', 'sl' => '2100', 'tp' => '1800', 'exit' => 'otwarta', 'result' => null, 'r' => null, 'date' => gmdate('c'), 'source' => 'Ręcznie', 'grade' => 'B', 'setup' => 'Pullback', 'account' => 'Main'],
        ],
        'checkins' => [],
        'accounts' => [['name' => 'Main', 'balance' => 1000, 'start' => 1000, 'include' => true, 'currency' => 'USDT', 'type' => 'Futures', 'exchange' => 'OKX']],
        'flows' => [],
        'setups' => [['id' => 'pb1', 'name' => 'Breakout', 'tf' => 'H1', 'grade' => 'A', 'rules' => ['A', 'B', 'C'], 'bad' => false, 'seed' => 1], ['id' => 'pb2', 'name' => 'Pullback', 'tf' => 'M15', 'grade' => 'B', 'rules' => ['A', 'B'], 'bad' => false, 'seed' => 2]],
        'tradeReviews' => [],
        'prop' => ['challenges' => [], 'selectedId' => null],
    ];
    $json = json_encode($state, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    $db->execute('INSERT INTO user_states (user_id, state, revision, bytes) VALUES (?, ?, 5, ?)', [$userA, $json, strlen($json)]);
    $jsonB = json_encode(['trades' => [], 'accounts' => [], 'settings' => []], JSON_UNESCAPED_UNICODE);
    $db->execute('INSERT INTO user_states (user_id, state, revision, bytes) VALUES (?, ?, 1, ?)', [$userB, $jsonB, strlen($jsonB)]);
    $db->execute(
        'INSERT INTO exchange_imports (user_id, provider, external_id, trade_id) VALUES (?, ?, ?, ?)',
        [$userA, 'okx', 'ext-ex1', 'ex1']
    );

    $service = new ProposalService($db, $config);
    $builder = new ProposalBuilder($db, $service);
    $revisionRow = $db->queryOne('SELECT revision FROM user_states WHERE user_id = ?', [$userA]);
    $staleProposalRevision = (int) ($revisionRow['revision'] ?? 0) + 1;
    $revisionBoundProposal = expectError(fn () => $service->create(
        $userA,
        'test-client',
        'trade_review',
        'trade:revision-snapshot',
        null,
        ['grade' => 'A'],
        'idem-revision-snapshot-1',
        null,
        null,
        $staleProposalRevision
    ));
    check('Propozycja: podgląd ze starej rewizji odrzucony przy tworzeniu', $revisionBoundProposal === 'revision_conflict', $revisionBoundProposal);
    $liveRevision = (int) ($revisionRow['revision'] ?? 0);
    $missingPlanProposal = $service->create(
        $userA,
        'test-client',
        'write_op',
        'trade:missing-plan',
        null,
        ['op' => 'trade.create', 'args' => []],
        'idem-write-plan-missing',
        ['op' => 'trade.create', 'args' => []],
        ['pair' => 'X/USDT'],
        $liveRevision
    );
    $lateWriteOpReplay = $service->create(
        $userA,
        'test-client',
        'write_op',
        'trade:missing-plan',
        null,
        ['op' => 'trade.create', 'args' => []],
        'idem-write-plan-missing',
        ['op' => 'trade.create', 'args' => []],
        ['pair' => 'X/USDT'],
        $liveRevision + 1
    );
    check(
        'Propozycja write_op: równoległy replay bez expectedRevision zachowuje idempotencję',
        ($lateWriteOpReplay['duplicate'] ?? false) === true
        && ($lateWriteOpReplay['proposalId'] ?? null) === ($missingPlanProposal['proposalId'] ?? null)
    );
    $missingPlanError = expectError(fn () => $service->approve($userA, $missingPlanProposal['proposalId'], $userA));
    check('Propozycja write_op: brak utrwalonego planu blokuje zatwierdzenie', $missingPlanError === 'proposal_plan_missing', $missingPlanError);
    $tradeService = new TradeService();
    $dashboard = new DashboardService(
        $tradeService,
        new StatsService($tradeService),
        new EventsService($config, $db),
        new ReadinessService()
    );
    $emptyHealth = $dashboard->readiness([
        'checkins' => [],
    ], 'granted', [
        'today' => null,
        'baseline' => ['days' => 0],
        'series' => [],
        'readiness' => ['score' => null, 'components' => ['physiology' => null]],
        'devices' => [['provider' => 'oura', 'connected' => true]],
    ]);
    $partialHealth = $dashboard->readiness([
        'checkins' => [],
    ], 'granted', [
        'today' => [
            'date' => Dates::todayKey(),
            'sleepMinutes' => 450,
            'hrvMs' => null,
            'restingHr' => null,
            'bodyBattery' => null,
            'providerScore' => null,
            'providers' => ['oura'],
            'components' => ['sleep' => 94],
        ],
        'baseline' => ['days' => 0, 'sleepMinutes' => null, 'hrvMs' => null, 'restingHr' => null],
        'series' => [],
        'readiness' => ['score' => 94, 'components' => ['physiology' => 94]],
        'devices' => [['provider' => 'oura', 'connected' => true]],
    ]);
    check('0. gotowość: brak metryk urządzenia daje puste pola', $emptyHealth['score'] === null
        && $emptyHealth['sleepScore'] === null && $emptyHealth['hrvScore'] === null
        && $emptyHealth['heartRateScore'] === null && $emptyHealth['hasDeviceData'] === false
        && $emptyHealth['description'] === null);
    check('0b. gotowość: brakujące składowe pozostają null', $partialHealth['sleepScore'] !== null
        && $partialHealth['hrvScore'] === null && $partialHealth['heartRateScore'] === null
        && $partialHealth['hasDeviceData'] === true && !str_contains((string) $partialHealth['description'], 'HRV'));

    $missingStopLoss = expectError(fn () => $builder->createTrade($userA, [
        'pair' => 'SOL/USDT', 'dir' => 'long', 'entry' => 100, 'size' => 1,
        'idempotencyKey' => 'idem-trade-no-sl',
    ], 'test-client'));
    check('0c. propozycja transakcji wymaga SL', $missingStopLoss === 'stop_loss_required', $missingStopLoss);

    // 1. Propozycja transakcji nie zmienia stanu przed zatwierdzeniem.
    $proposal = $builder->createTrade($userA, [
        'pair' => 'sol/usdt', 'dir' => 'long', 'entry' => 100, 'size' => 2,
        'sl' => 95, 'tp' => 120, 'setup' => 'Breakout', 'emotion' => 'Spokój',
        'note' => 'Test agenta', 'account' => 'Main', 'idempotencyKey' => 'idem-trade-1',
    ], 'test-client');
    $beforeRow = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $beforeState = json_decode((string) $beforeRow['state'], true);
    check('1. propozycja utworzona, stan bez zmian', ($proposal['status'] ?? '') === 'pending' && count($beforeState['trades']) === 4, $proposal['proposalId'] ?? '');

    // 2. Idempotencja.
    $duplicate = $builder->createTrade($userA, [
        'pair' => 'sol/usdt', 'dir' => 'long', 'entry' => 100, 'size' => 2,
        'sl' => 95, 'tp' => 120, 'setup' => 'Breakout', 'emotion' => 'Spokój',
        'note' => 'Test agenta', 'account' => 'Main', 'idempotencyKey' => 'idem-trade-1',
    ], 'test-client');
    check('2. ten sam payload = ta sama propozycja', ($duplicate['proposalId'] ?? '') === ($proposal['proposalId'] ?? '') && ($duplicate['duplicate'] ?? false) === true);

    // 3. Konflikt idempotencji.
    $conflict = expectError(fn () => $builder->createTrade($userA, [
        'pair' => 'sol/usdt', 'dir' => 'short', 'entry' => 100, 'size' => 2,
        'sl' => 105, 'setup' => 'Bez setupu', 'idempotencyKey' => 'idem-trade-1',
    ], 'test-client'));
    check('3. ten sam klucz i inny payload = konflikt', $conflict === 'idempotency_conflict', $conflict);

    // 4. Zatwierdzenie tworzy transakcję ręczną.
    $service->approve($userA, $proposal['proposalId'], $userA);
    $afterRow = $db->queryOne('SELECT state, revision FROM user_states WHERE user_id = ?', [$userA]);
    $afterState = json_decode((string) $afterRow['state'], true);
    $created = null;
    foreach ($afterState['trades'] as $trade) {
        if ((string) ($trade['id'] ?? '') === (string) ($afterState['trades'][2]['id'] ?? '')) {
            $created = $trade;
        }
    }
    $lastTrade = $afterState['trades'][count($afterState['trades']) - 1] ?? null;
    check('4. zatwierdzenie zapisuje transakcję', $lastTrade !== null
        && (string) ($lastTrade['pair'] ?? '') === 'SOL/USDT'
        && (string) ($lastTrade['dir'] ?? '') === 'l'
        && (string) ($lastTrade['source'] ?? '') === 'Ręcznie'
        && array_key_exists('mae', $lastTrade) && $lastTrade['mae'] === null
        && array_key_exists('mfe', $lastTrade) && $lastTrade['mfe'] === null
        && (int) $afterRow['revision'] === 6, json_encode(['revision' => $afterRow['revision'] ?? null, 'trade' => $lastTrade], JSON_UNESCAPED_UNICODE));

    // 5. Konflikt rewizji.
    $stale = $builder->createTrade($userA, [
        'pair' => 'ADA/USDT', 'dir' => 'short', 'entry' => 1, 'size' => 10, 'sl' => 1.1, 'idempotencyKey' => 'idem-trade-stale',
    ], 'test-client');
    $db->execute('UPDATE user_states SET revision = revision + 1 WHERE user_id = ?', [$userA]);
    $staleError = expectError(fn () => $service->approve($userA, $stale['proposalId'], $userA));
    check('5. nieaktualna rewizja blokuje zapis', $staleError === 'revision_conflict', $staleError);

    // 6. Zamknięcie ręcznej transakcji.
    $close = $builder->closeTrade($userA, ['tradeId' => 'man1', 'exitPrice' => 2100, 'idempotencyKey' => 'idem-close-1'], 'test-client');
    $service->approve($userA, $close['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    $closed = null;
    foreach ($saved['trades'] as $trade) {
        if ((string) ($trade['id'] ?? '') === 'man1') {
            $closed = $trade;
        }
    }
    check('6. zamknięcie propozycji z zyskiem', $closed !== null
        && (float) $closed['result'] === 10.0
        && (float) $closed['r'] === 1.0
        && (string) $closed['exit'] === '2100'
        && \AlphaVault\TradeRules::isClosed($closed)
        && \AlphaVault\TradeRules::hasValidClosedAt($closed)
        && str_contains((string) $closed['mentor'], 'z zyskiem'), json_encode($closed));

    $partialClosedRow = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $partialClosedState = json_decode((string) ($partialClosedRow['state'] ?? ''), true);
    $partialClosedIndex = null;
    foreach ((array) ($partialClosedState['trades'] ?? []) as $index => $trade) {
        if ((string) ($trade['id'] ?? '') === 'man1') {
            $partialClosedIndex = $index;
            break;
        }
    }
    if ($partialClosedIndex !== null) {
        $partialClosedState['trades'][$partialClosedIndex] = array_replace(
            $partialClosedState['trades'][$partialClosedIndex],
            [
                'initialSize' => '0.2',
                'partials' => [[
                    'price' => '2050',
                    'pct' => 50,
                    'result' => 5.0,
                    'resultOverride' => false,
                    'at' => '2026-01-02T12:10:00Z',
                ]],
                'partialResult' => 5.0,
                'resultOverride' => null,
                'sizeUnit' => 'contracts',
                'sizeContractSize' => 1.0,
                'size' => '0.1',
                'result' => 15.0,
                'risk' => 20.0,
                'riskPct' => 2.0,
                'r' => 0.75,
            ]
        );
        $partialClosedJson = json_encode($partialClosedState, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        $db->execute(
            'UPDATE user_states SET state = ?, bytes = ?, revision = revision + 1 WHERE user_id = ?',
            [$partialClosedJson, strlen((string) $partialClosedJson), $userA]
        );
    }

    $closedExecutionProposalCode = '';
    $closedExecutionProposalMessage = '';
    try {
        $builder->updateTrade($userA, [
            'tradeId' => 'man1',
            'changes' => ['entry' => 2001],
            'idempotencyKey' => 'idem-closed-trade-update',
        ], 'test-client');
    } catch (ProposalException $err) {
        $closedExecutionProposalCode = $err->errorCode;
        $closedExecutionProposalMessage = $err->getMessage();
    }
    check(
        '6a. propozycja korekty wykonania zamkniętej transakcji kieruje do update_trade',
        $closedExecutionProposalCode === 'closed_trade_proposal_unsupported'
        && str_contains($closedExecutionProposalMessage, 'update_trade'),
        $closedExecutionProposalCode . '/' . $closedExecutionProposalMessage
    );

    $partialReviewProposal = $builder->updateTrade($userA, [
        'tradeId' => 'man1',
        'changes' => ['note' => 'Recenzja zamkniętej transakcji częściowej'],
        'idempotencyKey' => 'idem-closed-partial-review',
    ], 'test-client');
    $partialReviewFields = array_column((array) ($partialReviewProposal['diff'] ?? []), 'field');
    check(
        '6a1. propozycja recenzji nie deklaruje przeliczonego wyniku ani R',
        !in_array('result', $partialReviewFields, true) && !in_array('r', $partialReviewFields, true)
    );
    $service->approve($userA, $partialReviewProposal['proposalId'], $userA);
    $partialReviewSavedRow = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $partialReviewSaved = json_decode((string) ($partialReviewSavedRow['state'] ?? ''), true);
    $partialReviewTrade = null;
    foreach ((array) ($partialReviewSaved['trades'] ?? []) as $trade) {
        if ((string) ($trade['id'] ?? '') === 'man1') {
            $partialReviewTrade = $trade;
            break;
        }
    }
    check(
        '6a2. recenzja zamkniętej transakcji częściowej nie zmienia jej wykonania',
        ($partialReviewTrade['note'] ?? '') === 'Recenzja zamkniętej transakcji częściowej'
        && (float) ($partialReviewTrade['result'] ?? 0) === 15.0
        && ($partialReviewTrade['r'] ?? null) === 0.75
        && (float) ($partialReviewTrade['partialResult'] ?? 0) === 5.0
        && ($partialReviewTrade['size'] ?? null) === '0.1'
        && (float) ($partialReviewTrade['sizeContractSize'] ?? 0) === 1.0
    );

    $importedForMetadata = null;
    foreach ((array) ($partialReviewSaved['trades'] ?? []) as $trade) {
        if ((string) ($trade['id'] ?? '') === 'ex1') {
            $importedForMetadata = $trade;
            break;
        }
    }
    $importedMetadataAfter = array_replace((array) $importedForMetadata, ['sizeContractSize' => 0.01]);
    $importedMetadataError = expectError(fn () => $service->create(
        $userA,
        'test-client',
        'trade_update',
        'trade:ex1',
        $importedForMetadata,
        $importedMetadataAfter,
        'idem-imported-contract-change'
    ));
    check(
        '6a3. propozycja nie zmienia snapshotu jednostki transakcji importowanej',
        $importedMetadataError === 'exchange_data_readonly',
        $importedMetadataError
    );

    $breakEvenProposal = $builder->closeTrade($userA, [
        'tradeId' => 'man2', 'exitPrice' => 2000, 'idempotencyKey' => 'idem-close-be-1',
    ], 'test-client');
    $service->approve($userA, $breakEvenProposal['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    $breakEvenTrade = null;
    foreach ($saved['trades'] as $trade) {
        if ((string) ($trade['id'] ?? '') === 'man2') {
            $breakEvenTrade = $trade;
        }
    }
    check('6b. break-even w propozycji ma neutralny komentarz', $breakEvenTrade !== null
        && (float) $breakEvenTrade['result'] === 0.0
        && (float) $breakEvenTrade['r'] === 0.0
        && (string) $breakEvenTrade['exit'] === '2000'
        && str_contains((string) $breakEvenTrade['mentor'], 'zero (break-even)')
        && !str_contains((string) $breakEvenTrade['mentor'], 'zyskiem'), json_encode($breakEvenTrade));

    $shortClose = $builder->closeTrade($userA, [
        'tradeId' => 'man3', 'exitPrice' => 1900, 'idempotencyKey' => 'idem-close-short-1',
    ], 'test-client');
    $service->approve($userA, $shortClose['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    $shortClosedTrade = null;
    foreach ($saved['trades'] as $trade) {
        if ((string) ($trade['id'] ?? '') === 'man3') {
            $shortClosedTrade = $trade;
        }
    }
    check('6c. propozycja zamknięcia short alias liczy wynik jako zysk', $shortClosedTrade !== null
        && (float) $shortClosedTrade['result'] === 10.0
        && (string) $shortClosedTrade['exit'] === '1900'
        && \AlphaVault\TradeRules::hasValidClosedAt($shortClosedTrade), json_encode($shortClosedTrade));

    // 7. Zamknięcie transakcji giełdowej odrzucone.
    $exchangeClose = expectError(fn () => $builder->closeTrade($userA, ['tradeId' => 'ex1', 'exitPrice' => 130, 'idempotencyKey' => 'idem-close-ex'], 'test-client'));
    check('7. import giełdowy nie do zamknięcia', $exchangeClose === 'exchange_data_readonly', $exchangeClose);

    // 8. Recenzja transakcji giełdowej nie zmienia pól finansowych.
    $review = $builder->tradeReview($userA, ['tradeId' => 'ex1', 'note' => 'Recenzja agenta', 'grade' => 'B', 'idempotencyKey' => 'idem-review-1'], 'test-client');
    $service->approve($userA, $review['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    $entryAfter = 0.0;
    foreach ($saved['trades'] as $trade) {
        if ((string) ($trade['id'] ?? '') === 'ex1') {
            $entryAfter = (float) $trade['entry'];
        }
    }
    check('8. recenzja w osobnym obszarze', $entryAfter === 100.0 && ($saved['tradeReviews']['ex1']['note'] ?? '') === 'Recenzja agenta', 'entry=' . $entryAfter);

    // 9. Ochrona pól finansowych.
    $forbidden = expectError(fn () => $builder->tradeReview($userA, ['tradeId' => 'ex1', 'entry' => 111, 'idempotencyKey' => 'idem-review-2'], 'test-client'));
    $forbidden2 = expectError(fn () => $builder->createTrade($userA, ['pair' => 'BTC/USDT', 'dir' => 'long', 'entry' => 1, 'size' => 1, 'balance' => 999, 'idempotencyKey' => 'idem-trade-2'], 'test-client'));
    check('9. entry i balance odrzucone', $forbidden === 'exchange_data_readonly' && $forbidden2 === 'exchange_data_readonly', $forbidden . '/' . $forbidden2);

    // 10. Plan dnia bez automatycznego approvedAt.
    $plan = $builder->saveDayPlan($userA, ['date' => $today, 'market' => 'BTC', 'bias' => 'long', 'why' => 'Test planu', 'riskPercent' => 2, 'maxTrades' => 3, 'levels' => [['type' => 'support', 'price' => 60000, 'note' => 'Wsparcie']], 'idempotencyKey' => 'idem-plan-1'], 'test-client');
    $service->approve($userA, $plan['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    check(
        '10. plan zapisany bez approvedAt i poziomy round-trip',
        ($saved['plans'][$today]['market'] ?? '') === 'BTC'
        && ($saved['plans'][$today]['approvedAt'] ?? null) === null
        && ($saved['plans'][$today]['risk'] ?? '') === '2%'
        && ($saved['plans'][$today]['levels'][0]['type'] ?? '') === 'Wsparcie'
        && ($saved['plans'][$today]['levels'][0]['price'] ?? '') === '60000'
        && ($saved['plans'][$today]['levels'][0]['value'] ?? '') === '60000',
        json_encode($saved['plans'][$today] ?? null)
    );

    $globalPlanWhy = 'Propozycja planu globalnego';
    $globalProposal = $builder->saveDayPlan($userA, [
        'date' => 'global',
        'market' => 'BTC',
        'why' => $globalPlanWhy,
        'idempotencyKey' => 'idem-plan-global-proposal',
    ], 'test-client');
    $globalTargetId = preg_match('/^plan:global#(.+)$/', (string) ($globalProposal['target'] ?? ''), $targetMatch) === 1
        ? $targetMatch[1]
        : '';
    $beforeGlobalApprovalRow = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $beforeGlobalApproval = json_decode((string) $beforeGlobalApprovalRow['state'], true);
    $preApprovalGlobalMatches = array_values(array_filter(
        DayPlanRecords::forDate($beforeGlobalApproval, 'global'),
        static fn (array $record): bool => $record['id'] === $globalTargetId
    ));
    $service->approve($userA, $globalProposal['proposalId'], $userA);
    $globalPlanRow = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $globalPlanRow['state'], true);
    $globalPlanRecords = DayPlanRecords::forDate($saved, 'global');
    $globalPlanMatches = array_values(array_filter(
        $globalPlanRecords,
        static fn (array $record): bool => $record['id'] === $globalTargetId
    ));
    check(
        '10a0. proposal planu globalnego czeka na approval i zapisuje się po zatwierdzeniu',
        $globalTargetId !== ''
        && $globalProposal['target'] === 'plan:global#' . $globalTargetId
        && $preApprovalGlobalMatches === []
        && count($globalPlanMatches) === 1
        && ($globalPlanMatches[0]['date'] ?? '') === 'global'
        && ($globalPlanMatches[0]['plan']['why'] ?? '') === $globalPlanWhy
        && ($globalPlanMatches[0]['plan']['market'] ?? '') === 'BTC',
        json_encode(['target' => $globalProposal['target'] ?? null, 'plans' => $globalPlanRecords])
    );

    $primaryPlanId = (string) $saved['plans'][$today]['id'];
    $saved['plans'][$today . '#plan-eth'] = [
        'id' => 'plan-eth', 'date' => $today, 'market' => 'ETH', 'markets' => ['ETH'],
        'bias' => 'long', 'approvedAt' => null,
    ];
    $multiJson = json_encode($saved, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    $db->execute(
        'UPDATE user_states SET state = ?, bytes = ?, revision = revision + 1 WHERE user_id = ?',
        [$multiJson, strlen($multiJson), $userA]
    );
    $legacyProposal = $service->create(
        $userA,
        'test-client',
        'day_plan',
        'plan:' . $today,
        $saved['plans'][$today],
        array_merge($saved['plans'][$today], ['why' => 'Stara niejednoznaczna propozycja']),
        'idem-legacy-plan'
    );
    $legacyApprovalError = expectError(fn () => $service->approve($userA, $legacyProposal['proposalId'], $userA));
    check('10a. zatwierdzenie starej propozycji nie wybiera planu', $legacyApprovalError === 'plan_id_required', $legacyApprovalError);
    $ambiguousPlan = expectError(fn () => $builder->saveDayPlan($userA, [
        'date' => $today, 'why' => 'Nie wybieraj niejawnie', 'idempotencyKey' => 'idem-plan-ambiguous',
    ], 'test-client'));
    check('10b. propozycja planu wymaga planId przy duplikacie', $ambiguousPlan === 'plan_id_required', $ambiguousPlan);
    $targetedPlan = $builder->saveDayPlan($userA, [
        'date' => $today, 'planId' => $primaryPlanId, 'why' => 'Zmiana wskazanego planu',
        'idempotencyKey' => 'idem-plan-targeted',
    ], 'test-client');
    $service->approve($userA, $targetedPlan['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    check(
        '10c. zatwierdzenie propozycji zachowuje drugi plan',
        count(DayPlanRecords::forDate($saved, $today)) === 2
        && ($saved['plans'][$today]['id'] ?? '') === $primaryPlanId
        && ($saved['plans'][$today]['why'] ?? '') === 'Zmiana wskazanego planu'
        && ($saved['plans'][$today . '#plan-eth']['id'] ?? '') === 'plan-eth',
        json_encode(array_keys($saved['plans']))
    );

    $collisionPlanDate = (new DateTimeImmutable('2 days ago', Dates::tz()))->format('Y-m-d');
    $collisionPlanProposal = $service->create(
        $userA,
        'test-client',
        'day_plan',
        'plan:' . $collisionPlanDate . '#' . $primaryPlanId,
        null,
        array_merge($saved['plans'][$today], ['id' => $primaryPlanId, 'date' => $collisionPlanDate]),
        'idem-day-plan-id-conflict'
    );
    $collisionPlanError = expectError(
        fn () => $service->approve($userA, $collisionPlanProposal['proposalId'], $userA)
    );
    check('10c1. propozycja nie może ponownie użyć ID planu z innej daty', $collisionPlanError === 'plan_id_conflict');

    // 10d. write_op dla plan.create zapisuje dokładne ID z podglądu.
    // MySQL JSON może zmienić kolejność kluczy obiektów po round-trip.
    $proposalDate = (new DateTimeImmutable('yesterday', Dates::tz()))->format('Y-m-d');
    $writeArgs = ['date' => $proposalDate, 'market' => 'SOL', 'bias' => 'long'];
    $writeEngine = new WriteEngine($db, $config);
    $preview = $writeEngine->preview($userA, $saved, 'plan.create', $writeArgs);
    $writeStateRow = $db->queryOne('SELECT revision FROM user_states WHERE user_id = ?', [$userA]);
    $writeRevision = (int) ($writeStateRow['revision'] ?? 0);
    $writePlanProposal = $service->create(
        $userA,
        'test-client',
        'write_op',
        $preview['target'],
        $preview['before'],
        [
            'op' => 'plan.create',
            'args' => $writeArgs,
            'plannedState' => $preview['state'],
            'plannedPreview' => [
                'before' => $preview['before'],
                'after' => $preview['after'],
                'target' => $preview['target'],
            ],
        ],
        'idem-write-op-plan-create',
        null,
        $preview['after'],
        $writeRevision,
        \AlphaVault\Mcp\Support\RecordDiff::stateBetween($saved, $preview['state'])
    );
    $writePlanCode = $service->issueApprovalCode($userA, $writePlanProposal['proposalId'])['code'];
    $service->approveWithCode(
        $userA,
        $writePlanProposal['proposalId'],
        $writePlanProposal['diffHash'],
        $writePlanCode,
        'idem-write-op-plan-decision',
        'test-client'
    );
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    [$targetDate, $targetId] = array_pad(explode('#', substr($preview['target'], 5), 2), 2, '');
    $savedPlan = null;
    foreach (DayPlanRecords::forDate($saved, $proposalDate) as $record) {
        if ($record['id'] === $targetId) {
            $savedPlan = $record['plan'];
            break;
        }
    }
    check(
        '10d. plan.create zatwierdza id wskazane w podglądzie i target',
        str_starts_with($preview['target'], 'plan:' . $proposalDate . '#')
        && $targetId !== ''
        && $targetId === ($preview['after']['id'] ?? null)
        && $savedPlan !== null
        && ($savedPlan['market'] ?? '') === 'SOL'
        && $targetDate === $proposalDate,
        json_encode(['target' => $preview['target'], 'saved' => $savedPlan])
    );

    // 10d1. Direct plan CRUD, kosz i restore obsługują globalny plan.
    $globalCreate = $writeEngine->apply($userA, $saved, 'plan.create', [
        'date' => 'global', 'market' => 'BTC', 'bias' => 'long', 'why' => 'MCP global lifecycle',
    ]);
    $globalState = $globalCreate['state'];
    $globalPlanId = (string) ($globalCreate['after']['id'] ?? '');
    $globalRecords = DayPlanRecords::forDate($globalState, 'global');
    $globalRecordsForId = array_values(array_filter(
        $globalRecords,
        static fn (array $record): bool => ($record['id'] ?? '') === $globalPlanId
    ));
    $globalUpdate = $writeEngine->apply($userA, $globalState, 'plan.update', [
        'date' => 'global', 'planId' => $globalPlanId, 'changes' => ['why' => 'MCP global updated'],
    ]);
    $globalApprove = $writeEngine->apply($userA, $globalUpdate['state'], 'plan.approve', [
        'date' => 'global', 'planId' => $globalPlanId,
    ]);
    $globalDelete = $writeEngine->apply($userA, $globalApprove['state'], 'plan.delete', [
        'date' => 'global', 'planId' => $globalPlanId,
    ]);
    $globalTrashId = (string) ($globalDelete['result']['trashId'] ?? '');
    $globalTrashItem = null;
    foreach (($globalDelete['state']['trash'] ?? []) as $item) {
        if (($item['id'] ?? '') === $globalTrashId) {
            $globalTrashItem = $item;
            break;
        }
    }
    check(
        '10d1. global plan create/update/approve/delete trafia do kosza',
        $globalPlanId !== ''
        && count($globalRecordsForId) === 1
        && ($globalRecordsForId[0]['date'] ?? '') === 'global'
        && ($globalUpdate['after']['why'] ?? '') === 'MCP global updated'
        && !empty($globalApprove['after']['approvedAt'])
        && !array_filter(
            DayPlanRecords::forDate($globalDelete['state'], 'global'),
            static fn (array $record): bool => ($record['id'] ?? '') === $globalPlanId
        )
        && ($globalTrashItem['kind'] ?? '') === 'plan'
        && ($globalTrashItem['record']['date'] ?? '') === 'global',
        json_encode(['id' => $globalPlanId, 'trash' => $globalTrashItem])
    );

    $conflictState = $globalDelete['state'];
    $conflictKey = 'global#e2e-conflict-' . $globalPlanId;
    $conflictState['plans'][$conflictKey] = [
        'id' => $globalPlanId, 'date' => 'global', 'market' => 'ETH', 'bias' => 'short',
    ];
    $globalRestoreConflict = 'none';
    try {
        $writeEngine->apply($userA, $conflictState, 'restore.record', ['trashId' => $globalTrashId]);
    } catch (\AlphaVault\Mcp\Write\WriteException $error) {
        $globalRestoreConflict = $error->errorCode;
    }
    $trashPreservedOnConflict = count(array_filter(
        $conflictState['trash'] ?? [],
        static fn (array $item): bool => ($item['id'] ?? '') === $globalTrashId
    )) === 1;
    check(
        '10d2. global restore odrzuca kolizję ID i zachowuje kosz',
        $globalRestoreConflict === 'restore_conflict' && $trashPreservedOnConflict,
        $globalRestoreConflict
    );
    unset($conflictState['plans'][$conflictKey]);
    $globalRestore = $writeEngine->apply($userA, $conflictState, 'restore.record', ['trashId' => $globalTrashId]);
    $restoredGlobalRecords = DayPlanRecords::forDate($globalRestore['state'], 'global');
    $restoredGlobalRecordsForId = array_values(array_filter(
        $restoredGlobalRecords,
        static fn (array $record): bool => ($record['id'] ?? '') === $globalPlanId
    ));
    check(
        '10d3. global plan przywraca się z kosza',
        count($restoredGlobalRecordsForId) === 1
        && ($restoredGlobalRecordsForId[0]['id'] ?? '') === $globalPlanId
        && ($restoredGlobalRecordsForId[0]['plan']['why'] ?? '') === 'MCP global updated'
        && !array_filter(
            $globalRestore['state']['trash'] ?? [],
            static fn (array $item): bool => ($item['id'] ?? '') === $globalTrashId
        ),
        json_encode($restoredGlobalRecords)
    );

    // 10e. Hash i diff write_op obejmują także zmiany uboczne poza rekordem.
    $accountCreateProposal = static function (string $name, string $key) use ($db, $config, $service, $userA): array {
        $stateRow = $db->queryOne('SELECT state, revision FROM user_states WHERE user_id = ?', [$userA]);
        $baseState = json_decode((string) ($stateRow['state'] ?? ''), true);
        $baseState = is_array($baseState) ? $baseState : [];
        $revision = (int) ($stateRow['revision'] ?? 0);
        $args = ['name' => $name, 'start' => 1000, 'primary' => true];
        $engine = new WriteEngine($db, $config);
        $plan = $engine->preview($userA, $baseState, 'account.create', $args);
        return $service->create(
            $userA,
            'test-client',
            'write_op',
            $plan['target'],
            $plan['before'],
            [
                'op' => 'account.create',
                'args' => $args,
                'plannedState' => $plan['state'],
                'plannedPreview' => [
                    'before' => $plan['before'],
                    'after' => $plan['after'],
                    'target' => $plan['target'],
                ],
            ],
            $key,
            ['op' => 'account.create', 'args' => $args],
            $plan['after'],
            $revision,
        \AlphaVault\Mcp\Support\RecordDiff::stateBetween($baseState, $plan['state'])
        );
    };
    $primaryOne = $accountCreateProposal('WriteOp Primary 1', 'idem-write-account-primary-1');
    $service->approve($userA, $primaryOne['proposalId'], $userA);
    $primaryTwo = $accountCreateProposal('WriteOp Primary 2', 'idem-write-account-primary-2');
    $hasStateAccountsDiff = false;
    foreach (($primaryTwo['diff'] ?? []) as $change) {
        if (($change['field'] ?? '') === 'state.accounts') {
            $hasStateAccountsDiff = true;
        }
    }
    $service->approve($userA, $primaryTwo['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    $primaryFlags = [];
    foreach (($saved['accounts'] ?? []) as $account) {
        if (in_array(($account['name'] ?? ''), ['WriteOp Primary 1', 'WriteOp Primary 2'], true)) {
            $primaryFlags[$account['name']] = (bool) ($account['primary'] ?? false);
        }
    }
    check(
        '10e. write_op ujawnia i zatwierdza skutki uboczne flagi primary',
        $hasStateAccountsDiff
        && ($primaryFlags['WriteOp Primary 1'] ?? true) === false
        && ($primaryFlags['WriteOp Primary 2'] ?? false) === true,
        json_encode(['diff' => $primaryTwo['diff'] ?? [], 'primary' => $primaryFlags])
    );

    // 11. Check-in i score.
    $checkin = $builder->saveCheckin($userA, ['mood' => 'Spokój', 'energy' => 4, 'note' => 'Dobry sen', 'idempotencyKey' => 'idem-checkin-1'], 'test-client');
    $service->approve($userA, $checkin['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    $todayCheckin = $saved['checkins'][0] ?? null;
    check('11. check-in score zgodny z UI', $todayCheckin !== null && (int) $todayCheckin['score'] === 70, json_encode($todayCheckin));

    // 12. Setup: dodanie i edycja.
    $setup = $builder->saveSetup($userA, ['name' => 'Nowy setup', 'rules' => ['Zasada 1', 'Zasada 2'], 'tf' => 'H4', 'grade' => 'A', 'idempotencyKey' => 'idem-setup-1'], 'test-client');
    $service->approve($userA, $setup['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    $found = array_values(array_filter($saved['setups'], static fn (array $s): bool => ($s['name'] ?? '') === 'Nowy setup'));
    check('12. setup dodany', count($found) === 1 && count($found[0]['rules']) === 2, json_encode($found));

    // 13. Prop challenge: dodanie.
    $prop = $builder->savePropChallenge($userA, ['name' => 'FTMO Test', 'templateId' => 'ftmo-2step', 'account' => 'Main', 'accountSize' => 10000, 'startBalance' => 10000, 'startDate' => $today, 'endDate' => $today, 'idempotencyKey' => 'idem-prop-1'], 'test-client');
    $service->approve($userA, $prop['proposalId'], $userA);
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $saved = json_decode((string) $row['state'], true);
    $challenge = $saved['prop']['challenges'][0] ?? null;
    check('13. prop challenge dodany', $challenge !== null && ($challenge['name'] ?? '') === 'FTMO Test' && ($challenge['templateId'] ?? '') === 'ftmo-2step', json_encode($challenge));

    // 14. Izolacja użytkowników.
    $foreign = $builder->saveCheckin($userA, ['mood' => 'Spokój', 'energy' => 3, 'idempotencyKey' => 'idem-foreign-1'], 'test-client');
    $foreignError = expectError(fn () => $service->approve($userB, $foreign['proposalId'], $userB));
    check('14. obca propozycja niedostępna', $foreignError === 'not_found', $foreignError);

    $sparseState = ['trades' => [[
        'id' => 'sparse_noop_trade', 'pair' => 'BTC/USDT', 'dir' => 'l',
        'entry' => '100', 'exit' => 'otwarta', 'sl' => 'brak', 'tp' => '—', 'size' => '1',
        'result' => null, 'r' => null, 'date' => gmdate('c'), 'source' => 'Ręcznie', 'note' => 'bez zmian',
    ]]];
    $sparseJson = json_encode($sparseState, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    $db->execute(
        'UPDATE user_states SET state = ?, revision = 1, bytes = ? WHERE user_id = ?',
        [$sparseJson, strlen((string) $sparseJson), $userB]
    );
    $noOpWrite = (new WriteEngine($db, $config))->execute(
        $userB,
        'trade.update',
        ['tradeId' => 'sparse_noop_trade', 'changes' => ['note' => 'bez zmian']],
        1,
        'sparse-no-op-1',
        $userB
    );
    $sparseAfter = $db->queryOne('SELECT state, revision FROM user_states WHERE user_id = ?', [$userB]);
    $sparsePersistedState = json_decode((string) $sparseAfter['state'], true);
    check(
        '14b. MCP no-op na rzadkim stanie nie dopisuje kontenerów ani rewizji',
        (int) $noOpWrite['revision'] === 1
        && $noOpWrite['changes'] === []
        && (int) $sparseAfter['revision'] === 1
        && is_array($sparsePersistedState)
        && \AlphaVault\Mcp\Support\RecordDiff::sameValue($sparsePersistedState, $sparseState)
    );

    // 14c. Zatwierdzenie screenów po round-trip mapy kluczy przez MySQL JSON.
    $screenBefore = 'data:image/png;base64,AAEC';
    $screenAfter = 'data:image/png;base64,AQID';
    $screenTradeId = 'write-op-screen-order';
    $screenState = ['trades' => [[
        'id' => $screenTradeId,
        'pair' => 'BTC/USDT',
        'dir' => 'l',
        'entry' => '100',
        'exit' => 'otwarta',
        'sl' => '95',
        'tp' => '110',
        'size' => '1',
        'result' => null,
        'r' => null,
        'date' => gmdate('c'),
        'source' => 'Ręcznie',
        'note' => 'screen order',
        'screens' => ['before' => $screenBefore],
    ]]];
    $screenStateJson = json_encode($screenState, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    $db->execute(
        'UPDATE user_states SET state = ?, revision = 2, bytes = ? WHERE user_id = ?',
        [$screenStateJson, strlen((string) $screenStateJson), $userB]
    );
    $screenArgs = ['tradeId' => $screenTradeId, 'position' => 'after', 'dataUrl' => $screenAfter];
    $screenEngine = new WriteEngine($db, $config);
    $screenPreview = $screenEngine->preview($userB, $screenState, 'screenshot.add', $screenArgs);
    $screenProposal = $service->create(
        $userB,
        'test-client',
        'write_op',
        $screenPreview['target'],
        $screenPreview['before'],
        [
            'op' => 'screenshot.add',
            'args' => $screenArgs,
            'plannedState' => $screenPreview['state'],
            'plannedPreview' => [
                'before' => $screenPreview['before'],
                'after' => $screenPreview['after'],
                'target' => $screenPreview['target'],
            ],
        ],
        'idem-write-op-screen-order',
        null,
        $screenPreview['after'],
        2,
        \AlphaVault\Mcp\Support\RecordDiff::stateBetween($screenState, $screenPreview['state'])
    );
    $screenCode = $service->issueApprovalCode($userB, $screenProposal['proposalId'])['code'];
    $screenApproval = $service->approveWithCode(
        $userB,
        $screenProposal['proposalId'],
        $screenProposal['diffHash'],
        $screenCode,
        'idem-write-op-screen-decision',
        'test-client'
    );
    $screenSavedRow = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userB]);
    $screenSavedState = json_decode((string) $screenSavedRow['state'], true);
    $screenSavedTrade = null;
    foreach (($screenSavedState['trades'] ?? []) as $trade) {
        if (($trade['id'] ?? '') === $screenTradeId) {
            $screenSavedTrade = $trade;
            break;
        }
    }
    check(
        '14c. screenshot.add zatwierdza snapshot mimo zmiany kolejności kluczy JSON',
        ($screenApproval['status'] ?? '') === 'approved'
        && ($screenSavedTrade['screens']['before'] ?? null) === $screenBefore
        && ($screenSavedTrade['screens']['after'] ?? null) === $screenAfter
    );

    // 15. Wygaśnięcie propozycji.
    $expiring = $builder->saveCheckin($userA, ['mood' => 'Skupienie', 'energy' => 3, 'idempotencyKey' => 'idem-expire-1'], 'test-client');
    $db->execute('UPDATE mcp_proposals SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [$expiring['proposalId']]);
    $expiredError = expectError(fn () => $service->approve($userA, $expiring['proposalId'], $userA));
    check('15. wygasła propozycja odrzucona', $expiredError === 'proposal_expired', $expiredError);

    // 16. PropChallengeService: pusty challenge i trailing.
    $engine = new PropChallengeService();
    $empty = $engine->compute(['id' => 'c1', 'name' => 'Empty', 'account' => 'Main', 'currency' => 'USD', 'accountSize' => 10000, 'startBalance' => 10000, 'targetPct' => 10, 'dailyLossPct' => 5, 'maxLossPct' => 10, 'drawdownType' => 'static', 'dailyBasis' => 'initial', 'minDays' => 0, 'startDate' => '2026-11-01', 'endDate' => '2026-11-30'], [], new \DateTimeImmutable('2026-11-12 12:00:00', Dates::tz()));
    $trailing = $engine->compute(['id' => 'c2', 'name' => 'Trail', 'account' => 'Main', 'currency' => 'USD', 'accountSize' => 10000, 'startBalance' => 10000, 'targetPct' => 10, 'dailyLossPct' => 5, 'maxLossPct' => 10, 'drawdownType' => 'trailing', 'dailyBasis' => 'initial', 'minDays' => 0, 'startDate' => '2026-11-01', 'endDate' => '2026-11-30'], [
        ['date' => '2026-11-03T10:00:00Z', 'result' => 500, 'account' => 'Main'],
        ['date' => '2026-11-04T10:00:00Z', 'result' => -1200, 'account' => 'Main'],
    ], new \DateTimeImmutable('2026-11-12 12:00:00', Dates::tz()));
    check('16. silnik prop: pusty i trailing', $empty['n'] === 0 && $empty['status'] === 'active' && $trailing['maxDrawdownAmount'] === 1200.0 && $trailing['peak'] === 10500.0, json_encode([$empty['status'], $trailing['maxDrawdownAmount'], $trailing['peak']]));

    // 16b. Klucze propozycji i decyzji są case-sensitive.
    $caseProposalKey = 'Case-Proposal-' . bin2hex(random_bytes(4));
    $caseProposalA = $builder->saveCheckin($userA, [
        'mood' => 'Nuda', 'energy' => 2, 'idempotencyKey' => $caseProposalKey,
    ], 'test-client');
    $caseProposalB = $builder->saveCheckin($userA, [
        'mood' => 'Spokój', 'energy' => 4, 'idempotencyKey' => strtolower($caseProposalKey),
    ], 'test-client');
    $caseDecisionKey = 'Case-Decision-' . bin2hex(random_bytes(4));
    $caseRejectA = $service->rejectWithKey($userA, $caseProposalA['proposalId'], $caseDecisionKey, 'test-client');
    $caseRejectB = $service->rejectWithKey($userA, $caseProposalB['proposalId'], strtolower($caseDecisionKey), 'test-client');
    check('16b. klucze propozycji i decyzji różnią wielkość liter', $caseProposalA['proposalId'] !== $caseProposalB['proposalId']
        && ($caseRejectA['status'] ?? '') === 'rejected'
        && ($caseRejectB['status'] ?? '') === 'rejected');

    // 17. Podanie nieaktywnego kodu nie pozwala ominąć jego wydania z panelu.
    $codeProposal = $builder->saveCheckin($userA, ['mood' => 'Spokój', 'energy' => 3, 'idempotencyKey' => 'idem-code-checkin-1'], 'test-client');
    $inactiveCode = expectError(fn () => $service->approveWithCode($userA, $codeProposal['proposalId'], $codeProposal['diffHash'], 'ABCD-EFGH', 'idem-decision-1', 'test-client'));
    check('17. nieaktywny kod blokuje zatwierdzenie', $inactiveCode === 'confirmation_required', $inactiveCode);

    // 18. Kod jednorazowy: błędny kod i limit prób.
    $issued = $service->issueApprovalCode($userA, $codeProposal['proposalId']);
    check('18. kod ma format XXXXX-XXXX', (bool) preg_match('/^[A-Z2-9]{4}-[A-Z2-9]{4}$/', (string) ($issued['code'] ?? '')), (string) ($issued['code'] ?? ''));
    $wrongCode = expectError(fn () => $service->approveWithCode($userA, $codeProposal['proposalId'], $codeProposal['diffHash'], 'ZZZZ-ZZZZ', 'idem-decision-1', 'test-client'));
    check('18b. błędny kod odrzucony', $wrongCode === 'invalid_confirmation', $wrongCode);

    // 19. Zły diffHash blokuje zapis.
    $wrongHash = expectError(fn () => $service->approveWithCode($userA, $codeProposal['proposalId'], str_repeat('a', 64), $issued['code'], 'idem-decision-1', 'test-client'));
    check('19. zły diffHash odrzucony', $wrongHash === 'diff_mismatch', $wrongHash);

    // 20. Poprawne zatwierdzenie i idempotentne powtórzenie.
    $approvedByMcp = $service->approveWithCode($userA, $codeProposal['proposalId'], $codeProposal['diffHash'], $issued['code'], 'idem-decision-1', 'test-client');
    $replayed = $service->approveWithCode($userA, $codeProposal['proposalId'], $codeProposal['diffHash'], $issued['code'], 'idem-decision-1', 'test-client');
    $db->execute(
        'UPDATE mcp_proposals SET decision_hash = NULL, decision_result_json = NULL WHERE id = ?',
        [$codeProposal['proposalId']]
    );
    $legacyReplay = $service->approveWithCode(
        $userA,
        $codeProposal['proposalId'],
        $codeProposal['diffHash'],
        $issued['code'],
        'idem-decision-1',
        'test-client'
    );
    $migratedLegacyDecision = $db->queryOne(
        'SELECT decision_hash FROM mcp_proposals WHERE id = ?',
        [$codeProposal['proposalId']]
    );
    $changedApproval = expectError(fn () => $service->approveWithCode(
        $userA,
        $codeProposal['proposalId'],
        str_repeat('b', 64),
        $issued['code'],
        'idem-decision-1',
        'test-client'
    ));
    $reusedCode = expectError(fn () => $service->approveWithCode($userA, $codeProposal['proposalId'], $codeProposal['diffHash'], $issued['code'], 'idem-decision-2', 'test-client'));
    $row = $db->queryOne('SELECT state, revision FROM user_states WHERE user_id = ?', [$userA]);
    $savedState = json_decode((string) $row['state'], true);
    $todayCheckin = $savedState['checkins'][0] ?? null;
    check('20. zatwierdzenie kodem i idempotencja decyzji', ($approvedByMcp['status'] ?? '') === 'approved'
        && ($replayed['duplicate'] ?? false) === true
        && ($legacyReplay['duplicate'] ?? false) === true
        && ($legacyReplay['revision'] ?? null) === ($approvedByMcp['revision'] ?? null)
        && ($legacyReplay['kind'] ?? null) === ($approvedByMcp['kind'] ?? null)
        && ($legacyReplay['target'] ?? null) === ($approvedByMcp['target'] ?? null)
        && ($legacyReplay['diffHash'] ?? null) === ($approvedByMcp['diffHash'] ?? null)
        && (string) ($migratedLegacyDecision['decision_hash'] ?? '') !== ''
        && $changedApproval === 'idempotency_conflict'
        && $reusedCode === 'proposal_closed'
        && (int) $todayCheckin['energy'] === 3, json_encode([$approvedByMcp, $replayed, $reusedCode]));

    // 20b. Warstwa narzędzi wymaga confirmed; usługa akceptuje tę ścieżkę bez kodu.
    $chatProposal = $builder->saveCheckin($userA, ['mood' => 'Nuda', 'energy' => 3, 'idempotencyKey' => 'idem-chat-checkin-1'], 'test-client');
    $chatApproved = $service->approveWithCode($userA, $chatProposal['proposalId'], $chatProposal['diffHash'], null, 'idem-chat-decision-1', 'test-client');
    $db->execute(
        'UPDATE mcp_proposals SET decision_hash = NULL, decision_result_json = NULL WHERE id = ?',
        [$chatProposal['proposalId']]
    );
    $legacyChatReplay = $service->approveWithCode(
        $userA,
        $chatProposal['proposalId'],
        $chatProposal['diffHash'],
        null,
        'idem-chat-decision-1',
        'test-client'
    );
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $chatState = json_decode((string) $row['state'], true);
    $chatCheckin = $chatState['checkins'][0] ?? null;
    check('20b. confirmed bez kodu zatwierdza i legacy replay jest idempotentny',
        ($chatApproved['status'] ?? '') === 'approved'
        && ($legacyChatReplay['duplicate'] ?? false) === true
        && ($legacyChatReplay['revision'] ?? null) === ($chatApproved['revision'] ?? null)
        && ($legacyChatReplay['diffHash'] ?? null) === ($chatApproved['diffHash'] ?? null)
        && ($chatCheckin['mood'] ?? '') === 'Nuda', json_encode([$chatApproved, $chatCheckin]));

    // 21. Odrzucenie przez MCP i powtórzenie.
    $rejectTarget = $builder->saveCheckin($userA, ['mood' => 'Skupienie', 'energy' => 4, 'idempotencyKey' => 'idem-reject-mcp-1'], 'test-client');
    $rejected = $service->rejectWithKey($userA, $rejectTarget['proposalId'], 'idem-reject-decision-1', 'test-client');
    $rejectedReplay = $service->rejectWithKey($userA, $rejectTarget['proposalId'], 'idem-reject-decision-1', 'test-client');
    $db->execute('UPDATE mcp_proposals SET decision_hash = NULL WHERE id = ?', [$rejectTarget['proposalId']]);
    $legacyRejectedReplay = $service->rejectWithKey($userA, $rejectTarget['proposalId'], 'idem-reject-decision-1', 'test-client');
    $changedAction = expectError(fn () => $service->approveWithCode(
        $userA,
        $rejectTarget['proposalId'],
        $rejectTarget['diffHash'],
        null,
        'idem-reject-decision-1',
        'test-client'
    ));
    $statusAfterReject = $service->status($userA, $rejectTarget['proposalId']);
    check('21. odrzucenie przez MCP', ($rejected['status'] ?? '') === 'rejected'
        && ($rejectedReplay['duplicate'] ?? false) === true
        && ($legacyRejectedReplay['duplicate'] ?? false) === true
        && $changedAction === 'idempotency_conflict'
        && ($statusAfterReject['status'] ?? '') === 'rejected', json_encode([$rejected, $statusAfterReject]));

    // 22. Konto: utworzenie bez zmiany salda.
    $accountProposal = $builder->saveAccount($userA, [
        'name' => 'Konto agenta', 'exchange' => 'OKX', 'type' => 'Futures', 'currency' => 'USDT',
        'include' => true, 'primary' => false, 'lev' => '10x', 'goal' => 'Test', 'idempotencyKey' => 'idem-account-1',
    ], 'test-client');
    $accountCode = $service->issueApprovalCode($userA, $accountProposal['proposalId'])['code'];
    $service->approveWithCode($userA, $accountProposal['proposalId'], $accountProposal['diffHash'], $accountCode, 'idem-account-decision-1', 'test-client');
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $savedState = json_decode((string) $row['state'], true);
    $createdAccount = null;
    foreach ($savedState['accounts'] as $account) {
        if (($account['name'] ?? '') === 'Konto agenta') {
            $createdAccount = $account;
        }
    }
    check('22. konto utworzone z saldem 0', $createdAccount !== null
        && (float) $createdAccount['balance'] === 0.0
        && (float) $createdAccount['start'] === 0.0, json_encode($createdAccount));

    // 23. Konto: edycja nie zmienia salda i ustawia primary.
    $balanceBefore = 0.0;
    foreach ($savedState['accounts'] as $account) {
        if (($account['id'] ?? '') === ($createdAccount['id'] ?? '')) {
            $balanceBefore = (float) $account['balance'];
        }
    }
    $accountUpdate = $builder->saveAccount($userA, [
        'id' => (string) ($createdAccount['id'] ?? ''), 'name' => 'Konto agenta 2', 'primary' => true,
        'idempotencyKey' => 'idem-account-2',
    ], 'test-client');
    $updateCode = $service->issueApprovalCode($userA, $accountUpdate['proposalId'])['code'];
    $service->approveWithCode($userA, $accountUpdate['proposalId'], $accountUpdate['diffHash'], $updateCode, 'idem-account-decision-2', 'test-client');
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $savedState = json_decode((string) $row['state'], true);
    $updatedAccount = null;
    $primaryCount = 0;
    foreach ($savedState['accounts'] as $account) {
        if (!empty($account['primary'])) {
            $primaryCount++;
        }
        if (($account['id'] ?? '') === ($createdAccount['id'] ?? '')) {
            $updatedAccount = $account;
        }
    }
    check('23. edycja konta zachowuje saldo i ustawia primary', $updatedAccount !== null
        && ($updatedAccount['name'] ?? '') === 'Konto agenta 2'
        && (float) $updatedAccount['balance'] === $balanceBefore
        && $primaryCount === 1, json_encode([$updatedAccount, $primaryCount]));

    // 24. Pola finansowe konta i wpisu odrzucone.
    $accountBalance = expectError(fn () => $builder->saveAccount($userA, ['name' => 'Złe konto', 'balance' => 999, 'idempotencyKey' => 'idem-account-bad-1'], 'test-client'));
    $tradeExitPrice = expectError(fn () => $builder->createTrade($userA, ['pair' => 'BTC/USDT', 'dir' => 'long', 'entry' => 1, 'size' => 1, 'exitPrice' => 2, 'idempotencyKey' => 'idem-trade-bad-2'], 'test-client'));
    check('24. balance i exitPrice poza allowlistą', $accountBalance === 'exchange_data_readonly' && $tradeExitPrice === 'exchange_data_readonly', $accountBalance . '/' . $tradeExitPrice);

    // 25. Wpłata: historia bez zmiany salda.
    $balanceMainBefore = 0.0;
    foreach ($savedState['accounts'] as $account) {
        if (($account['name'] ?? '') === 'Main') {
            $balanceMainBefore = (float) $account['balance'];
        }
    }
    $flowProposal = $builder->saveCapitalFlow($userA, [
        'type' => 'deposit', 'amount' => 500, 'account' => 'Main', 'currency' => 'PLN',
        'fiat' => 2000, 'fx' => 1, 'note' => 'P2P test', 'idempotencyKey' => 'idem-flow-1',
    ], 'test-client');
    $flowCode = $service->issueApprovalCode($userA, $flowProposal['proposalId'])['code'];
    $service->approveWithCode($userA, $flowProposal['proposalId'], $flowProposal['diffHash'], $flowCode, 'idem-flow-decision-1', 'test-client');
    $row = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $savedState = json_decode((string) $row['state'], true);
    $flow = $savedState['flows'][0] ?? null;
    $balanceMainAfter = 0.0;
    foreach ($savedState['accounts'] as $account) {
        if (($account['name'] ?? '') === 'Main') {
            $balanceMainAfter = (float) $account['balance'];
        }
    }
    check('25. wpłata zapisana bez zmiany salda', $flow !== null
        && ($flow['type'] ?? '') === 'Wpłata'
        && (float) $flow['amount'] === 500.0
        && $balanceMainAfter === $balanceMainBefore, json_encode([$flow, $balanceMainBefore, $balanceMainAfter]));

    // 26. Aktualizacja usuniętego setupu nie wskrzesza rekordu.
    $setupForUpdate = $builder->saveSetup($userA, ['name' => 'Setup do usunięcia', 'rules' => ['Zasada A1', 'Zasada B1'], 'idempotencyKey' => 'idem-setup-del-1'], 'test-client');
    $service->approve($userA, $setupForUpdate['proposalId'], $userA);
    $stateRow = $db->queryOne('SELECT state FROM user_states WHERE user_id = ?', [$userA]);
    $stateJson = json_decode((string) $stateRow['state'], true);
    $deletedId = '';
    foreach ($stateJson['setups'] as $setup) {
        if (($setup['name'] ?? '') === 'Setup do usunięcia') {
            $deletedId = (string) $setup['id'];
        }
    }
    $staleSetup = $builder->saveSetup($userA, ['id' => $deletedId, 'name' => 'Setup do usunięcia v2', 'rules' => ['Zasada A2', 'Zasada B2'], 'idempotencyKey' => 'idem-setup-del-2'], 'test-client');
    $staleSetupCode = $service->issueApprovalCode($userA, $staleSetup['proposalId'])['code'];
    $remaining = [];
    foreach ($stateJson['setups'] as $setup) {
        if ((string) ($setup['id'] ?? '') !== $deletedId) {
            $remaining[] = $setup;
        }
    }
    $stateJson['setups'] = $remaining;
    $db->execute('UPDATE user_states SET state = ? WHERE user_id = ?', [json_encode($stateJson, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), $userA]);
    $missingTarget = expectError(fn () => $service->approveWithCode($userA, $staleSetup['proposalId'], $staleSetup['diffHash'], $staleSetupCode, 'idem-setup-del-decision-1', 'test-client'));
    check('26. usunięty setup nie jest wskrzeszany', $missingTarget === 'target_missing', $missingTarget);

    // 27. Lista oczekujących i status nie ujawniają kodu.
    $pendingItems = $service->list($userA, 'pending');
    $pendingShapeOk = true;
    foreach ($pendingItems as $item) {
        if (!array_key_exists('diffHash', $item) || array_key_exists('approval_code_hash', $item)) {
            $pendingShapeOk = false;
        }
    }
    check('27. lista propozycji bez hasha kodu', $pendingShapeOk && count($pendingItems) > 0, 'pending=' . count($pendingItems));

    // 30. Audyt.
    $auditRows = $service->auditLog($userA, 100);
    $actions = array_column($auditRows, 'action');
    $chatApprovalAudit = false;
    foreach ($auditRows as $auditRow) {
        if ((string) ($auditRow['action'] ?? '') !== 'mcp.proposal.approve') {
            continue;
        }
        $details = json_decode((string) ($auditRow['detail_json'] ?? ''), true);
        if (is_array($details) && ($details['confirmed'] ?? false) === true) {
            $chatApprovalAudit = true;
            break;
        }
    }
    check('30. audyt zawiera utworzenie, kod i zatwierdzenie', in_array('mcp.proposal.create', $actions, true)
        && in_array('mcp.proposal.code', $actions, true)
        && in_array('mcp.proposal.approve', $actions, true)
        && $chatApprovalAudit, implode(', ', array_unique($actions)));
} catch (\Throwable $err) {
    $fail++;
    echo 'FAIL  wyjątek testu  · ' . $err->getMessage() . "\n";
    echo $err->getTraceAsString() . "\n";
} finally {
    foreach ($ids as $id) {
        try {
            $db->execute('DELETE FROM audit_log WHERE user_id = ?', [$id]);
            $db->execute('DELETE FROM users WHERE id = ?', [$id]);
        } catch (\Throwable) {
            // Sprzątanie nie może maskować wyników.
        }
    }
}

echo "\n{$pass} PASS, {$fail} FAIL\n";
exit($fail === 0 ? 0 : 1);
