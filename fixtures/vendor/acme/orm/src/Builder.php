<?php

namespace Acme\Orm;

class Builder
{
    public function where(string $column, mixed $value): static
    {
        return $this;
    }

    public function first(): ?Model
    {
        return null;
    }
}
