import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient, TestClient } from './utils/client';

/**
 * The api plane is the write side of server-state:
 * `PUT /:namespace/server-state/:stateKey` replaces the stored value and
 * publishes it to every subscribed client.
 */
describe('server-state write API', () => {
    let client: TestClient;

    beforeAll(async () => {
        client = await createClient();
    });

    afterAll(async () => {
        await client.close();
    });

    it('PUT replaces a state key and echoes the stored document back', async () => {
        const key = `write-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const payload = { marker: `m-${Date.now()}`, nested: { count: 3 }, list: [1, 2, 3] };

        const res = await client.apiPut(`/__default/server-state/${key}`).send(payload);

        expect([200, 201, 204]).toContain(res.status);

        if (res.status !== 204) {
            expect(res.body).toMatchObject(payload);
        }
    });

    it('PUT accepts overwriting the same key with a new value', async () => {
        const key = `overwrite-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const path = `/__default/server-state/${key}`;

        const first = await client.apiPut(path).send({ generation: 1 });
        expect([200, 201, 204]).toContain(first.status);

        const second = await client.apiPut(path).send({ generation: 2 });
        expect([200, 201, 204]).toContain(second.status);

        if (second.status !== 204) {
            expect(second.body).toMatchObject({ generation: 2 });
        }
    });

    it('PUT works for arbitrary namespaces', async () => {
        const namespace = `ns-${Date.now()}`;
        const key = `key-${Math.random().toString(36).slice(2, 8)}`;

        const res = await client.apiPut(`/${namespace}/server-state/${key}`).send({ ok: true });

        expect([200, 201, 204]).toContain(res.status);
    });
});
