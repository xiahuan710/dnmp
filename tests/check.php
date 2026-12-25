<?php
$optional = getenv('DNMP_PHP_EXTENSIONS');
if (!$optional) {
    fwrite(STDERR, "Legacy container: checking core modules only; use panel to verify optional extensions.\n");
    $optional = 'none';
}
foreach (array_merge(['pdo_mysql','mysqli','mbstring','curl','Zend OPcache','redis'], $optional === 'none' ? [] : explode('-', $optional)) as $name) {
    if (!extension_loaded($name)) {
        throw new RuntimeException("Missing extension: $name");
    }
}
$db = new PDO('mysql:host=' . getenv('DB_HOST') . ';dbname=' . getenv('DB_DATABASE'), getenv('DB_USERNAME'), getenv('DB_PASSWORD'));
if ((int)$db->query('SELECT 1')->fetchColumn() !== 1) {
    throw new RuntimeException('MySQL check failed');
}
$redis = new Redis();
$redis->connect('redis', 6379, 3);
if (!$redis->ping()) {
    throw new RuntimeException('Redis check failed');
}
echo "PHP, ", $db->getAttribute(PDO::ATTR_SERVER_VERSION), " and Redis OK\n";
