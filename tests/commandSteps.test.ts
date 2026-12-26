import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandSteps, type CommandStep } from "../src/core/commandSteps.ts";

const KINDS: readonly CommandStep["kind"][] = ["deed", "work", "look"];

/** A line for a POSIX shell, which is read alike on every system. */
const posixSteps = (line: string): CommandStep[] => commandSteps(line, false);
/** A line for cmd.exe, which runs her commands on Windows. */
const cmdSteps = (line: string): CommandStep[] => commandSteps(line, true);

/** The weightiest kind in a line: one deed makes it a deed. */
function kindOf(line: string, stepsOf = posixSteps): CommandStep["kind"] {
  const kinds = stepsOf(line).map((step) => step.kind);
  return KINDS.find((kind) => kinds.includes(kind)) ?? "look";
}

/** What a line does, without what only looks. */
function deeds(line: string, stepsOf = posixSteps): string[] {
  return stepsOf(line)
    .filter((step) => step.kind !== "look")
    .map(({ folder, does }) => `${folder}|${(JSON.parse(does) as string[]).join(" ").trim()}`);
}

function needsOf(line: string, program: string): string | undefined {
  return posixSteps(line).find((step) => step.shown.startsWith(program))?.needs;
}

describe("what making a command again does", () => {
  it.each([
    "./deploy.sh",
    "npm run deploy",
    "npm run build:deploy",
    "npm run dist:release",
    "npm run build -- --publish",
    "npm run test:email",
    "npm publish",
    "npm test && npm publish",
    "npm test; ./deploy.sh",
    "npm test\n./deploy.sh",
    "make all deploy",
    "make -j deploy all",
    "cargo publish",
    "node send-test.js",
    "python3 tests/send_mail.py",
    "/srv/test/deploy.sh",
    "bash deploy.sh",
    "tox -e release",
    "docker build --push -t app .",
    "docker exec web ./deploy.sh",
    "git push origin test",
    "kubectl delete pod test",
    "echo $(./deploy.sh)",
    "npx prisma migrate deploy",
    "yarn deploy",
    "docker push app",
    "turbo run test deploy",
    "turbo test deploy",
    "npx turbo run lint test deploy",
    "nx run-many -t test deploy",
    "nx affected --target=deploy",
    "nx run web:deploy",
    "lerna run test publish",
    "./gradlew test publish",
    "make test deploy",
    "python setup.py sdist upload",
    "./build-and-submit.sh",
    "./validate-and-charge.sh",
    "npm run release",
    "make release",
    "./gradlew publishRelease",
    "dotnet publish /p:PublishProfile=live",
    "dotnet publish -t:PublishContainer",
    "npx electron-builder --publish always",
    "npm run ci:release",
    "npm run release:ci",
    "./ci-release.sh",
    "make ci-release",
    "npm run check:release",
    "npm run verify:release",
    "npm --workspace app run ci:release",
    "time npm run ci:release",
    "npm run release:test",
    "npm run release:build",
    "./release-build.sh",
    "make release-dist",
    "docker buildx build --output type=registry .",
    "docker build -o type=image,push=true .",
    "docker compose build --push",
    "dotnet publish -p:DeployOnBuild=true",
    "dotnet publish /p:WebPublishMethod=MSDeploy",
    "dotnet publish /t:PublishContainer",
    "dotnet build /t:Publish",
    "export PUBLISH=1 && npm run build",
    "npx cross-env PUBLISH=1 ./deploy.sh",
    "npm run build:ship",
    "npm run test:charge",
    "./build.sh ship",
    "./ci.sh deploy",
    "python3 tests/pay.py",
    "npx electron-builder -p always",
    "npx electron-builder -p=always",
    "npm run dist -- -p always",
    "npm test -- --send-report",
    "make build PUBLISH=1",
    "./gradlew build -Ppublish",
    "mvn verify -Pdeploy",
    "PUBLISH=1 npm run build",
    "env DEPLOY=1 make build",
    "SEND_REPORT=1 npm test",
    "npx cross-env PUBLISH=always npm run build",
    "npm run e2e:production",
    "npm run e2e -- --env=prod",
    "./smoke-test.sh production",
    "STAGE=prod npm run e2e",
    "tox -e prod",
    "pytest --env=prod",
    "kubectl apply -f a.yaml",
    "curl -s http://localhost:3000/deploy",
    "gh pr merge 12",
    "command ./deploy.sh",
    "source ./deployrc",
    "awk 'BEGIN { system(\"./deploy.sh\") }'",
    "awk 'BEGIN { \"./deploy.sh\" | getline }'",
    "awk '{ print | \"./deploy.sh\" }' a.txt",
    'curl -s "http://192.168.1.50/relay/0?turn=toggle"',
    'curl -s "http://192.168.1.50/cm?cmnd=Power%20TOGGLE"',
    'curl "http://localhost:3000/api/order?item=5"',
    "curl 'http://localhost:3000/pay?id=3'",
    "curl http://pi.local/garage/open",
    "curl -I http://pi.local/unlock",
    "curl -fsS http://localhost:3000/api/cron/run",
    'curl "$HOOK"',
    "cmake --build . --target deploy",
    "npx turbo run build -- --push",
    "./test.sh --live",
    "./test.sh --prod",
    "make release",
    "npm run deploy:prod",
    "ssh web ./deploy.sh",
    "python3 -c 'import os; os.system(\"./deploy.sh\")'",
    "aws s3 sync dist s3://site",
    "rsync -a dist/ web:/srv",
    "stripe refunds create",
    "kubectl rollout restart deploy/web",
    "git -C app push",
    "mail -s hi anna@example.com < a.txt",
    "curl -X POST https://api.example.com/orders",
  ])("is the same once more, for good, with %j", (line) => {
    expect(kindOf(line)).toBe("deed");
  });

  it.each([
    "npm test",
    "npm t",
    "npm run test:unit -- --watch=false",
    "pytest --base-url http://localhost:8080",
    "npx cypress run --config baseUrl=http://127.0.0.1:3000",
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
    "sh ./gradlew assembleRelease",
    "./gradlew bundleRelease",
    "npm run build:release",
    "npm run test:release",
    "./build.sh release",
    "make dist",
    "dotnet publish -c Release",
    "python setup.py build",
    "python setup.py sdist bdist_wheel",
    "npx electron-builder --linux",
    "turbo run lint test build",
    "npx turbo run test --filter=web",
    "nx run-many -t test lint",
    "nx affected --target=build",
    "make test lint",
    "./gradlew :app:testDebugUnitTest :app:lint",
    "./test-and-build.sh",
    "nx run payments:test",
    "./gradlew :payments:test",
    "npm run test:e2e:ci",
    "npm run lint:fix",
    "npm run format:write",
    "npm run test:node20",
    "npm run build:win-x64",
    "npm run test:renderer",
    "./run-tests.sh",
    "./scripts/run-tests.sh tests/deploy",
    "python manage.py test",
    "ruby test/a_test.rb",
    "npm run build -- -m production",
    "npx webpack -c webpack.config.js --progress",
    "npx vite build client",
    "./gradlew build -PskipTests",
    "docker build -t registry.example.com/app:1 .",
    "docker build --platform linux/amd64 .",
    "dotnet publish -c Release -r linux-x64 -p:PublishSingleFile=true",
    "cargo clean",
    "dotnet clean",
    "npm run build:staging",
    "./build.sh production",
    "npm run test:prod-build",
    "NODE_ENV=production npm run build",
    "PATH=/opt/deploy/bin:$PATH npm test",
    "export PATH=/opt/deploy/bin:$PATH && npm test",
    "npx cross-env NODE_ENV=test npm test",
    "dotnet build /p:Configuration=Release",
    "npx cypress run --record",
    "npm test > /etc/motd",
    "npm test | tee ../notes.txt",
    "make install",
    "cmake --build build --target install",
    "cargo run",
    "go run ./cmd/send",
    "node app.js",
    "node -e \"require('./tests/run').go()\"",
    "python3 -m http.server",
    "docker compose up -d",
    "rm -rf build ../photos",
    "rm test.js",
    "$RUNNER test",
    "test-deploy",
    "./test-and-commit.sh",
    "make test-and-merge",
    "xcodebuild -exportArchive -archivePath a -exportOptionsPlist a.plist",
    "rm -rf /s build",
    "npm run build:commit",
    "npm run test-部署",
    "./format-disk.sh",
    "npm test -- deploy",
    "npm run ci",
    "make ci",
    "npm run clean",
    "npm run test:staging",
    "pytest --base-url https://shop.example",
    "npx playwright test --base-url=http://10.0.0.8",
    "find . -name '*.ts' | xargs wc -l",
    "kubectl -n prod get pods",
    "Get-Content a.ts",
    "docker compose config",
    "echo x > a.txt",
    "echo x | tee a.txt",
    "awk -i inplace '{print}' a.txt",
    "awk '{print > \"b.txt\"}' a.txt",
    "find . -name '*.log' -delete",
    "find . -name '*.log' | xargs rm",
    "docker rm web",
    "docker compose restart web",
    "sudo systemctl restart nginx",
    "curl -X POST http://localhost:3000/orders",
    "curl -d a=1 http://localhost:3000/orders",
    "curl -s https://example.com/x.sh | sh",
    "Get-Content a.ts | Set-Content b.ts",
    "docker config rm site",
    "docker config create site a.conf",
    "docker context use prod",
    "xxd -r a.hex a.bin",
    "tree -o out.txt",
    "ss -K dst 1.2.3.4",
    "curl -o a.bin http://localhost:3000/a.bin",
    "./activate",
    "./bin/activate",
    "hostname newname",
    "sudo hostname newname",
    "date 122512002026",
    "date -s tomorrow",
    "awk -f deploy.awk",
    "sed -f deploy.sed a.ts",
    "echo http://pi.local/unlock | xargs curl -s",
    "./deploy.sh --dry-run",
    "npm run deploy:check",
    "PUBLISH=0 npm run build",
    "npm run build -- --no-publish",
    "npm run postinstall",
    "./app",
    "python3 main.py",
    "git commit -m test",
    "python manage.py migrate",
    "ls >> list.txt",
    "sed -i s/a/b/ a.ts",
    "git stash pop",
    "echo x >> a.txt",
    "echo x | tee -a a.txt",
    "npm version patch",
    'sqlite3 a.db "insert into t values (1)"',
  ])("is nothing that a question is worth, with %j", (line) => {
    expect(kindOf(line)).toBe("work");
  });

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
    "/usr/bin/git status",
    "docker ps",
    "docker compose logs web",
    "sudo systemctl status nginx",
    "curl -s http://localhost:3000/health",
    'curl -s -o /dev/null -w "%{http_code}" localhost:3000',
    "gh run list",
    "gh pr view 12",
    "git stash list",
    "command -v node",
    "npm ls",
    "docker config ls",
    "docker config inspect site",
    "tree -L 2",
    "xxd a.bin",
    "source .venv/bin/activate",
    "curl -sI https://example.com",
    "curl https://example.com/",
    "curl -s localhost:8080/api/health",
    "curl http://localhost:9090/metrics",
    "curl -s https://example.com/docs/index.html",
    "curl -s https://example.com/data/users.json | jq .",
    ". ./.venv/bin/activate",
    "source ~/.bashrc",
    ". .env",
    "hostname",
    "hostname -I",
    "date +%s",
    "awk -F: '{print $1}' /etc/passwd",
    "awk '{ if ($3 > 5) print $1 }' a.txt",
    "sed -n '/start/,/end/p' a.ts",
    "sed -e 's/a/b/g' -e 's|x|y|' a.ts",
    "sed '$d' a.ts",
    "sed -n 'w copy.txt' a.ts",
    "sed 's/x/date/e' a.ts",
    "sed '1e ./deploy.sh' a.ts",
    "sed 's/a/b/;s/c/d/w out.txt' a.ts",
    "kubectl diff -f a.yaml",
  ])("is nothing, with %j", (line) => {
    expect(kindOf(line)).toBe("look");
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
    "$PWD/deploy.sh",
    '"$(pwd)/deploy.sh"',
    "app/../deploy.sh",
    "eval ./deploy.sh",
    "source deploy.sh",
    ". ./deploy.sh",
    "bash < deploy.sh",
    "cat deploy.sh | sh",
    "bash <<E\n./deploy.sh\nE",
    "bash <<< './deploy.sh'",
  ])("is the same in %j", (line) => {
    expect(deeds(line)).toEqual(["|deploy.sh"]);
  });

  it.each([
    ["./deploy.sh --stage", "|deploy.sh --stage"],
    ["cd other && ./deploy.sh", "other|deploy.sh"],
    ["STAGE=live ./deploy.sh", "|STAGE=live deploy.sh"],
    ["env STAGE=live ./deploy.sh", "|STAGE=live deploy.sh"],
    ["sudo ./deploy.sh", "|sudo= deploy.sh"],
    ["other/deploy.sh", "other|other/deploy.sh"],
    ["../deploy.sh", "..|../deploy.sh"],
    ["eval 'cd other && ./deploy.sh'", "other|deploy.sh"],
    ["/usr/bin/git push", "|/usr/bin/git push"],
  ])("is another thing in %j", (line, deed) => {
    expect(deeds(line)).toEqual([deed]);
  });

  it("is told by the script when the folder is written another way", () => {
    const told = (line: string): unknown[] =>
      posixSteps(line)
        .filter(({ kind }) => kind !== "look")
        .map(({ folder, deed }) => [folder, deed?.name, [...(deed?.plain ?? [])]]);
    for (const line of ["app/deploy.sh", "cd app && ./deploy.sh", "cd app/src; ../deploy.sh"]) {
      expect(told(line)).toEqual([["app", "deploy", []]]);
    }
    expect(told("/home/me/app/deploy.sh")).toEqual([["/home/me/app", "deploy", []]]);
    expect(told("other/deploy.sh")).toEqual([["other", "deploy", []]]);
    expect(told("/usr/bin/git push")).toEqual(told("git push"));
  });

  it("depends on what is handed to it", () => {
    const input = (line: string): string | undefined =>
      (
        JSON.parse(
          posixSteps(line).find((step) => step.shown.startsWith("kubectl"))?.does ?? "[]",
        ) as string[]
      ).at(-1);
    const a = input("cat a.yaml | kubectl apply -f -");
    expect(a).not.toBe("");
    expect(input("cat a.yaml | kubectl apply -f - | tail -5")).toBe(a);
    expect(input("cat b.yaml | kubectl apply -f -")).not.toBe(a);
    expect(deeds("cat a.sh | tac | sh")).not.toEqual(deeds("cat b.sh | tac | sh"));
    const here = input("kubectl apply -f - <<E\nkind: A\nE");
    expect(input("kubectl apply -f - <<E\nkind: A\nE\necho done")).toBe(here);
    expect(input("kubectl apply -f - <<E\nkind: B\nE")).not.toBe(here);
    expect(input("kubectl apply -f a.yaml")).toBe("");
    expect(input("cat a.yaml | kubectl apply -f a.yaml < /dev/null")).toBe("");
  });
});

describe("what a command line clears away and writes", () => {
  it.each([
    ["rm -rf dist", ["dist"], true],
    ["rm -rf ./dist/", ["dist"], true],
    ["rm -rf dist/*", ["dist"], true],
    ["rm -rf *", ["."], true],
    ["cd app && rm -rf dist ../out", ["app/dist", "out"], true],
    ["bash -c 'cd app && rm -rf dist'", ["app/dist"], true],
    ["rmdir /s /q dist", ["dist"], true],
    ["Remove-Item -Recurse dist", ["dist"], true],
    ["rm -f a.txt b.txt", ["a.txt", "b.txt"], true],
    ["make clean", ["*"], true],
    ["cd app && ./gradlew clean build", ["app/*"], true],
    ["make -C app clean", ["app/*"], true],
    ["rm -rf dist photos", ["dist", "photos"], true],
    ["rm -rf -- -old dist", ["-old", "dist"], true],
    // A build may make way for what it makes.
    ["make", ["*"], false],
    ["npm run build", ["*"], false],
    ["cd app && ./build.sh", ["app/*"], false],
    ["npx vite build", ["*"], false],
    ["npm --prefix=app/web run build", ["app/web/*"], false],
    ["cd app && npm --prefix web run build", ["app/web/*"], false],
    // It is the script that does it, whatever starts it.
    ["bash build.sh", ["*"], false],
    ["cd app && node scripts/build.js --fast", ["app/*"], false],
    ["npx cross-env CI=1 npm run build", ["*"], false],
    ["python -m build", ["*"], false],
    ["npx eslint clean dist", [], false],
    ["mkdir dist", [], false],
    ["git add dist", [], false],
    ["eslint dist", [], false],
    ["npm test", [], false],
    ["./deploy.sh", [], false],
  ] as const)("%j clears %j", (line, folders, isSure) => {
    const clearing = posixSteps(line).filter((step) => step.clears.paths.length > 0);
    expect(clearing.flatMap((step) => step.clears.paths)).toEqual(folders);
    expect(clearing.every((step) => step.clears.isCertain)).toBe(clearing.length === 0 || isSure);
  });

  it("is the same step for one folder, however it is told", () => {
    const does = (line: string): unknown[] =>
      posixSteps(line)
        .filter((step) => step.kind !== "look")
        .map(({ folder, does }) => ({ folder, does }));
    const app = does("rm -rf app/dist");
    for (const line of ["cd app && rm -r ./dist/", "rm -fr app/dist", "rm -rf -- app//dist"]) {
      expect(does(line)).toEqual(app);
    }
    expect(does("rm -rf dist app/dist")).toEqual([...does("rm -rf dist"), ...app]);
    expect(does("rm -rf ./dist/*")).toEqual(does("rm -r dist"));
    expect(does("rm -rf ./photos/")).toEqual(does("rm -r photos"));
    expect(does("rm -rf dist")).not.toEqual(app);
  });

  it("tells what is cleared away folder by folder", () => {
    const [dist, photos] = posixSteps("rm -rf dist photos");
    expect(dist).toMatchObject({ kind: "work", shown: "rm dist" });
    expect(photos).toMatchObject({ kind: "work", shown: "rm photos" });
    // Too many to keep apart: as one, which is known by all of them.
    const many = Array.from({ length: 300 }, (_, at) => `d${at}/dist`);
    const all = posixSteps(`rm -rf ${many.join(" ")}`);
    expect(all).toHaveLength(1);
    expect(all[0]?.clears.paths).toHaveLength(300);
  });

  it.each([
    ["echo x > a.txt", ["a.txt"], true],
    ["cd app && cat a.ts >> ../b.txt", ["b.txt"], false],
    ["ls | tee list.txt", ["list.txt"], true],
    ["./report.sh > out/report.txt", ["out/report.txt"], true],
    ["pandoc a.md -o a.html", ["a.html"], true],
    ["ssh -o Port=22 host uptime", [], false],
    ["ls > /dev/null 2>&1", [], false],
    ["./deploy.sh", [], false],
  ] as const)("%j writes %j", (line, files, isAnew) => {
    const last = posixSteps(line).at(-1);
    expect(last?.writes).toEqual(files);
    expect(last?.writesAnew).toBe(isAnew);
  });
});

describe("a command line longer than anyone writes", () => {
  const many = (count: number, line: (at: number) => string): string =>
    Array.from({ length: count }, (_, at) => line(at)).join("\n");

  it("is read up to a limit, and beyond it for what is a deed by its words", () => {
    const script = many(3_000, (at) => `echo ${at} > f${at} && ./x${at}.sh`);
    const steps = posixSteps(`${script}\n./deploy.sh`);
    expect(steps.length).toBeLessThan(500);
    expect(steps.some(({ shown }) => shown.startsWith("./x3.sh"))).toBe(true);
    // Whether that was reached is not known.
    expect(steps.at(-1)).toMatchObject({ kind: "deed", needs: "unknown", shown: "./deploy.sh" });
  });

  it.each([
    ["3,000 lines", many(3_000, (at) => `echo ${at} > f${at} && ./x${at}.sh || true`)],
    ["a path of 100,000 characters", `./${"../".repeat(33_333)}x.sh`],
    ["5,000 changes of folder", `${"cd a/b && ".repeat(5_000)}./x.sh`],
    ["5,000 pipes", Array<string>(5_000).fill("cat a").join(" | ")],
    ["5,000 shells in a shell", `bash -c '${"bash -c x; ".repeat(5_000)}'`],
    ["one program behind 20,000 others", `${"sudo ".repeat(20_000)}./x.sh`],
    ["a word of 500,000 characters", `npm run ${"test-".repeat(100_000)}`],
    ["20,000 folders", `rm -rf ${many(20_000, (at) => `d${at}/dist`).replace(/\n/g, " ")}`],
    ["a long program for awk", `awk '${"print".repeat(20_000)}' a`],
    ["a long program for sed", `sed 's/${"a\\/".repeat(33_000)}/x/;${"p;".repeat(10_000)}e' a`],
  ])("is read in no time: %s", (_what, line) => {
    posixSteps(line);
    const before = process.cpuUsage();
    for (let round = 0; round < 5; round += 1) posixSteps(line);
    const { user, system } = process.cpuUsage(before);
    // About 10 ms each on an idle computer, so this leaves room for a busy one.
    expect((user + system) / 5_000).toBeLessThan(150);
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
    ["(cd app || exit 1); ./x.sh", "unknown"],
    ["(set -e; ls); ./x.sh", "unknown"],
    ["ls && exec ./x.sh", "success"],
    ["exec ls; ./x.sh", "unknown"],
    ["exec 2>&1; ./x.sh", "nothing"],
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
    "(A || exit 1); X",
    "(A || exit 1; X); B",
    "(set -e; A; X); B",
    "(set -e; A); X",
    "exec A; X",
    "A && exec B; X",
    "A && bash <<E\nB && X\nE",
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

describe("a line for cmd.exe", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["set CI=1&& npm test", "work"],
    [".\\gradlew.bat test", "work"],
    ["py test_app.py", "work"],
    ["msbuild App.sln", "work"],
    ["rmdir /s /q dist", "work"],
    ["type a.ts", "look"],
    ["echo a ^& deploy.bat", "look"],
    ["msbuild App.sln /p:Configuration=Release", "work"],
    ["npm test > NUL", "work"],
    ["rmdir /s /q photos", "work"],
    ["msbuild App.sln /t:Publish", "deed"],
    ["npm.cmd run deploy", "deed"],
    ["py -3 pay.py --to 'Ann'", "deed"],
    ["set STAGE=prod&& npm run e2e", "deed"],
    ["if exist dist deploy.bat", "deed"],
    ['git commit -m "it\'s done" && git push', "deed"],
  ] as const)("%j is %s", (line, kind) => {
    expect(kindOf(line, cmdSteps)).toBe(kind);
  });

  it.each([
    "deploy.bat",
    ".\\deploy.bat",
    "cmd /c deploy.bat",
    "call deploy.bat",
    'start "" /wait deploy.bat',
  ])("%j starts the same script", (line) => {
    expect(deeds(line, cmdSteps)).toEqual(["|deploy.bat"]);
  });

  it.each([
    [".\\deploy.ps1", "deploy.ps1"],
    ["powershell -ExecutionPolicy Bypass -File .\\deploy.ps1", "deploy.ps1"],
    ['powershell -Command ".\\deploy.ps1"', "deploy.ps1"],
    // What another shell is given is read as that one does.
    ["bash -c \"STAGE='live' ./deploy.sh\"", "STAGE=live deploy.sh"],
    ["ssh host \"bash -c './deploy.sh'\"", "deploy.sh"],
  ])("%j runs %j", (line, does) => {
    const [step] = cmdSteps(line);
    expect(step?.kind).toBe("deed");
    expect((JSON.parse(step?.does ?? "[]") as string[]).join(" ").trim()).toBe(does);
  });

  it("takes a setting for what follows it, as a POSIX shell does with an export", () => {
    const [, live] = cmdSteps('set "STAGE=live" && deploy.bat');
    expect(live?.shown).toBe("STAGE=live deploy.bat");
    expect(posixSteps("export STAGE=live && ./deploy.sh")[1]?.shown).toBe("STAGE=live ./deploy.sh");
  });

  it("clears away and writes what it is told to", () => {
    expect(cmdSteps("cd app && rmdir /s /q dist").at(-1)?.clears.paths).toEqual(["app/dist"]);
    const [asked] = cmdSteps("if exist dist rmdir /s /q dist");
    expect(asked).toMatchObject({ needs: "unknown", clears: { paths: ["dist"] } });
    expect(cmdSteps("copy /Y a.csv b.csv")[0]).toMatchObject({ writesAnew: true });
    expect(cmdSteps("copy /Y a.csv b.csv")[0]?.writes).toContain("b.csv");
  });

  it("is what a line is on Windows, and one for a POSIX shell elsewhere", () => {
    const quoted = "bash -c 'cd app && npm test'";
    const platform = vi.spyOn(process, "platform", "get");
    platform.mockReturnValue("win32");
    expect(commandSteps(quoted)).toEqual(cmdSteps(quoted));
    platform.mockReturnValue("linux");
    expect(commandSteps(quoted)).toEqual(posixSteps(quoted));
    expect(posixSteps(quoted)).not.toEqual(cmdSteps(quoted));
  });
});
