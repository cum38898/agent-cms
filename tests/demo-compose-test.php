<?php

declare(strict_types=1);

use AgentCmsDemo\DemoError;
use function AgentCmsDemo\composeDraft;
use function AgentCmsDemo\composeEditContext;
use function AgentCmsDemo\composeJson;
use function AgentCmsDemo\composeSample;
use function AgentCmsDemo\composeWithProvider;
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

function plan(string $mode, string $scope = 'focus', array $references = []): object
{
    return (object) ['mode' => $mode, 'scope' => $scope, 'references' => $references];
}

function runStub(string $instruction, ?array $site, string $page, array $responses, ?array &$calls): array
{
    $calls = [];
    $stub = static function (array $payload, int $timeout, int $maxBytes) use (&$calls, $responses): object {
        $index = count($calls);
        check(isset($responses[$index]), 'No unexpected provider call');
        check($payload['model'] === 'gpt-6-luna' && $payload['service_tier'] === 'fast' && $payload['store'] === false,
            'Every public studio request selects GPT-6 Luna Fast');
        $routing = $payload['text']['format']['name'] === 'demo_edit_intent';
        check($payload['reasoning']['effort'] === ($routing ? 'none' : 'low'), 'Routing and generation use their own reasoning budgets');
        $calls[] = [
            'name' => $payload['text']['format']['name'], 'instructions' => $payload['instructions'],
            'data' => json_decode($payload['input'], true, 12, JSON_THROW_ON_ERROR),
            'timeout' => $timeout, 'maxBytes' => $maxBytes,
        ];
        return $responses[$index];
    };
    return composeWithProvider($instruction, $site, $page, $stub);
}

function checkError(callable $operation, int $status, string $description): void
{
    try {
        $operation();
    } catch (DemoError $error) {
        check($error->getCode() === $status, $description);
        return;
    }
    check(false, $description);
}

$starter = fixture('starter.json');
$original = normalizeComposedSite($starter->original);
$example = normalizeComposedSite($starter->example);
check($original !== null && $example !== null, 'Both authored sites should survive validation');
check(composeSample($starter->instruction, $original, 'home') === $example, 'First edit should use the free sample');
check(composeSample("　" . $starter->instruction . "\r\n", $original, 'home') === $example, 'The prefilled instruction tolerates accidental surrounding whitespace');
check(composeSample($starter->instruction, $example, 'home') === null, 'A follow-up should use the current site');
check(count($example['pages']) === 2 && str_contains($example['pages'][0]['html'], 'href="library.html"'), 'The sample links to its new page');

$newInstruction = '架空の山岳気象台のサイトにして';
$newSite = (object) ['site' => (object) [
    'name' => '風渡り山岳気象台', 'css' => ':root{color:#103040}',
    'pages' => [(object) [
        'slug' => 'home', 'title' => '本日の観測', 'html' => '<main><h1>風渡り山岳気象台</h1>'
            . '<svg viewBox="0 0 100 50" aria-label="稜線"><path d="M0 50L40 6L95 50Z" fill="currentColor"></path></svg>'
            . '<img src="assets/library.webp" alt="誤って持ち込まれた写真"></main>',
    ]],
]];
$created = runStub($newInstruction, $example, 'library', [plan('new'), $newSite], $calls);
check(count($calls) === 2 && $calls[0]['name'] === 'demo_edit_intent' && $calls[0]['data'] === ['instruction' => $newInstruction], 'The intent step sees only the new instruction');
check($calls[1]['name'] === 'demo_new_site' && $calls[1]['data'] === ['instruction' => $newInstruction], 'Automatic independent creation receives no previous page, site name, CSS, or content');
check(!str_contains($calls[1]['instructions'], 'library.webp') && !str_contains($calls[1]['instructions'], $example['name']), 'The new-site prompt contains no fixture cues');
check($created['operation'] === 'create' && array_column($created['site']['pages'], 'slug') === ['home'], 'Creation replaces all old pages and can direct the preview to Home');
check($created['site']['name'] === '風渡り山岳気象台' && $created['site']['css'] === ':root{color:#103040}', 'Creation replaces the name and stylesheet');
check(str_contains($created['site']['pages'][0]['html'], '<svg') && str_contains($created['site']['pages'][0]['html'], '<path'), 'Original static illustrations survive normalization');
check(!str_contains($created['site']['pages'][0]['html'], '<img'), 'Creation cannot reuse the sample photo even if the provider returned it');

check(composeDraft(null, 'home') === null, 'A blank starting point is valid at home');
checkError(static fn() => composeDraft(null, 'library'), 400, 'A blank starting point has no detail pages');
$newCall = $calls[1];
$blankResult = runStub($newInstruction, null, 'home', [$newSite], $calls);
check($calls === [$newCall] && $blankResult === $created, 'Explicit blank starts directly with the same isolated fresh generator');
checkError(static fn() => runStub('こんにちは', null, 'home', [(object) ['site' => null]], $calls), 422, 'An irrelevant prompt on blank returns a recoverable error');

$followup = 'このページの開室時間を表にして。';
$guide = (object) ['slug' => 'library', 'title' => '開室時間', 'html' => '<main><h1>土曜日</h1><table><tr><th>開室</th><td>13時</td></tr></table><a href="home.html">戻る</a></main>'];
$times = (object) ['name' => null, 'css' => null, 'pages' => [$guide], 'page_order' => null];
$editResult = runStub($followup, $example, 'library', [plan('edit'), $times], $calls);
$input = $calls[1]['data'];
check($input['page'] === 'library' && $input['instruction'] === $followup && $input['site']['pages'] === [$example['pages'][1]], 'A page edit receives the current focused body');
check($calls[0]['data'] === ['instruction' => $followup] && $input['site']['css'] === $example['css'], 'The current stylesheet is available only after choosing edit');
check(array_column($input['site']['manifest'], 'slug') === ['home', 'library'], 'The context describes all existing slugs without unrelated full bodies');
$edited = $editResult['site'];
check($edited !== null && str_contains($edited['pages'][1]['html'], '<table>'), 'The detail page can change structure');
check($edited['pages'][0] === $example['pages'][0] && $edited['css'] === $example['css'], 'An untouched page and stylesheet survive the second edit exactly');

$restyle = (object) ['name' => null, 'css' => 'body{background:#f9efe1}', 'pages' => [], 'page_order' => null];
$restyled = runStub('写真は残して新しく', $example, 'home', [plan('edit', 'site'), $restyle], $calls);
check($calls[1]['data']['site']['pages'] === $example['pages'] && str_contains($restyled['site']['pages'][0]['html'], 'src="assets/library.webp"'), 'An explicit preservation request includes the existing creative material');
check($restyled['site']['pages'] === $example['pages'] && $restyled['site']['css'] === $restyle->css, 'A stylesheet-only change needs no page replacements');

$unchanged = ['site' => $example, 'source' => 'unchanged'];
check(runStub('こんにちは', $example, 'home', [plan('unchanged')], $calls) === $unchanged && count($calls) === 1, 'Irrelevant edit returns the original draft without generating');
$sameEdit = (object) ['name' => $example['name'], 'css' => $example['css'], 'pages' => [], 'page_order' => null];
check(runStub('同じ設定にして。', $example, 'home', [plan('edit'), $sameEdit], $calls) === $unchanged, 'Identical normalized results keep the original draft and are uncharged');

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

$longDraft = (object) ['name' => '長いサイト', 'css' => 'main{color:#333}', 'pages' => []];
for ($index = 1; $index <= 40; $index++) {
    $longDraft->pages[] = (object) [
        'slug' => $index === 1 ? 'home' : 'page-' . $index,
        'title' => $index === 40 ? '奥の個別設定' : '記事 ' . $index,
        'html' => '<main><h1>記事 ' . $index . '</h1><p>' . str_repeat('記事。', 1100) . '</p></main>',
    ];
}
$encoded = json_encode(['instruction' => $followup, 'page' => 'home', 'site' => $longDraft], JSON_THROW_ON_ERROR);
check(strlen($encoded) > 98304 && strlen($encoded) < AgentCmsDemo\MAX_COMPOSE_BYTES, 'The request cap accepts a large 40-page draft with JSON escape expansion');
$many = composeDraft(json_decode($encoded, false, 12, JSON_THROW_ON_ERROR)->site, 'home');
check($many !== null && count($many['pages']) === 40, 'All 40 pages survive request validation');
$lastPage = (object) ['slug' => 'page-40', 'title' => '更新したページ', 'html' => '<main><h1>更新しました</h1></main>'];
$lastEdit = (object) ['name' => null, 'css' => null, 'pages' => [$lastPage], 'page_order' => null];
$lastResult = runStub('奥の個別設定ページの見出しを変えて。', $many, 'home', [plan('edit', 'pages', ['奥の個別設定']), $lastEdit], $calls);
$context = $calls[1]['data']['site'];
check(array_column($context['pages'], 'slug') === ['page-40', 'home'] && count($context['manifest']) === 40, 'A named edit sends the matched body and current page with a compact full manifest');
check(array_slice($lastResult['site']['pages'], 0, 39) === array_slice($many['pages'], 0, 39), 'Untouched pages survive editing a forty-page site byte for byte');
check($lastResult['site']['pages'][39] === (array) $lastPage, 'The final page can be edited independently');
$siteContext = composeEditContext($many, 'home', 'site', []);
check(count($siteContext['manifest']) === 40 && count($siteContext['pages']) < 40
    && strlen(composeJson($siteContext)) <= AgentCmsDemo\MAX_MODEL_CONTEXT_BYTES, 'Large-site context has a separate size bound without losing the manifest');
$longDraft->pages[] = (object) ['slug' => 'extra', 'title' => '上限を超えたページ', 'html' => '<h1>追加</h1>'];
check(normalizeComposedSite($longDraft) === null, 'A 41st page is rejected without discarding the previous 40');

$legacy = fixture('sample.json');
check(sampleSite($legacy->instruction, validateSite($legacy->original)) === validateSite($legacy->example), 'Already-open clients can still replay their original sample');
$legacyPayload = AgentCmsDemo\providerPayload('タイトルを変えて。', validateSite($legacy->original));
check($legacyPayload['model'] === 'gpt-6-luna' && $legacyPayload['service_tier'] === 'fast', 'Older clients use the same selected model and tier');
echo "Demo sample, isolated creation, page context, structural edits, 40-page drafts and legacy checks passed.\n";
