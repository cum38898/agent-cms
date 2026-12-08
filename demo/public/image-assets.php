<?php

declare(strict_types=1);

namespace AgentCmsDemo;

require_once __DIR__ . '/demo-service.php';

const DEMO_IMAGE_ASPECTS = ['landscape', 'portrait', 'square'];
const DEMO_IMAGE_TTL = 7 * 86400;
const DEMO_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const DEMO_IMAGE_MAX_SIDE = 2048;
const DEMO_IMAGE_MAX_ATTEMPTS = 3;
const DEMO_IMAGE_ATTEMPT_WINDOW = 3600;
const DEMO_IMAGE_RETRY_SECONDS = 30;
const DEMO_IMAGE_STALE_SECONDS = 180;
const DEMO_IMAGE_UNAVAILABLE = '現在、画像を利用できません。時間をおいてお試しください。';
const DEMO_IMAGE_MISSING = '画像の利用期限が切れたか、画像が見つかりませんでした。';
const DEMO_IMAGE_BLOCKED = 'この内容の画像は作れませんでした。別の題材や表現を指示してください。';

function validDemoImageId(mixed $id): bool
{
    return is_string($id) && preg_match('/\A[a-f0-9]{64}\z/', $id) === 1;
}

function demoImageBucket(string $private, bool $create = false): ?string
{
    $bucket = $private . '/generated-images';
    if (!is_dir($bucket) && $create) {
        @mkdir($bucket, 0700);
    }
    if (is_link($bucket) || ($create && !is_dir($bucket))) {
        throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
    }
    return is_dir($bucket) ? $bucket : null;
}

function demoImageLock(string $path)
{
    $lock = is_link($path) ? false : @fopen($path, 'c+b');
    if ($lock === false) {
        throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
    }
    return $lock;
}

function withDemoImageStore(string $bucket, callable $operation): mixed
{
    $path = $bucket . '/.store.lock';
    $lock = demoImageLock($path);
    try {
        if (!flock($lock, LOCK_EX)) {
            throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
        }
        return $operation($path);
    } finally {
        fclose($lock);
    }
}

function demoImageModified(string $path): ?int
{
    clearstatcache(true, $path);
    $mtime = !is_link($path) && is_file($path) ? @filemtime($path) : false;
    return $mtime === false ? null : $mtime;
}

function demoImageRemaining(string $base, int $now): int
{
    $modified = demoImageModified($base . '.json');
    return $modified === null ? 0 : max(0, min(DEMO_IMAGE_TTL, $modified + DEMO_IMAGE_TTL - $now));
}

function writeDemoImageFile(string $path, string $bytes): void
{
    $temporary = $path . '.part';
    if (is_file($temporary) || is_link($temporary)) {
        @unlink($temporary);
    }
    $file = @fopen($temporary, 'xb');
    if ($file === false) {
        throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
    }
    @chmod($temporary, 0600);
    try {
        $written = fwrite($file, $bytes);
        $flushed = fflush($file);
        fclose($file);
        if ($written !== strlen($bytes) || !$flushed || !@rename($temporary, $path)) {
            throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
        }
    } finally {
        if (is_resource($file)) {
            fclose($file);
        }
        if (is_file($temporary)) {
            @unlink($temporary);
        }
    }
}

function cleanDemoImages(string $bucket, string $storeLock, int $now): void
{
    if ((demoImageModified($storeLock) ?? $now) + 3600 > $now) {
        return;
    }
    $entries = [];
    foreach (glob($bucket . '/*', GLOB_NOSORT) ?: [] as $path) {
        if (preg_match('/\A([a-f0-9]{64})\.(?:lock|(?:json|state|raster)(?:\.part)?)\z/', basename($path), $match)) {
            $entries[$match[1]][] = $path;
        }
    }
    foreach ($entries as $id => $paths) {
        $base = $bucket . '/' . $id;
        $modified = demoImageModified($base . '.json');
        if ($modified === null) {
            foreach ($paths as $path) {
                $modified = max($modified ?? 0, demoImageModified($path) ?? $now);
            }
        }
        if ($modified + DEMO_IMAGE_TTL > $now) {
            continue;
        }
        // The store lock prevents a new worker opening this path while it is removed.
        $work = is_file($base . '.lock') && !is_link($base . '.lock') ? @fopen($base . '.lock', 'r+b') : false;
        if ($work !== false) {
            $idle = flock($work, LOCK_EX | LOCK_NB);
            fclose($work);
            if (!$idle) {
                continue;
            }
        } elseif (is_file($base . '.lock') || is_link($base . '.lock')) {
            continue;
        }
        foreach ($paths as $path) {
            if (is_file($path) && !is_link($path)) {
                @unlink($path);
            }
        }
    }
    @touch($storeLock, $now);
}

function issueDemoImage(string $private, string $key, string $scope, string $prompt, string $aspect): string
{
    if ($scope === '' || strlen($scope) > 8192 || preg_match('//u', $scope) !== 1
        || !validText($prompt, MAX_INSTRUCTION) || !in_array($aspect, DEMO_IMAGE_ASPECTS, true)) {
        throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 422);
    }
    $identity = json_encode([$scope, $prompt, $aspect], JSON_THROW_ON_ERROR);
    $id = hash_hmac('sha256', "agent-cms-demo-image-v1\n" . $identity, $key);
    $bucket = demoImageBucket($private, true);
    withDemoImageStore($bucket, static function (string $storeLock) use ($bucket, $id, $prompt, $aspect): void {
        $now = time();
        cleanDemoImages($bucket, $storeLock, $now);
        $ticket = $bucket . '/' . $id . '.json';
        if (demoImageModified($ticket) !== null) {
            if (!@touch($ticket, $now)) {
                throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
            }
            return;
        }
        writeDemoImageFile($ticket, json_encode(['prompt' => $prompt, 'aspect' => $aspect], JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
    });
    return 'image.php?id=' . $id;
}

function touchDemoImage(string $private, string $id): bool
{
    if (!validDemoImageId($id) || ($bucket = demoImageBucket($private)) === null) {
        return false;
    }
    return withDemoImageStore($bucket, static function () use ($bucket, $id): bool {
        $base = $bucket . '/' . $id;
        $now = time();
        return demoImageRemaining($base, $now) > 0 && @touch($base . '.json', $now);
    });
}

function demoImageType(string $bytes, bool $decode = false): ?string
{
    if ($bytes === '' || strlen($bytes) > DEMO_IMAGE_MAX_BYTES) {
        return null;
    }
    $image = @getimagesizefromstring($bytes);
    $allowed = [IMAGETYPE_WEBP => 'image/webp', IMAGETYPE_PNG => 'image/png', IMAGETYPE_JPEG => 'image/jpeg'];
    if ($image === false || !isset($allowed[$image[2]]) || $image[0] < 1 || $image[1] < 1
        || $image[0] > DEMO_IMAGE_MAX_SIDE || $image[1] > DEMO_IMAGE_MAX_SIDE) {
        return null;
    }
    $mime = $allowed[$image[2]];
    if (class_exists(\finfo::class) && (new \finfo(FILEINFO_MIME_TYPE))->buffer($bytes) !== $mime) {
        return null;
    }
    if ($decode && function_exists('imagecreatefromstring') && @imagecreatefromstring($bytes) === false) {
        return null;
    }
    return $mime;
}

function readDemoRaster(string $base): ?array
{
    $path = $base . '.raster';
    clearstatcache(true, $path);
    if (!is_file($path)) {
        return null;
    }
    $bytes = !is_link($path) ? @file_get_contents($path, false, null, 0, DEMO_IMAGE_MAX_BYTES + 1) : false;
    $type = is_string($bytes) ? demoImageType($bytes) : null;
    if ($type === null) {
        throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
    }
    return ['bytes' => $bytes, 'type' => $type];
}

function readDemoImage(string $private, string $id): ?array
{
    $bucket = demoImageBucket($private);
    if (!validDemoImageId($id) || $bucket === null
        || demoImageRemaining($bucket . '/' . $id, time()) === 0) {
        throw new DemoError(DEMO_IMAGE_MISSING, 404);
    }
    $image = readDemoRaster($bucket . '/' . $id);
    if ($image === null) {
        demoImageRetry($bucket . '/' . $id, time());
        return null;
    }
    $refreshed = touchDemoImage($private, $id);
    $remaining = $refreshed ? DEMO_IMAGE_TTL : demoImageRemaining($bucket . '/' . $id, time());
    if ($remaining === 0) {
        throw new DemoError(DEMO_IMAGE_MISSING, 404);
    }
    return $image + ['maxAge' => min(3600, $remaining)];
}

function readDemoImageRecord(string $path): mixed
{
    $json = !is_link($path) ? @file_get_contents($path, false, null, 0, 16385) : false;
    return is_string($json) && strlen($json) <= 16384 ? json_decode($json, false, 4) : null;
}

function writeDemoImageState(string $base, array $attempts, int $retryAt, bool $blocked = false): void
{
    writeDemoImageFile($base . '.state', json_encode([
        'attempts' => $attempts, 'retryAt' => $retryAt, 'blocked' => $blocked,
    ], JSON_THROW_ON_ERROR));
}

function demoImageRetry(string $base, int $now): array
{
    $path = $base . '.state';
    if (!is_file($path) && !is_link($path)) {
        return [[], 0];
    }
    $state = readDemoImageRecord($path);
    if (!is_array($state->attempts ?? null) || !array_is_list($state->attempts)
        || count($state->attempts) > DEMO_IMAGE_MAX_ATTEMPTS
        || !is_int($state->retryAt ?? null) || $state->retryAt < 0
        || !is_bool($state->blocked ?? null)) {
        throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
    }
    if ($state->blocked) {
        throw new DemoError(DEMO_IMAGE_BLOCKED, 422);
    }
    $attempts = [];
    foreach ($state->attempts as $started) {
        if (!is_int($started) || $started < 1) {
            throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
        }
        if ($started > $now - DEMO_IMAGE_ATTEMPT_WINDOW) {
            $attempts[] = $started;
        }
    }
    $waitUntil = count($attempts) === DEMO_IMAGE_MAX_ATTEMPTS ? min($attempts) + DEMO_IMAGE_ATTEMPT_WINDOW : 0;
    return [$attempts, max($waitUntil, $state->retryAt)];
}

function completeDemoImage(string $private, string $id, callable $generate): array
{
    $bucket = demoImageBucket($private);
    if (!validDemoImageId($id) || $bucket === null || demoImageRemaining($bucket . '/' . $id, time()) === 0) {
        throw new DemoError(DEMO_IMAGE_MISSING, 404);
    }
    $base = $bucket . '/' . $id;
    $lock = withDemoImageStore($bucket, static function (string $storeLock) use ($bucket, $base) {
        $now = time();
        cleanDemoImages($bucket, $storeLock, $now);
        if (demoImageRemaining($base, $now) === 0) {
            throw new DemoError(DEMO_IMAGE_MISSING, 404);
        }
        $work = demoImageLock($base . '.lock');
        if (!flock($work, LOCK_EX | LOCK_NB)) {
            fclose($work);
            return null;
        }
        return $work;
    });
    if ($lock === null) {
        return ['status' => 'generating', 'retryAfter' => 3];
    }
    try {
        if (readDemoRaster($base) !== null) {
            touchDemoImage($private, $id);
            return ['status' => 'ready'];
        }
        $ticket = readDemoImageRecord($base . '.json');
        if (!validText($ticket->prompt ?? null, MAX_INSTRUCTION)
            || !in_array($ticket->aspect ?? null, DEMO_IMAGE_ASPECTS, true)) {
            throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 503);
        }
        $now = time();
        [$attempts, $retryAt] = demoImageRetry($base, $now);
        if ($retryAt > $now) {
            return ['status' => 'retrying', 'retryAfter' => min(DEMO_IMAGE_ATTEMPT_WINDOW, $retryAt - $now)];
        }
        // A valid ticket may be opened just before expiry. Keep it live for this accepted job.
        if (!touchDemoImage($private, $id) && demoImageRemaining($base, time()) === 0) {
            throw new DemoError(DEMO_IMAGE_MISSING, 404);
        }
        $attempts[] = $now;
        writeDemoImageState($base, $attempts, $now + DEMO_IMAGE_STALE_SECONDS);
        try {
            $bytes = $generate($ticket->prompt, $ticket->aspect);
            if (!is_string($bytes) || demoImageType($bytes, true) === null) {
                throw new DemoError(DEMO_IMAGE_UNAVAILABLE, 502);
            }
        } catch (\Throwable $error) {
            $code = $error instanceof DemoError ? $error->getCode() : 502;
            if ($code === 422) {
                writeDemoImageState($base, $attempts, 0, true);
                throw new DemoError(DEMO_IMAGE_BLOCKED, 422);
            }
            writeDemoImageState($base, $attempts, time() + DEMO_IMAGE_RETRY_SECONDS);
            throw new DemoError(DEMO_IMAGE_UNAVAILABLE, in_array($code, [429, 502, 503, 504], true) ? $code : 502);
        }
        writeDemoImageFile($base . '.raster', $bytes);
        touchDemoImage($private, $id);
        return ['status' => 'ready'];
    } finally {
        fclose($lock);
    }
}
