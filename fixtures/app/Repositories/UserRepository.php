<?php

namespace App\Repositories;

use App\Models\User;
use App\Support\Collection;

class UserRepository
{
    /**
     * 全部使用者。
     *
     * @return User[]
     */
    public function all(): array
    {
        return [];
    }

    /**
     * @return Collection<int, User>
     */
    public function collect(): Collection
    {
        return new Collection();
    }
}
