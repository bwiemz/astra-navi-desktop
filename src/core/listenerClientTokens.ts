import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EncryptedStore } from "./encryptedStore.ts";
import { generateListenerToken, type ListenerTokenInput } from "./listenerSecurity.ts";

/** Listeners that can hand each client its own token (and so its own rate budget). */
export const CLIENT_TOKEN_LISTENERS = ["localApi", "mcpServer", "wyoming"] as const;
export type ClientTokenListener = (typeof CLIENT_TOKEN_LISTENERS)[number];

/** Sealed with the daemon's EncryptedStore; top-level so key rotation re-seals it. */
export const LISTENER_CLIENTS_FILE = "listener-clients.enc";
/** Token ids of issued clients carry this prefix, so they never collide with "primary". */
export const CLIENT_TOKEN_ID_PREFIX = "client:";

const MAX_CLIENTS_PER_LISTENER = 16;

interface StoredClientToken {
  id: string;
  label: string;
  token: string;
  createdAt: string;
}

export interface ListenerClientSummary {
  id: string;
  label: string;
  createdAt: string;
}

export function isClientTokenListener(value: unknown): value is ClientTokenListener {
  return typeof value === "string" && (CLIENT_TOKEN_LISTENERS as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStoredClientToken(value: unknown): value is StoredClientToken {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["label"] === "string" &&
    typeof value["token"] === "string" &&
    typeof value["createdAt"] === "string"
  );
}

/**
 * Per-client tokens for the Local API, MCP server and Wyoming listeners. Each client
 * gets its own token, so it is told apart from the others, gets its own rate budget, and
 * can be revoked alone. Tokens are sealed; a token is shown once, when it is issued.
 */
export class ListenerClientTokens {
  private readonly store: EncryptedStore;
  private readonly now: () => Date;
  private clients: Record<ClientTokenListener, StoredClientToken[]> | null = null;

  constructor(options: { encryptedStore: EncryptedStore; now?: () => Date }) {
    this.store = options.encryptedStore;
    this.now = options.now ?? (() => new Date());
  }

  list(listener: ClientTokenListener): ListenerClientSummary[] {
    return this.load()[listener].map(({ id, label, createdAt }) => ({ id, label, createdAt }));
  }

  issue(
    listener: ClientTokenListener,
    rawLabel: unknown,
  ): { client: ListenerClientSummary; token: string } {
    const label = typeof rawLabel === "string" ? rawLabel.trim().slice(0, 64) : "";
    if (!label) throw new Error("A client token needs a label naming the client.");
    const all = this.load();
    const existing = all[listener];
    if (existing.length >= MAX_CLIENTS_PER_LISTENER) {
      throw new Error(`At most ${MAX_CLIENTS_PER_LISTENER} client tokens per listener.`);
    }
    let id = "";
    do id = randomBytes(6).toString("hex");
    while (existing.some((c) => c.id === id));
    const stored: StoredClientToken = {
      id,
      label,
      token: generateListenerToken(),
      createdAt: this.now().toISOString(),
    };
    this.save({ ...all, [listener]: [...existing, stored] });
    return { client: { id, label, createdAt: stored.createdAt }, token: stored.token };
  }

  revoke(listener: ClientTokenListener, id: string): boolean {
    const all = this.load();
    const kept = all[listener].filter((c) => c.id !== id.trim());
    if (kept.length === all[listener].length) return false;
    this.save({ ...all, [listener]: kept });
    return true;
  }

  /** Registry entries for the listener; scopes and memory scope match its main token. */
  tokenInputs(
    listener: ClientTokenListener,
    shared: Omit<ListenerTokenInput, "id" | "label" | "token" | "principal"> = {},
  ): ListenerTokenInput[] {
    return this.load()[listener].map((c) => ({
      ...shared,
      id: `${CLIENT_TOKEN_ID_PREFIX}${c.id}`,
      label: c.label,
      token: c.token,
      principal: `${CLIENT_TOKEN_ID_PREFIX}${c.id}`,
    }));
  }

  /** Changes whenever the listener's set of clients changes (ids only, never tokens). */
  signature(listener: ClientTokenListener): string {
    const clients = this.load()[listener];
    return clients.map((c) => c.id).join(",");
  }

  private load(): Record<ClientTokenListener, StoredClientToken[]> {
    if (this.clients) return this.clients;
    const empty: Record<ClientTokenListener, StoredClientToken[]> = {
      localApi: [],
      mcpServer: [],
      wyoming: [],
    };
    if (existsSync(join(this.store.dataDir, LISTENER_CLIENTS_FILE))) {
      // Unreadable means refuse, never start over: an empty list saved over it would
      // silently revoke every client.
      let clients: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(
          this.store.readEncryptedSync(LISTENER_CLIENTS_FILE).toString("utf8"),
        );
        if (!isRecord(parsed) || !isRecord(parsed["clients"])) {
          throw new Error("it does not hold a list of clients");
        }
        clients = parsed["clients"];
      } catch (error) {
        throw new Error(
          `The issued client tokens (${LISTENER_CLIENTS_FILE}) could not be read, so they were left as they are: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error },
        );
      }
      for (const listener of CLIENT_TOKEN_LISTENERS) {
        const list = clients[listener];
        if (Array.isArray(list)) empty[listener] = list.filter(isStoredClientToken);
      }
    }
    this.clients = empty;
    return empty;
  }

  private save(next: Record<ClientTokenListener, StoredClientToken[]>): void {
    this.store.writeEncryptedSync(
      LISTENER_CLIENTS_FILE,
      JSON.stringify({ version: 1, clients: next }),
    );
    this.clients = next;
  }
}
