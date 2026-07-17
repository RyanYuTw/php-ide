<?php

namespace App\Support;

class Collection
{
    /** @var array */
    private array $items = [];

    public function first(): mixed
    {
        return $this->items[0] ?? null;
    }

    public function count(): int
    {
        return count($this->items);
    }

    public function map(callable $fn): static
    {
        return $this;
    }
}
