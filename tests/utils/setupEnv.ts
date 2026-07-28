/**
 * Runs before any test file is imported.
 *
 * The AirState server validates `process.env` at import time with a strict
 * schema that only allows `development` | `production`, but test runners default
 * `NODE_ENV` to `test`. Normalize it (and quiet the logger) so the real app
 * modules can be imported as-is.
 */
if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'production') {
    process.env.NODE_ENV = 'production';
}

// the ip-location-api postinstall database is not needed for HTTP-level tests
process.env.SKIP_IP_DB_UPDATE ??= '1';
