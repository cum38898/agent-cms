<?php

declare(strict_types=1);

use AgentCmsDemo\DemoError;
use function AgentCmsDemo\normalizeFreeEditInstruction;
use function AgentCmsDemo\quotaDay;
use function AgentCmsDemo\runFreeEdit;

require __DIR__ . '/../demo/public/edit.php';

const TEST_KEY = 'demo-quota-unit-tests';

function check(bool $result, string $description): void
{
    if (!$result) {
        throw new RuntimeException($description);
    }
}

function expectStatus(int $status, callable $operation): void
{
    try {
        $operation();
    } catch (DemoError $error) {
        check($error->getCode() === $status, "Expected HTTP {$status}, got {$error->getCode()}");
        return;
    }
    throw new RuntimeException('Expected HTTP ' . $status);
}

function fixture(string $instruction, string $page = 'home'): array
{
    return ['version' => 1, 'mode' => 'compose', 'site' => ['name' => '元のサイト'], 'instruction' => $instruction, 'page' => $page];
}

function generateExample(): array
{
    return ['site' => ['name' => '変更後'], 'source' => 'openai', 'optional' => ['label' => '表示用の情報']];
}

function unexpectedGeneration(): never
{
    throw new RuntimeException('This request must skip generation');
}

function edit(string $directory, string $address, string $instruction, ?callable $generate = null, ?string $requestId = null): array
{
    $_SERVER['REMOTE_ADDR'] = $address;
    return runFreeEdit($directory, TEST_KEY, fixture(normalizeFreeEditInstruction($instruction)), $generate ?? generateExample(...), $requestId);
}

function quotaState(string $directory): array
{
    return json_decode(file_get_contents($directory . '/rate-limit.json'), true, 8, JSON_THROW_ON_ERROR);
}

function writeState(string $directory, array $state): void
{
    file_put_contents($directory . '/rate-limit.json', json_encode($state, JSON_THROW_ON_ERROR));
}

function countToday(string $directory): int
{
    $state = quotaState($directory);
    return $state['day'] === quotaDay(time()) ? array_sum($state['counts']) : 0;
}

function withDirectory(callable $operation): void
{
    $directory = sys_get_temp_dir() . '/agent-cms-quota-test-' . bin2hex(random_bytes(12));
    check(mkdir($directory, 0700), 'Cannot create private test directory');
    try {
        $operation($directory);
    } finally {
        $resolved = realpath($directory);
        check($resolved !== false && dirname($resolved) === realpath(sys_get_temp_dir()), 'Test directory must remain in temp');
        foreach (glob($directory . '/edit-replays/*') as $path) {
            unlink($path);
        }
        if (is_dir($directory . '/edit-replays')) {
            rmdir($directory . '/edit-replays');
        }
        foreach (glob($directory . '/*') as $path) {
            unlink($path);
        }
        rmdir($directory);
    }
}

function waitForFile(string $path): void
{
    $deadline = microtime(true) + 8;
    do {
        clearstatcache(true, $path);
        if (is_file($path)) {
            return;
        }
        usleep(10000);
    } while (microtime(true) < $deadline);
    throw new RuntimeException('A test worker did not reach its barrier');
}

if (($argv[1] ?? '') === '--worker') {
    $directory = $argv[2];
    $response = edit($directory, '192.0.2.1', $argv[3], static function () use ($directory): array {
        touch($directory . '/worker-ready');
        waitForFile($directory . '/worker-release');
        return generateExample();
    });
    echo json_encode($response, JSON_THROW_ON_ERROR);
    exit;
}

function withWorker(string $directory, string $instruction, callable $operation): void
{
    $worker = proc_open([PHP_BINARY, __FILE__, '--worker', $directory, $instruction], [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
    check(is_resource($worker), 'Cannot launch concurrent test worker');
    try {
        waitForFile($directory . '/worker-ready');
        $operation($worker, $pipes);
    } finally {
        if (is_resource($worker)) {
            proc_terminate($worker);
            foreach ($pipes as $pipe) {
                fclose($pipe);
            }
            proc_close($worker);
        }
    }
}

withDirectory(static function (string $directory): void {
    $id = 'e77618a6-9907-4f9f-af93-8f82ac790a9a';
    edit($directory, '192.0.2.1', '編集 A', null, $id);
    check(edit($directory, '192.0.2.2', '編集 A', 'unexpectedGeneration', $id) === generateExample(), 'A matching client nonce can replay after changing IP');
    check(edit($directory, '192.0.2.1', '編集 A', 'unexpectedGeneration') === generateExample(), 'An older caller can replay a new caller’s same-IP result');
    edit($directory, '192.0.2.2', '編集 B', null, $id);
    check(countToday($directory) === 2, 'A reused client nonce cannot turn a different instruction into a replay');
    expectStatus(400, static fn() => edit($directory, '192.0.2.2', '編集 C', 'unexpectedGeneration', 'not-a-uuid'));
    check(!str_contains(file_get_contents($directory . '/rate-limit.json'), $id), 'The client nonce is saved only as an HMAC');
    edit($directory, '192.0.2.1', '編集 C');
    check(edit($directory, '192.0.2.1', '編集 C', 'unexpectedGeneration', $id) === generateExample(), 'A new caller can attach its nonce to a previously accepted same-IP result');
    check(edit($directory, '192.0.2.2', '編集 C', 'unexpectedGeneration', $id) === generateExample() && countToday($directory) === 3, 'The attached nonce also supports roaming');
});

withDirectory(static function (string $directory): void {
    $request = fn(callable $generate): array => edit($directory, '192.0.2.1', '編集 A', $generate);
    expectStatus(504, static fn() => $request(static function (): never {
        throw new DemoError('fake timeout', 504);
    }));
    expectStatus(502, static fn() => $request(static fn(): array => ['source' => 'openai']));
    check(countToday($directory) === 0 && quotaState($directory)['requests'] === [], 'Failed calls leave no count or reservation');
    check($request('generateExample') === generateExample() && countToday($directory) === 1, 'Successful retry counts once');
    $replay = edit($directory, '192.0.2.1', "\u{3000}編集 A\t", 'unexpectedGeneration');
    check($replay === generateExample() && countToday($directory) === 1, 'Normalized retries replay the full response');
    check(edit($directory, '192.0.2.2', '編集 A') === generateExample() && countToday($directory) === 2, 'Replay is per address');

    $state = quotaState($directory);
    $state['day'] = quotaDay(time() - 86400);
    writeState($directory, $state);
    check($request('unexpectedGeneration') === generateExample() && countToday($directory) === 0, 'Replay crosses JST midnight');
    $_SERVER['REMOTE_ADDR'] = '192.0.2.1';
    $alternatePage = runFreeEdit($directory, TEST_KEY, fixture('編集 A', 'guide'), 'generateExample');
    check($alternatePage === generateExample() && countToday($directory) === 1, 'A different draft page is a separate edit');

    $state = quotaState($directory);
    foreach ($state['requests'] as &$record) {
        $record['expires'] = time() - 1;
    }
    unset($record);
    writeState($directory, $state);
    $request('generateExample');
    check(count(quotaState($directory)['requests']) === 1 && count(glob($directory . '/edit-replays/*.response')) === 1, 'Expired responses are pruned on reuse');
});

withDirectory(static function (string $directory): void {
    $site = fixture('編集')['site'];
    $unchanged = ['site' => $site, 'source' => 'unchanged'];
    check(edit($directory, '192.0.2.1', '編集なし', static fn(): array => $unchanged) === $unchanged, 'Validated no-ops are returned');
    check(edit($directory, '192.0.2.1', '編集なし', 'unexpectedGeneration') === $unchanged, 'No-ops replay without calling the provider');
    check(countToday($directory) === 0 && glob($directory . '/edit-replays/*.response') === [], 'No-ops require neither a count nor a saved body');
});

withDirectory(static function (string $directory): void {
    $pages = [];
    for ($i = 0; $i < 40; $i++) {
        $pages[] = ['slug' => $i === 0 ? 'home' : 'page-' . $i, 'title' => '案内', 'html' => '<main>' . str_repeat('あ', 4000) . '</main>'];
    }
    $large = ['site' => ['name' => '案内', 'css' => '', 'pages' => $pages], 'source' => 'openai'];
    check(edit($directory, '192.0.2.1', '大きなサイト', static fn(): array => $large) === $large, 'A 40-page response can be saved');
    check(edit($directory, '192.0.2.1', '大きなサイト', 'unexpectedGeneration') === $large, 'A 40-page response can be replayed exactly');
    if (function_exists('gzencode')) {
        $saved = glob($directory . '/edit-replays/*.response')[0];
        check(filesize($saved) < 128000, 'Large responses are compressed in the private cache');
    }
});

withDirectory(static function (string $directory): void {
    $address = '192.0.2.1';
    $day = quotaDay(time());
    $addressHash = hash_hmac('sha256', $day . ':' . inet_pton($address), TEST_KEY);
    writeState($directory, ['day' => $day, 'counts' => [$addressHash => 5]]);
    for ($i = 6; $i <= 50; $i++) {
        edit($directory, $address, '編集 ' . $i);
    }
    check(countToday($directory) === 50, 'Five legacy accepted calls count toward the new per-address cap');
    expectStatus(429, static fn() => edit($directory, $address, '編集 51', 'unexpectedGeneration'));
    check(edit($directory, $address, '編集 6', 'unexpectedGeneration') === generateExample(), 'Replay works at the per-address cap');
});

withDirectory(static function (string $directory): void {
    for ($i = 1; $i <= 600; $i++) {
        edit($directory, '2001:db8::' . dechex($i), '編集');
    }
    $state = quotaState($directory);
    check(count($state['counts']) === 600 && countToday($directory) === 600, 'A state file with 600 separate addresses remains readable');
    expectStatus(429, static fn() => edit($directory, '2001:db8::ffff', '編集', 'unexpectedGeneration'));
    check(edit($directory, '2001:db8::1', '編集', 'unexpectedGeneration') === generateExample(), 'Replay works even at the global cap');
});

withDirectory(static function (string $directory): void {
    $day = quotaDay(time());
    $addressHash = hash_hmac('sha256', $day . ':' . inet_pton('192.0.2.1'), TEST_KEY);
    writeState($directory, ['day' => $day, 'counts' => [$addressHash => 49]]);
    withWorker($directory, '同時編集', static function ($worker, $pipes) use ($directory): void {
        expectStatus(409, static fn() => edit($directory, '192.0.2.1', '同時編集', 'unexpectedGeneration'));
        expectStatus(409, static fn() => edit($directory, '192.0.2.1', '別の編集', 'unexpectedGeneration'));
        check(countToday($directory) === 49, 'In-flight reservations do not finalize charges');
        edit($directory, '192.0.2.2', '別の編集');
        touch($directory . '/worker-release');
        $json = stream_get_contents($pipes[1]);
        check(json_decode($json, true) === generateExample(), 'The first concurrent request successfully finishes');
        check(countToday($directory) === 51, 'Two accepted responses charge two slots');
        check(edit($directory, '192.0.2.1', '同時編集', 'unexpectedGeneration') === generateExample(), 'A concurrent retry can later replay at cap');
    });
});

withDirectory(static function (string $directory): void {
    withWorker($directory, '中断した編集', static function ($worker, $pipes) use ($directory): void {
        check(proc_terminate($worker), 'The abandoned worker was stopped');
        stream_get_contents($pipes[1]);
        check(edit($directory, '192.0.2.1', '中断した編集') === generateExample(), 'A terminated worker releases the same edit for retry');
        check(countToday($directory) === 1, 'Only the retry of the abandoned worker is charged');
    });
});

withDirectory(static function (string $directory): void {
    $instruction = '保存後に中断した編集';
    $address = '192.0.2.1';
    $packedAddress = inet_pton($address);
    $id = hash_hmac('sha256', 'edit-replay:' . bin2hex($packedAddress) . ':' . json_encode(fixture($instruction), JSON_THROW_ON_ERROR), TEST_KEY);
    $now = time();
    $day = quotaDay($now);
    $pending = ['status' => 'pending', 'expires' => $now + 120, 'day' => $day, 'address' => hash_hmac('sha256', $day . ':' . $packedAddress, TEST_KEY)];
    writeState($directory, ['day' => $day, 'counts' => [], 'requests' => [$id => $pending]]);
    mkdir($directory . '/edit-replays', 0700);
    file_put_contents($directory . '/edit-replays/' . $id . '.response', json_encode(generateExample(), JSON_THROW_ON_ERROR));
    check(edit($directory, $address, $instruction, 'unexpectedGeneration') === generateExample(), 'A response saved before a terminated commit can still replay');
    check(countToday($directory) === 1, 'Recovering a saved result finalizes its count once');
});

echo "Demo quota, retry replay, counts, failures and concurrency checks passed.\n";
