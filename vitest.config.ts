import { defineConfig } from 'vitest/config';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const root = __dirname;
const serverPackageRoot = path.join(root, 'apps', 'server-rapid');

/**
 * The AirState server sources are `.mts` files that import each other using the
 * post-compile `.mjs` specifiers. Map those back to the on-disk `.mts` sources
 * so the tests can run directly against source.
 */
function mtsSourceResolver() {
    return {
        name: 'airstate:mts-source-resolver',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            if (!importer || !source.startsWith('.') || !source.endsWith('.mjs')) {
                return null;
            }

            const candidate = path.resolve(path.dirname(importer), source).replace(/\.mjs$/, '.mts');
            return fs.existsSync(candidate) ? candidate : null;
        },
    };
}

/**
 * This is a pnpm workspace, so the server's runtime dependencies (express, ws,
 * @trpc/server, ...) are installed under `apps/server-rapid/node_modules` rather
 * than the repository root. Resolve bare specifiers from there and hand them to
 * Node directly (external) so CJS/native deps keep working.
 */
function workspaceDependencyResolver() {
    const requireFromServer = createRequire(path.join(serverPackageRoot, 'package.json'));
    const requireFromRoot = createRequire(path.join(root, 'package.json'));

    return {
        name: 'airstate:workspace-dependency-resolver',
        enforce: 'pre' as const,
        resolveId(source: string) {
            if (source.startsWith('.') || source.startsWith('/') || source.startsWith('\0')) return null;
            if (source.startsWith('node:') || source.startsWith('virtual:')) return null;

            // anything already installed at the repo root (vitest, supertest, ...)
            // is left to vite's own resolution
            try {
                requireFromRoot.resolve(source);
                return null;
            } catch {
                /* not a root dependency; fall through */
            }

            try {
                const resolved = requireFromServer.resolve(source);
                if (!path.isAbsolute(resolved)) return null;

                return { id: pathToFileURL(resolved).href, external: true as const };
            } catch {
                return null;
            }
        },
    };
}

export default defineConfig({
    plugins: [mtsSourceResolver(), workspaceDependencyResolver()],
    test: {
        include: ['tests/**/*.spec.ts'],
        setupFiles: ['./tests/utils/setupEnv.ts'],
        testTimeout: 60_000,
        hookTimeout: 120_000,
        fileParallelism: false,
        pool: 'forks',
    },
});
