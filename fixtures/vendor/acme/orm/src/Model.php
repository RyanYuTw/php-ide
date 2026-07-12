<?php

namespace Acme\Orm;

/**
 * 模擬 Composer 套件裡的框架基底類別（如 Eloquent Model）。
 * 用來驗證 vendor/ 索引：專案類別繼承它之後，跳轉／補全／Inspections
 * 都必須看得到這裡定義的成員。
 */
abstract class Model
{
    protected array $attributes = [];

    public function getAttribute(string $key): mixed
    {
        return $this->attributes[$key] ?? null;
    }

    public function setAttribute(string $key, mixed $value): static
    {
        $this->attributes[$key] = $value;
        return $this;
    }

    public function persist(): bool
    {
        return true;
    }

    public static function query(): Builder
    {
        return new Builder();
    }
}
