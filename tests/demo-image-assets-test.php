<?php

declare(strict_types=1);

use AgentCmsDemo\DemoError;
use const AgentCmsDemo\DEMO_IMAGE_MAX_BYTES;
use const AgentCmsDemo\DEMO_IMAGE_TTL;
use function AgentCmsDemo\completeDemoImage;
use function AgentCmsDemo\issueDemoImage;
use function AgentCmsDemo\readDemoImage;
use function AgentCmsDemo\touchDemoImage;

require __DIR__ . '/../demo/public/image.php';

const TEST_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAA7EAAAOxAGVKw4bAAAAD0lEQVQImWNgYGBgYGAAAAAHAAHV3tbYAAAAAElFTkSuQmCC';
const TEST_KEY = 'sk-local-demo-image-test-0123456789';

function check(bool $condition, string $message): void
{
    if (!$condition) {
        throw new RuntimeException($message);
    }
}

function expectStatus(int $status, callable $operation): void
{
    try {
        $operation();
    } catch (DemoError $error) {
        check($error->getCode() === $status, "Expected {$status}, received {$error->getCode()}");
        return;
    }
    throw new RuntimeException("Expected {$status}");
}

function issue(string $private, string $prompt = '海辺の町並み', string $scope = 'draft-1', string $aspect = 'landscape'): string
{
    $url = issueDemoImage($private, TEST_KEY, $scope, $prompt, $aspect);
    check(preg_match('/\Aimage\.php\?id=([0-9a-f]{64})\z/', $url, $match) === 1, 'Image URL is a relative capability');
    return $match[1];
}

function neverGenerate(): never
{
    throw new LogicException('The request unexpectedly attempted image generation');
}

function png(): string
{
    return base64_decode(TEST_PNG, true);
}

function waitForFile(string $path): void
{
    $deadline = microtime(true) + 8;
    do {
        clearstatcache(true, $path);
        if (is_file($path)) {
            return;
        }
        usleep(15000);
    } while (microtime(true) < $deadline);
    throw new RuntimeException('The worker did not reach its barrier');
}

if (($argv[1] ?? null) === '--worker') {
    [$private, $id] = array_slice($argv, 2);
    $result = completeDemoImage($private, $id, static function () use ($private): string {
        touch($private . '/worker-started');
        waitForFile($private . '/worker-release');
        return png();
    });
    echo json_encode($result, JSON_THROW_ON_ERROR);
    exit;
}

function testConcurrentGeneration(string $private, string $id): void
{
    $worker = proc_open([PHP_BINARY, __FILE__, '--worker', $private, $id], [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
    check(is_resource($worker), 'Cannot start concurrent image worker');
    try {
        waitForFile($private . '/worker-started');
        check(readDemoImage($private, $id) === null, 'Readers see a pending ticket before the raster is published');
        $result = completeDemoImage($private, $id, neverGenerate(...));
        check($result['status'] === 'generating' && $result['retryAfter'] > 0, 'A second POST cannot call the provider');
        touch($private . '/worker-release');
        check(stream_get_contents($pipes[1]) === '{"status":"ready"}', 'The first POST stores its raster');
    } finally {
        proc_terminate($worker);
        foreach ($pipes as $pipe) {
            fclose($pipe);
        }
        proc_close($worker);
    }
}

function expectHttp(string $url, string $method, int $status, array $headers = [], ?string $body = null): array
{
    $options = ['method' => $method, 'header' => $headers, 'ignore_errors' => true, 'timeout' => 5];
    if ($body !== null) {
        $options['content'] = $body;
    }
    $bytes = file_get_contents($url, false, stream_context_create(['http' => $options]));
    $received = function_exists('http_get_last_response_headers') ? (http_get_last_response_headers() ?? []) : ($http_response_header ?? []);
    check(preg_match('/^HTTP\/\S+ ' . $status . ' /', $received[0] ?? '') === 1,
        "{$method} expected {$status}, received " . ($received[0] ?? 'no response'));
    return [$bytes, strtolower(implode("\n", $received))];
}

function testEndpoint(string $root, string $private): void
{
    $public = $root . '/public';
    check(mkdir($public . '/mirror', 0700, true), 'Cannot create the test document root');
    foreach (['image.php', 'image-assets.php', 'demo-service.php', 'edit-quota.php'] as $file) {
        copy(__DIR__ . '/../demo/public/' . $file, $public . '/mirror/' . $file);
    }
    $provider = '<?php namespace AgentCmsDemo; function generateDemoImage($prompt, $aspect, $private, $key): string {'
        . 'if ($prompt === "blocked") { throw new DemoError("Fixture policy block", 422); }'
        . 'file_put_contents($private . "/provider-called", $prompt . ":" . $aspect, FILE_APPEND);'
        . 'return base64_decode("' . TEST_PNG . '", true); }';
    file_put_contents($public . '/mirror/image-provider.php', $provider);
    $socket = stream_socket_server('tcp://127.0.0.1:0', $errno, $error);
    check(is_resource($socket), 'Cannot reserve a loopback port');
    $address = stream_socket_get_name($socket, false);
    fclose($socket);
    $savedPrivate = getenv('AGENT_CMS_DEMO_PRIVATE_DIR');
    putenv('AGENT_CMS_DEMO_PRIVATE_DIR=' . $private);
    try {
        $server = proc_open([PHP_BINARY, '-S', $address, '-t', $public],
            [1 => ['file', $root . '/http.log', 'a'], 2 => ['file', $root . '/http.log', 'a']], $pipes);
    } finally {
        putenv($savedPrivate === false ? 'AGENT_CMS_DEMO_PRIVATE_DIR' : 'AGENT_CMS_DEMO_PRIVATE_DIR=' . $savedPrivate);
    }
    check(is_resource($server), 'Cannot launch the loopback server');
    try {
        $deadline = microtime(true) + 5;
        $started = false;
        do {
            $probe = @stream_socket_client('tcp://' . $address, $errno, $error, 0.1);
            if (is_resource($probe)) {
                fclose($probe);
                $started = true;
                break;
            }
            usleep(15000);
        } while (microtime(true) < $deadline);
        check($started, 'Loopback server startup timed out');
        $origin = 'http://' . $address;
        $url = $origin . '/mirror/image.php?id=' . issue($private, '海辺', 'http-only');
        $headers = ['Content-Type: application/json', 'Origin: ' . $origin, 'Sec-Fetch-Site: same-origin'];
        [, $pending] = expectHttp($url, 'HEAD', 202);
        check(str_contains($pending, 'cache-control: no-store'), 'Pending status must not be cached');
        expectHttp($url, 'GET', 202);
        expectHttp($url, 'POST', 403, ['Content-Type: application/json'], '{}');
        expectHttp($url, 'POST', 403, ['Content-Type: application/json', 'Origin: https://example.invalid'], '{}');
        expectHttp($url, 'POST', 403, ['Content-Type: application/json', 'Origin: ' . $origin, 'Sec-Fetch-Site: same-site'], '{}');
        expectHttp($url, 'POST', 415, ['Content-Type: text/plain', 'Origin: ' . $origin], '{}');
        expectHttp($url, 'POST', 400, $headers, '{"prompt":"client input"}');
        expectHttp($url, 'POST', 413, $headers, str_repeat(' ', 65));
        expectHttp($origin . '/mirror/image.php?id=' . str_repeat('f', 64), 'POST', 404, $headers, '{}');
        expectHttp($url, 'PUT', 405);
        check(!is_file($private . '/provider-called'), 'Reads and rejected POSTs cannot invoke the provider');
        file_put_contents($private . '/openai-api-key.txt', TEST_KEY);
        $blockedUrl = $origin . '/mirror/image.php?id=' . issue($private, 'blocked', 'http-only');
        expectHttp($blockedUrl, 'POST', 422, $headers, '{}');
        expectHttp($blockedUrl, 'HEAD', 422);
        expectHttp($blockedUrl, 'GET', 422);
        $cooling = issue($private, 'cooling', 'http-only');
        file_put_contents($private . '/generated-images/' . $cooling . '.state',
            json_encode(['attempts' => [time()], 'retryAt' => time() + 30, 'blocked' => false], JSON_THROW_ON_ERROR));
        [$post, $retry] = expectHttp($origin . '/mirror/image.php?id=' . $cooling, 'POST', 202, $headers, '{}');
        check($post === '{"status":"retrying"}' && str_contains($retry, 'retry-after: '), 'Cooldown instructions are returned without generation');
        [$ready] = expectHttp($url, 'POST', 200, $headers, '{}');
        check($ready === '{"status":"ready"}', 'Valid issued ticket becomes ready');
        unlink($private . '/openai-api-key.txt');
        [$raster, $readyHeaders] = expectHttp($url, 'GET', 200);
        check($raster === png() && str_contains($readyHeaders, 'content-type: image/png')
            && str_contains($readyHeaders, 'cache-control: private, max-age=')
            && str_contains($readyHeaders, 'x-content-type-options: nosniff'), 'Ready GET returns the validated raster with private caching');
        [$head] = expectHttp($url, 'HEAD', 200);
        check($head === '', 'HEAD returns headers without bytes');
        expectHttp($url, 'POST', 200, $headers, '{}');
        check(file_get_contents($private . '/provider-called') === '海辺:landscape', 'The provider used only the ticket and was called once');
    } finally {
        proc_terminate($server);
        proc_close($server);
    }
}

$root = sys_get_temp_dir() . '/agent-cms-image-test-' . bin2hex(random_bytes(12));
$private = $root . '/private';
check(mkdir($private, 0700, true), 'Cannot create private fixture directory');
try {
    $unknown = str_repeat('0', 64);
    expectStatus(404, static fn() => readDemoImage($private, $unknown));
    expectStatus(404, static fn() => completeDemoImage($private, $unknown, neverGenerate(...)));
    check(!is_dir($private . '/generated-images'), 'Probing missing references must not create storage');
    $id = issue($private);
    check($id === issue($private) && $id !== issue($private, scope: 'draft-2') && $id !== issue($private, aspect: 'portrait'),
        'Identity is stable for a matching plan and scoped to the edit and aspect');
    expectStatus(422, static fn() => issue($private, aspect: '1:1'));
    expectStatus(422, static fn() => issue($private, prompt: str_repeat('あ', 3001)));
    check(readDemoImage($private, $id) === null, 'Issuance and reads leave a ticket pending');
    testConcurrentGeneration($private, $id);
    check(readDemoImage($private, $id)['bytes'] === png(), 'The published raster can be read');
    check(completeDemoImage($private, $id, neverGenerate(...)) === ['status' => 'ready'], 'Completed POST is idempotent');
    $bucket = $private . '/generated-images';
    $ticket = $bucket . '/' . $id . '.json';
    touch($ticket, time() - DEMO_IMAGE_TTL + 60);
    check(readDemoImage($private, $id)['maxAge'] === 3600 && filemtime($ticket) > time() - 60,
        'Successful reads refresh ticket retention');
    touch($ticket, time() - 86400);
    check(touchDemoImage($private, $id), 'A successful page edit can refresh a retained image');
    $retryId = issue($private, '再試行');
    expectStatus(502, static fn() => completeDemoImage($private, $retryId, static fn(): string => '<svg/>'));
    check(readDemoImage($private, $retryId) === null, 'Invalid bytes never become a ready raster');
    check(completeDemoImage($private, $retryId, neverGenerate(...))['status'] === 'retrying', 'Failed requests cool down');
    $state = $bucket . '/' . $retryId . '.state';
    $now = time();
    $stateWithAttempts = static fn(array $attempts): string => json_encode([
        'attempts' => $attempts, 'retryAt' => 0, 'blocked' => false,
    ], JSON_THROW_ON_ERROR);
    file_put_contents($state, $stateWithAttempts([$now]));
    expectStatus(502, static fn() => completeDemoImage($private, $retryId, static fn(): string => str_repeat('x', DEMO_IMAGE_MAX_BYTES + 1)));
    file_put_contents($state, $stateWithAttempts([$now, $now]));
    expectStatus(502, static fn() => completeDemoImage($private, $retryId, static fn(): string => 'unreadable'));
    $cooldown = completeDemoImage($private, $retryId, neverGenerate(...));
    check($cooldown['status'] === 'retrying' && $cooldown['retryAfter'] > 30, 'Three attempts trigger the hourly rate bound');
    file_put_contents($state, $stateWithAttempts([$now - 3660, $now - 3659, $now - 3658]));
    check(completeDemoImage($private, $retryId, png(...)) === ['status' => 'ready'], 'A later valid retry can recover');
    $blockedId = issue($private, '拒否');
    expectStatus(422, static fn() => completeDemoImage($private, $blockedId, static function (): never {
        throw new DemoError('Fixture moderation block', 422);
    }));
    expectStatus(422, static fn() => readDemoImage($private, $blockedId));
    expectStatus(422, static fn() => completeDemoImage($private, $blockedId, neverGenerate(...)));
    touch($ticket, time() - DEMO_IMAGE_TTL - 60);
    expectStatus(404, static fn() => readDemoImage($private, $id));
    expectStatus(404, static fn() => completeDemoImage($private, $id, neverGenerate(...)));
    check(!touchDemoImage($private, $id), 'A retired ticket cannot be restored by referencing it');
    $unrelated = $bucket . '/operator-notes.txt';
    touch($unrelated, time() - DEMO_IMAGE_TTL - 60);
    touch($bucket . '/.store.lock', time() - 3601);
    issue($private, '新しい画像');
    clearstatcache();
    check(!is_file($ticket) && !is_file($bucket . '/' . $id . '.raster') && is_file($unrelated),
        'Expired tickets and rasters are cleaned up without removing unrelated files');
    check(readDemoImage($private, $retryId)['bytes'] === png(), 'Cleanup preserves active images');
    check(!is_file($private . '/rate-limit.json'), 'Image use does not touch the edit quota');
    testEndpoint($root, $private);
} finally {
    $resolved = realpath($root);
    if ($resolved !== false && dirname($resolved) === realpath(sys_get_temp_dir())) {
        $files = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($resolved, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST);
        foreach ($files as $file) {
            $file->isDir() && !$file->isLink() ? rmdir($file->getPathname()) : unlink($file->getPathname());
        }
        rmdir($resolved);
    }
}

echo "Demo image assets OK\n";
