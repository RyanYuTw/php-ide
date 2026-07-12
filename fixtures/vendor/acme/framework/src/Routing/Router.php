<?php

namespace Acme\Routing;

class Router
{
    public function get(string $uri, callable $action): static
    {
        return $this;
    }

    public function post(string $uri, callable $action): static
    {
        return $this;
    }

    public function name(string $name): static
    {
        return $this;
    }
}
