<?php
foreach (['pdo_mysql','mysqli','mbstring','gd','curl','Zend OPcache','imagick','memcached','redis','exif','zip','intl'] as $name) {
    if (!extension_loaded($name)) {
        throw new RuntimeException("Missing extension: $name");
    }
}
$db = new PDO('mysql:host=mysql;dbname=' . getenv('DB_DATABASE'), getenv('DB_USERNAME'), getenv('DB_PASSWORD'));
if ((int)$db->query('SELECT 1')->fetchColumn() !== 1) {
    throw new RuntimeException('MySQL check failed');
}
$redis = new Redis();
$redis->connect('redis', 6379, 3);
if (!$redis->ping()) {
    throw new RuntimeException('Redis check failed');
}
echo "PHP, MySQL and Redis OK\n";
