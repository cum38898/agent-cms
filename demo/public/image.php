<?php

declare(strict_types=1);

namespace AgentCmsDemo;

require_once __DIR__ . '/image-assets.php';

function checkDemoImagePost(): void
{
    $https = strtolower($_SERVER['HTTPS'] ?? '');
    $secure = ($https !== '' && $https !== 'off') || (string) ($_SERVER['SERVER_PORT'] ?? '') === '443'
        || ($_SERVER['REQUEST_SCHEME'] ?? '') === 'https';
    $scheme = $secure ? 'https' : 'http';
    $host = strtolower($_SERVER['HTTP_HOST'] ?? '');
    $host = preg_replace($secure ? '/:443\z/' : '/:80\z/', '', $host);
    if (preg_match('/\A(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?\z/', $host) !== 1
        || strtolower($_SERVER['HTTP_ORIGIN'] ?? '') !== $scheme . '://' . $host
        || ($_SERVER['HTTP_SEC_FETCH_SITE'] ?? 'same-origin') !== 'same-origin') {
        throw new DemoError('デモのページから画像の生成をお試しください。', 403);
    }
    $mediaType = strtolower(trim(explode(';', $_SERVER['CONTENT_TYPE'] ?? '', 2)[0]));
    if ($mediaType !== 'application/json') {
        throw new DemoError('画像の生成依頼を JSON で送信してください。', 415);
    }
    if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > 64) {
        throw new DemoError('画像の生成依頼が長すぎます。', 413);
    }
    $body = file_get_contents('php://input', false, null, 0, 65);
    if (!is_string($body) || strlen($body) > 64) {
        throw new DemoError('画像の生成依頼が長すぎます。', 413);
    }
    if (!requiredFields(json_decode($body, false, 4), [])) {
        throw new DemoError('画像の生成依頼を読み取れませんでした。', 400);
    }
}

function sendDemoImageJson(int $status, array $document, ?int $retryAfter = null): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    if ($retryAfter !== null) {
        header('Retry-After: ' . $retryAfter);
    }
    echo json_encode($document, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
}

function runDemoImageEndpoint(): void
{
    ini_set('display_errors', '0');
    ini_set('zend.exception_ignore_args', '1');
    header('Cache-Control: no-store');
    header('X-Content-Type-Options: nosniff');
    header('Cross-Origin-Resource-Policy: same-origin');
    header('Referrer-Policy: no-referrer');
    $method = $_SERVER['REQUEST_METHOD'] ?? '';
    try {
        if (!in_array($method, ['GET', 'HEAD', 'POST'], true)) {
            header('Allow: GET, HEAD, POST');
            throw new DemoError('この操作には GET、HEAD または POST を使用してください。', 405);
        }
        if ($method === 'POST') {
            checkDemoImagePost();
        }
        $id = $_GET['id'] ?? null;
        if (!validDemoImageId($id)) {
            throw new DemoError(DEMO_IMAGE_MISSING, 404);
        }
        $private = privateDirectory();
        if ($method === 'POST') {
            ignore_user_abort(true);
            $result = completeDemoImage($private, $id, static function (string $prompt, string $aspect) use ($private): string {
                require_once __DIR__ . '/image-provider.php';
                return generateDemoImage($prompt, $aspect, $private, readKey($private));
            });
            sendDemoImageJson($result['status'] === 'ready' ? 200 : 202, ['status' => $result['status']], $result['retryAfter'] ?? null);
            return;
        }
        $image = readDemoImage($private, $id);
        if ($image === null) {
            http_response_code(202);
            header('Content-Length: 0');
            header('Retry-After: 3');
            return;
        }
        header('Content-Type: ' . $image['type']);
        header('Content-Length: ' . strlen($image['bytes']));
        header('Cache-Control: private, max-age=' . $image['maxAge']);
        if ($method === 'GET') {
            echo $image['bytes'];
        }
    } catch (\Throwable $error) {
        $status = $error instanceof DemoError ? $error->getCode() : 500;
        $message = $error instanceof DemoError && $status !== 503 ? $error->getMessage() : DEMO_IMAGE_UNAVAILABLE;
        if ($method === 'HEAD') {
            http_response_code($status);
            return;
        }
        sendDemoImageJson($status, ['error' => $message]);
    }
}

if (PHP_SAPI !== 'cli') {
    runDemoImageEndpoint();
}
