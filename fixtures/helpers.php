<?php

const APP_VERSION = '1.0.0';

function str_slugify(string $value): string
{
    return strtolower(preg_replace('/[^a-z0-9]+/i', '-', $value));
}

function array_flatten(array $items): array
{
    return iterator_to_array(
        new \RecursiveIteratorIterator(new \RecursiveArrayIterator($items)),
        false
    );
}
