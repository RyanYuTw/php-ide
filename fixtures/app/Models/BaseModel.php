<?php

namespace App\Models;

use App\Concerns\HasUuid;

abstract class BaseModel
{
    use HasUuid;

    public int $id;

    public function save(): bool
    {
        return true;
    }

    public function fresh(): static
    {
        return $this;
    }
}
