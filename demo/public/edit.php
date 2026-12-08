<?php

declare(strict_types=1);

namespace AgentCmsDemo;

require_once __DIR__ . '/demo-service.php';

if (PHP_SAPI !== 'cli' && !defined(__NAMESPACE__ . '\\COMPOSE_ENDPOINT')) {
    runEndpoint();
}
