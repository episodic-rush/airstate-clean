import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';

/**
 * In-memory stand-ins for the external infrastructure the AirState server
 * normally talks to (Valkey/Redis + NATS/JetStream). They implement just enough
 * of the surface used by the HTTP/tRPC layer so the real routers, procedures and
 * context factory can run unmodified inside the test process.
 */

/** Shared pub/sub bus + key-value store, mimicking a single Valkey instance. */
class ValkeyBackend {
    readonly store = new Map<string, string>();
    readonly bus = new EventEmitter();

    constructor() {
        this.bus.setMaxListeners(0);
    }
}

class FakeValkey extends EventEmitter {
    private readonly subscriptions = new Map<string, (message: string) => void>();
    public status = 'ready';

    constructor(private readonly backend: ValkeyBackend) {
        super();
        this.setMaxListeners(0);
    }

    async connect() {
        this.status = 'ready';
        // emitted asynchronously, exactly like iovalkey does after connecting
        setImmediate(() => this.emit('ready'));
        return this;
    }

    async get(key: string): Promise<string | null> {
        return this.backend.store.has(key) ? this.backend.store.get(key)! : null;
    }

    async set(key: string, value: string) {
        this.backend.store.set(key, value);
        return 'OK';
    }

    async del(...keys: string[]) {
        let removed = 0;
        for (const key of keys) {
            if (this.backend.store.delete(key)) removed++;
        }
        return removed;
    }

    async publish(channel: string, message: string) {
        const listeners = this.backend.bus.listeners(channel).length;
        this.backend.bus.emit(channel, message);
        return listeners;
    }

    async subscribe(...channels: string[]) {
        for (const channel of channels) {
            if (this.subscriptions.has(channel)) continue;

            const handler = (message: string) => {
                this.emit('message', channel, message);
            };

            this.subscriptions.set(channel, handler);
            this.backend.bus.on(channel, handler);
        }

        return this.subscriptions.size;
    }

    async unsubscribe(...channels: string[]) {
        const targets = channels.length ? channels : [...this.subscriptions.keys()];

        for (const channel of targets) {
            const handler = this.subscriptions.get(channel);
            if (handler) {
                this.backend.bus.off(channel, handler);
                this.subscriptions.delete(channel);
            }
        }

        return this.subscriptions.size;
    }

    async quit() {
        await this.unsubscribe();
        this.status = 'end';
        return 'OK';
    }

    disconnect() {
        this.status = 'end';
    }
}

/** Minimal NATS KV bucket (create/get/put/delete) backed by a Map. */
function createFakeKV() {
    const entries = new Map<string, string>();

    return {
        async create(key: string, value: string | Uint8Array) {
            if (entries.has(key)) {
                throw new Error(`wrong last sequence: key "${key}" already exists`);
            }
            entries.set(key, typeof value === 'string' ? value : Buffer.from(value).toString());
            return entries.size;
        },
        async put(key: string, value: string | Uint8Array) {
            entries.set(key, typeof value === 'string' ? value : Buffer.from(value).toString());
            return entries.size;
        },
        async get(key: string) {
            if (!entries.has(key)) return null;
            const value = entries.get(key)!;
            return {
                key,
                value: Buffer.from(value),
                string: () => value,
                json: () => JSON.parse(value),
            };
        },
        async delete(key: string) {
            entries.delete(key);
        },
        async purge(key: string) {
            entries.delete(key);
        },
    };
}

/** Minimal JetStream client/manager: publishes are recorded, streams are tracked. */
function createFakeJetStream() {
    const streams = new Map<string, { name: string; subjects: string[]; messages: number }>();

    const jetStreamManager = {
        streams: {
            async add(config: { name: string; subjects?: string[] }) {
                if (!streams.has(config.name)) {
                    streams.set(config.name, {
                        name: config.name,
                        subjects: config.subjects ?? [],
                        messages: 0,
                    });
                }
                return { config, state: { messages: streams.get(config.name)!.messages } };
            },
            async info(name: string) {
                const stream = streams.get(name);
                if (!stream) throw new Error(`stream not found: ${name}`);
                return { config: { name }, state: { messages: stream.messages } };
            },
            async delete(name: string) {
                return streams.delete(name);
            },
        },
        consumers: {
            async add() {
                return {};
            },
        },
    };

    const jetStreamClient = {
        async publish(subject: string, _payload?: Uint8Array) {
            for (const stream of streams.values()) {
                if (stream.subjects.includes(subject)) stream.messages++;
            }
            return { stream: subject, seq: 1, duplicate: false };
        },
        views: {
            async kv() {
                return createFakeKV();
            },
        },
        async consumers() {
            return {
                consume: async function* () {},
            };
        },
    };

    return { jetStreamClient, jetStreamManager };
}

function createFakeStringCodec() {
    return {
        encode: (input: string) => new TextEncoder().encode(input),
        decode: (input: Uint8Array) => new TextDecoder().decode(input),
    };
}

export interface FakeInfra {
    valkeyBackend: ValkeyBackend;
    shutdown(): Promise<void>;
}

/**
 * Builds the `TServices` object the real AirState routers expect, but wired to
 * in-memory infrastructure instead of Valkey + NATS.
 */
export async function createTestServices(): Promise<{ services: any; infra: FakeInfra }> {
    const [{ createLocalState }, { createEphemeralState }, { handleServerStateUpdates }, { handleRedisSubscriptionReconnection }] =
        await Promise.all([
            import('../../apps/server-rapid/src/services/localState.mts'),
            import('../../apps/server-rapid/src/services/ephemeralState.mts'),
            import('../../apps/server-rapid/src/handlers/serverStateUpdates.mts'),
            import('../../apps/server-rapid/src/handlers/redisSubscriptionInitializer.mts'),
        ]);

    const valkeyBackend = new ValkeyBackend();
    const valkey = new FakeValkey(valkeyBackend);
    const valkeySubscription = new FakeValkey(valkeyBackend);

    const { jetStreamClient, jetStreamManager } = createFakeJetStream();

    const localState = await createLocalState();
    const ephemeralState = await createEphemeralState();

    // same wiring as `createServices()` in production
    handleRedisSubscriptionReconnection(valkeySubscription as any, ephemeralState);
    handleServerStateUpdates(valkeySubscription as any, ephemeralState);

    const services = {
        natsStringCodec: createFakeStringCodec(),
        natsConnection: {
            async close() {},
            async subscribe() {
                return { unsubscribe() {} };
            },
            async publish() {},
        },
        jetStreamClient,
        jetStreamManager,
        mainKV: createFakeKV(),
        valkey,
        valkeySubscription,
        info: {
            runId: randomUUID(),
            clusterId: randomUUID(),
            hashedHostname: createHash('sha256').update('test-host').digest('hex'),
        },
        controlClients: { clients: [] },
        localState,
        ephemeralState,
    };

    return {
        services,
        infra: {
            valkeyBackend,
            async shutdown() {
                await valkey.quit();
                await valkeySubscription.quit();
            },
        },
    };
}
