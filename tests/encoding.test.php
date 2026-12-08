<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/app/Encoding.php';

use AlphaVault\Encoding;

$failed = 0;

function check(bool $ok, string $label, string $detail = ''): void
{
    global $failed;
    echo ($ok ? 'PASS' : 'FAIL') . '  ' . $label . ($detail !== '' ? ' - ' . $detail : '') . "\n";
    if (!$ok) {
        $failed++;
    }
}

/** Tworzy mojibake: bajty UTF-8 odczytane jako Windows-1250. */
function mojibake(string $text): string
{
    if (!function_exists('iconv')) {
        fwrite(STDERR, "Brak rozszerzenia iconv.\n");
        exit(1);
    }
    $broken = @iconv('CP1250', 'UTF-8', $text);
    if (!is_string($broken)) {
        fwrite(STDERR, "Nie można zbudować fixture mojibake.\n");
        exit(1);
    }

    return $broken;
}

$samples = [
    'Cześć {imie}. Widzę dziś 0 straty i gotowość 66/100, więc jestem w pogotowiu.',
    'Zażółć gęślą jaźń.',
    'Konto główne',
    'Miłosz Spyrka',
];

foreach ($samples as $correct) {
    $broken = mojibake($correct);
    check($broken !== $correct, 'fixture differs: ' . $correct);
    check(Encoding::repairMojibake($broken) === $correct, 'repair: ' . $correct, $broken);
    check(Encoding::repairMojibake($correct) === $correct, 'idempotent: ' . $correct);
}

check(Encoding::repairMojibake('plain ASCII') === 'plain ASCII', 'ASCII unchanged');
$lead = "\u{00C4}";
check(Encoding::repairMojibake($lead) === $lead, 'single lead character unchanged');

$state = [
    'chat' => [['role' => 'a', 'html' => mojibake('Cześć {imie}')]],
    'user' => ['name' => 'Miłosz Spyrka'],
    'screens' => ['x' => base64_encode(random_bytes(32))],
];
$repaired = Encoding::repairValue($state);
check($repaired['chat'][0]['html'] === 'Cześć {imie}', 'nested string repaired');
check($repaired['user']['name'] === 'Miłosz Spyrka', 'correct name unchanged');
check($repaired['screens'] === $state['screens'], 'base64 unchanged');


// The fast path must be conservative: never skip escaped legacy Unicode.
$cleanJson = json_encode(['name' => 'Miłosz Spyrka', 'label' => 'Zażółć gęślą jaźń'], JSON_UNESCAPED_UNICODE);
check(is_string($cleanJson) && !Encoding::jsonMayNeedRepair($cleanJson), 'canonical Polish JSON skips recursive repair');
$legacyJson = json_encode(['name' => mojibake('Miłosz Spyrka')], JSON_UNESCAPED_UNICODE);
check(is_string($legacyJson) && Encoding::jsonMayNeedRepair($legacyJson), 'raw legacy mojibake triggers recursive repair');
$escapedLegacyJson = json_encode(['name' => mojibake('Miłosz Spyrka')]);
check(is_string($escapedLegacyJson) && Encoding::jsonMayNeedRepair($escapedLegacyJson), 'escaped legacy mojibake triggers recursive repair');
$decodedLegacy = json_decode((string) $escapedLegacyJson, true);
check(Encoding::repairValue($decodedLegacy)['name'] === 'Miłosz Spyrka', 'escaped legacy mojibake is repaired');
$asciiJson = json_encode(['message' => 'no encoding repair needed']);
check(is_string($asciiJson) && !Encoding::jsonMayNeedRepair($asciiJson), 'plain ASCII skips recursive repair');

if ($failed > 0) {
    fwrite(STDERR, "\n{$failed} test(s) failed.\n");
    exit(1);
}

echo "\nAll PHP encoding tests passed.\n";
