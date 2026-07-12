<?php

use Acme\Routing\Router;

function config(string $key, mixed $default = null): mixed
{
    return $default;
}

function router(): Router
{
    return new Router();
}
