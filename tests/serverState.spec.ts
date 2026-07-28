import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient, type TestClient } from './utils/client';
import { TRPCSocket } from './utils/trpcSocket';

/**
 * End-to-end coverage for the `serverState` feature:
 *
 *   1. a client opens the `serverState.serverState` websocket subscription and
 *      receives a `session-info` message carrying a fresh session id
 *   2. the client calls `serverState.clientInit` with that session id, which
 *      unblocks the subscription and yields `init`
 *   3. the client calls `serverState.watchKeys` to register interest in keys and
 *      immediately receives the current value of each key
 *   4. writes performed through the api-plane
 *      (`PUT /:namespace/server-state/:key`) are pushed to every watching
 *      subscription
 */

const NAMESPACE = '__default';

/** Unique per test run so repeated runs (and remote runs) never collide. */
function uniqueKey(label: string) {
    return `test-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

describe('serverState over the tRPC websocket', () => {
    let client: TestClient;
    const sockets: TRPCSocket[] = [];

    async function connect() {
        const socket = await TRPCSocket.connect(client);
        sockets.push(socket);
        return socket;
    }

    beforeAll(async () => {
        client = await createClient();
    });

    afterAll(async () => {
        await Promise.all(sockets.map((socket) => socket.close()));
        await client.close();
    });

    it('hands out a session id when a subscription starts', async () => {
        const socket = await connect();

        const subscriptionId = socket.send('subscription', 'serverState.serverState', {});

        const sessionInfo = await socket.waitFor(
            (message) => message.id === subscriptionId && message.result?.data?.type === 'session-info',
        );

        expect(sessionInfo.result?.data.session_id).toEqual(expect.any(String));
        expect(sessionInfo.result?.data.session_id.length).toBeGreaterThan(0);
    });

    it('issues a distinct session id per subscription', async () => {
        const first = await connect();
        const second = await connect();

        const [a, b] = await Promise.all([first.openServerStateSession(), second.openServerStateSession()]);

        expect(a.sessionId).not.toBe(b.sessionId);
    });

    it('emits `init` only after clientInit is called', async () => {
        const socket = await connect();

        const subscriptionId = socket.send('subscription', 'serverState.serverState', {});
        const sessionInfo = await socket.waitFor(
            (message) => message.id === subscriptionId && message.result?.data?.type === 'session-info',
        );
        const sessionId = sessionInfo.result?.data.session_id as string;

        // before clientInit the subscription must stay parked
        await expect(
            socket.waitFor((message) => message.id === subscriptionId && message.result?.data?.type === 'init', 750),
        ).rejects.toThrow(/timed out/);

        const clientInitId = socket.send('mutation', 'serverState.clientInit', { sessionId, token: 'test-token' });
        const clientInit = await socket.awaitResponse(clientInitId);
        expect(clientInit.error).toBeUndefined();

        const init = await socket.waitFor(
            (message) => message.id === subscriptionId && message.result?.data?.type === 'init',
        );
        expect(init.result?.data.type).toBe('init');
    });

    it('rejects clientInit for an unknown session with NOT_FOUND', async () => {
        const socket = await connect();

        const id = socket.send('mutation', 'serverState.clientInit', {
            sessionId: 'definitely-not-a-real-session',
            token: 'test-token',
        });
        const response = await socket.awaitResponse(id);

        expect(response.error?.data?.code).toBe('NOT_FOUND');
        expect(response.error?.message).toMatch(/session not found/i);
    });

    describe('watchKeys', () => {
        it('returns the current value of a watched key (null when unset)', async () => {
            const socket = await connect();
            const { sessionId } = await socket.openServerStateSession();
            const key = uniqueKey('unset');

            const id = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys: [key] });
            const response = await socket.awaitResponse(id);

            expect(response.error).toBeUndefined();
            expect(response.result?.data).toEqual({ [key]: { key, value: null } });
        });

        it('replays the current value as an `updates` message right after watching', async () => {
            const socket = await connect();
            const { sessionId, subscriptionId } = await socket.openServerStateSession();
            const key = uniqueKey('replay');

            const payload = { seeded: true, at: Date.now() };
            const seed = await client.apiPut(`/${NAMESPACE}/server-state/${key}`).send(payload);
            expect(seed.status).toBe(200);

            const id = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys: [key] });
            const response = await socket.awaitResponse(id);

            expect(response.error).toBeUndefined();
            expect(response.result?.data[key].value).toEqual(payload);

            const replayed = await socket.waitForUpdate(subscriptionId, key, (value) => value !== null);
            expect(replayed).toEqual(payload);
        });

        it('watches several keys in a single call', async () => {
            const socket = await connect();
            const { sessionId } = await socket.openServerStateSession();
            const keys = [uniqueKey('multi-a'), uniqueKey('multi-b'), uniqueKey('multi-c')];

            const id = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys });
            const response = await socket.awaitResponse(id);

            expect(response.error).toBeUndefined();
            expect(Object.keys(response.result?.data).sort()).toEqual([...keys].sort());
        });

        it('rejects watchKeys for an unknown session with NOT_FOUND', async () => {
            const socket = await connect();

            const id = socket.send('mutation', 'serverState.watchKeys', {
                sessionId: 'definitely-not-a-real-session',
                keys: [uniqueKey('orphan')],
            });
            const response = await socket.awaitResponse(id);

            expect(response.error?.data?.code).toBe('NOT_FOUND');
        });

        it('rejects watchKeys before the session is initialized with FORBIDDEN', async () => {
            const socket = await connect();

            const subscriptionId = socket.send('subscription', 'serverState.serverState', {});
            const sessionInfo = await socket.waitFor(
                (message) => message.id === subscriptionId && message.result?.data?.type === 'session-info',
            );
            const sessionId = sessionInfo.result?.data.session_id as string;

            // deliberately skipping clientInit
            const id = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys: [uniqueKey('early')] });
            const response = await socket.awaitResponse(id);

            expect(response.error?.data?.code).toBe('FORBIDDEN');
            expect(response.error?.message).toMatch(/not initialized/i);
        });

        it('rejects malformed input with BAD_REQUEST', async () => {
            const socket = await connect();
            const { sessionId } = await socket.openServerStateSession();

            const id = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys: 'not-an-array' });
            const response = await socket.awaitResponse(id);

            expect(response.error?.data?.code).toBe('BAD_REQUEST');
        });
    });

    describe('propagation of api-plane writes', () => {
        it('pushes a write to a watching subscription', async () => {
            const socket = await connect();
            const { sessionId, subscriptionId } = await socket.openServerStateSession();
            const key = uniqueKey('push');

            const watchId = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys: [key] });
            await socket.awaitResponse(watchId);

            const payload = { marker: 'hello-from-api-plane', n: 42 };
            const write = await client.apiPut(`/${NAMESPACE}/server-state/${key}`).send(payload);
            expect(write.status).toBe(200);
            expect(write.body).toEqual(payload);

            const update = await socket.waitForUpdate(subscriptionId, key, (value) => value?.marker === payload.marker);
            expect(update).toEqual(payload);
        });

        it('delivers successive writes in order', async () => {
            const socket = await connect();
            const { sessionId, subscriptionId } = await socket.openServerStateSession();
            const key = uniqueKey('ordered');

            const watchId = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys: [key] });
            await socket.awaitResponse(watchId);

            for (const counter of [1, 2, 3]) {
                const write = await client.apiPut(`/${NAMESPACE}/server-state/${key}`).send({ counter });
                expect(write.status).toBe(200);

                const update = await socket.waitForUpdate(subscriptionId, key, (value) => value?.counter === counter);
                expect(update).toEqual({ counter });
            }
        });

        it('fans a single write out to every subscriber of the key', async () => {
            const [socketA, socketB] = await Promise.all([connect(), connect()]);

            const [a, b] = await Promise.all([socketA.openServerStateSession(), socketB.openServerStateSession()]);
            const key = uniqueKey('fanout');

            await Promise.all([
                socketA.awaitResponse(socketA.send('mutation', 'serverState.watchKeys', { sessionId: a.sessionId, keys: [key] })),
                socketB.awaitResponse(socketB.send('mutation', 'serverState.watchKeys', { sessionId: b.sessionId, keys: [key] })),
            ]);

            const payload = { broadcast: true, id: uniqueKey('payload') };
            const write = await client.apiPut(`/${NAMESPACE}/server-state/${key}`).send(payload);
            expect(write.status).toBe(200);

            const [updateA, updateB] = await Promise.all([
                socketA.waitForUpdate(a.subscriptionId, key, (value) => value?.id === payload.id),
                socketB.waitForUpdate(b.subscriptionId, key, (value) => value?.id === payload.id),
            ]);

            expect(updateA).toEqual(payload);
            expect(updateB).toEqual(payload);
        });

        it('does not deliver updates for keys a session never watched', async () => {
            const socket = await connect();
            const { sessionId, subscriptionId } = await socket.openServerStateSession();

            const watched = uniqueKey('watched');
            const unwatched = uniqueKey('unwatched');

            const watchId = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys: [watched] });
            await socket.awaitResponse(watchId);

            const write = await client.apiPut(`/${NAMESPACE}/server-state/${unwatched}`).send({ noise: true });
            expect(write.status).toBe(200);

            await expect(socket.waitForUpdate(subscriptionId, unwatched, () => true, 750)).rejects.toThrow(/timed out/);
        });

        it('persists the latest write so a later watcher reads it back', async () => {
            const key = uniqueKey('persisted');
            const payload = { version: 2, note: 'latest wins' };

            await client.apiPut(`/${NAMESPACE}/server-state/${key}`).send({ version: 1, note: 'stale' });
            await client.apiPut(`/${NAMESPACE}/server-state/${key}`).send(payload);

            // a brand new subscriber must observe the most recent value
            const socket = await connect();
            const { sessionId } = await socket.openServerStateSession();

            const id = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys: [key] });
            const response = await socket.awaitResponse(id);

            expect(response.result?.data[key].value).toEqual(payload);
        });
    });

    describe('unwatchKeys', () => {
        it('accepts an unwatch request for a watched key', async () => {
            const socket = await connect();
            const { sessionId } = await socket.openServerStateSession();
            const key = uniqueKey('unwatch');

            const watchId = socket.send('mutation', 'serverState.watchKeys', { sessionId, keys: [key] });
            await socket.awaitResponse(watchId);

            const unwatchId = socket.send('mutation', 'serverState.unwatchKeys', { sessionId, keys: [key] });
            const response = await socket.awaitResponse(unwatchId);

            expect(response.error).toBeUndefined();
        });
    });
});
