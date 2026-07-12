<?php

namespace App\Models;

use Acme\Orm\Model;

class Post extends Model
{
    public function title(): string
    {
        return (string) $this->getAttribute('title');
    }

    public function touch(): bool
    {
        return $this->persist();
    }
}
