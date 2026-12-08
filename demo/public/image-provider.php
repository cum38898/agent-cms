<?php

declare(strict_types=1);

namespace AgentCmsDemo;

require_once __DIR__ . '/demo-service.php';

const IMAGE_MODEL = 'gpt-image-2.6-flare';

function demoImagePayload(string $prompt, string $aspect): array
{
    $size = match ($aspect) {
        'landscape' => '1536x1024',
        'portrait' => '1024x1536',
        'square' => '1024x1024',
        default => throw new DemoError('画像の縦横比を読み取れませんでした。', 422),
    };
    return [
        'model' => IMAGE_MODEL, 'prompt' => $prompt, 'size' => $size,
        'quality' => 'medium', 'complexity' => 'low', 'output_format' => 'webp', 'output_compression' => 82,
    ];
}

function decodeDemoImageResponse(int $status, string $body): string
{
    $response = json_decode($body, true, 12);
    if ($status !== 200) {
        if (in_array($response['error']['code'] ?? null, ['moderation_blocked', 'content_policy_violation'], true)) {
            throw new DemoError('この内容の画像は作れませんでした。別の題材や表現を指示してください。', 422);
        }
        throw new DemoError('現在、画像を生成できません。時間をおいてお試しください。', 503);
    }
    $encoded = $response['data'][0]['b64_json'] ?? null;
    $image = is_string($encoded) ? base64_decode($encoded, true) : false;
    if ($image === false || $image === '') {
        throw new DemoError('画像データを受け取れませんでした。', 502);
    }
    return $image;
}

function generateDemoImage(string $prompt, string $aspect, string $directory, string $key): string
{
    try {
        [$status, $body] = postOpenAi('images/generations', demoImagePayload($prompt, $aspect), $key, 115, 12 * 1024 * 1024);
    } catch (DemoError $error) {
        throw new DemoError('画像の生成サービスと通信できませんでした。', $error->getCode());
    }
    return decodeDemoImageResponse($status, $body);
}
