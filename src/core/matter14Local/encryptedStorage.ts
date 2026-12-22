import type {
  Environment as MatterEnvironment,
  NetworkInterface as MatterNetworkInterface,
  NetworkInterfaceDetails as MatterNetworkInterfaceDetails,
  UdpSocket as MatterUdpSocket,
  UdpSocketOptions as MatterUdpSocketOptions,
} from "@matter/main";
import { join } from "node:path";
import type { EncryptedStore } from "../encryptedStore.ts";
import { SealedDocument } from "../sealedFile.ts";
import { withoutSecrets } from "../secrets.ts";
import { createLoopbackMdnsSocket, isMulticastOrMdnsOptions } from "./loopbackMdns.ts";
import type { EncryptedMatterKvEnvelope } from "./types.ts";

/**
 * Real encrypted persistence backend for `@matter/main` `StorageDriver` & `BlobStorageDriver`,
 * sealed atomically into `matter-fabric-kv.enc` via `EncryptedStore` (`0` plaintext bytes on disk,
 * `0` disk writes on cold boot).
 */
export class EncryptedMatterStorageBackend {
  controllerId: string;
  private readonly enc: EncryptedStore;
  private readonly kvSealedFile: string;
  private readonly sealedDoc: SealedDocument;
  private readonly kvByNamespace = new Map<string, Record<string, Record<string, unknown>>>();
  private readonly blobsByNamespace = new Map<string, Map<string, Map<string, Uint8Array>>>();
  private loaded = false;
  private dirty = false;
  private flushQueue: Promise<void> = Promise.resolve();
  private matterSerializer: {
    toJson: (val: unknown) => string;
    fromJson: (json: string) => unknown;
  } | null = null;

  constructor(enc: EncryptedStore, controllerId: string, kvSealedFile: string) {
    this.enc = enc;
    this.controllerId = controllerId;
    this.kvSealedFile = kvSealedFile;
    this.sealedDoc = new SealedDocument(
      join(enc.dataDir, "matter-fabric-kv.json"),
      enc,
      kvSealedFile,
    );
  }

  async load(matterMod: {
    toJson: (val: unknown) => string;
    fromJson: (json: string) => unknown;
  }): Promise<void> {
    this.matterSerializer = matterMod;
    if (this.loaded) return;
    try {
      const raw = await this.enc.readEncrypted(this.kvSealedFile);
      const parsed = JSON.parse(raw.toString("utf8")) as Partial<EncryptedMatterKvEnvelope>;
      if (parsed && parsed.schemaVersion === 1) {
        if (typeof parsed.controllerId === "string" && parsed.controllerId.trim().length > 0) {
          this.controllerId = parsed.controllerId.trim();
        }
        if (parsed.kv && typeof parsed.kv === "object") {
          for (const [ns, contexts] of Object.entries(parsed.kv)) {
            const nsStore: Record<string, Record<string, unknown>> = {};
            for (const [ctxKey, entries] of Object.entries(contexts ?? {})) {
              const ctxObj: Record<string, unknown> = {};
              for (const [k, encoded] of Object.entries(entries ?? {})) {
                if (typeof encoded === "string") {
                  ctxObj[k] = matterMod.fromJson(encoded);
                }
              }
              nsStore[ctxKey] = ctxObj;
            }
            this.kvByNamespace.set(ns, nsStore);
          }
        }
        if (parsed.blobs && typeof parsed.blobs === "object") {
          for (const [ns, contexts] of Object.entries(parsed.blobs)) {
            const nsMap = new Map<string, Map<string, Uint8Array>>();
            for (const [ctxKey, entries] of Object.entries(contexts ?? {})) {
              const ctxMap = new Map<string, Uint8Array>();
              for (const [k, b64] of Object.entries(entries ?? {})) {
                if (typeof b64 === "string") {
                  ctxMap.set(k, new Uint8Array(Buffer.from(b64, "base64")));
                }
              }
              nsMap.set(ctxKey, ctxMap);
            }
            this.blobsByNamespace.set(ns, nsMap);
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(
          `Failed to unseal ${this.kvSealedFile} (fail-closed): ${withoutSecrets(
            err instanceof Error ? err.message : String(err),
          )}`,
          { cause: err },
        );
      }
    }
    this.loaded = true;
  }

  getNamespaceKv(namespace: string): Record<string, Record<string, unknown>> {
    let store = this.kvByNamespace.get(namespace);
    if (!store) {
      store = {};
      this.kvByNamespace.set(namespace, store);
    }
    return store;
  }

  getNamespaceBlobs(namespace: string): Map<string, Map<string, Uint8Array>> {
    let store = this.blobsByNamespace.get(namespace);
    if (!store) {
      store = new Map();
      this.blobsByNamespace.set(namespace, store);
    }
    return store;
  }

  markDirty(): void {
    this.dirty = true;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    this.flushQueue = this.flushQueue
      .then(() => this.flushNow())
      .catch(() => {
        // Re-try on next explicit flush
      });
  }

  private async flushNow(): Promise<void> {
    if (!this.dirty || !this.matterSerializer) return;
    this.dirty = false;
    const toJson = this.matterSerializer.toJson;
    const kvOut: Record<string, Record<string, Record<string, string>>> = {};
    for (const [ns, contexts] of this.kvByNamespace.entries()) {
      const ctxOut: Record<string, Record<string, string>> = {};
      for (const [ctxKey, entries] of Object.entries(contexts)) {
        const entryOut: Record<string, string> = {};
        for (const [k, v] of Object.entries(entries)) {
          if (v !== undefined) {
            entryOut[k] = toJson(v);
          }
        }
        if (Object.keys(entryOut).length > 0) {
          ctxOut[ctxKey] = entryOut;
        }
      }
      kvOut[ns] = ctxOut;
    }
    const blobsOut: Record<string, Record<string, Record<string, string>>> = {};
    for (const [ns, contexts] of this.blobsByNamespace.entries()) {
      const ctxOut: Record<string, Record<string, string>> = {};
      for (const [ctxKey, entries] of contexts.entries()) {
        const entryOut: Record<string, string> = {};
        for (const [k, bytes] of entries.entries()) {
          entryOut[k] = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
        }
        if (Object.keys(entryOut).length > 0) {
          ctxOut[ctxKey] = entryOut;
        }
      }
      if (Object.keys(ctxOut).length > 0) {
        blobsOut[ns] = ctxOut;
      }
    }
    const envelope: EncryptedMatterKvEnvelope = {
      schemaVersion: 1,
      controllerId: this.controllerId,
      kv: kvOut,
      blobs: blobsOut,
    };
    await this.sealedDoc.write(`${JSON.stringify(envelope)}\n`);
  }

  async flush(): Promise<void> {
    if (this.dirty) {
      this.scheduleFlush();
    }
    await this.flushQueue;
    if (this.dirty) {
      await this.flushNow();
    }
  }
}

export async function createIsolatedMatterEnvironment(
  envId: string,
  options: { loopbackOnly: boolean; encryptedBackend?: EncryptedMatterStorageBackend | null },
): Promise<MatterEnvironment> {
  const matter = await import("@matter/main");
  const nodejs = await import("@matter/nodejs");
  matter.Logger.level = matter.LogLevel.ERROR;

  const env = new matter.Environment(envId);
  // Use WebCrypto + RFC 3610 AES-128-CCM (`StandardCrypto`) so commissioning works identically
  // under both OpenSSL (Node 24) and BoringSSL (Electron 45, which omits `aes-128-ccm`).
  const crypto = new matter.StandardCrypto();
  env.set(matter.Crypto, crypto);
  env.set(matter.Entropy, crypto);

  const storage = new matter.StorageService(env);
  const backend = options.encryptedBackend ?? null;
  if (backend) {
    const activeBackend = backend;
    await activeBackend.load({
      toJson: (v) => matter.toJson(v as never),
      fromJson: matter.fromJson,
    });

    class EncryptedMatterStorageDriver extends matter.MemoryStorageDriver {
      static override id = "astra-encrypted-kv";

      static override create(namespace: { namespace: string }): EncryptedMatterStorageDriver {
        const nsStore = activeBackend.getNamespaceKv(namespace.namespace);
        const driver = new EncryptedMatterStorageDriver(nsStore as never);
        driver.initialize();
        return driver;
      }

      override set(
        contexts: string[],
        keyOrValues: string | Record<string, unknown>,
        value?: unknown,
      ): void {
        super.set(contexts, keyOrValues as never, value as never);
        activeBackend.markDirty();
      }

      override delete(contexts: string[], key: string): void {
        super.delete(contexts, key);
        activeBackend.markDirty();
      }

      override clearAll(contexts: string[]): void {
        super.clearAll(contexts);
        activeBackend.markDirty();
      }

      override async close(): Promise<void> {
        await activeBackend.flush();
        await super.close();
      }
    }

    class EncryptedMatterBlobStorageDriver extends matter.BlobStorageDriver {
      static id = "astra-encrypted-blob";
      private readonly nsBlobs: Map<string, Map<string, Uint8Array>>;

      constructor(nsBlobs: Map<string, Map<string, Uint8Array>>) {
        super();
        this.nsBlobs = nsBlobs;
      }

      static create(namespace: { namespace: string }): EncryptedMatterBlobStorageDriver {
        return new EncryptedMatterBlobStorageDriver(
          activeBackend.getNamespaceBlobs(namespace.namespace),
        );
      }

      override get initialized(): boolean {
        return true;
      }

      override initialize(): void {
        // Ready immediately from hydrated encrypted backend.
      }

      override async close(): Promise<void> {
        await activeBackend.flush();
      }

      private createContextKey(contexts: string[]): string {
        for (const ctx of contexts) {
          if (!ctx.length || ctx.includes(".")) {
            throw new matter.StorageError(
              "Context must not contain empty segments or leading or trailing dots.",
            );
          }
        }
        return contexts.join(".");
      }

      private ensureContextMap(contexts: string[]): Map<string, Uint8Array> {
        const key = this.createContextKey(contexts);
        let map = this.nsBlobs.get(key);
        if (!map) {
          map = new Map<string, Uint8Array>();
          this.nsBlobs.set(key, map);
        }
        return map;
      }

      override openBlob(contexts: string[], key: string): Blob {
        const value = this.nsBlobs.get(this.createContextKey(contexts))?.get(key);
        if (!value) return new Blob([]);
        return new Blob([Uint8Array.from(value)]);
      }

      override async writeBlobFromStream(
        contexts: string[],
        key: string,
        stream: ReadableStream<Uint8Array>,
      ): Promise<void> {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        this.ensureContextMap(contexts).set(key, bytes);
        activeBackend.markDirty();
      }

      setBytes(contexts: string[], key: string, data: Uint8Array): void {
        this.ensureContextMap(contexts).set(key, Uint8Array.from(data));
        activeBackend.markDirty();
      }

      getBytes(contexts: string[], key: string): Uint8Array | undefined {
        return this.nsBlobs.get(this.createContextKey(contexts))?.get(key);
      }

      override delete(contexts: string[], key: string): void {
        this.nsBlobs.get(this.createContextKey(contexts))?.delete(key);
        activeBackend.markDirty();
      }

      override has(contexts: string[], key: string): boolean {
        return this.nsBlobs.get(this.createContextKey(contexts))?.has(key) ?? false;
      }

      override keys(contexts: string[]): string[] {
        const map = this.nsBlobs.get(this.createContextKey(contexts));
        return map ? [...map.keys()] : [];
      }

      override contexts(contexts: string[]): string[] {
        const contextKey = contexts.length ? this.createContextKey(contexts) : "";
        const startContextKey = contextKey.length ? `${contextKey}.` : "";
        const found: string[] = [];
        for (const key of this.nsBlobs.keys()) {
          if (key.startsWith(startContextKey)) {
            const sub = key.substring(startContextKey.length).split(".")[0];
            if (sub && !found.includes(sub)) found.push(sub);
          }
        }
        return found;
      }

      override clearAll(contexts: string[]): void {
        const contextKey = this.createContextKey(contexts);
        this.nsBlobs.delete(contextKey);
        const startContextKey = contextKey.length ? `${contextKey}.` : "";
        for (const key of [...this.nsBlobs.keys()]) {
          if (key.startsWith(startContextKey)) {
            this.nsBlobs.delete(key);
          }
        }
        activeBackend.markDirty();
      }
    }

    storage.registerDriver(
      EncryptedMatterStorageDriver as unknown as Parameters<typeof storage.registerDriver>[0],
    );
    storage.registerBlobDriver(
      EncryptedMatterBlobStorageDriver as unknown as Parameters<
        typeof storage.registerBlobDriver
      >[0],
    );
    storage.defaultDriver = EncryptedMatterStorageDriver.id;
    storage.defaultBlobDriver = EncryptedMatterBlobStorageDriver.id;
  } else {
    storage.registerDriver(matter.MemoryStorageDriver);
    storage.registerBlobDriver(
      matter.MemoryBlobStorageDriver as unknown as Parameters<typeof storage.registerBlobDriver>[0],
    );
    storage.defaultDriver = matter.MemoryStorageDriver.id;
    storage.defaultBlobDriver = matter.MemoryBlobStorageDriver.id;
  }
  env.set(matter.StorageService, storage);

  if (options.loopbackOnly) {
    class LoopbackOnlyMatterNetwork extends nodejs.NodeJsNetwork {
      override getNetInterfaces(): MatterNetworkInterface[] {
        return [{ name: "lo", type: matter.InterfaceType.Ethernet }];
      }
      override getIpMac(
        netInterface: string,
      ): MatterNetworkInterfaceDetails | undefined {
        if (netInterface !== "lo") return undefined;
        return {
          mac: "02:00:00:00:00:01",
          ipV4: ["127.0.0.1"],
          ipV6: ["::1"],
        };
      }
      override createUdpSocket(
        opts: MatterUdpSocketOptions,
      ): Promise<MatterUdpSocket> {
        if (isMulticastOrMdnsOptions(opts)) {
          return Promise.resolve(
            createLoopbackMdnsSocket({
              type: opts.type,
              ...(opts.listeningPort !== undefined ? { listeningPort: opts.listeningPort } : {}),
            }) as unknown as MatterUdpSocket,
          );
        }
        return super.createUdpSocket({
          ...opts,
          listeningAddress: opts.type === "udp6" ? "::1" : "127.0.0.1",
        });
      }
    }
    env.set(matter.Network, new LoopbackOnlyMatterNetwork());
  } else {
    env.set(matter.Network, new nodejs.NodeJsNetwork());
  }

  return env;
}
