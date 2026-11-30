<?php
// Runs Coolify's own proxy code (coollabsio/coolify@91b7e3e, Apache-2.0) over cases.json and prints goldens.json —
// nothing here is a port. Usage (see README.md):
//
//   php emit.php <coolify root> <symfony/yaml + illuminate/collections vendor autoload.php> cases.json > goldens.json
//
// The Laravel application is not booted: bootstrap/helpers/{proxy,docker}.php, app/Services/ProxyPortParser.php and
// app/Actions/Proxy/{StartProxy,CheckProxy}.php are loaded as they are, with a stub Server (its proxy attributes,
// destinations and settings in memory) and stubs for the facades and actions they name. isDev() is false.
//
// Output: { "<case id>": { "ok": true, "value": …, "proxy": <the server's proxy after the call> } | { "ok": false, "error": "<class>: <message>" } }
namespace Illuminate\Support\Facades {
    class Log
    {
        public static function __callStatic($n, $a) {}
    }
}

namespace Lorisleiva\Actions\Concerns {
    trait AsAction {}
}

namespace Lorisleiva\Actions\Decorators {
    class JobDecorator {}
}

namespace App\Actions\Proxy {
    if (! class_exists(SaveProxyConfiguration::class, false)) {
        class SaveProxyConfiguration
        {
            public static function run(...$a) {}
        }
    }
}

namespace App\Actions\Server {
    class StartSentinel
    {
        public static function trafficLogDirectory($server): string
        {
            return devHostDockerPath($server, rtrim($server->proxyPath(), '/'));
        }
    }
}

namespace App\Models {
    class Proxy
    {
        public function __construct(public array $a) {}

        public function get($k)
        {
            return $this->a[$k] ?? null;
        }

        public function set($k, $v)
        {
            $this->a[$k] = $v;
        }

        public function forget($k)
        {
            unset($this->a[$k]);
        }

        public function __get($k)
        {
            return $this->a[$k] ?? null;
        }

        public function __set($k, $v)
        {
            $this->a[$k] = $v;
        }
    }

    class Relation
    {
        public function __construct(public $items) {}

        public function get()
        {
            return collect($this->items);
        }
    }

    class Service
    {
        public function __construct(public array $networks, public bool $running) {}

        public function networks()
        {
            return collect($this->networks);
        }

        public function isRunning()
        {
            return $this->running;
        }
    }

    class Server
    {
        public const RECOMMENDED_CADDY_PROXY_IMAGE = 'lucaslorentz/caddy-docker-proxy:2.13-alpine';

        public const PROXY_ERROR_PAGE_CONTAINER = 'coolify-proxy-error-pages';

        public $id = 1;

        public $name = 'parity';

        public $user = 'root';

        public Proxy $proxy;

        public array $standaloneDockers = [];

        public array $swarmDockers = [];

        public array $servicesList = [];

        public array $composeApps = [];

        public bool $swarm = false;

        public bool $swarmManager = false;

        public bool $analytics = false;

        public ?string $docker = null;

        public function proxyType()
        {
            return data_get($this->proxy->a, 'type');
        }

        public function proxyPath()
        {
            $base_path = '/data/coolify';
            $proxyType = $this->proxyType();
            $proxy_path = "$base_path/proxy";
            if ($proxyType === 'TRAEFIK') {
                $proxy_path = $proxy_path.'/';
            } elseif ($proxyType === 'CADDY') {
                $proxy_path = $proxy_path.'/caddy';
            } elseif ($proxyType === 'NGINX') {
                $proxy_path = $proxy_path.'/nginx';
            }

            return $proxy_path;
        }

        public function isSwarm()
        {
            return $this->swarm;
        }

        public function isSwarmManager()
        {
            return $this->swarmManager;
        }

        public function isNonRoot()
        {
            return $this->user !== 'root';
        }

        public function dockerVersion(): ?string
        {
            return $this->docker;
        }

        public function isTrafficAnalyticsEnabled(): bool
        {
            return $this->analytics;
        }

        /** caddyBaseCaddyfile() without maintenance resources. */
        public function caddyBaseCaddyfile(): string
        {
            return "import /dynamic/*.caddy\n";
        }

        public function services()
        {
            return new Relation(array_map(fn ($s) => new Service($s['networks'], $s['running']), $this->servicesList));
        }

        public function dockerComposeBasedApplications()
        {
            return collect(array_map(fn ($a) => new class($a)
            {
                public $uuid;

                public bool $running;

                public function __construct($a)
                {
                    $this->uuid = $a['uuid'];
                    $this->running = $a['running'];
                }

                public function isRunning()
                {
                    return $this->running;
                }
            }, $this->composeApps));
        }

        public function dockerComposeBasedPreviewDeployments()
        {
            return collect();
        }

        public function save() {}
    }
}

namespace {
    [$root, $autoload, $casesFile] = [$argv[1], $argv[2], $argv[3]];
    require $autoload;
    require "$root/app/Enums/ProxyTypes.php";
    require "$root/app/Services/ProxyPortParser.php";
    require "$root/app/Support/ValidationPatterns.php";
    const RESTART_MODE = 'unless-stopped';
    function isDev()
    {
        return false;
    }
    function devHostDockerPath($server, string $path): string
    {
        return $path;
    }
    function app()
    {
        return new class
        {
            public function bound($k)
            {
                return false;
            }
        };
    }
    require "$root/bootstrap/helpers/docker.php";
    require "$root/bootstrap/helpers/proxy.php";
    require "$root/app/Actions/Proxy/StartProxy.php";
    require "$root/app/Actions/Proxy/CheckProxy.php";

    function serverOf(array $c): App\Models\Server
    {
        $s = new App\Models\Server;
        $s->proxy = new App\Models\Proxy($c['proxy'] ?? []);
        $s->standaloneDockers = array_map(fn ($n) => ['network' => $n], $c['networks'] ?? []);
        $s->swarmDockers = $s->standaloneDockers;
        $s->swarm = $c['swarm'] ?? false;
        $s->swarmManager = $c['swarmManager'] ?? false;
        $s->analytics = $c['analytics'] ?? false;
        $s->user = $c['user'] ?? 'root';
        $s->docker = $c['docker'] ?? null;
        $s->servicesList = $c['services'] ?? [];
        $s->composeApps = $c['composeApps'] ?? [];

        return $s;
    }

    $cases = json_decode(file_get_contents($casesFile), true)['cases'];
    $out = [];
    foreach ($cases as $case) {
        try {
            $server = serverOf($case['server'] ?? []);
            $value = match ($case['fn']) {
                'generateDefaultProxyConfiguration' => generateDefaultProxyConfiguration($server, $case['custom'] ?? []),
                'startCommands' => App\Actions\Proxy\StartProxy::startCommands($server)->values()->all(),
                'portCheckScript' => (function () use ($case) {
                    $m = new ReflectionMethod(App\Actions\Proxy\CheckProxy::class, 'buildPortCheckScript');

                    return $m->invoke(new App\Actions\Proxy\CheckProxy, ...$case['args']);
                })(),
                'hostAddressesByPort' => App\Services\ProxyPortParser::hostAddressesByPort(...$case['args']),
                'publishesOnlyUncheckedPorts' => App\Services\ProxyPortParser::publishesOnlyUncheckedPorts(...$case['args']),
                'extractCustomProxyCommands' => extractCustomProxyCommands($server, ...$case['args']),
            };
            $out[$case['id']] = ['ok' => true, 'value' => $value, 'proxy' => $server->proxy->a];
        } catch (Throwable $e) {
            $out[$case['id']] = ['ok' => false, 'error' => get_class($e).': '.$e->getMessage()];
        }
    }
    ksort($out);
    echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), "\n";
}
