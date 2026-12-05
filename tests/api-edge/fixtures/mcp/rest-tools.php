<?php
// Prints coollabsio/coolify@91b7e3e's RestActionTools as their classes declare them — name, title, description,
// annotations, actions(), pathParams(), dataDescription() — the source of packages/contracts/src/coolify-mcp/write-tools.ts.
// Nothing in here is a port.   php rest-tools.php <coolify root with vendor/ and a .env, its database migrated> > rest-tools.json
$root = $argv[1];
foreach (['DB_CONNECTION' => 'pgsql', 'CACHE_STORE' => 'array', 'LOG_CHANNEL' => 'null'] as $k => $v) { putenv("$k=$v"); $_ENV[$k] = $_SERVER[$k] = $v; }
require $root.'/vendor/autoload.php';
$app = require $root.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
$out = [];
foreach (glob($root.'/app/Mcp/Tools/*.php') as $file) {
    $class = 'App\\Mcp\\Tools\\'.basename($file, '.php');
    if (! is_subclass_of($class, \App\Mcp\Tools\RestActionTool::class)) continue;
    $tool = app($class);
    $call = fn (string $m) => (fn () => $this->$m())->call($tool);
    $annotations = [];
    foreach ((new ReflectionClass($class))->getAttributes() as $attr) {
        $i = $attr->newInstance();
        if (method_exists($i, 'key')) $annotations[] = [$i->key(), $i->value];
    }
    $out[] = ['class' => basename($file, '.php'), 'name' => $tool->name(), 'title' => $tool->title(), 'description' => $tool->description(), 'annotations' => $annotations, 'actions' => $call('actions'), 'pathParams' => $call('pathParams'), 'dataDescription' => $call('dataDescription')];
}
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
