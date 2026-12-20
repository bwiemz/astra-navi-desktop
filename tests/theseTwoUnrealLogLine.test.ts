import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { testLimit } from "./helpers/testLimit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findHashedLogLine,
  findLogLine,
  looksLikeUnrealLogLine,
  parseUnrealLogLine,
  readLogLine,
} from "../src/core/theseTwo/unrealLogLine";

const WARN = "LogShooter: Warning: Ammo pool exhausted";

function stamp(d: Date, utc: boolean): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const [y, mo, day, h, mi, sec]: number[] = utc
    ? [
        d.getUTCFullYear(),
        d.getUTCMonth() + 1,
        d.getUTCDate(),
        d.getUTCHours(),
        d.getUTCMinutes(),
        d.getUTCSeconds(),
      ]
    : [
        d.getFullYear(),
        d.getMonth() + 1,
        d.getDate(),
        d.getHours(),
        d.getMinutes(),
        d.getSeconds(),
      ];
  return `[${y}.${p(mo ?? 0)}.${p(day ?? 0)}-${p(h ?? 0)}.${p(mi ?? 0)}.${p(sec ?? 0)}:000]`;
}
function header(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `Log file open, ${p(d.getMonth() + 1)}/${p(d.getDate())}/${p(d.getFullYear() % 100)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

describe("parseUnrealLogLine", () => {
  it("parses a full line, reading the time as UTC", () => {
    expect(parseUnrealLogLine(`[2026.12.15-16.04.33:123][ 42]${WARN}`)).toEqual({
      loggedAt: "2026.12.15-16.04.33:123",
      loggedAtMs: Date.UTC(2026, 11, 15, 16, 4, 33, 123),
      frame: 42,
      category: "LogShooter",
      verbosity: "Warning",
      message: "Ammo pool exhausted",
    });
  });
  it("parses an Output Log panel copy with no time or frame", () => {
    expect(parseUnrealLogLine(WARN)).toEqual({
      loggedAt: null,
      loggedAtMs: null,
      frame: null,
      category: "LogShooter",
      verbosity: "Warning",
      message: "Ammo pool exhausted",
    });
  });
  it("has no verbosity for a plain line", () => {
    const p = parseUnrealLogLine("LogTemp: plain text");
    expect(p?.category).toBe("LogTemp");
    expect(p?.verbosity).toBeNull();
    expect(p?.message).toBe("plain text");
  });
  it("returns null for text that is not a log line", () => {
    expect(parseUnrealLogLine("")).toBeNull();
    expect(parseUnrealLogLine("just some words")).toBeNull();
    expect(parseUnrealLogLine("Log file open, 12/13/26 19:36:50")).toBeNull();
  });
});

describe("looksLikeUnrealLogLine", () => {
  it("accepts both forms", () => {
    expect(looksLikeUnrealLogLine(WARN)).toBe(true);
    expect(looksLikeUnrealLogLine(`[2026.12.15-16.04.33:123][ 42]${WARN}\n`)).toBe(true);
    expect(looksLikeUnrealLogLine("LogTemp: plain text")).toBe(true);
  });
  it("rejects code and multi-line text", () => {
    expect(looksLikeUnrealLogLine("foo: bar")).toBe(false);
    expect(looksLikeUnrealLogLine("LogUtils::Foo();")).toBe(false);
    expect(looksLikeUnrealLogLine("LogTemp::Get().Bar();")).toBe(false);
    expect(parseUnrealLogLine("LogUtils::Foo();")).toBeNull();
    expect(parseUnrealLogLine("LogTemp::Get().Bar();")).toBeNull();
    expect(looksLikeUnrealLogLine("std::cout << x;")).toBe(false);
    expect(looksLikeUnrealLogLine("int x = 1;")).toBe(false);
    expect(looksLikeUnrealLogLine(`${WARN}\nLogTemp: two`)).toBe(false);
    expect(looksLikeUnrealLogLine("")).toBe(false);
  });
});

describe("findLogLine", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "unreal-log-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const line = (t: string, msg = "Ammo pool exhausted") =>
    `[2026.12.15-${t}:000][  1]LogShooter: Warning: ${msg}`;

  it("counts across files and picks the last match of Proj.log, ignoring whitespace runs", async () => {
    writeFileSync(
      path.join(dir, "Proj.log"),
      [line("10.00.00"), "LogTemp: other", line("11.00.00", "Ammo   pool  exhausted")].join("\n") +
        "\n",
    );
    writeFileSync(path.join(dir, "Proj-backup-2026.12.14-09.00.00.log"), line("09.00.00") + "\n");
    writeFileSync(path.join(dir, "Proj-backup-2026.12.13-09.00.00.log"), line("08.00.00") + "\n");
    const r = await findLogLine(dir, "Proj", WARN);
    expect(r?.occurrences).toBe(4);
    expect(r?.path).toBe(path.join(dir, "Proj.log"));
    expect(r?.line).toBe(3);
    expect(r?.parsed.loggedAt).toBe("2026.12.15-11.00.00:000");
  });

  it("matches a captured full line too, ignoring its time", async () => {
    writeFileSync(path.join(dir, "Proj.log"), line("10.00.00") + "\n");
    const r = await findLogLine(dir, "Proj", `[1999.01.01-00.00.00:000][  9]${WARN}`);
    expect(r?.line).toBe(1);
  });

  it("falls to the newest backup that holds a match, newest first", async () => {
    writeFileSync(path.join(dir, "Proj.log"), "LogTemp: nothing\n");
    writeFileSync(path.join(dir, "Proj-backup-2026.12.13-09.00.00.log"), line("08.00.00") + "\n");
    writeFileSync(path.join(dir, "Proj-backup-2026.12.14-09.00.00.log"), line("09.00.00") + "\n");
    const r = await findLogLine(dir, "Proj", WARN);
    expect(r?.path).toBe(path.join(dir, "Proj-backup-2026.12.14-09.00.00.log"));
    expect(r?.occurrences).toBe(2);
  });

  it("orders a backup whose name does not parse by mtime", async () => {
    writeFileSync(path.join(dir, "Proj.log"), "LogTemp: nothing\n");
    const odd = path.join(dir, "Proj-backup-weird.log");
    const dated = path.join(dir, "Proj-backup-2026.12.14-09.00.00.log");
    writeFileSync(odd, line("12.00.00") + "\n");
    writeFileSync(dated, line("09.00.00") + "\n");
    const future = new Date(Date.UTC(2030, 0, 1));
    utimesSync(odd, future, future);
    const r = await findLogLine(dir, "Proj", WARN);
    expect(r?.path).toBe(odd);
  });

  it("stops after maxFiles (default 5)", async () => {
    writeFileSync(path.join(dir, "Proj.log"), "LogTemp: nothing\n");
    for (let d = 1; d <= 6; d++) {
      const day = String(10 + d);
      writeFileSync(path.join(dir, `Proj-backup-2026.12.${day}-09.00.00.log`), `LogTemp: x${d}\n`);
    }
    writeFileSync(path.join(dir, "Proj-backup-2026.12.01-09.00.00.log"), line("09.00.00") + "\n");
    expect(await findLogLine(dir, "Proj", WARN)).toBeNull();
    expect((await findLogLine(dir, "Proj", WARN, { maxFiles: 8 }))?.occurrences).toBe(1);
  });

  it("survives CRLF, invalid UTF-8 and a huge line", async () => {
    const bad = Buffer.from([0xff, 0xfe, 0x80, 0x0a]);
    const huge = Buffer.from(`LogTemp: ${"x".repeat(200_000)}\n`);
    const body = Buffer.concat([
      Buffer.from("LogTemp: first\r\n"),
      bad,
      huge,
      Buffer.from(`${line("10.00.00")}\r\n`),
    ]);
    writeFileSync(path.join(dir, "Proj.log"), body);
    const r = await findLogLine(dir, "Proj", WARN);
    expect(r?.parsed.message).toBe("Ammo pool exhausted");
    expect(r?.line).toBe(4);
  });

  it("returns null when nothing matches or the folder is missing", async () => {
    writeFileSync(path.join(dir, "Proj.log"), "LogTemp: nothing\n");
    expect(await findLogLine(dir, "Proj", WARN)).toBeNull();
    expect(await findLogLine(path.join(dir, "nope"), "Proj", WARN)).toBeNull();
  });

  describe("time base", () => {
    const local = new Date(2026, 11, 15, 16, 4, 33);
    it("reads UTC when the header is hours off", async () => {
      const utc = new Date(Date.UTC(2026, 11, 15, 16, 4, 33));
      const head = new Date(utc.getTime() - (5 * 60 + 17) * 60_000); // hours off the lines; 5 h 17 min is no real zone offset
      writeFileSync(
        path.join(dir, "Proj.log"),
        `${header(head)}\n${stamp(utc, true)}[  0]${WARN}\n`,
      );
      const r = await findLogLine(dir, "Proj", WARN);
      expect(r?.parsed.loggedAtMs).toBe(Date.UTC(2026, 11, 15, 16, 4, 33));
    });
    it("reads local when the header agrees with the lines as local", async () => {
      writeFileSync(
        path.join(dir, "Proj.log"),
        `${header(local)}\n${stamp(local, false)}[  0]${WARN}\n`,
      );
      const r = await findLogLine(dir, "Proj", WARN);
      expect(r?.parsed.loggedAtMs).toBe(local.getTime());
    });
    it("finds a header behind a BOM", async () => {
      writeFileSync(
        path.join(dir, "Proj.log"),
        `\uFEFF${header(local)}\n${stamp(local, false)}[  0]${WARN}\n`,
      );
      const r = await findLogLine(dir, "Proj", WARN);
      expect(r?.parsed.loggedAtMs).toBe(local.getTime());
    });
    it("reads UTC with no header", async () => {
      writeFileSync(path.join(dir, "Proj.log"), `${stamp(local, false)}[  0]${WARN}\n`);
      const r = await findLogLine(dir, "Proj", WARN);
      const [y, mo, d, h, mi, s] = [
        local.getFullYear(),
        local.getMonth(),
        local.getDate(),
        local.getHours(),
        local.getMinutes(),
        local.getSeconds(),
      ];
      expect(r?.parsed.loggedAtMs).toBe(Date.UTC(y, mo, d, h, mi, s));
    });
  });
});

describe("readLogLine", () => {
  it(
    "returns the right line in a file bigger than one stream chunk, and null when missing",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "rll-"));
      try {
        const file = path.join(dir, "big.log");
        const lines = Array.from({ length: 50_000 }, (_, i) => `line ${i + 1} ${"x".repeat(80)}`);
        writeFileSync(file, `\uFEFF${lines.join("\r\n")}\r\n`);
        expect(await readLogLine(file, 1)).toBe(lines[0]);
        expect(await readLogLine(file, 49_999)).toBe(lines[49_998]);
        expect(await readLogLine(file, 50_001)).toBeNull();
        expect(await readLogLine(file, 0)).toBeNull();
        expect(await readLogLine(path.join(dir, "nope.log"), 1)).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    testLimit(60_000),
  );
});

describe("findHashedLogLine", () => {
  it(
    "matches by a predicate on the raw line, backups first, within the category",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "fhl-"));
      try {
        const a = "[2026.12.15-16.04.33:123][ 42]LogX: Warning: same words";
        const b = "[2026.12.15-17.00.00:001][  7]LogX: Warning: same words";
        writeFileSync(path.join(dir, "P.log"), `${a}\n`);
        writeFileSync(path.join(dir, "P-backup-2026.12.15-17.00.00.log"), `${b}\n${a}\n`);
        const want = { category: "LogX", verbosity: "Warning" };
        const hit = await findHashedLogLine(dir, "P", want, (raw) => raw === a);
        expect(hit).toMatchObject({
          path: path.join(dir, "P-backup-2026.12.15-17.00.00.log"),
          line: 2,
          occurrences: 2,
        });
        expect(hit?.parsed.loggedAtMs).toBe(Date.UTC(2026, 11, 15, 16, 4, 33, 123));
        expect(await findHashedLogLine(dir, "P", want, () => false)).toBeNull();
        expect(
          await findHashedLogLine(
            dir,
            "P",
            { category: "LogY", verbosity: null },
            (raw) => raw === a,
          ),
        ).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    testLimit(30_000),
  );
});
