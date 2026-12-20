import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { scrubTextForCloud } from "../src/core/hybridPipeline.ts";
import { withoutSecrets } from "../src/core/secrets.ts";
import {
  assertSupportBundleSafe,
  buildRedactedSupportBundle,
  collectConfigRedactionLists,
  collectMcpEnvSecrets,
  collectMcpRedactionLists,
  FORBIDDEN_BUNDLE_FIELDS,
  formatSupportBundleJson,
  redactSupportText,
  scrubCredentialTokens,
} from "../src/core/supportBundle.ts";

describe("redacted support bundle", () => {
  it("scrubs tokens, private keys, SSH hosts, emails, query params, and user paths", () => {
    const sample = [
      `Error opening ${homedir()}/.local/share/astra-navi/config.json`,
      "C:\\Users\\Alice\\AppData\\Local\\Temp\\crash.log",
      "Authorization: Bearer super_secret_token_value_123456",
      "braveApiKey=sk-1234567890abcdef1234567890abcdef",
      "GitHub token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 failed",
      "SSH connect admin@192.168.10.42 SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 failed",
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyMaterialHereForTest user@example.com",
      "https://search.local/query?api_key=xyz&q=private_query",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nMOCKSECRETKEYDATA\n-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");

    const { text, count } = redactSupportText(sample, ["nas-box.local", "secret-user"]);
    expect(count).toBeGreaterThan(0);
    expect(text).not.toContain("super_secret_token_value_123456");
    expect(text).not.toContain("sk-1234567890abcdef1234567890abcdef");
    expect(text).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456");
    expect(text).not.toContain("192.168.10.42");
    expect(text).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
    expect(text).not.toContain("AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyMaterialHereForTest");
    expect(text).not.toContain("user@example.com");
    expect(text).not.toContain("Alice");
    expect(text).not.toContain("MOCKSECRETKEYDATA");
    expect(text).not.toContain("private_query");
    expect(text).toContain("?[redacted-query]");
    expect(text).toContain("[redacted-private-key]");
  });

  it("drops storage file paths, redacts error buffers, and validates safe JSON output", () => {
    const bundle = buildRedactedSupportBundle({
      appVersion: "0.1.0",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: "24.0.0",
      desktopSessionNotice: "Non-KDE Wayland session detected (GNOME)",
      selfCheck: {
        lines: [
          { system: "Local brain", ok: true, detail: "Qwen 9B at /home/alice/.local/share/model.gguf" },
        ],
        storage: [{ label: "Her records database", path: "/home/alice/.local/share/her.db", bytes: 4096 }],
        freeBytes: 100_000_000,
      },
      recentErrors: [
        "Failed connecting to nas.internal (10.0.0.44) as deploy: Bearer top_secret_bearer_token_999",
      ],
      settingsSummary: {
        brain: "auto",
        language: "en",
        voiceEngine: "light",
        speak: "when-spoken-to",
        handsOff: false,
        lookWithoutAsking: false,
        yieldToGames: true,
        quietInGames: true,
        fittingTools: true,
        keepTraces: false,
        advancedSettings: false,
        stationOpen: false,
        enabledTier10Flags: [],
      },
      extraSecretLiterals: ["nas.internal", "deploy"],
    });

    const json = formatSupportBundleJson(bundle);
    expect(json).not.toContain("alice");
    expect(json).not.toContain("nas.internal");
    expect(json).not.toContain("10.0.0.44");
    expect(json).not.toContain("top_secret_bearer_token_999");
    expect(json).not.toContain("/home/alice/.local/share/her.db");
    expect(bundle.redactionsApplied).toBeGreaterThanOrEqual(4);
    expect(bundle.selfCheck?.storage[0]).toEqual({ label: "Her records database", bytes: 4096 });
  });

  it("runs structural scrubbers before literals (no /home/alice or email leaks), redacts MCP HOST/HOSTNAME & IPv6, and skips benign config patterns & dictionary words", () => {
    const sample =
      "Path /home/alice/.config and /home/will/.bashrc; email Kenji@Example.com and will@example.com; " +
      "I will check at home around 10:30:00 (debug=true on localhost:11434 and ::1); " +
      "IPv6 2001:db8:85a3::8a2e:370:7334 and fe80::1ff:fe23:4567:890a%eth0; " +
      "More information available at gymnasium for administrator; " +
      "connect to nas.tail1234.ts.net, NAS, pve.home.arpa, PVE, homeassistant.tail9f3k.ts.net, kenjis-nas, " +
      "user admin, user kenji, pin 84726193, mcp pin 4829, and token ha-secret-token-7788.";

    const mcpLists = collectMcpRedactionLists([
      {
        headers: { Authorization: "ha-secret-token-7788" },
        env: {
          HOST: "homeassistant.tail9f3k.ts.net",
          HOSTNAME: "kenjis-nas",
          HTTP_PORT: "11434",
          REQUEST_TIMEOUT: "30",
          TIMEOUT_MS: "5000",
          MAX_CONNECTIONS: "10",
          RATE_LIMIT: "30",
          LOG_LEVEL: "info",
          DEBUG: "true",
          PIN: "4829",
        },
      },
    ]);
    expect(mcpLists.identifiers).toContain("homeassistant.tail9f3k.ts.net");
    expect(mcpLists.identifiers).toContain("kenjis-nas");
    expect(mcpLists.credentials).toContain("4829");
    expect(mcpLists.credentials).toContain("ha-secret-token-7788");
    expect([...mcpLists.credentials, ...mcpLists.identifiers]).not.toContain("30");
    expect([...mcpLists.credentials, ...mcpLists.identifiers]).not.toContain("10");
    expect([...mcpLists.credentials, ...mcpLists.identifiers]).not.toContain("11434");
    expect(collectMcpEnvSecrets([{ env: { HOST: "my.box.ts.net", MAX_RETRIES: "30" } }])).toEqual([
      "my.box.ts.net",
    ]);

    // Deliberately pass machine "Home", user "Will", and short "nas"/"pve" BEFORE longer hostnames!
    const scrubbed = redactSupportText(
      sample,
      [
        "Home",
        "Will",
        "nas",
        "nas.tail1234.ts.net",
        "pve",
        "pve.home.arpa",
        "admin",
        "kenji",
        "84726193",
        ...mcpLists.identifiers,
      ],
      ["info", "true", "debug", "localhost", ...mcpLists.credentials],
    );
    // Structural scrubbers ran FIRST: zero username/email leaks!
    expect(scrubbed.text).toContain("/home/[user]/.config");
    expect(scrubbed.text).toContain("/home/[user]/.bashrc");
    expect(scrubbed.text).not.toContain("alice");
    expect(scrubbed.text).not.toContain("Example.com");
    expect(scrubbed.text).not.toContain("example.com");
    expect(scrubbed.text).toContain("[redacted-email]");
    // IPv6 scrubbed while loopback ::1 and timestamps 10:30:00 stay intact!
    expect(scrubbed.text).not.toContain("2001:db8");
    expect(scrubbed.text).not.toContain("fe80::1ff");
    expect(scrubbed.text).toContain("::1");
    expect(scrubbed.text).toContain("10:30:00");
    // Dictionary words ("will", "home") and normal prose untouched!
    expect(scrubbed.text).toContain("I will check at home");
    expect(scrubbed.text).toContain("More information available");
    expect(scrubbed.text).toContain("debug=true");
    expect(scrubbed.text).toContain("localhost:11434");
    expect(scrubbed.text).toContain("gymnasium");
    expect(scrubbed.text).toContain("administrator");
    // All real secrets, hostnames, and MCP HOST/HOSTNAME values completely scrubbed!
    expect(scrubbed.text).not.toContain("tail1234.ts.net");
    expect(scrubbed.text).not.toContain("tail9f3k.ts.net");
    expect(scrubbed.text).not.toContain("kenjis-nas");
    expect(scrubbed.text).not.toContain("home.arpa");
    expect(scrubbed.text).not.toMatch(/\bnas\b/i);
    expect(scrubbed.text).not.toMatch(/\bpve\b/i);
    expect(scrubbed.text).not.toMatch(/\badmin\b/i);
    expect(scrubbed.text).not.toContain("kenji");
    expect(scrubbed.text).not.toContain("84726193");
    expect(scrubbed.text).not.toContain("4829");
    expect(scrubbed.text).not.toContain("ha-secret-token-7788");
  });

  it("passes the full Round 7 redaction behaviour table (dictionary contexts, net.isIPv6 crash safety, unlisted env keys)", () => {
    const mcpLists = collectMcpRedactionLists([
      {
        env: {
          REGION: "us",
          CUSTOM_SHORT: "us",
          HOST: "home",
          API_PIN: "4829",
        },
      },
    ]);
    expect(mcpLists.credentials).toEqual(["4829"]);
    expect(mcpLists.identifiers).toEqual(["home"]);

    const ids = ["home", "Mark", "Will", "nas", "nas.tail1234.ts.net", "admin", "kenji"];
    const creds = [...mcpLists.credentials];

    // Behaviour table: every must-redact and must-preserve case checked in full.
    const table: {
      name: string;
      input: string;
      mustContain?: readonly string[];
      mustNotContain?: readonly string[];
      exact?: string;
    }[] = [
      {
        name: "dictionary-word identifier in host/machine context",
        input: "connect to host home port 22 refused; machine Mark offline",
        exact: "connect to host [redacted] port 22 refused; machine [redacted] offline",
      },
      {
        name: "dictionary-word identifier in ssh/port/url/@/hostname contexts",
        input: "ssh home; home:22; http://home/api; will@box; home.lan",
        exact: "ssh [redacted]; [redacted]:22; http://[redacted]/api; [redacted]@box; [redacted].lan",
      },
      {
        name: "dictionary-word prose stays untouched",
        input: "I will check at home and mark it done",
        exact: "I will check at home and mark it done",
      },
      {
        name: "unlisted/REGION=us env value never redacts Contact us",
        input: "Contact us for support",
        exact: "Contact us for support",
      },
      {
        name: "C++/Vulkan/Node double-colon crash symbols stay untouched (net.isIPv6)",
        input: "Fatal: std::bad_alloc in vk::Device::Create via node::Start",
        exact: "Fatal: std::bad_alloc in vk::Device::Create via node::Start",
      },
      {
        name: "real IPv6 addresses (including IPv4-mapped & zoned) are scrubbed",
        input: "peers 2001:db8::1, fe80::1a2b:3c4d%eth0, ::ffff:192.168.1.5",
        exact: "peers [redacted-ip], [redacted-ip], [redacted-ip]",
      },
      {
        name: "loopback ::1, timestamps, and MAC addresses stay untouched",
        input: "loopback ::1 at 10:30:00 mac AA:BB:CC:DD:EE:FF",
        exact: "loopback ::1 at 10:30:00 mac AA:BB:CC:DD:EE:FF",
      },
      {
        name: "POSIX path and email scrubbed before literal identifiers",
        input: "/home/alice/.config and Kenji@Example.com",
        exact: "/home/[user]/.config and [redacted-email]",
      },
      {
        name: "longest-first FQDN + case-insensitive short hostname + PIN",
        input: "nas.tail1234.ts.net and NAS with pin 4829",
        exact: "[redacted] and [redacted] with pin [redacted]",
      },
    ];

    for (const row of table) {
      const actual = redactSupportText(row.input, ids, creds).text;
      if (row.exact !== undefined) {
        expect(actual, row.name).toBe(row.exact);
      }
      for (const s of row.mustContain ?? []) expect(actual, row.name).toContain(s);
      for (const s of row.mustNotContain ?? []) expect(actual, row.name).not.toContain(s);
    }
  });

  it("rejects forbidden private fields or unredacted keys if ever injected", () => {
    expect(() =>
      assertSupportBundleSafe(JSON.stringify({ conversations: ["secret user chat"] })),
    ).toThrow(/forbidden field "conversations"/);
    expect(() =>
      assertSupportBundleSafe(JSON.stringify({ nested: { apiKey: "abc" } })),
    ).toThrow(/forbidden field "apiKey"/);
    expect(() =>
      assertSupportBundleSafe(JSON.stringify({ err: "ghp_123456789012345678901234" })),
    ).toThrow(/unredacted API token/);
  });

  it("stories are never in a support bundle", () => {
    for (const key of ["stories", "stories.enc"]) {
      expect(FORBIDDEN_BUNDLE_FIELDS).toContain(key);
      expect(() =>
        assertSupportBundleSafe(
          JSON.stringify({
            nested: { [key]: [{ goal: "the inventory build", fix: "his words" }] },
          }),
        ),
      ).toThrow(`forbidden field "${key}"`);
    }
  });

  it("collectConfigRedactionLists scrubs what a user connected a plugin to (tokens, passwords, URLs)", () => {
    const lists = collectConfigRedactionLists({
      wave2: {
        pluginConnections: {
          "home-assistant-mqtt": {
            destinations: ["http://192.168.50.10:8123"],
            settings: { haUrl: "http://192.168.50.10:8123", haToken: "ha-long-lived-token-abc123" },
          },
          "obs-cohost": {
            destinations: [],
            settings: { obsPassword: "obs-pw-xyz789", obsUrl: "ws://127.0.0.1:4455" },
          },
          "homelab-ops": {
            destinations: ["192.168.50.14:9100"],
            settings: { homelabHealthUrls: ["http://192.168.50.14:9100/metrics"], mode: "on" },
          },
        },
      },
    });
    expect(lists.credentials).toEqual(
      expect.arrayContaining(["ha-long-lived-token-abc123", "obs-pw-xyz789"]),
    );
    // An ordinary setting is not a credential (credentials are scrubbed at any length).
    expect(lists.credentials).not.toContain("on");
    expect(lists.credentials).not.toContain("http://192.168.50.10:8123");
    expect(lists.identifiers).toEqual(
      expect.arrayContaining([
        "http://192.168.50.10:8123",
        "192.168.50.14:9100",
        "http://192.168.50.14:9100/metrics",
      ]),
    );
  });

  it("collectConfigRedactionLists extracts all provider keys, short/numeric secrets, and custom endpoints, and scopes true/info exemptions strictly to mcpEnvLiterals", () => {
    const lists = collectConfigRedactionLists(
      {
        search: {
          braveApiKey: "bsa-secret-999",
          searxngUrl: "https://searx.private.lan:8888",
        },
        inference: {
          apiKey: "inf-key-888",
          baseUrl: "https://vllm.internal:8000/v1",
        },
        providers: {
          openai: { apiKey: "sk-openai-test-111", baseUrl: "https://openai-proxy.internal/v1" },
          anthropic: { apiKey: "sk1", baseUrl: "https://anthropic-proxy.internal" },
          gemini: { apiKey: "4829", baseUrl: "https://gemini-proxy.internal" },
        },
        routing: {
          bindings: {
            coding: { baseUrl: "https://coder-box.tail1234.ts.net/v1" },
          },
        },
        agenda: {
          calendars: [{ source: "https://cal.example.org/private/alice-secret-feed.ics?token=abc" }],
        },
        fleet: {
          machines: [{ name: "server", host: "pve.home.arpa", user: "ops" }],
        },
        wave2: {
          lanPeers: [{ id: "peer-1", label: "Workstation", endpoint: "https://192.168.1.99:9443" }],
        },
        mcp: {
          servers: [
            {
              url: "https://mcp.internal/sse",
              headers: { Authorization: "Bearer mcp-tok-222" },
              env: { DEBUG: "true", LOG_LEVEL: "info", API_PIN: "9191" },
            },
          ],
        },
      },
      { stationUsername: "station-owner" },
    );

    expect(lists.credentials).toEqual(
      expect.arrayContaining([
        "bsa-secret-999",
        "inf-key-888",
        "sk-openai-test-111",
        "sk1",
        "4829",
      ]),
    );
    expect(lists.mcpCredentials).toEqual(expect.arrayContaining(["Bearer mcp-tok-222", "9191"]));
    expect(lists.identifiers).toEqual(
      expect.arrayContaining([
        "https://openai-proxy.internal/v1",
        "https://anthropic-proxy.internal",
        "https://gemini-proxy.internal",
        "https://coder-box.tail1234.ts.net/v1",
        "https://cal.example.org/private/alice-secret-feed.ics",
        "https://mcp.internal/sse",
        "station-owner",
        "server",
      ]),
    );

    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0-rc.1",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: "24.0.0",
      recentErrors: [
        "OpenAI key sk-openai-test-111 failed at https://openai-proxy.internal/v1",
        "Anthropic short key sk1 failed at https://anthropic-proxy.internal",
        "Gemini numeric PIN 4829 failed at https://gemini-proxy.internal",
        "Calendar sync failed on https://cal.example.org/private/alice-secret-feed.ics?token=abc",
        "Explicit cred true and info vs MCP debug=true log=info on server",
      ],
      credentialLiterals: [...lists.credentials, "true"],
      mcpEnvLiterals: lists.mcpCredentials,
      extraSecretLiterals: lists.identifiers,
    });

    const json = formatSupportBundleJson(bundle);
    expect(json).not.toContain("sk-openai-test-111");
    expect(json).not.toContain("sk1");
    expect(json).not.toContain("4829");
    expect(json).not.toContain("openai-proxy.internal");
    expect(json).not.toContain("anthropic-proxy.internal");
    expect(json).not.toContain("gemini-proxy.internal");
    expect(json).not.toContain("alice-secret-feed.ics");
    // Hostname/identifier "server" is NOT exempted by COMMON_NON_SECRET_LITERALS
    expect(json).not.toContain("on server");
    // Explicit credentialLiteral "true" IS scrubbed, while MCP env LOG_LEVEL="info" stays exempted
    expect(json).toContain("log=info");
    expect(json).not.toContain("Explicit cred true");
  });

  it("scrubs userinfo URLs, token=-embedded URLs, ?-containing API keys, and credential-overlapping URLs longest-first (F05b)", () => {
    const lists = collectConfigRedactionLists({
      providers: {
        openai: {
          apiKey: "nas",
          baseUrl: "https://user:pass@my-openai-proxy.internal:8443/v1",
        },
        anthropic: {
          apiKey: "a+b*c?12",
          baseUrl: "https://secret-proxy.internal/token=abc123/v1",
        },
        gemini: {
          apiKey: "gem-key-1",
          baseUrl: "https://nas.tail1234.ts.net/v1",
        },
      },
      agenda: {
        calendars: [{ source: "https://alice:calpass@private-cal.internal/feed.ics?token=tok1" }],
      },
      mcp: {
        servers: [{ url: "https://tok:sec@mcp-secret.internal:9443/sse?k=1" }],
      },
    });

    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0-rc.1",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: "24.0.0",
      recentErrors: [
        "Calendar error at https://alice:calpass@private-cal.internal/feed.ics?token=tok1",
        "Calendar variant at https://alice:calpass@private-cal.internal/feed.ics?other=2",
        "MCP error at https://tok:sec@mcp-secret.internal:9443/sse?k=1",
        "Proxy error at https://user:pass@my-openai-proxy.internal:8443/v1",
        "Failed connecting to https://secret-proxy.internal/token=abc123/v1",
        "URL embedded key https://api.example.com/v1/a+b*c?12/chat",
        "Failed connecting to https://nas.tail1234.ts.net/v1 with key nas",
      ],
      credentialLiterals: lists.credentials,
      mcpEnvLiterals: lists.mcpCredentials,
      extraSecretLiterals: lists.identifiers,
    });

    const json = formatSupportBundleJson(bundle);
    expect(json).not.toContain("private-cal.internal");
    expect(json).not.toContain("calpass");
    expect(json).not.toContain("mcp-secret.internal");
    expect(json).not.toContain("my-openai-proxy.internal");
    expect(json).not.toContain("secret-proxy.internal");
    expect(json).not.toContain("abc123");
    expect(json).not.toContain("a+b*c");
    expect(json).not.toContain("tail1234.ts.net");
    expect(json).not.toMatch(/\bnas\b/i);
  });

  it("keeps Pass 0 special-char credentials and longer Pass 2 hostnames in unified longest-first order (F05b)", () => {
    const lists = collectConfigRedactionLists({
      providers: {
        openai: {
          apiKey: "user@priv",
          baseUrl: "https://priv-host.internal",
        },
        anthropic: {
          apiKey: "user:pass@priv",
          baseUrl: "https://priv-host.internal",
        },
        gemini: {
          apiKey: "tok@same",
          baseUrl: "https://same-host",
        },
      },
    });

    const first = redactSupportText(
      "Failed https://user@priv-host.internal/v1",
      lists.identifiers,
      lists.mcpCredentials,
      lists.credentials,
    );
    expect(first.text).not.toContain("priv-host");
    expect(first.text).not.toContain("-host.internal");
    expect(first.text).not.toContain("user@");

    const second = redactSupportText(
      "Failed https://user:pass@priv-host.internal/v1",
      lists.identifiers,
      lists.mcpCredentials,
      lists.credentials,
    );
    expect(second.text).not.toContain("priv-host");
    expect(second.text).not.toContain("-host.internal");
    expect(second.text).not.toContain("user:pass");

    const equalLen = redactSupportText(
      "Failed https://tok@same-host/v1",
      ["same-host"],
      [],
      ["tok@same"],
    );
    expect(equalLen.text).not.toContain("same-host");
    expect(equalLen.text).not.toContain("-host");
  });

  it("handles <3-char prefix/suffix overlaps with underscore hostnames and prevents Pass 0 credentials from fracturing structural IPv4/user@ip/email spans (F05b)", () => {
    // 4a: 2-char token overlap between special-char credential `secret@ab` and `[A-Za-z0-9_]+` hostname `ab_server12`
    const shortLists = collectConfigRedactionLists({
      providers: {
        openai: { apiKey: "secret@ab" },
      },
      fleet: {
        machines: [{ host: "ab_server12" }],
      },
    });
    const shortOverlap = redactSupportText(
      "Failed ssh secret@ab_server12",
      shortLists.identifiers,
      shortLists.mcpCredentials,
      shortLists.credentials,
    );
    expect(shortOverlap.text).not.toContain("secret@ab");
    expect(shortOverlap.text).not.toContain("ab_server12");
    expect(shortOverlap.text).not.toContain("_server12");
    expect(shortOverlap.text).toBe("Failed ssh [redacted]");

    // 4b-1: `user@192` must not fracture `user@192.168.1.50` (both SSH target and URL user@ip)
    const ipLists = collectConfigRedactionLists({
      providers: {
        openai: { apiKey: "user@192" },
      },
    });
    const ipFracture = redactSupportText(
      "Failed ssh user@192.168.1.50 and https://user@192.168.1.50/v1",
      ipLists.identifiers,
      ipLists.mcpCredentials,
      ipLists.credentials,
    );
    expect(ipFracture.text).not.toContain("192.168.1.50");
    expect(ipFracture.text).not.toContain(".168.1.50");
    expect(ipFracture.text).not.toContain("user@");

    // 4b-2: `user@priv` must not fracture structural email `user@priv.example.com`
    const emailLists = collectConfigRedactionLists({
      providers: {
        openai: { apiKey: "user@priv" },
      },
    });
    const emailFracture = redactSupportText(
      "Contact user@priv.example.com",
      emailLists.identifiers,
      emailLists.mcpCredentials,
      emailLists.credentials,
    );
    expect(emailFracture.text).not.toContain("user@priv");
    expect(emailFracture.text).not.toContain(".example.com");
    expect(emailFracture.text).toBe("Contact [redacted-email]");

    // Bearer header whitespace must remain intact so downstream secret scrubbers stay idempotent
    const bearerOut = redactSupportText("Authorization: Bearer sk-live-secret-token-1234567890");
    expect(bearerOut.text).toBe("Authorization: [hidden] [hidden]");
  });

  it("scrubs credential tokens and case-insensitive longest-first homeDir/userName in scrubTextForCloud", () => {
    const raw = [
      "Checking /HOME/Alice/Projects/app.ts and C:\\Users\\Alice\\Documents\\notes.txt",
      "Account alice requested review of ALICE-report",
      "Keys: sk-ant-api03-abcdef1234567890abcdef and AIzaSyD1234567890abcdefghijklmnopqr and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
      "Auth: Bearer super_secret_bearer_token_987654",
      "Email: alice.owner@company.example and -----BEGIN PRIVATE KEY-----\\nMOCKSECRET\\n-----END PRIVATE KEY-----",
    ].join("\n");

    const scrubbed = scrubTextForCloud(
      raw,
      new Map(),
      "/home/alice",
      "alice",
    );

    expect(scrubbed).not.toContain("/HOME/Alice");
    expect(scrubbed).not.toContain("sk-ant-api03-abcdef1234567890abcdef");
    expect(scrubbed).not.toContain("AIzaSyD1234567890abcdefghijklmnopqr");
    expect(scrubbed).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456");
    expect(scrubbed).not.toContain("super_secret_bearer_token_987654");
    expect(scrubbed).not.toContain("alice.owner@company.example");
    expect(scrubbed).not.toContain("MOCKSECRET");
    expect(scrubbed).not.toMatch(/\bAlice\b/i);
  });

  it("redacts and rejects PGP private key blocks while leaving PGP public key blocks untouched", () => {
    const pgpPriv =
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGSecretKeyDataHere\n-----END PGP PRIVATE KEY BLOCK-----";
    const pgpPub =
      "-----BEGIN PGP PUBLIC KEY BLOCK-----\nmQENBFMockPublicKeyDataHere\n-----END PGP PUBLIC KEY BLOCK-----";

    const combined = `${pgpPriv}\n${pgpPub}`;

    const ws = withoutSecrets(combined);
    expect(ws).not.toContain("SecretKeyDataHere");
    expect(ws).not.toContain("BEGIN PGP PRIVATE KEY BLOCK");
    expect(ws).toContain(pgpPub);

    const sc = scrubTextForCloud(combined);
    expect(sc).not.toContain("SecretKeyDataHere");
    expect(sc).not.toContain("BEGIN PGP PRIVATE KEY BLOCK");
    expect(sc).toContain(pgpPub);

    const sct = scrubCredentialTokens(combined);
    expect(sct).not.toContain("SecretKeyDataHere");
    expect(sct).not.toContain("BEGIN PGP PRIVATE KEY BLOCK");
    expect(sct).toContain(pgpPub);

    const rst = redactSupportText(combined);
    expect(rst.text).not.toContain("SecretKeyDataHere");
    expect(rst.text).not.toContain("BEGIN PGP PRIVATE KEY BLOCK");
    expect(rst.text).toContain(pgpPub);

    expect(() => assertSupportBundleSafe(JSON.stringify({ detail: pgpPriv }))).toThrow(
      /private key material detected/i,
    );
    expect(() => assertSupportBundleSafe(JSON.stringify({ detail: pgpPub }))).not.toThrow();
  });

  it("scrubs all listener bearer tokens, PSKs, and astra_tok_* patterns from support bundles", () => {
    const localTok = "astra_tok_local_api_super_secret_1234567890";
    const mcpTok = "astra_tok_mcp_super_secret_1234567890";
    const a2aTok = "a2a-short-key";
    const wyomingPsk = "wyoming-psk-99";
    const lists = collectConfigRedactionLists({
      listeners: {
        localApi: { bearerToken: localTok },
        mcpServer: { bearerToken: mcpTok },
        a2a: { bearerToken: a2aTok },
        wyoming: { psk: wyomingPsk },
      },
    });
    expect(lists.credentials).toContain(localTok);
    expect(lists.credentials).toContain(mcpTok);
    expect(lists.credentials).toContain(a2aTok);
    expect(lists.credentials).toContain(wyomingPsk);

    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0-rc.1",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: "v24.0.0",
      credentialLiterals: lists.credentials,
      recentErrors: [
        `localApi failed ${localTok}`,
        `mcp failed ${mcpTok}`,
        `a2a failed ${a2aTok}`,
        `wyoming failed ${wyomingPsk}`,
        `ephemeral astra_tok_unconfigured_token_abcdefghij123456`,
      ],
    });
    const json = formatSupportBundleJson(bundle);
    expect(json).not.toContain(localTok);
    expect(json).not.toContain(mcpTok);
    expect(json).not.toContain(a2aTok);
    expect(json).not.toContain(wyomingPsk);
    expect(json).not.toContain("astra_tok_unconfigured_token_abcdefghij123456");

    expect(() =>
      assertSupportBundleSafe(JSON.stringify({ detail: "astra_tok_leaked_token_1234567890abcdef" })),
    ).toThrow(/unredacted API token/i);
    expect(() =>
      assertSupportBundleSafe(JSON.stringify({ bearerToken: "abc" })),
    ).toThrow(/forbidden field/i);
  });
});
