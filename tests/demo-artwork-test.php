<?php

declare(strict_types=1);

use function AgentCmsDemo\normalizeComposedSite;

require __DIR__ . '/../demo/public/compose.php';

$drawing = <<<'HTML'
<figure><svg viewBox="0 0 180 100" role="img" aria-label="山の稜線">
  <title>稜線の朝</title><defs><linearGradient id="am"><stop offset="80%" stop-color="#b5ccf2"/></linearGradient></defs>
  <path d="M0 85L76 15L118 74L152 39L180 88Z" fill="url(#am)"/>
  <text x="8" y="95" font-size="7">標高 1200 m</text>
  <image href="https://example.org/photo.png" width="12" height="12" />
</svg><figcaption>観測所から見た山並み</figcaption></figure>
HTML;
$site = (object) ['name' => '観測所', 'css' => '', 'pages' => [(object) ['slug' => 'home', 'title' => '稜線', 'html' => $drawing]]];
$cleaned = normalizeComposedSite($site, false);
$html = $cleaned['pages'][0]['html'] ?? '';
foreach (['viewBox="0 0 180 100"', '<linearGradient', 'fill="url(#am)"', '<path', '標高 1200 m', '<figcaption>'] as $expected) {
    if (!str_contains($html, $expected)) throw new RuntimeException('The illustration lost ' . $expected);
}
if (str_contains($html, 'example.org') || str_contains($html, '<image')) {
    throw new RuntimeException('External imagery was retained in the local drawing');
}
if (normalizeComposedSite(json_decode(json_encode($cleaned, JSON_THROW_ON_ERROR)), false) !== $cleaned) {
    throw new RuntimeException('Re-editing altered the normalized illustration');
}
echo "Standalone illustration and round-trip passed.\n";
