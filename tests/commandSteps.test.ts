import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandKind } from "../src/core/commandKinds.ts";
import { commandSteps } from "../src/core/commandSteps.ts";

const KINDS: readonly CommandKind[] = ["change", "unsure", "again", "look"];

/** The weightiest kind in a line: one change makes it a change. */
function kindOf(line: string): CommandKind {
  const kinds = commandSteps(line).map((step) => step.kind);
  return KINDS.find((kind) => kinds.includes(kind)) ?? "look";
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
    // A release build is a build.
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
    // Several tasks at once, each of them a test or a build.
    "turbo run lint test build",
    "npx turbo run test --filter=web",
    "nx run-many -t test lint",
    "nx affected --target=build",
    "make test lint",
    "./gradlew :app:testDebugUnitTest :app:lint",
    "./test-and-build.sh",
    // The part of the project it is run for may be called anything.
    "nx run payments:test",
    "./gradlew :payments:test",
    // Names in everyday use.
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
    // Told how, and not to do more.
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
    // Set for it are a mode and some paths, and nothing more to do.
    "NODE_ENV=production npm run build",
    "PATH=/opt/deploy/bin:$PATH npm test",
    "export PATH=/opt/deploy/bin:$PATH && npm test",
    "npx cross-env NODE_ENV=test npm test",
    "dotnet build /p:Configuration=Release",
  ])("counts %j", (line) => {
    expect(kindOf(line)).toBe("again");
  });

  it.each([
    "./deploy.sh",
    "npm run deploy",
    "npm run build:deploy",
    "npm run dist:release",
    "npx cypress run --record",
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
    // One of the tasks is not a test or a build.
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
    // Nor is one of the two things the name says.
    "./test-and-commit.sh",
    "./build-and-submit.sh",
    "./validate-and-charge.sh",
    "make test-and-merge",
    // The release itself, or a build that is sent somewhere.
    "npm run release",
    "make release",
    "./gradlew publishRelease",
    "dotnet publish /p:PublishProfile=live",
    "dotnet publish -t:PublishContainer",
    "npx electron-builder --publish always",
    "python manage.py migrate",
    // Beside "ci" and "check" a release is the deed, and not a way to build.
    "npm run ci:release",
    "npm run release:ci",
    "./ci-release.sh",
    "make ci-release",
    "npm run check:release",
    "npm run verify:release",
    "npm --workspace app run ci:release",
    "time npm run ci:release",
    // Nor is it one in front of the word for a build or a test.
    "npm run release:test",
    "npm run release:build",
    "./release-build.sh",
    "make release-dist",
    // An option or a setting can send what is built somewhere.
    "docker buildx build --output type=registry .",
    "docker build -o type=image,push=true .",
    "docker compose build --push",
    "dotnet publish -p:DeployOnBuild=true",
    "dotnet publish /p:WebPublishMethod=MSDeploy",
    "dotnet publish /t:PublishContainer",
    "dotnet build /t:Publish",
    // It may be told to upload what it exports.
    "xcodebuild -exportArchive -archivePath a -exportOptionsPlist a.plist",
    "export PUBLISH=1 && npm run build",
    "npx cross-env PUBLISH=1 ./deploy.sh",
    "rm -rf /s build",
  ])("does not count %j", (line) => {
    expect(kindOf(line)).toBe("change");
  });

  it.each([
    "npm run build:ship",
    "npm run build:commit",
    "npm run test:charge",
    "npm run test-部署",
    "./build.sh ship",
    "./ci.sh deploy",
    "./format-disk.sh",
    "python3 tests/pay.py",
    "npm test -- deploy",
    "npm run ci",
    "make ci",
    "npm run clean",
    "npx electron-builder -p always",
    "npx electron-builder -p=always",
    "npm run dist -- -p always",
    "npm test -- --send-report",
    "make build PUBLISH=1",
    "./gradlew build -Ppublish",
    "mvn verify -Pdeploy",
    // Told by what is set for it.
    "PUBLISH=1 npm run build",
    "env DEPLOY=1 make build",
    "SEND_REPORT=1 npm test",
    "npx cross-env PUBLISH=always npm run build",
    // Run against a place others use.
    "npm run e2e:production",
    "npm run test:staging",
    "npm run e2e -- --env=prod",
    "./smoke-test.sh production",
    "STAGE=prod npm run e2e",
    "tox -e prod",
    "pytest --env=prod",
    "pytest --base-url https://shop.example",
    "npx playwright test --base-url=http://10.0.0.8",
  ])("leaves open whether %j is only that", (line) => {
    expect(kindOf(line)).toBe("unsure");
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
    "docker config ls",
    "docker config inspect site",
    "docker compose config",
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
    "docker config rm site",
    "docker config create site a.conf",
    "docker context use prod",
    "xxd -r a.hex a.bin",
    "tree -o out.txt",
    "ss -K dst 1.2.3.4",
    "curl -o a.bin http://localhost:3000/a.bin",
    "./activate",
    "./bin/activate",
    "source ./deployrc",
    "hostname newname",
    "sudo hostname newname",
    "date 122512002026",
    "date -s tomorrow",
    "awk -f deploy.awk",
    "awk 'BEGIN { system(\"./deploy.sh\") }'",
    "awk 'BEGIN { \"./deploy.sh\" | getline }'",
    "awk '{ print | \"./deploy.sh\" }' a.txt",
    "sed 's/x/date/e' a.ts",
    "sed '1e ./deploy.sh' a.ts",
    "sed -f deploy.sed a.ts",
    "sed 's/a/b/;s/c/d/w out.txt' a.ts",
  ])("does not count %j", (line) => {
    expect(kindOf(line)).toBe("change");
  });

  // Opening an address is enough to switch or order something, and its name need not say so.
  it.each([
    'curl -s "http://192.168.1.50/relay/0?turn=toggle"',
    'curl -s "http://192.168.1.50/cm?cmnd=Power%20TOGGLE"',
    'curl "http://localhost:3000/api/order?item=5"',
    "curl 'http://localhost:3000/pay?id=3'",
    "curl http://pi.local/garage/open",
    "curl -I http://pi.local/unlock",
    "curl -fsS http://localhost:3000/api/cron/run",
    'curl "$HOOK"',
    "echo http://pi.local/unlock | xargs curl -s",
  ])("leaves open whether %j is only that", (line) => {
    expect(kindOf(line)).toBe("unsure");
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
    ["sudo ./deploy.sh", "|sudo ./deploy.sh"],
    ["other/deploy.sh", "|other/deploy.sh"],
    ["../deploy.sh", "|../deploy.sh"],
    ["eval 'cd other && ./deploy.sh'", "other|deploy.sh"],
    ["cat a.sh deploy.sh | sh", "|sh"],
    ["ssh web <<E\n./deploy.sh\nE", "|ssh web"],
    ["/usr/bin/git push", "|git push"],
  ])("is another thing in %j", (line, deed) => {
    expect(deeds(line)).toEqual([deed]);
  });

  it("can be told by its file when the folder is written another way", () => {
    const file = (line: string): unknown => commandSteps(line).at(-1)?.file;
    const beside = { does: '["deploy.sh"]', folder: "app" };
    for (const line of ["app/deploy.sh", "cd app && ./deploy.sh", "cd app/src; ../deploy.sh"]) {
      expect(file(line)).toEqual(beside);
    }
    expect(file("/home/me/app/deploy.sh")).toEqual({ ...beside, folder: "/home/me/app" });
    expect(file("other/deploy.sh")).not.toEqual(beside);
    expect(file("app/deploy.sh --stage")).not.toEqual(beside);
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
    const clearing = commandSteps(line).filter((step) => step.clears.length > 0);
    expect(clearing.flatMap((step) => step.clears)).toEqual(folders);
    expect(clearing.every((step) => step.surelyClears)).toBe(clearing.length === 0 || isSure);
  });

  it("is the same step for one folder, however it is told", () => {
    const does = (line: string): unknown[] =>
      commandSteps(line)
        .filter((step) => step.kind !== "look")
        .map((step) => step.file);
    const app = does("rm -rf app/dist");
    for (const line of ["cd app && rm -r ./dist/", "rm -fr app/dist", "rm -rf -- app//dist"]) {
      expect(does(line)).toEqual(app);
    }
    expect(does("rm -rf dist app/dist")).toEqual([...does("rm -rf dist"), ...app]);
    expect(does("rm -rf ./dist/*")).toEqual(does("rm -r dist"));
    expect(does("rm -rf ./photos/")).toEqual(does("rm -r photos"));
    expect(does("rm -rf dist")).not.toEqual(app);
  });

  it("tells what may be cleared again from what may not, folder by folder", () => {
    const [dist, photos] = commandSteps("rm -rf dist photos");
    expect(dist).toMatchObject({ kind: "again", shown: "rm dist" });
    expect(photos).toMatchObject({ kind: "change", shown: "rm photos" });
    // Too many to keep apart: as one, which is known by all of them.
    const many = Array.from({ length: 300 }, (_, at) => `d${at}/dist`);
    const all = commandSteps(`rm -rf ${many.join(" ")}`);
    expect(all).toHaveLength(1);
    expect(all[0]?.clears).toHaveLength(300);
  });

  it.each([
    ["echo x > a.txt", ["a.txt"], true],
    ["cd app && cat a.ts >> ../b.txt", ["b.txt"], true],
    ["ls | tee list.txt", ["list.txt"], true],
    ["./report.sh > out/report.txt", ["out/report.txt"], false],
    ["ls > /dev/null 2>&1", [], false],
    ["./deploy.sh", [], false],
  ] as const)("%j writes %j", (line, files, isAll) => {
    const last = commandSteps(line).at(-1);
    expect(last?.writes).toEqual(files);
    expect(last?.onlyWrites).toBe(isAll);
  });
});

describe("a command line longer than anyone writes", () => {
  const many = (count: number, line: (at: number) => string): string =>
    Array.from({ length: count }, (_, at) => line(at)).join("\n");

  it("counts as one change that may do more than what was read of it", () => {
    const script = many(3_000, (at) => `echo ${at} > f${at} && ./x${at}.sh`);
    const steps = commandSteps(script);
    expect(steps[0]).toMatchObject({ kind: "change", isUnread: true, needs: "nothing" });
    expect(steps[0]?.shown.length).toBeLessThan(1_000);
    expect(steps.length).toBeLessThan(500);
    // What was read of it is known by name, and whether it was reached is not.
    expect(steps.find((step) => step.shown.startsWith("./x3.sh"))?.needs).toBe("unknown");
    expect(commandSteps(script)[0]?.does).toBe(steps[0]?.does);
    expect(commandSteps(`${script}\n./y.sh`)[0]?.does).not.toBe(steps[0]?.does);
    expect(commandSteps(many(20, () => "./x.sh")).some((step) => step.isUnread)).toBe(false);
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
    commandSteps(line);
    const before = process.cpuUsage();
    for (let round = 0; round < 5; round += 1) commandSteps(line);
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
