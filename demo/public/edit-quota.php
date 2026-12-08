<?php

declare(strict_types=1);

namespace AgentCmsDemo;

const DAILY_TOTAL = 600;
const DAILY_PER_ADDRESS = 50;
const REPLAY_SECONDS = 86400;
const RESERVATION_SECONDS = 120;
const MAX_NOOP_REPLAYS = 2 * DAILY_TOTAL;
const MAX_REPLAY_CLIENTS = 4;
const MAX_QUOTA_STATE_BYTES = 2 * 1024 * 1024;
const MAX_QUOTA_RESPONSE_BYTES = 2 * 1024 * 1024;

function normalizeFreeEditInstruction(string $instruction): string
{
    return preg_replace('/(*UCP)\A\s+|\s+\z/u', '', str_replace(["\r\n", "\r"], "\n", $instruction));
}

function validFreeEditId(mixed $value): bool
{
    return is_string($value) && preg_match('/\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/', $value) === 1;
}

function quotaDay(int $timestamp): string
{
    return (new \DateTimeImmutable('@' . $timestamp))->setTimezone(new \DateTimeZone('Asia/Tokyo'))->format('Y-m-d');
}

function withQuotaLock(string $directory, callable $operation): mixed
{
    // Keep this inode stable while replacing rate-limit.json atomically.
    $lock = @fopen($directory . '/rate-limit.lock', 'c');
    if ($lock === false) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
    try {
        if (!@flock($lock, LOCK_EX)) {
            throw new DemoError(SERVICE_UNAVAILABLE, 503);
        }
        return $operation();
    } finally {
        fclose($lock);
    }
}

function quotaHash(mixed $value): bool
{
    return is_string($value) && preg_match('/\A[a-f0-9]{64}\z/', $value) === 1;
}

function validQuotaDay(mixed $day, string $today): bool
{
    return is_string($day) && preg_match('/\A\d{4}-\d{2}-\d{2}\z/', $day) === 1 && $day <= $today;
}

function readQuota(string $directory, string $today): array
{
    $path = $directory . '/rate-limit.json';
    clearstatcache(true, $path);
    if (!file_exists($path)) {
        return ['day' => $today, 'counts' => [], 'requests' => []];
    }

    $json = @file_get_contents($path, false, null, 0, MAX_QUOTA_STATE_BYTES + 1);
    $state = is_string($json) && strlen($json) <= MAX_QUOTA_STATE_BYTES ? json_decode($json, true, 8) : null;
    $requests = $state['requests'] ?? [];
    if (!validQuotaDay($state['day'] ?? null, $today) || !is_array($state['counts'] ?? null) || !is_array($requests)) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
    foreach ($state['counts'] as $address => $count) {
        if (!quotaHash($address) || !is_int($count) || $count < 1 || $count > DAILY_PER_ADDRESS) {
            throw new DemoError(SERVICE_UNAVAILABLE, 503);
        }
    }
    foreach ($requests as $id => $request) {
        $status = $request['status'] ?? null;
        $clients = $request['clients'] ?? [];
        if (!quotaHash($id) || !is_int($request['expires'] ?? null)
            || !in_array($status, ['pending', 'openai', 'unchanged'], true)
            || !is_array($clients) || !array_is_list($clients) || count($clients) > MAX_REPLAY_CLIENTS
            || ($status === 'pending' && (!quotaHash($request['address'] ?? null)
                || !validQuotaDay($request['day'] ?? null, $today)))) {
            throw new DemoError(SERVICE_UNAVAILABLE, 503);
        }
        foreach ($clients as $client) {
            if (!quotaHash($client)) {
                throw new DemoError(SERVICE_UNAVAILABLE, 503);
            }
        }
    }
    $counts = $state['day'] === $today ? $state['counts'] : [];
    return ['day' => $today, 'counts' => $counts, 'requests' => $requests];
}

function writeQuota(string $directory, array $state): void
{
    $state['counts'] = (object) $state['counts'];
    $state['requests'] = (object) $state['requests'];
    $json = json_encode($state, JSON_THROW_ON_ERROR);
    $pending = $directory . '/rate-limit.pending';
    if (strlen($json) > MAX_QUOTA_STATE_BYTES || @file_put_contents($pending, $json) !== strlen($json)
        || !@rename($pending, $directory . '/rate-limit.json')) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
}

function removeQuotaFile(string $path): void
{
    clearstatcache(true, $path);
    if (file_exists($path) && !@unlink($path)) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
}

function reservationIsRunning(string $path): bool
{
    clearstatcache(true, $path);
    if (!file_exists($path)) {
        return false;
    }
    $lock = @fopen($path, 'r+');
    if ($lock === false) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
    try {
        if (@flock($lock, LOCK_EX | LOCK_NB, $wouldBlock)) {
            return false;
        }
        if ($wouldBlock) {
            return true;
        }
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    } finally {
        fclose($lock);
    }
}

function recordQuotaCompletion(array &$state, string $id, array $pending, string $status, int $expires): void
{
    if ($status === 'openai' && $pending['day'] === $state['day']) {
        $address = $pending['address'];
        $state['counts'][$address] = ($state['counts'][$address] ?? 0) + 1;
    }
    $state['requests'][$id] = ['status' => $status, 'expires' => $expires];
    if (isset($pending['clients'])) {
        $state['requests'][$id]['clients'] = $pending['clients'];
    }
}

function reconcileQuotaRequests(string $replays, array &$state, int $now): bool
{
    $changed = false;
    foreach ($state['requests'] as $id => $request) {
        $path = $replays . '/' . $id;
        if ($request['status'] === 'pending') {
            if (reservationIsRunning($path . '.active')) {
                continue;
            }
            removeQuotaFile($path . '.active');
            removeQuotaFile($path . '.writing');
            $responsePath = $path . '.response';
            clearstatcache(true, $responsePath);
            if (file_exists($responsePath)) {
                // The complete response was saved before the terminated job could commit the count.
                $savedAt = @filemtime($responsePath);
                if ($savedAt === false) {
                    throw new DemoError(SERVICE_UNAVAILABLE, 503);
                }
                if ($savedAt + REPLAY_SECONDS > $now) {
                    recordQuotaCompletion($state, $id, $request, 'openai', $savedAt + REPLAY_SECONDS);
                    $changed = true;
                    continue;
                }
                removeQuotaFile($responsePath);
            }
        } elseif ($request['expires'] > $now) {
            continue;
        } elseif ($request['status'] === 'openai') {
            removeQuotaFile($path . '.response');
        }
        unset($state['requests'][$id]);
        $changed = true;
    }
    return $changed;
}

function quotaInProgress(string $message): never
{
    if (PHP_SAPI !== 'cli') {
        header('Retry-After: 2');
    }
    throw new DemoError($message, 409);
}

function responseForQuotaReplay(string $path, string $status, array $identity): array
{
    if ($status === 'unchanged') {
        return ['site' => $identity['site'], 'source' => 'unchanged'];
    }
    $json = @file_get_contents($path . '.response', false, null, 0, MAX_QUOTA_RESPONSE_BYTES + 1);
    if (is_string($json) && str_starts_with($json, "\x1F\x8B")) {
        $json = function_exists('gzdecode') ? @gzdecode($json, MAX_QUOTA_RESPONSE_BYTES) : false;
    }
    $response = is_string($json) && strlen($json) <= MAX_QUOTA_RESPONSE_BYTES ? json_decode($json, true, 16) : null;
    if (($response['source'] ?? null) !== 'openai' || !is_array($response['site'] ?? null) || $response['site'] === []) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
    return $response;
}

function findQuotaRequest(array $requests, string $addressId, ?string $clientId): string
{
    if ($clientId !== null) {
        foreach ($requests as $id => $request) {
            if (in_array($clientId, $request['clients'] ?? [], true)) {
                return $id;
            }
        }
    }
    return $addressId;
}

function beginFreeEdit(string $directory, string $replays, string $addressId, ?string $clientId, string $address, string $key, array $identity): array
{
    $now = time();
    $day = quotaDay($now);
    $state = readQuota($directory, $day);
    if (!is_dir($replays) && !@mkdir($replays, 0700)) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
    if (reconcileQuotaRequests($replays, $state, $now)) {
        writeQuota($directory, $state);
    }

    $id = findQuotaRequest($state['requests'], $addressId, $clientId);
    $path = $replays . '/' . $id;
    $existing = $state['requests'][$id]['status'] ?? null;
    $clients = $state['requests'][$id]['clients'] ?? [];
    if ($existing !== null && $clientId !== null && !in_array($clientId, $clients, true) && count($clients) < MAX_REPLAY_CLIENTS) {
        $state['requests'][$id]['clients'][] = $clientId;
        writeQuota($directory, $state);
    }
    if ($existing === 'pending') {
        quotaInProgress('同じ編集を処理しています。少し待ってから、もう一度お試しください。');
    }
    if ($existing !== null) {
        return ['response' => responseForQuotaReplay($path, $existing, $identity)];
    }

    // Keep the same per-day address hash used by the previous counter.
    $addressHash = hash_hmac('sha256', $day . ':' . $address, $key);
    $total = array_sum($state['counts']);
    $byAddress = $state['counts'][$addressHash] ?? 0;
    if ($total >= DAILY_TOTAL || $byAddress >= DAILY_PER_ADDRESS) {
        throw new DemoError('本日の自由入力の利用上限に達しました。翌日、またはサンプル指示でお試しください。', 429);
    }
    foreach ($state['requests'] as $request) {
        if ($request['status'] === 'pending' && $request['day'] === $day && $request['expires'] > $now) {
            $total++;
            if ($request['address'] === $addressHash) {
                $byAddress++;
            }
        }
    }
    if ($total >= DAILY_TOTAL || $byAddress >= DAILY_PER_ADDRESS) {
        quotaInProgress('自由入力の編集を処理しています。少し待ってから、もう一度お試しください。');
    }

    $state['requests'][$id] = [
        'status' => 'pending', 'expires' => $now + RESERVATION_SECONDS, 'day' => $day, 'address' => $addressHash,
    ];
    if ($clientId !== null) {
        $state['requests'][$id]['clients'] = [$clientId];
    }
    writeQuota($directory, $state);
    $lock = @fopen($path . '.active', 'c');
    if ($lock === false) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
    if (!@flock($lock, LOCK_EX | LOCK_NB)) {
        fclose($lock);
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
    return ['lock' => $lock];
}

function trimNoopReplays(array &$requests): void
{
    $noops = [];
    foreach ($requests as $id => $request) {
        if ($request['status'] === 'unchanged') {
            $noops[$id] = $request['expires'];
        }
    }
    if (count($noops) > MAX_NOOP_REPLAYS) {
        asort($noops);
        unset($requests[array_key_first($noops)]);
    }
}

function finishFreeEdit(string $directory, string $path, string $id, mixed $lock, ?string $status, ?string $body): void
{
    $now = time();
    $state = readQuota($directory, quotaDay($now));
    $pending = $state['requests'][$id] ?? null;
    if (($pending['status'] ?? null) !== 'pending') {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }

    $expired = $pending['expires'] <= $now;
    if ($status === null || $expired) {
        unset($state['requests'][$id]);
        removeQuotaFile($path . '.response');
    } else {
        if ($status === 'openai' && (@file_put_contents($path . '.writing', $body) !== strlen($body)
            || !@rename($path . '.writing', $path . '.response'))) {
            throw new DemoError(SERVICE_UNAVAILABLE, 503);
        }
        recordQuotaCompletion($state, $id, $pending, $status, $now + REPLAY_SECONDS);
        if ($status === 'unchanged') {
            trimNoopReplays($state['requests']);
        }
    }

    // Release the request inode while the global lock still prevents another start.
    // Result metadata and the count commit together, before anything is sent to the client.
    fclose($lock);
    removeQuotaFile($path . '.active');
    writeQuota($directory, $state);
    if ($expired && $status !== null) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
}

/** $generate returns the full validated endpoint response, or throws to release the reservation. */
function runFreeEdit(string $directory, string $key, array $identity, callable $generate, ?string $requestId = null): array
{
    if ($requestId !== null && !validFreeEditId($requestId)) {
        throw new DemoError('編集の識別情報を読み取れませんでした。入力内容を確認して、もう一度お試しください。', 400);
    }
    $address = @inet_pton($_SERVER['REMOTE_ADDR'] ?? '');
    if ($address === false) {
        throw new DemoError(SERVICE_UNAVAILABLE, 503);
    }
    $identityJson = json_encode($identity, JSON_THROW_ON_ERROR);
    $id = hash_hmac('sha256', 'edit-replay:' . bin2hex($address) . ':' . $identityJson, $key);
    $clientId = $requestId === null ? null : hash_hmac('sha256', 'client-replay:' . $requestId . ':' . $identityJson, $key);
    $replays = $directory . '/edit-replays';
    $reserved = withQuotaLock($directory, static fn(): array => beginFreeEdit($directory, $replays, $id, $clientId, $address, $key, $identity));
    if (isset($reserved['response'])) {
        return $reserved['response'];
    }

    $lock = $reserved['lock'];
    $status = $body = null;
    try {
        $response = $generate();
        $source = $response['source'] ?? null;
        if (!is_array($response['site'] ?? null) || $response['site'] === []
            || !in_array($source, ['openai', 'unchanged'], true)
            || ($source === 'unchanged' && (count($response) !== 2 || $response['site'] !== ($identity['site'] ?? null)))) {
            throw new DemoError(INVALID_RESULT, 502);
        }
        if ($source === 'openai') {
            $json = json_encode($response, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
            if (strlen($json) > MAX_QUOTA_RESPONSE_BYTES) {
                throw new DemoError(INVALID_RESULT, 502);
            }
            $compressed = function_exists('gzencode') ? gzencode($json, 3) : false;
            $body = is_string($compressed) && strlen($compressed) < strlen($json) ? $compressed : $json;
        }
        $status = $source;
        return $response;
    } finally {
        try {
            withQuotaLock($directory, static fn() => finishFreeEdit($directory, $replays . '/' . $id, $id, $lock, $status, $body));
        } finally {
            if (is_resource($lock)) {
                fclose($lock);
            }
        }
    }
}
