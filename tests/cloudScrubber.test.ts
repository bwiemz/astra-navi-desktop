import { describe, expect, it } from "vitest";
import { scrubTextForCloud } from "../src/core/hybridPipeline.ts";
import { withoutSecrets } from "../src/core/secrets.ts";

/**
 * The scrubber text passes through before it leaves for a cloud model (`scrubTextForCloud`),
 * and its secrets part (`withoutSecrets`), which also guards what she keeps and the readable
 * files she writes. Each row of a table is one case; a positive names what must be gone, a
 * negative must come back exactly as it went in.
 */

/** A home folder that appears in none of the cases, so only the general rules act. */
const HOME = "/home/scrub-test-owner";
const cloud = (text: string): string => scrubTextForCloud(text, new Map(), HOME);

const PRIVATE_KEY_BODY = "MIIEowIBAAKCAQEA1b2C3d4E5f6G7h8I9j0K\nq1W2e3R4t5Y6u7I8o9P0aSdFgHjKl";

/** Credentials: gone from both the cloud scrubber and `withoutSecrets`. */
const CREDENTIALS: readonly [string, string, string][] = [
  ["an env name ending in _PASSWORD", "DB_PASSWORD=hunter2-Blue", "hunter2-Blue"],
  ["an env name ending in _TOKEN", "GITHUB_TOKEN=abc123def456", "abc123def456"],
  ["a _SECRET_KEY name", "STRIPE_SECRET_KEY=whsec_A1b2C3d4E5f6", "whsec_A1b2C3d4E5f6"],
  [
    "an AWS credentials line",
    "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  ],
  ["a YAML client_secret", "client_secret: s3cr3t-Value_42", "s3cr3t-Value_42"],
  [
    "an Azure connection string",
    "DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA==;EndpointSuffix=core.windows.net",
    "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA==",
  ],
  [
    "an Azure Service Bus key",
    "Endpoint=sb://ns.example.net/;SharedAccessKeyName=root;SharedAccessKey=c2VjcmV0a2V5MTIz=",
    "c2VjcmV0a2V5MTIz=",
  ],
  [
    "an access_token query parameter",
    "GET https://api.example.com/v1/items?access_token=abcDEF123456&page=2",
    "abcDEF123456",
  ],
  ["mysql -p with the password attached", "mysql -uroot -phunter2 shop", "hunter2"],
  ["mysql --password=", "mysql --password=hunter2 -u root", "hunter2"],
  ["mysqldump -p", "mysqldump -u admin -pS3cret! shop > shop.sql", "S3cret!"],
  ["sshpass -p", "sshpass -p 'hunter2' ssh backup@nas", "hunter2"],
  ["docker login -p", "docker login -u bob -p d0ckerPw registry.example.com", "d0ckerPw"],
  ["a camelCase name", 'dbPassword: "pa55word"', "pa55word"],
  ["a camelCase apiKey", "apiKey = 'k-123456'", "k-123456"],
  ["an upper-case ACCESS_TOKEN", "ACCESS_TOKEN=xyz789abc", "xyz789abc"],
  ["a clientSecret", "clientSecret=cs_998877", "cs_998877"],
  ["a name run together", "PGPASSWORD=pgpass123 psql -h db", "pgpass123"],
  ["a JSON password", '{"password": "pa ss", "user": "bob"}', "pa ss"],
  ["a JSON api_key", '{"api_key":"abc123"}', "abc123"],
  ["a JSON refresh_token", '{"refresh_token": "r-123456"}', "r-123456"],
  ["a quoted export", 'export OPENAI_API_KEY="proj-abc123"', "proj-abc123"],
  ["a token= parameter", "https://example.com/feed?token=t0k3n99", "t0k3n99"],
  ["a key= parameter", "https://maps.example.com/api?q=x&key=k3y12345", "k3y12345"],
  [
    "a sig= parameter",
    "https://acct.blob.example.net/c/f?sv=2024&sig=abc%2Fdef123",
    "abc%2Fdef123",
  ],
  ["a secret= parameter", "https://example.com/hook?secret=s3cr3tv", "s3cr3tv"],
  ["a password= parameter", "https://example.com/login?user=bob&password=p4ss", "p4ss"],
  ["an api_key= parameter", "https://example.com/v2?api_key=ak123456", "ak123456"],
  ["an OAuth fragment", "https://app.example.com/cb#access_token=frag123&x=1", "frag123"],
  ["an S3 signature", "https://b.s3.example.com/k?X-Amz-Signature=abcdef0123", "abcdef0123"],
  ["an S3 session token", "https://b.s3.example.com/k?X-Amz-Security-Token=tok12345", "tok12345"],
  ["a Postgres URL", "postgres://app:pg-pass-9@db.internal:5432/app", "pg-pass-9"],
  ["a Redis URL with no user", "redis://:redispass1@cache:6379/0", "redispass1"],
  ["a MongoDB URL", "mongodb+srv://user:m0ng0pw@cluster0.example.net/db", "m0ng0pw"],
  ["a git URL", "git clone https://me:s3cretpw@host/repo.git", "s3cretpw"],
  ["a Bearer header", "curl -H 'Authorization: Bearer abcdefghijklmnop'", "abcdefghijklmnop"],
  ["a Basic header", "Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
  ["a scheme after a secret's name", "Auth: Bearer abcdefghijkl", "abcdefghijkl"],
  ["a proxy header", "Proxy-Authorization: Basic Zm9vOmJhcg==", "Zm9vOmJhcg=="],
  ["a cookie header", "Cookie: session=abc123; csrftoken=def456", "abc123"],
  ["curl -u user:pass", "curl -u admin:adm1nPw https://router.local/api", "adm1nPw"],
  ["a .netrc line", "machine example.com login bob password hunter2", "hunter2"],
  ["a .netrc entry over lines", "machine example.com\nlogin bob\npassword hunter2", "hunter2"],
  ["a password with & and ;", "DB_PASSWORD=p&ss;word", "ss;word"],
  ["a quoted value after a ;", 'x=1;PASSWORD="a b"', "a b"],
  [
    "a vendor's _KEY with a machine-made value",
    "MAILGUN_KEY=key-3ax6xnjp29jd6fds4gc373sgvjxteol0",
    "3ax6xnjp29jd6fds4gc373sgvjxteol0",
  ],
  [
    "a bare JWT",
    "token was eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEF123456xyz",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEF123456xyz",
  ],
  [
    "a Bearer token in prose",
    "use Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456 for it",
    "eyJhbGciOiJIUzI1NiJ9.payload123.sig456",
  ],
  ["a ghp_ token", "use ghp_abcdefghijklmnopqrstuvwx for it", "ghp_abcdefghijklmnopqrstuvwx"],
  [
    "a github_pat_ token",
    "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
    "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
  ],
  ["an sk- key", "the key is sk-1234567890abcdefghij", "sk-1234567890abcdefghij"],
  [
    "an Anthropic key",
    "sk-ant-api03-SECRETTOOLARGKEY1234567890",
    "sk-ant-api03-SECRETTOOLARGKEY1234567890",
  ],
  ["a Slack bot token", ["xoxb", "123456789012-abcdefghijklmnop"].join("-"), ["xoxb", "123456789012-abcdefghijklmnop"].join("-")],
  [
    "a Slack user token",
    ["xoxp", "123456789012-abcdefghijklmnop"].join("-"),
    ["xoxp", "123456789012-abcdefghijklmnop"].join("-"),
  ],
  ["an AWS key id", "AKIAIOSFODNN7EXAMPLE in the log", "AKIAIOSFODNN7EXAMPLE"],
  ["a GitLab token", "glpat-abcdefghij1234567890", "glpat-abcdefghij1234567890"],
  [
    "a Google API key",
    "AIzaSyA-1234567890abcdefghijklmnopqrstu",
    "AIzaSyA-1234567890abcdefghijklmnopqrstu",
  ],
  [
    "a 40-digit hex token",
    "key 0123456789abcdef0123456789abcdef01234567",
    "0123456789abcdef0123456789abcdef01234567",
  ],
  ["a YAML password", "password: hunter2", "hunter2"],
  ["an indented YAML secret_key", "  secret_key: abc123def", "abc123def"],
  [
    "an RSA private key",
    `-----BEGIN RSA PRIVATE KEY-----\n${PRIVATE_KEY_BODY}\n-----END RSA PRIVATE KEY-----`,
    "q1W2e3R4t5Y6u7I8o9P0aSdFgHjKl",
  ],
  [
    "an OpenSSH private key",
    `-----BEGIN OPENSSH PRIVATE KEY-----\n${PRIVATE_KEY_BODY}\n-----END OPENSSH PRIVATE KEY-----`,
    "q1W2e3R4t5Y6u7I8o9P0aSdFgHjKl",
  ],
  [
    "an encrypted PKCS#8 key",
    `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${PRIVATE_KEY_BODY}\n-----END ENCRYPTED PRIVATE KEY-----`,
    "q1W2e3R4t5Y6u7I8o9P0aSdFgHjKl",
  ],
  [
    "a PGP private key block",
    `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${PRIVATE_KEY_BODY}\n-----END PGP PRIVATE KEY BLOCK-----`,
    "q1W2e3R4t5Y6u7I8o9P0aSdFgHjKl",
  ],
  [
    "a private key cut off before its end",
    `-----BEGIN EC PRIVATE KEY-----\n${PRIVATE_KEY_BODY}\n\nThanks`,
    "q1W2e3R4t5Y6u7I8o9P0aSdFgHjKl",
  ],
];

/** Personal data and home folders: gone from what goes to the cloud. */
const PERSONAL: readonly [string, string, string][] = [
  ["an E.164 number", "call +14155552671 today", "4155552671"],
  ["an international number with brackets", "call +1 (415) 555-2671", "555-2671"],
  ["a UK number in international form", "ring +44 20 7946 0958", "7946 0958"],
  ["a German number", "Tel. +49 30 12345678", "12345678"],
  ["a US number with brackets", "(415) 555-2671", "555-2671"],
  ["a US number with dashes", "call 415-555-2671 now", "415-555-2671"],
  ["a US number with dots", "call 415.555.2671 now", "415.555.2671"],
  ["a US number with spaces", "call 415 555 2671 now", "415 555 2671"],
  ["a toll-free number", "call 1-800-555-0199", "800-555-0199"],
  ["a UK landline", "office 020 7946 0958", "7946 0958"],
  ["a UK mobile", "mobile 07700 900123", "900123"],
  ["a French number in pairs", "tél 01 23 45 67 89", "23 45 67 89"],
  ["a labelled number with no separators", "my phone: 4155552671", "4155552671"],
  ["an SSN with dashes", "SSN 123-45-6789", "123-45-6789"],
  ["an SSN with spaces", "my number is 123 45 6789.", "123 45 6789"],
  ["an SSN with dots", "ref 123.45.6789", "123.45.6789"],
  ["a labelled SSN with spaces", "SSN: 123 45 6789", "123 45 6789"],
  ["a path from ~/", "open ~/finance/taxes-2026.pdf", "~/finance"],
  ["a path from ~name/", "see ~alice/notes.txt", "alice"],
  ["another user's /home path", "cat /home/alice/notes.txt", "alice"],
  ["a /var/home path", "ls /var/home/alice/Pictures", "alice"],
  ["a macOS home path", "open /Users/alice/Documents/plan.md", "alice"],
  ["a Windows home path", "type C:\\Users\\Alice\\notes.txt", "Alice"],
  ["a Windows home path with slashes", "C:/Users/Alice/notes.txt", "Alice"],
  [
    "a Windows home path as JSON writes it",
    '{"path":"C:\\\\Users\\\\Alice\\\\notes.txt"}',
    "Alice",
  ],
  ["a WSL path to a Windows home", "/mnt/c/Users/Alice/Desktop", "Alice"],
];

/** Ordinary text: unchanged by either. */
const ORDINARY: readonly [string, string][] = [
  ["an ISO date", "on 2026-12-05"],
  ["a US date", "due 12/05/2026"],
  ["a European date", "am 05.12.2026"],
  ["a written date", "Dec 5, 2026"],
  ["a time with seconds", "at 14:30:00"],
  ["a 12-hour time", "at 2:30 PM"],
  ["a short time", "on 2026-12-04 at 10:42"],
  ["a semantic version", "node 24.11.1 and build 20261204"],
  ["a pre-release version", "v1.2.3-beta.4"],
  ["a Windows build", "Windows 10.0.19045.5247"],
  ["a browser version", "Chrome 131.0.6778.85"],
  ["a Python version", "Python 3.12.7"],
  ["a price in dollars", "$1,234.56"],
  ["a price in euros", "€12.99 each"],
  ["a large price", "£1,000,000"],
  ["a price with a space", "USD 4 999.00"],
  ["an ISO timestamp", "2026-12-05T14:30:00Z"],
  ["an ISO timestamp with an offset", "2026-12-05T14:30:00.123+01:00"],
  ["a compact timestamp", "20261205T143000Z"],
  ["a timezone", "UTC+05:30"],
  ["epoch seconds", "at 1733400000"],
  ["a short commit hash", "8ad1566 Merge pull request #9"],
  ["a diff index line", "index 3fca8ff..8ad1566 100644"],
  ["a full commit hash in git log", "commit 8ad1566fd3c2a1b0e9f8d7c6b5a4938271605f4e"],
  [
    "an image digest",
    "img@sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  ],
  [
    "a labelled checksum",
    "SHA256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  ],
  ["a merge line", "Merge: 35596d1 bf81b6e"],
  ["a reset line", "HEAD is now at 8ad1566"],
  ["a host and port", "localhost:8080"],
  ["a loopback address and port", "127.0.0.1:11434"],
  ["a bare port", "listening on :443"],
  ["a port number", "port 5432"],
  ["an any-address", "0.0.0.0:3000"],
  ["an IP address", "192.168.1.20 and 10.0.0.1"],
  ["a size in GB", "1.2 GB"],
  ["a size in bytes", "4096 bytes"],
  ["a size with commas", "12,345,678 bytes"],
  ["a size with spaces", "1 048 576 bytes"],
  ["a size in KiB", "512K and 3.4MiB"],
  ["an ISBN", "ISBN 978-3-16-148410-0"],
  ["a percentage", "+15% this week"],
  ["a language version", "C++ 17"],
  ["sums", "1+1=2 and x = 3"],
  ["a score", "score: 15-3"],
  ["a keyboard and a token ring", "My keyboard key is stuck and the token ring network is old."],
  ["an author", "The author: Jane Austen"],
  ["test counts", "Tests passed: 12, failed: 0"],
  ["a token budget", "max_tokens: 512"],
  ["a token count", "tokens: 1234"],
  ["a secretary", "Secretary: Bob"],
  ["a token of thanks", "a token appreciation of your help"],
  ["basic explanations", "Prefers basic explanations."],
  ["a re-issue", "token re-issue"],
  ["read-only access", "Basic read-only access"],
  ["usage and cost", "token usage/cost"],
  ["a mysql image's port", "docker run --name mysql -p 3306:3306 -d mysql:8"],
  ["a mysql database named after -p and a space", "mysql -u root -p shop"],
  ["an upper-case primary key", "PRIMARY_KEY: id"],
  ["an upper-case sort key", "SORT_KEY=created_at"],
  ["a git ref line", "8ad1566fd3c2a1b0e9f8d7c6b5a4938271605f4e refs/heads/main"],
  ["a git tree entry", "100644 blob 3fca8ffd3c2a1b0e9f8d7c6b5a4938271605f4e9\tREADME.md"],
  ["basic training", "Basic training starts Monday"],
  ["a bearer of news", "Bearer of bad news"],
  ["a password manager", "the password manager is open"],
  ["a primary key", "primary_key: id"],
  ["a sort key", "sort_key: name"],
  ["a constraint name", "pk_users_id"],
  ["a command", "ffmpeg -i a.mp4 -t 10 -c copy b.mp4"],
  ["a package query", "pacman -Q kdenlive"],
  ["mkdir -p", "mkdir -p build/out"],
  ["ssh -p", "ssh -p 2222 host"],
  ["docker's user and group", "docker run -u 1000:1000 -p 8080:80 img"],
  ["a system path", "/usr/local/bin/node"],
  ["the home root alone", "users live in /home"],
  ["an approximate time", "~5 minutes"],
  ["a web page under ~", "https://example.com/~user/page"],
  ["the shell's working folder", "PWD=/tmp/build"],
  ["an order number that fails Luhn", "Order 1234567812345678 shipped"],
  ["a never-issued SSN", "id 000-12-3456 and 666-12-3456"],
  ["a URL with ordinary parameters", "https://example.com/search?q=cats&page=2#top"],
];

describe("the cloud scrubber", () => {
  it.each(CREDENTIALS)("takes out %s", (_what, input, secret) => {
    expect(cloud(input)).not.toContain(secret);
    expect(withoutSecrets(input)).not.toContain(secret);
  });

  it.each(PERSONAL)("takes out %s before the cloud", (_what, input, gone) => {
    expect(cloud(input)).not.toContain(gone);
  });

  it.each(ORDINARY)("leaves %s alone", (_what, input) => {
    expect(cloud(input)).toBe(input);
    expect(withoutSecrets(input)).toBe(input);
  });

  it("keeps what is around a secret, and the rest of a path", () => {
    expect(cloud("GET /v1?access_token=abcDEF123456&page=2")).toBe(
      "GET /v1?access_token=[hidden]&page=2",
    );
    expect(cloud("DB_PASSWORD=hunter2 DB_HOST=db.internal")).toBe(
      "DB_PASSWORD=[hidden] DB_HOST=db.internal",
    );
    expect(cloud('{"password": "pa ss", "user": "bob"}')).toBe(
      '{"password": "[hidden]", "user": "bob"}',
    );
    expect(cloud("postgres://app:pg-pass-9@db.internal:5432/app")).toBe(
      "postgres://app:[hidden]@db.internal:5432/app",
    );
    expect(cloud("open ~/finance/taxes-2026.pdf")).toBe("open [HOME]/finance/taxes-2026.pdf");
    expect(cloud("cat /home/alice/notes.txt")).toBe("cat [HOME]/notes.txt");
    expect(cloud("type C:\\Users\\Alice\\notes.txt")).toBe("type [HOME]\\notes.txt");
    expect(cloud("call 415-555-2671 now")).toBe("call [phone] now");
    expect(cloud("my number is 123 45 6789.")).toBe("my number is [ssn].");
  });

  it("gives the same text when run twice", () => {
    for (const [, input] of [...CREDENTIALS, ...PERSONAL]) {
      const once = cloud(input);
      expect(cloud(once)).toBe(once);
    }
  });
});

/**
 * Inputs built to make a backtracking pattern work hard: long runs of what a pattern can
 * start or continue on, with what would complete it missing.
 */
const ADVERSARIAL: readonly [string, (n: number) => string][] = [
  ["spaces", (n) => " ".repeat(n)],
  ["one letter", (n) => "a".repeat(n)],
  ["letters and dots", (n) => "a.".repeat(n / 2)],
  ["underscores", (n) => "_".repeat(n)],
  ["names with no value", (n) => "password=".repeat(n / 9)],
  ["names and equals", (n) => "a=".repeat(n / 2)],
  ["an unclosed quoted value", (n) => `"password": "${"x".repeat(n)}`],
  ["unclosed quoted values", (n) => '"password": "'.repeat(n / 14)],
  ["schemes without an @", (n) => "://a:".repeat(n / 5)],
  ["a URL authority without an @", (n) => `https://u:${"p".repeat(n)}`],
  ["private key headers without an end", (n) => "-----BEGIN RSA PRIVATE KEY-----\n".repeat(n / 32)],
  ["digit groups", (n) => "1 ".repeat(n / 2)],
  ["dashed digits", (n) => "1-".repeat(n / 2)],
  ["plus signs and digits", (n) => "+1 ".repeat(n / 3)],
  ["digits", (n) => "4".repeat(n)],
  ["home roots", (n) => "/home/".repeat(n / 6)],
  ["tildes", (n) => "~/".repeat(n / 2)],
  ["Bearer words", (n) => "Bearer ".repeat(n / 7)],
  ["mysql with no end of line", (n) => `mysql ${"-p ".repeat(n / 3)}`],
  ["hex", (n) => "a1".repeat(n / 2)],
  ["query parameters", (n) => "?key=".repeat(n / 5)],
  ["camelCase names", (n) => `${"aA".repeat(n / 2)}=x`],
  ["labelled phones", (n) => `phone: ${"1 ".repeat(n / 2)}`],
  ["a label and spaces", (n) => `ssn${" ".repeat(n)}x`],
  ["Windows homes", (n) => "C:\\Users\\".repeat(n / 9)],
  ["a phone label and spaces", (n) => `phone${" ".repeat(n)}x`],
  ["mysql and -p words", (n) => `mysql ${"-pa ".repeat(n / 4)}`],
  ["unquoted secret values", (n) => `DB_PASSWORD=${"&;".repeat(n / 2)}`],
  ["upper-case _KEY names", (n) => "A_KEY=".repeat(n / 6)],
];

describe("the cloud scrubber's speed", () => {
  it("stays linear on inputs built to backtrack", () => {
    const n = 200_000;
    const slowest: { what: string; ms: number }[] = [];
    for (const [what, make] of ADVERSARIAL) {
      const small = make(n);
      const large = make(n * 4);
      const started = performance.now();
      cloud(small);
      const smallMs = performance.now() - started;
      const again = performance.now();
      cloud(large);
      const largeMs = performance.now() - again;
      slowest.push({ what, ms: largeMs });
      // Four times the input in well under sixteen times the time: not quadratic.
      expect(
        largeMs,
        `${what}: ${smallMs.toFixed(1)} ms, then ${largeMs.toFixed(1)} ms`,
      ).toBeLessThan(Math.max(400, smallMs * 10));
    }
    slowest.sort((a, b) => b.ms - a.ms);
    console.info(
      `[scrubber] slowest on 800 kB: ${slowest
        .slice(0, 3)
        .map((s) => `${s.what} ${s.ms.toFixed(1)} ms`)
        .join(", ")}`,
    );
  }, 120_000);
});
