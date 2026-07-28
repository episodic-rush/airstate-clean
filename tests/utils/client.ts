import request from 'supertest';
import { importServerDependency, importServerDependencyNamespace } from './serverImports';

export interface TestClient {
    post(path: string): request.Test;
    get(path: string): request.Test;
    patch(path: string): request.Test;
    put(path: string): request.Test;
    delete(path: string): request.Test;

    /** HTTP base url of the service plane (usable for raw fetch). */
    baseUrl(): string;

    /**
     * The AirState "api plane" (server-state write API). It lives on its own
     * port in production, so deployments may expose it at a different origin —
     * override with the `API_URL` environment variable. Falls back to the main
     * app url.
     */
    apiPut(path: string): request.Test;

    /** `ws://` / `wss://` url of the tRPC websocket endpoint. */
    websocketUrl(path?: string): string;

    close(): Promise<void>;
}

function toWebSocketUrl(httpUrl: string, path: string) {
    const url = new URL(path.replace(/^\//, ''), httpUrl.endsWith('/') ? httpUrl : `${httpUrl}/`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString();
}

/** Deployed mode: hit a real URL over HTTP. */
class RemoteClient implements TestClient {
    private readonly apiUrl: string;

    constructor(private readonly url: string) {
        this.apiUrl = process.env.API_URL ?? url;
    }

    post(path: string) {
        return request(this.url).post(path);
    }
    get(path: string) {
        return request(this.url).get(path);
    }
    patch(path: string) {
        return request(this.url).patch(path);
    }
    put(path: string) {
        return request(this.url).put(path);
    }
    delete(path: string) {
        return request(this.url).delete(path);
    }
    apiPut(path: string) {
        return request(this.apiUrl).put(path);
    }
    baseUrl() {
        return this.url.replace(/\/$/, '');
    }
    websocketUrl(path = '/ws') {
        return toWebSocketUrl(this.url, path);
    }
    async close() {}
}

/**
 * Local mode: boots the real AirState server in-process — the actual express
 * app, tRPC HTTP middleware, tRPC websocket handler and api-plane routes — with
 * Valkey/Redis and NATS/JetStream replaced by in-memory doubles.
 */
class LocalClient implements TestClient {
    private server: any;
    private websocketServer: any;
    private port = 0;
    private infra: { shutdown(): Promise<void> } | null = null;

    async init() {
        const [
            express,
            { createServer },
            ws,
            cookie,
            nanoidModule,
            { createTestServices },
            { servicePlaneHTTPContextCreatorFactory },
            { registerServicePlaneHTTPRoutes },
            { registerServicePlaneWebSocketHandler },
            { registerAPIPlaneHTTPRoutes },
        ] = await Promise.all([
            importServerDependency<any>('express'),
            import('node:http'),
            importServerDependencyNamespace<any>('ws'),
            importServerDependency<any>('cookie'),
            importServerDependencyNamespace<any>('nanoid'),
            import('./fakeServices'),
            import('../../apps/server-rapid/src/api/trpc/service/context.mts'),
            import('../../apps/server-rapid/src/api/http/servicePlane.mts'),
            import('../../apps/server-rapid/src/api/websocket/servicePlane.mts'),
            import('../../apps/server-rapid/src/api/http/apiPlane.mts'),
        ]);

        const { WebSocketServer } = ws;
        const { nanoid } = nanoidModule;

        const { services, infra } = await createTestServices();
        this.infra = infra;

        const app = express();
        const httpServer = createServer(app);

        const websocketServer = new WebSocketServer({ noServer: true, path: '/ws' });

        // mirrors apps/server-rapid/src/init/servicePlane.mts
        httpServer.on('upgrade', (req: any, socket: any, head: any) => {
            if (websocketServer.shouldHandle(req)) {
                const cookies = cookie.parse(req.headers.cookie ?? '');

                const clientIdentifier = cookies.airstate_client_identifier
                    ? cookies.airstate_client_identifier
                    : nanoid();

                websocketServer.once('headers', (headers: string[]) => {
                    if (!cookies.airstate_client_identifier) {
                        headers.push(`Set-Cookie: airstate_client_identifier=${clientIdentifier}; Path=/; HttpOnly;`);
                    }
                });

                websocketServer.handleUpgrade(req, socket, head, (socketConnection: any) => {
                    websocketServer.emit('connection', socketConnection, req);
                });
            } else {
                socket.end();
            }
        });

        const createContext = await servicePlaneHTTPContextCreatorFactory(services as any);

        await registerServicePlaneHTTPRoutes(app, createContext, services as any);
        await registerServicePlaneWebSocketHandler(websocketServer, createContext);

        // the api plane normally listens on its own port; mounted here on the
        // same listener so a single TestClient can drive the whole flow
        await registerAPIPlaneHTTPRoutes(app, services as any);

        await new Promise<void>((resolve, reject) => {
            httpServer.once('error', reject);
            httpServer.listen(0, '127.0.0.1', () => resolve());
        });

        this.server = httpServer;
        this.websocketServer = websocketServer;
        this.port = (httpServer.address() as any).port;
    }

    private get target() {
        return `http://127.0.0.1:${this.port}`;
    }

    post(path: string) {
        return request(this.target).post(path);
    }
    get(path: string) {
        return request(this.target).get(path);
    }
    patch(path: string) {
        return request(this.target).patch(path);
    }
    put(path: string) {
        return request(this.target).put(path);
    }
    delete(path: string) {
        return request(this.target).delete(path);
    }
    apiPut(path: string) {
        return request(this.target).put(path);
    }
    baseUrl() {
        return this.target;
    }
    websocketUrl(path = '/ws') {
        return toWebSocketUrl(this.target, path);
    }

    async close() {
        for (const socket of this.websocketServer?.clients ?? []) {
            try {
                socket.terminate();
            } catch {
                /* already gone */
            }
        }

        if (this.websocketServer) {
            await new Promise<void>((resolve) => this.websocketServer.close(() => resolve()));
        }

        if (this.server) {
            await new Promise<void>((resolve) => this.server.close(() => resolve()));
        }

        await this.infra?.shutdown();
    }
}

export async function createClient(): Promise<TestClient> {
    const appUrl = process.env.APP_URL;

    if (appUrl) {
        console.log(`[test] Running against deployed app: ${appUrl}`);
        return new RemoteClient(appUrl);
    }

    console.log('[test] Running locally with in-memory mocks');
    const client = new LocalClient();
    await client.init();
    return client;
}
