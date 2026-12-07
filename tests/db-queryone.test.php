<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/app/Config.php';
require_once dirname(__DIR__) . '/app/Db.php';

$db = new \AlphaVault\Db(\AlphaVault\Config::load(dirname(__DIR__))->db);
$first = $db->queryOne('SELECT ? AS result UNION ALL SELECT ? AS result', [7, 9]);
if (!is_array($first) || (int) ($first['result'] ?? -1) !== 7) {
    throw new RuntimeException('queryOne must return the first row');
}
$none = $db->queryOne('SELECT ? AS result WHERE 1 = 0', [7]);
if ($none !== null) {
    throw new RuntimeException('queryOne must return null for an empty result');
}
$rows = $db->query('SELECT ? AS result UNION ALL SELECT ? AS result', [7, 9]);
if (count($rows) !== 2 || (int) $rows[1]['result'] !== 9) {
    throw new RuntimeException('query must still return all rows');
}
echo "PASS queryOne first/empty/prepared and query full-result semantics\n";
