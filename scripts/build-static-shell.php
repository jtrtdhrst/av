#!/usr/bin/env php
<?php
declare(strict_types=1);

/**
 * Compile the public, anonymous HTML shell at release time.
 * This intentionally mirrors public/index.php's asset versioning byte-for-byte.
 * The file has no user data, credentials, or access-control decisions.
 */
$public = dirname(__DIR__) . '/public';
$raw = file_get_contents($public . '/index.html');
if ($raw === false) {
    throw new RuntimeException('Unable to read public/index.html');
}
$stamp = 0;
foreach (glob($public . '/js/*.js') ?: [] as $script) {
    $stamp = max($stamp, (int) filemtime($script));
}
if ($stamp <= 0) {
    throw new RuntimeException('JS cache-busting version could not be calculated');
}
$html = preg_replace_callback(
    '/(src="js\/[A-Za-z0-9._-]+\.js)"/',
    static fn (array $match): string => $match[1] . '?v=' . $stamp . '"',
    $raw
);
if (!is_string($html) || $html === $raw) {
    throw new RuntimeException('Static shell asset versioning failed');
}
$dest = $public . '/index.static.html';
$tmp = $dest . '.' . getmypid() . '.tmp';
if (file_put_contents($tmp, $html, LOCK_EX) !== strlen($html)) {
    @unlink($tmp);
    throw new RuntimeException('Unable to write static shell');
}
if (!rename($tmp, $dest)) {
    @unlink($tmp);
    throw new RuntimeException('Unable to atomically replace static shell');
}
chmod($dest, 0644);
fwrite(STDOUT, "Static shell generated: " . strlen($html) . " bytes, jsVersion=$stamp\n");
