<?php

namespace Acme\Support\Facades;

use Acme\Routing\Router;

/**
 * 模擬 Laravel Facade：真正的方法在底層 Router，
 * 靠 @method / @mixin 註解讓 IDE 看得懂。
 *
 * @method static Router get(string $uri, callable $action)
 * @method static Router post(string $uri, callable $action)
 * @mixin \Acme\Routing\Router
 */
class Route
{
    public static function __callStatic(string $method, array $arguments): mixed
    {
        return null;
    }
}
