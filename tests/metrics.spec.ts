import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient, TestClient } from './utils/client';

describe('metrics endpoint', () => {
    let client: TestClient;

    beforeAll(async () => {
        client = await createClient();
    });

    afterAll(async () => {
        await client.close();
    });

    it('POST /http/metrics streams newline-delimited JSON', async () => {
        const res = await client.post('/http/metrics');

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('application/x-ndjson');

        // the body may legitimately be empty when no clients have connected yet;
        // every present line must still be valid JSON
        const lines = (res.text ?? '').split('\n').filter((line) => line.trim().length > 0);

        for (const line of lines) {
            expect(() => JSON.parse(line)).not.toThrow();
        }
    });

    it('GET /http/metrics is not a valid route', async () => {
        const res = await client.get('/http/metrics');

        expect(res.status).toBe(404);
    });
});
