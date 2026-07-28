import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient, TestClient } from './utils/client';

/**
 * The service plane exposes its tRPC router over HTTP at `/trpc`. These tests
 * exercise the router's contract (queries, input validation and error mapping)
 * purely through HTTP responses.
 */
describe('tRPC over HTTP', () => {
    let client: TestClient;

    beforeAll(async () => {
        client = await createClient();
    });

    afterAll(async () => {
        await client.close();
    });

    it('GET /trpc/_ returns the root query payload', async () => {
        const res = await client.get('/trpc/_');

        expect(res.status).toBe(200);
        expect(res.body).toHaveProperty('result');
        expect(res.body.result).toHaveProperty('data');
        expect(typeof res.body.result.data.message).toBe('string');
    });

    it('POST to an unknown procedure returns 404 with a tRPC error body', async () => {
        const res = await client.post(`/trpc/nope_${Date.now()}`).send({});

        expect(res.status).toBe(404);
        expect(res.body).toHaveProperty('error');
        expect(res.body.error.data.code).toBe('NOT_FOUND');
    });

    it('GET on a mutation-only procedure is rejected as method-not-allowed', async () => {
        const res = await client.get('/trpc/serverState.watchKeys');

        expect(res.status).toBe(405);
        expect(res.body.error.data.code).toBe('METHOD_NOT_SUPPORTED');
    });

    it('mutation with a malformed input body returns 400', async () => {
        const res = await client.post('/trpc/serverState.watchKeys').send({ notTheRightShape: true });

        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error');
        expect(res.body.error.data.code).toBe('BAD_REQUEST');
    });

    it('watchKeys for an unknown session returns 404', async () => {
        const res = await client
            .post('/trpc/serverState.watchKeys')
            .send({ sessionId: `missing_${Date.now()}`, keys: ['some-key'] });

        expect(res.status).toBe(404);
        expect(res.body.error.data.code).toBe('NOT_FOUND');
    });

    it('clientInit for an unknown session returns 404', async () => {
        const res = await client
            .post('/trpc/serverState.clientInit')
            .send({ sessionId: `missing_${Date.now()}`, token: 'irrelevant' });

        expect(res.status).toBe(404);
        expect(res.body.error.data.code).toBe('NOT_FOUND');
    });
});
