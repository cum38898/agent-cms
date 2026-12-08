<?php

declare(strict_types=1);

use function AgentCmsDemo\composePayload;
use function AgentCmsDemo\composeSample;
use function AgentCmsDemo\mergeComposition;
use function AgentCmsDemo\normalizeComposedSite;
use function AgentCmsDemo\sampleSite;
use function AgentCmsDemo\validateSite;

require __DIR__ . '/../demo/public/compose.php';

function check(bool $result, string $description): void
{
    if (!$result) {
        throw new RuntimeException($description);
    }
}

function fixture(string $file): object
{
    return json_decode(file_get_contents(__DIR__ . '/../demo/public/' . $file), false, 12, JSON_THROW_ON_ERROR);
}

$starter = fixture('starter.json');
$original = normalizeComposedSite($starter->original);
$example = normalizeComposedSite($starter->example);
check($original !== null && $example !== null, 'Both authored sites should survive validation');
check(composeSample($starter->instruction, $original, 'home') === $example, 'First edit should use the free sample');
check(composeSample($starter->instruction, $example, 'home') === null, 'A follow-up should use the current site');
check(count($example['pages']) === 2 && str_contains($example['pages'][0]['html'], 'href="library.html"'), 'The sample links to its new page');

$followup = 'このページの開室時間を表にして。';
$payload = composePayload($followup, $example, 'library');
$input = json_decode($payload['input'], true, 12, JSON_THROW_ON_ERROR);
check($input['page'] === 'library' && $input['instruction'] === $followup && $input['site'] === $example, 'The model receives the visible page and current draft');

$guide = (object) ['slug' => 'library', 'title' => '開室時間', 'html' => '<main><h1>土曜日</h1><table><tr><th>開室</th><td>13時</td></tr></table><a href="home.html">戻る</a></main>'];
$times = (object) ['name' => null, 'css' => null, 'pages' => [$guide], 'page_order' => null];
$edited = mergeComposition($times, $example);
check($edited !== null && str_contains($edited['pages'][1]['html'], '<table>'), 'The detail page can change structure');
check($edited['pages'][0] === $example['pages'][0] && $edited['css'] === $example['css'], 'An untouched page and stylesheet survive the second edit exactly');

$newPage = (object) ['slug' => 'park', 'title' => '公園', 'html' => '<main><h1>公園清掃</h1><a href="library.html">図書室</a></main>'];
$split = (object) ['name' => null, 'css' => null, 'pages' => [$newPage], 'page_order' => ['home', 'park', 'library']];
$expanded = mergeComposition($split, $edited);
check($expanded !== null && array_column($expanded['pages'], 'slug') === ['home', 'park', 'library'], 'A follow-up can add and reorder pages');
check($expanded['pages'][2] === $edited['pages'][1], 'The previous edit survives the next one');
$split->page_order = ['park', 'library'];
check(mergeComposition($split, $edited) === null, 'An incomplete edit cannot remove the home page');

$guide->html = '<main id="案内"><a href="./library.html#%E6%A1%88%E5%86%85">開室時間</a><a href="/index.html">トップ</a><a>← 予定表に戻る</a><a href="https://example.org/">外部</a></main>';
$linked = mergeComposition($times, $example)['pages'][1]['html'];
check(str_contains($linked, 'href="library.html#案内"') && str_contains($linked, 'id="案内"'), 'Relative links work with Japanese fragment IDs');
check(substr_count($linked, 'href="home.html"') === 2, 'The home alias and a visibly labeled return link resolve to the home page');
check(!str_contains($linked, 'example.org'), 'Generated external links stay outside the preview');

$legacy = fixture('sample.json');
check(sampleSite($legacy->instruction, validateSite($legacy->original)) === validateSite($legacy->example), 'Already-open clients can still replay their original sample');
echo "Demo sample, page context, structural edits and legacy checks passed.\n";
