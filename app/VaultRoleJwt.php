<?php
declare(strict_types=1);

namespace AlphaVault;

/** Scope-limited authorization for native Discord bot role reconciliation. */
final class VaultRoleJwt
{
    public static function verifyBearer(string $authorization, ?string $publicKeyOverride = null): array
    {
        if (!preg_match('/^Bearer ([A-Za-z0-9._-]{100,6000})$/D', $authorization, $match)) {
            throw new \InvalidArgumentException('missing_or_invalid_bearer');
        }
        $parts = explode('.', $match[1]);
        if (count($parts) !== 3) {
            throw new \InvalidArgumentException('malformed_jwt');
        }
        [$headerEncoded, $payloadEncoded, $signatureEncoded] = $parts;
        $header = json_decode(self::decode($headerEncoded), true);
        $payload = json_decode(self::decode($payloadEncoded), true);
        $signature = self::decode($signatureEncoded);
        if (!is_array($header) || ($header['alg'] ?? null) !== 'RS256'
            || !is_array($payload) || $signature === '') {
            throw new \InvalidArgumentException('unsupported_jwt');
        }
        $pub = $publicKeyOverride ?? file_get_contents(__DIR__ . '/VaultRoleJwtPublic.pem');
        if (!is_string($pub) || $pub === '') {
            throw new \RuntimeException('role_jwt_key_unavailable');
        }
        if (openssl_verify($headerEncoded . '.' . $payloadEncoded, $signature, $pub, OPENSSL_ALGO_SHA256) !== 1) {
            throw new \InvalidArgumentException('invalid_jwt_signature');
        }
        $now = time();
        $iat = $payload['iat'] ?? null;
        $exp = $payload['exp'] ?? null;
        if (!is_int($iat) || !is_int($exp) || $iat > $now + 30
            || $iat < $now - 120 || $exp <= $now || $exp > $iat + 180
            || (isset($payload['nbf']) && (!is_int($payload['nbf']) || $payload['nbf'] > $now))) {
            throw new \InvalidArgumentException('expired_or_invalid_jwt_time');
        }
        if (($payload['iss'] ?? null) !== 'alpha-vault-n8n'
            || ($payload['aud'] ?? null) !== 'alpha-vault-role'
            || !in_array($payload['action'] ?? null, ['PUT', 'DELETE'], true)
            || !is_string($payload['discord_id'] ?? null)
            || !preg_match('/^[0-9]{17,20}$/D', $payload['discord_id'])
            || !is_string($payload['stripe_session'] ?? null)
            || !preg_match('/^cs_live_[A-Za-z0-9]{12,180}$/D', $payload['stripe_session'])
            || !is_string($payload['jti'] ?? null)
            || !preg_match('/^[A-Za-z0-9._-]{12,120}$/D', $payload['jti'])) {
            throw new \InvalidArgumentException('jwt_scope_or_payload_invalid');
        }
        return $payload;
    }

    private static function decode(string $part): string
    {
        if ($part === '' || !preg_match('/^[A-Za-z0-9_-]+$/D', $part)) {
            throw new \InvalidArgumentException('invalid_base64url');
        }
        $decoded = base64_decode(strtr($part, '-_', '+/') . str_repeat('=', (4 - strlen($part) % 4) % 4), true);
        if ($decoded === false) {
            throw new \InvalidArgumentException('invalid_base64url');
        }
        return $decoded;
    }
}
