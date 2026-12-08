<?php

declare(strict_types=1);

namespace AgentCmsDemo;

/** The browser and the endpoint use the same static drawing vocabulary. */
function svgRules(): array
{
    static $rules;
    if ($rules === null) {
        $spec = json_decode(file_get_contents(__DIR__ . '/artwork.json'), true, 8, JSON_THROW_ON_ERROR);
        $elements = array_combine(array_map('strtolower', $spec['elements']), $spec['elements']);
        $attrs = [];
        foreach ($spec['attributes'] as $name => $kind) {
            $attrs[strtolower($name)] = [$name, '~\A(?:' . $spec['patterns'][$kind] . ')\z~u'];
        }
        $rules = ['elements' => $elements, 'attrs' => $attrs];
    }
    return $rules;
}

function renderDemoSvg(\DOMElement $node, int $depth = 0): string
{
    $rules = svgRules();
    $tag = $rules['elements'][strtolower($node->tagName)] ?? null;
    if ($tag === null || $depth > 32) {
        return '';
    }
    $attrs = [];
    foreach ($node->attributes as $attribute) {
        $rule = $rules['attrs'][strtolower($attribute->name)] ?? null;
        if ($rule && preg_match($rule[1], $attribute->value) === 1) {
            $attrs[$rule[0]] = $attribute->value;
        }
    }
    ksort($attrs);
    $html = '<' . $tag;
    foreach ($attrs as $name => $value) {
        $html .= ' ' . $name . '="' . encodeMarkup($value) . '"';
    }
    $html .= '>';
    $text = in_array($tag, ['title', 'desc', 'text', 'tspan'], true);
    foreach ($node->childNodes as $child) {
        if ($child instanceof \DOMElement) {
            $html .= renderDemoSvg($child, $depth + 1);
        } elseif ($text && $child instanceof \DOMText) {
            $html .= encodeMarkup($child->data);
        }
    }
    return $html . '</' . $tag . '>';
}
