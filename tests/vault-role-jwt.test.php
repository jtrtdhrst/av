<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/app/VaultRoleJwt.php';

use AlphaVault\VaultRoleJwt;

$key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_RSA, 'private_key_bits' => 2048]);
if (!$key || !openssl_pkey_export($key, $private)) throw new RuntimeException('RSA test key unavailable');
$public = openssl_pkey_get_details($key)['key'];
function b64u(string $input): string { return rtrim(strtr(base64_encode($input), '+/', '-_'), '='); }
function signed(array $claims, string $private): string {
    $message = b64u(json_encode(['alg' => 'RS256', 'typ' => 'JWT'])) . '.' . b64u(json_encode($claims));
    if (!openssl_sign($message, $signature, $private, OPENSSL_ALGO_SHA256)) throw new RuntimeException('test sign failed');
    return $message . '.' . b64u($signature);
}
function verifyTest(bool $expected, string $label, string $token, string $public): void {
    try { VaultRoleJwt::verifyBearer('Bearer ' . $token, $public); $accepted = true; }
    catch (InvalidArgumentException $e) { $accepted = false; }
    if ($accepted !== $expected) { echo "FAIL: $label\n"; $GLOBALS['vaultFailed'] = true; }
    else echo "PASS: $label\n";
}
$GLOBALS['vaultFailed'] = false;
$now = time();
$base = [
    'iss' => 'alpha-vault-n8n', 'aud' => 'alpha-vault-role',
    'iat' => $now, 'exp' => $now + 120,
    'jti' => 'AV_TEST_ROLE_COMMAND_0001', 'action' => 'PUT',
    'discord_id' => '647464518091538433',
    'stripe_session' => 'cs_live_TEST123456789012345678901',
];
verifyTest(true, 'signed PUT accepted', signed($base, $private), $public);
verifyTest(true, 'signed DELETE accepted', signed(array_replace($base, ['action' => 'DELETE']), $private), $public);
verifyTest(false, 'expired token denied', signed(array_replace($base, ['iat' => $now - 300, 'exp' => $now - 120]), $private), $public);
verifyTest(false, 'future-issued token denied', signed(array_replace($base, ['iat' => $now + 90, 'exp' => $now + 120]), $private), $public);
verifyTest(false, 'wrong audience denied', signed(array_replace($base, ['aud' => 'other']), $private), $public);
verifyTest(false, 'wrong issuer denied', signed(array_replace($base, ['iss' => 'other']), $private), $public);
verifyTest(false, 'arbitrary role action denied', signed(array_replace($base, ['action' => 'PATCH']), $private), $public);
verifyTest(false, 'invalid Discord ID denied', signed(array_replace($base, ['discord_id' => 'demo']), $private), $public);
verifyTest(false, 'fake checkout session denied', signed(array_replace($base, ['stripe_session' => 'cs_test_not_allowed']), $private), $public);
$token = signed($base, $private);
$parts = explode('.', $token);
$parts[1] = b64u(json_encode(array_replace($base, ['action' => 'DELETE'])));
verifyTest(false, 'tampered JWT denied', implode('.', $parts), $public);
$wrong = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_RSA, 'private_key_bits' => 2048]);
openssl_pkey_export($wrong, $wrongPrivate);
verifyTest(false, 'different signing key denied', signed($base, $wrongPrivate), $public);
exit($GLOBALS['vaultFailed'] ? 1 : 0);
