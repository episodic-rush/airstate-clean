import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient, TestClient } from './utils/client';

describe('service plane HTTP', () => {
    let client: TestClient;

    beforeAll(async () => {
        client = await createClient();
    });

    afterAll(async () => {
        await client.close();
    });

    it('GET / responds with a service identification payload', async () => {
        const res = await client.get('/');

        expect(res.status).toBe(200);
        expect(res.body).toHaveProperty('message');
        expect(typeof res.body.message).toBe('string');
        expect(res.body.message.length).toBeGreaterThan(0);
    });

    it('GET / is idempotent and stays healthy across repeated calls', async () => {
        const responses = await Promise.all([client.get('/'), client.get('/'), client.get('/')]);

        for (const res of responses) {
            expect(res.status).toBe(200);
            expect(res.body).toHaveProperty('message');
        }
    });

    it('GET on an unknown path returns 404', async () => {
        const res = await client.get(`/definitely-not-a-route-${Date.now()}`);

        expect(res.status).toBe(404);
    });
});
