<?php
declare(strict_types=1);

namespace AlphaVault\Mcp\Support;

final class Numbers
{
    public static function pnum(mixed $value): float
    {
        if (is_int($value) || is_float($value)) {
            return is_finite((float) $value) ? (float) $value : 0.0;
        }
        // Keep PHP/MCP parsing identical to AV.pnum in the browser:
        // grouped Polish 1.234,56 and English 1,234.56 plus Unicode minus.
        $text = (string) ($value ?? '');
        $text = preg_replace('/[\s\p{Z}]+/u', '', $text) ?? $text;
        $text = str_replace("\u{2212}", '-', $text);
        $text = preg_replace('/(?:zł|[$€£%x×])/iu', '', $text) ?? $text;
        if (str_contains($text, '.') && str_contains($text, ',')) {
            if (strrpos($text, ',') > strrpos($text, '.')) {
                $text = str_replace('.', '', $text);
                $text = preg_replace('/,/', '.', $text, 1) ?? $text;
            } else {
                $text = str_replace(',', '', $text);
            }
        } else {
            $text = preg_replace('/,(?=\d)/', '.', $text) ?? $text;
            $text = str_replace(',', '', $text);
        }
        $number = (float) $text;

        return is_finite($number) ? $number : 0.0;
    }

    public static function round(float $value, int $decimals = 2): float
    {
        return round($value, $decimals, PHP_ROUND_HALF_UP);
    }

    public static function fxToUsdt(string $currency): float
    {
        return match (strtoupper($currency)) {
            'EUR' => 1.08,
            'PLN' => 0.25,
            default => 1.0,
        };
    }
}
