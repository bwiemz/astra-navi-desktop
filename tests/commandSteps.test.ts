import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandKind } from "../src/core/commandKinds.ts";
import { commandSteps } from "../src/core/commandSteps.ts";

/** The weightiest kind in a line: one change makes it a change. */
function kindOf(line: string): CommandKind {
  const kinds = commandSteps(line).map((step) => step.kind);
  if (kinds.includes("change")) return "change";
  return kinds.includes("again") ? "again" : "look";
}

/** What a line does, without what only looks. */
function deeds(line: string): string[] {
  return commandSteps(line)
    .filter((step) => step.kind !== "look")
    .map((step) => `${step.folder}|${(JSON.parse(step.does) as string[]).join(" ")}`);
}

function needsOf(line: string, program: string): string | undefined {
  return commandSteps(line).find((step) => step.shown.startsWith(program))?.needs;
}

describe("tests, checks and builds, which may be run again after every fix", () => {
  it.each([
    "npm test",
    "npm t",
    "npm run test:unit -- --watch=false",
    "npm run check-types",
    "npm run test-unit",
    "npm --prefix app test",
    "pnpm --filter app test",
    "pnpm -w test",
    "yarn workspace app test",
    "yarn jest a.test.ts",
    "node node_modules/vitest/vitest.mjs run",
    "CI=1 npm test 2>&1 | tail -20",
    "npm test 2>&1 | tee out.log",
    "npm test > /tmp/out.txt 2>&1; tail /tmp/out.txt",
    'npm test; echo "exit $?"',
    "npm test || true",
    "timeout 60 npm test",
    "env CI=1 nice -n 5 npm test",
    "xvfb-run npm test",
    "bash -c 'cd app && npm test'",
    "cd app && pnpm lint && pnpm build",
    "(cd app && npm test)",
    "cd app\nnpm test",
    "source venv/bin/activate && pytest",
    "npx vitest run tests/a.test.ts",
    "npx tsc --noEmit",
    "npx tsx test.ts",
    "npx eslint . --fix",
    "npx playwright test",
    "npx vite build --mode production",
    "npm run build:prod",
    "swift build -c release",
    "node test.js",
    "node tests/run.js",
    "node --test",
    "python3 test_app.py",
    "python3 test_upload.py",
    'python3 -m pytest -k "a or b"',
    "docker compose run --rm web pytest",
    "php artisan test",
    "bin/rails test",
    "bundle exec rake test",
    "mix test",
    "tox",
    "nox -s tests",
    "bazel test //...",
    "go test ./...",
    "cargo clippy --fix",
    "cmake --build build",
    "make",
    "make -j8 test",
    "make -C sub test",
    "make clean",
    "gcc main.c -o main",
    "./gradlew build",
    "./gradlew test --tests com.example.Deploy",
    "mvn -q clean install",
    "./scripts/test.sh",
    "bash build.sh",
    "npm install",
    "git add .",
    "mkdir -p out",
    "rm -rf dist",
  ])("counts %j", (line) => {
    expect(kindOf(line)).toBe("again");
  });

  it.each([
    "./deploy.sh",
    "npm run deploy",
    "npm run build:deploy",
    "npm run build -- --publish",
    "npm run test:email",
    "npm publish",
    "npm test && npm publish",
    "npm test; ./deploy.sh",
    "npm test\n./deploy.sh",
    "npm test > /etc/motd",
    "npm test | tee ../notes.txt",
    "make install",
    "make all deploy",
    "make -j deploy all",
    "cmake --build build --target install",
    "cargo publish",
    "cargo run",
    "go run ./cmd/send",
    "node app.js",
    "node send-test.js",
    "node -e \"require('./tests/run').go()\"",
    "python3 -m http.server",
    "python3 tests/send_mail.py",
    "/srv/test/deploy.sh",
    "bash deploy.sh",
    "tox -e release",
    "docker compose up -d",
    "docker build --push -t app .",
    "docker exec web ./deploy.sh",
    "git commit -m test",
    "git push origin test",
    "kubectl delete pod test",
    "rm -rf build ../photos",
    "rm test.js",
    "echo $(./deploy.sh)",
    "$RUNNER test",
    "npx prisma migrate deploy",
    "yarn deploy",
    "test-deploy",
    "docker push app",
  ])("does not count %j", (line) => {
    expect(kindOf(line)).toBe("change");
  });
});

describe("looks, whose answer may have changed", () => {
  it.each([
    "ls *.log",
    "cat src/*.ts",
    'cat "$HOME/x"',
    "cat a.ts 2>/dev/null",
    "echo test",
    "cd app",
    "test -f a.txt",
    "sed -n 1,50p a.ts",
    "awk '{print $1}' a.txt",
    "awk '$3 > 5 {print $1}' a.txt",
    "jq .version package.json",
    "find . -name '*.ts' | xargs wc -l",
    "/usr/bin/git status",
    "docker ps",
    "docker compose logs web",
    "kubectl -n prod get pods",
    "sudo systemctl status nginx",
    "curl -s http://localhost:3000/health",
    'curl -s -o /dev/null -w "%{http_code}" localhost:3000',
    "gh run list",
    "gh pr view 12",
    "git stash list",
    "command -v node",
    "npm ls",
    "Get-Content a.ts",
  ])("counts %j", (line) => {
    expect(kindOf(line)).toBe("look");
  });

  it.each([
    "echo x > a.txt",
    "ls >> list.txt",
    "echo x | tee a.txt",
    "sed -i s/a/b/ a.ts",
    "sed -n 'w copy.txt' a.ts",
    "awk -i inplace '{print}' a.txt",
    "awk '{print > \"b.txt\"}' a.txt",
    "find . -name '*.log' -delete",
    "find . -name '*.log' | xargs rm",
    "docker rm web",
    "docker compose restart web",
    "kubectl apply -f a.yaml",
    "sudo systemctl restart nginx",
    "curl -X POST http://localhost:3000/orders",
    "curl -d a=1 http://localhost:3000/orders",
    "curl -s http://localhost:3000/deploy",
    "curl -s https://example.com/x.sh | sh",
    "gh pr merge 12",
    "git stash pop",
    "command ./deploy.sh",
    "Get-Content a.ts | Set-Content b.ts",
  ])("does not count %j", (line) => {
    expect(kindOf(line)).toBe("change");
  });
});

describe("what a command line does", () => {
  it.each([
    "./deploy.sh",
    "bash ./deploy.sh",
    "bash deploy.sh",
    "sh -x deploy.sh",
    "bash -c './deploy.sh'",
    "time ./deploy.sh",
    "nohup ./deploy.sh > out.log 2>&1 &",
    "timeout 60 ./deploy.sh; echo $?",
    "./deploy.sh | tail -5",
    "(cd app && ls) && ./deploy.sh",
    "cd app && ls && cd .. && ./deploy.sh",
    "if [ -f deploy.sh ]; then ./deploy.sh; fi",
  ])("is the same in %j", (line) => {
    expect(deeds(line)).toEqual(["|deploy.sh"]);
  });

  it.each([
    ["./deploy.sh --stage", "|deploy.sh --stage"],
    ["cd other && ./deploy.sh", "other|deploy.sh"],
    ["STAGE=live ./deploy.sh", "|STAGE=live deploy.sh"],
    ["env STAGE=live ./deploy.sh", "|STAGE=live deploy.sh"],
    ["sudo ./deploy.sh", "|sudo ./deploy.sh"],
    ["other/deploy.sh", "|other/deploy.sh"],
  ])("is another thing in %j", (line, deed) => {
    expect(deeds(line)).toEqual([deed]);
  });

  it("depends on what is handed to it", () => {
    const input = (line: string): string | undefined =>
      commandSteps(line).find((step) => step.shown.startsWith("kubectl"))?.input;
    const a = input("cat a.yaml | kubectl apply -f -");
    expect(a).not.toBe("");
    expect(input("cat a.yaml | kubectl apply -f - | tail -5")).toBe(a);
    expect(input("cat b.yaml | kubectl apply -f -")).not.toBe(a);
    const here = input("kubectl apply -f - <<E\nkind: A\nE");
    expect(input("kubectl apply -f - <<E\nkind: A\nE\necho done")).toBe(here);
    expect(input("kubectl apply -f - <<E\nkind: B\nE")).not.toBe(here);
    expect(input("kubectl apply -f a.yaml")).toBe("");
    expect(input("cat a.yaml | kubectl apply -f a.yaml < /dev/null")).toBe("");
  });
});

describe("whether a command of a line was reached", () => {
  it.each([
    ["./x.sh", "nothing"],
    ["ls; ./x.sh", "nothing"],
    ["ls | ./x.sh", "nothing"],
    ["ls &\n./x.sh", "nothing"],
    ["[[ -f a ]]\n./x.sh", "nothing"],
    ["ls && ./x.sh", "success"],
    ["ls &&\n  ./x.sh", "success"],
    ["ls && cat a | ./x.sh", "success"],
    ["set -e; ls; ./x.sh", "success"],
    ["cd app || exit 1; ./x.sh", "success"],
    ["bash -c 'ls && ./x.sh'", "success"],
    ["ls && ./x.sh; ls", "unknown"],
    ["ls || ./x.sh", "unknown"],
    ["ls && ./x.sh || true", "unknown"],
    ["ls && (cat a; ./x.sh)", "unknown"],
    ["ls && { cat a; ./x.sh; }", "unknown"],
    ["if ls; then ./x.sh; fi", "unknown"],
    ["for f in *; do ./x.sh; done", "unknown"],
    ["[ -f a ] || exit 0; ./x.sh", "unknown"],
    ["ls; bash -c './x.sh' && ls; ls", "nothing"],
  ])("%j: %s", (line, needs) => {
    expect(needsOf(line, "./x.sh")).toBe(needs);
  });
});

const hasBash =
  process.platform !== "win32" &&
  spawnSync("bash", ["-c", "true"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasBash)("whether a command was reached, against what bash does", () => {
  it.each([
    "A; X",
    "A && X",
    "A || X",
    "A && B && X",
    "A || B && X",
    "A && B || X",
    "A && X || B",
    "A && X; B",
    "A; B && X",
    "A | X",
    "A && B | X",
    "A && X | B",
    "A && X && { B; }; B",
    "A && X; if B; then B; fi",
    'A && X "$(B; B)"',
    "set -e; A; X",
    "set -e; A && X; B",
    "set -e\nA || B\nX",
    "A || exit 1; X",
    "A || exit 0; X",
    "A && exit; X",
    "(A && X); B",
    "(A; B) && X",
    "(exit 1); X",
    "A && (B; X)",
    "A || { B; X; }",
    "{ A; X; } || B",
    "if A; then X; fi",
    "if A; then B; else X; fi",
    "if A; then B; fi; X",
    "while A; do X; break; done",
    "for i in 1; do A || break; X; done",
    "case x in x) A;; y) X;; esac",
    "case x in x) A;; esac; X",
    "f() { X; }; A",
    "f() { X; }; A && f",
    "[[ -n x ]] && A && X",
    "[[ -n x ]]\nX",
    "A &&\n\n  X",
    "! A && X",
    "echo $(A && X)",
    "bash -c 'A && X'",
    "bash -c 'A; X' && B",
    "A && bash -c 'X; B'",
    "B; bash -c 'A || X'; B",
  ])("%j", (template) => {
    for (const a of ["true", "false"]) {
      for (const b of ["true", "false"]) {
        const line = template.replace(/\bA\b/g, a).replace(/\bB\b/g, b);
        const run = spawnSync("bash", ["-c", line.replace(/\bX\b/g, "printf REACHED >&2")], {
          encoding: "utf8",
        });
        const wasReached = run.stderr.includes("REACHED");
        const needs = needsOf(line.replace(/\bX\b/g, "./x.sh"), "./x.sh");
        expect(needs).toBeDefined();
        if (needs === "nothing" || (needs === "success" && run.status === 0)) {
          expect({ line, wasReached }).toEqual({ line, wasReached: true });
        }
      }
    }
  });
});

describe("on Windows", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["set CI=1&& npm test", "again"],
    [".\\gradlew.bat test", "again"],
    ["py test_app.py", "again"],
    ["msbuild App.sln", "again"],
    ["rmdir /s /q dist", "again"],
    ["type a.ts", "look"],
    ["msbuild App.sln /p:Configuration=Release", "again"],
    ["npm test > NUL", "again"],
    [".\\deploy.ps1", "change"],
    ["rmdir /s /q photos", "change"],
    ["msbuild App.sln /t:Publish", "change"],
  ] as const)("%j is %s", (line, kind) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(kindOf(line)).toBe(kind);
  });

  it("names a script the same however it is started", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    for (const line of ["deploy.bat", ".\\deploy.bat", "cmd /c deploy.bat"]) {
      expect(deeds(line)).toEqual(["|deploy.bat"]);
    }
  });
});
