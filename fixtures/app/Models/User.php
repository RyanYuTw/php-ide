<?php

namespace App\Models;

class User extends BaseModel
{
    public const STATUS_ACTIVE = 'active';
    public const STATUS_BANNED = 'banned';

    public int $id;
    protected string $name;
    private ?string $email = null;

    /**
     * 取得使用者顯示名稱。
     *
     * @return string 已解析的全名
     */
    public function getName(): string
    {
        return $this->name;
    }

    public function setEmail(?string $email): static
    {
        $this->email = $email;
        return $this;
    }

    public static function findById(int $id): ?self
    {
        return null;
    }
}
