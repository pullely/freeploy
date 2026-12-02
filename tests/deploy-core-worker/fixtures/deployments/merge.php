<?php
// Puts the runs (and function cases) of a partial emit — `php emit.php <root> cases.json <prefix>` — into the
// committed goldens.json, and writes the result with emit.php's own `strings` table and encoding. The runs of the
// committed file stay as they were, so a new case does not re-emit the others (some of which, such as the
// `coolify.build-fingerprint` label of a Compose file, are not the same from one Coolify checkout to the next).
// A run of the partial file replaces the committed run of the same id, or is added after the others.
//
//   php merge.php goldens.json partial.json > merged.json

[$goldensFile, $partialFile] = [$argv[1], $argv[2]];

/** The file with each { "$string": n } replaced by its string. */
function expand(string $file): array
{
    $data = json_decode(file_get_contents($file), true, 512, JSON_THROW_ON_ERROR);
    $strings = $data['strings'];
    unset($data['strings']);
    $walk = function (mixed $value) use (&$walk, $strings): mixed {
        if (is_array($value)) {
            if (count($value) === 1 && array_key_exists('$string', $value)) {
                return $strings[$value['$string']];
            }
            foreach ($value as $key => $item) {
                $value[$key] = $walk($item);
            }
        }

        return $value;
    };

    return $walk($data);
}

$out = expand($goldensFile);
$partial = expand($partialFile);
foreach (['runs', 'functions'] as $section) {
    foreach ($partial[$section] ?? [] as $id => $value) {
        $out[$section][$id] = $value;
    }
}

// emit.php's last lines, as they are there.
function eachString(mixed $value, Closure $fn): mixed
{
    if (is_string($value)) {
        return $fn($value);
    }
    if (is_array($value)) {
        foreach ($value as $key => $item) {
            $value[$key] = eachString($item, $fn);
        }
    }

    return $value;
}

$seen = [];
eachString($out, function (string $text) use (&$seen) {
    if (strlen($text) >= 150) {
        $seen[$text] = ($seen[$text] ?? 0) + 1;
    }

    return $text;
});
$strings = array_keys(array_filter($seen, fn (int $count) => $count > 1));
$index = array_flip($strings);
$out = ['now' => $out['now'], 'strings' => $strings] + eachString($out, fn (string $text) => isset($index[$text]) ? ['$string' => $index[$text]] : $text);
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR | JSON_PRESERVE_ZERO_FRACTION), "\n";
