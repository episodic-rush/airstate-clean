import { importServerDependencyNamespace } from './serverImports';
import type { TestClient } from './client';

export interface JsonRpcMessage {
    id?: number | string | null;
    result?: { type?: 'data' | 'started' | 'stopped'; data?: any };
    error?: { message: string; code: number; data?: { code?: string; httpStatus?: number; path?: string } };
}

/**
 * A tiny hand-rolled tRPC websocket client.
 *
 * The real `@trpc/client` websocket link pulls in a lot of machinery that is
 * awkward to drive from tests (it owns retries/timers). Speaking the jsonrpc
 * wire format directly keeps the assertions explicit and lets tests await
 * individual messages.
 */
export class TRPCSocket {
    private socket: any;
    private nextId = 1;
    private readonly messages: JsonRpcMessage[] = [];
    private readonly waiters = new Set<(message: JsonRpcMessage) => void>();

    private constructor(socket: any) {
        this.socket = socket;
    }

    static async connect(
        client: TestClient,
        connectionParams: Record<string, string> | null = { appId: '_default', clientId: 'test-client' },
    ): Promise<TRPCSocket> {
        const { default: WebSocket } = await importServerDependencyNamespace<any>('ws');

        const url = new URL(client.websocketUrl('/ws'));
        if (connectionParams) {
            url.searchParams.set('connectionParams', '1');
        }

        const socket = new WebSocket(url.toString());
        const instance = new TRPCSocket(socket);

        socket.on('message', (raw: any) => {
            let parsed: any;
            try {
                parsed = JSON.parse(raw.toString());
            } catch {
                return;
            }

            for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
                instance.messages.push(message);
                for (const waiter of [...instance.waiters]) waiter(message);
            }
        });

        await new Promise<void>((resolve, reject) => {
            socket.once('open', () => resolve());
            socket.once('error', reject);
        });

        if (connectionParams) {
            socket.send(JSON.stringify({ method: 'connectionParams', data: connectionParams }));
        }

        return instance;
    }

    /** Sends a jsonrpc operation and returns the id it was sent with. */
    send(method: 'query' | 'mutation' | 'subscription', path: string, input: unknown): number {
        const id = this.nextId++;
        this.socket.send(JSON.stringify({ id, jsonrpc: '2.0', method, params: { path, input } }));
        return id;
    }

    stopSubscription(id: number) {
        this.socket.send(JSON.stringify({ id, jsonrpc: '2.0', method: 'subscription.stop' }));
    }

    /** Waits for the first message (already received or future) matching `predicate`. */
    waitFor(predicate: (message: JsonRpcMessage) => boolean, timeoutMs = 10_000): Promise<JsonRpcMessage> {
        const existing = this.messages.find(predicate);
        if (existing) return Promise.resolve(existing);

        return new Promise<JsonRpcMessage>((resolve, reject) => {
            const timer = setTimeout(() => {
                cleanup();
                reject(
                    new Error(
                        `timed out after ${timeoutMs}ms waiting for a websocket message; received: ${JSON.stringify(
                            this.messages,
                        )}`,
                    ),
                );
            }, timeoutMs);

            const waiter = (message: JsonRpcMessage) => {
                if (!predicate(message)) return;
                cleanup();
                resolve(message);
            };

            const cleanup = () => {
                clearTimeout(timer);
                this.waiters.delete(waiter);
            };

            this.waiters.add(waiter);
        });
    }

    /** Convenience: awaits the settled response for a query/mutation id. */
    async awaitResponse(id: number, timeoutMs = 10_000): Promise<JsonRpcMessage> {
        return this.waitFor((message) => message.id === id, timeoutMs);
    }

    /** All messages seen so far (useful for diagnostics in assertions). */
    received(): JsonRpcMessage[] {
        return [...this.messages];
    }

    /**
     * Drives the full server-state handshake:
     *   subscribe -> receive `session-info` -> `clientInit` -> receive `init`.
     *
     * The subscription intentionally blocks on `clientInit` (see
     * `serverStateSubscriptionProcedure`), so tests almost always want all four
     * steps together.
     */
    async openServerStateSession(timeoutMs = 10_000): Promise<{ sessionId: string; subscriptionId: number }> {
        const subscriptionId = this.send('subscription', 'serverState.serverState', {});

        const sessionInfo = await this.waitFor(
            (message) => message.id === subscriptionId && message.result?.data?.type === 'session-info',
            timeoutMs,
        );

        const sessionId: string = sessionInfo.result!.data.session_id;

        const clientInitId = this.send('mutation', 'serverState.clientInit', { sessionId, token: 'test-token' });
        const clientInit = await this.awaitResponse(clientInitId, timeoutMs);

        if (clientInit.error) {
            throw new Error(`clientInit failed: ${clientInit.error.message}`);
        }

        await this.waitFor(
            (message) => message.id === subscriptionId && message.result?.data?.type === 'init',
            timeoutMs,
        );

        return { sessionId, subscriptionId };
    }

    /** Waits for the next `updates` payload for `stateKey` on a subscription. */
    async waitForUpdate(
        subscriptionId: number,
        stateKey: string,
        predicate: (value: any) => boolean = () => true,
        timeoutMs = 10_000,
    ): Promise<any> {
        const message = await this.waitFor((candidate) => {
            if (candidate.id !== subscriptionId) return false;
            if (candidate.result?.data?.type !== 'updates') return false;

            return candidate.result.data.updates.some(
                (update: any) => update.key === stateKey && predicate(update.value),
            );
        }, timeoutMs);

        return message.result!.data.updates.find((update: any) => update.key === stateKey && predicate(update.value))
            .value;
    }

    async close() {
        if (!this.socket) return;
        try {
            this.socket.close();
        } catch {
            /* already closing */
        }
        this.socket = null;
    }
}
