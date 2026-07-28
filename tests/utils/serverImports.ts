import * as path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/**
 * This repository is a pnpm workspace: the AirState server's runtime
 * dependencies (express, ws, @trpc/server, ...) live under
 * `apps/server-rapid/node_modules`, not at the repository root. These helpers
 * resolve modules relative to the server package so the tests can boot the real
 * app in-process without duplicating its dependency tree.
 */

export const serverPackageRoot = path.resolve(import.meta.dirname, '..', '..', 'apps', 'server-rapid');

const requireFromServer = createRequire(path.join(serverPackageRoot, 'package.json'));

/** Dynamically import one of the server package's own dependencies. */
export async function importServerDependency<T = any>(specifier: string): Promise<T> {
    const resolved = requireFromServer.resolve(specifier);
    const imported = await import(pathToFileURL(resolved).href);
    return ((imported as any).default ?? imported) as T;
}

/** Import a namespace (no default unwrapping) from the server's dependencies. */
export async function importServerDependencyNamespace<T = any>(specifier: string): Promise<T> {
    const resolved = requireFromServer.resolve(specifier);
    return (await import(pathToFileURL(resolved).href)) as T;
}
