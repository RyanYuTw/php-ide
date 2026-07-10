<?php

namespace App\Concerns;

trait HasUuid
{
    public string $uuid;

    public function generateUuid(): string
    {
        return bin2hex(random_bytes(16));
    }
}
