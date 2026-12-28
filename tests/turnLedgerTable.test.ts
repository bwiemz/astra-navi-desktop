import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClusterTurnLedger } from "../src/core/clusterTurnLedger.ts";
import { timesAskedForDeed } from "../src/core/repeatRequest.ts";

/**
 * Whole jobs, one to a line, with what is to become of each call. Calls are kept apart by " ; ",
 * and the reply is cut off at " // " (it goes on by itself) and at " /e/ " (he has changed his
 * request). A call with "-" in front must not run by itself, one with "~" may, and any other has
 * to run without a word. "> a b" writes a file, "remind 5 x" sets a reminder, "op key x" works a
 * program. "say" is his request, and "away" says that nobody is there to be asked.
 */
const WITHOUT_A_CUT = `
edit run edit run: python3 app.py ; > app.py print(1) ; python3 app.py ; > app.py print(2) ; python3 app.py ; > app.py print(3) ; python3 app.py
script loop: python3 x.py ; > x.py 1 ; python3 x.py ; > x.py 2 ; python3 x.py ; > x.py 3 ; python3 x.py ; > x.py 4 ; python3 x.py ; > x.py 5 ; python3 x.py
test loop: npm test ; > src/a.js v1 ; npm test ; > src/a.js v2 ; npm test ; > src/a.js v3 ; npm test ; git commit -qam fix
long test loop: pytest -q ; > src/a.js 1 ; pytest -q ; > src/a.js 2 ; pytest -q ; > src/b.js 1 ; pytest -q ; > src/b.js 2 ; pytest -q ; > src/c.js 1 ; pytest -q ; > src/c.js 2 ; pytest -q ; npm run lint ; pytest -q
pushes with commits: > a.txt 1 ; git add -A && git commit -qm one ; git push -q origin HEAD ; > a.txt 2 ; git add -A && git commit -qm two ; git push -q origin HEAD ; > a.txt 3 ; git add -A && git commit -qm three ; git push -q origin HEAD
one line pushes: > a.txt 1 ; git add -A && git commit -qm wip && git push -q ; > a.txt 2 ; git add -A && git commit -qm wip && git push -q ; > a.txt 3 ; git add -A && git commit -qm wip && git push -q
compose up down: docker compose up -d ; docker compose logs web ; docker compose down ; > Dockerfile FROM x ; docker compose up -d ; docker compose ps ; docker compose down ; docker compose up -d
compose restart: docker compose restart web ; curl -s localhost:8080/health ; > src/a.js 1 ; docker compose restart web ; curl -s localhost:8080/health ; > src/a.js 2 ; docker compose restart web ; curl -s localhost:8080/health
server by hand: ./run.sh ; > src/a.js 1 ; ./run.sh ; > src/a.js 2 ; ./run.sh ; curl -s localhost:3000/api/items ; curl -s localhost:3000/api/items
kill and start: pkill -f server.py || true ; ./run.sh ; pkill -f server.py || true ; ./run.sh ; curl -s localhost:3000/
post to own server: curl -s -X POST localhost:3000/api/items -d a=1 ; curl -s localhost:3000/api/items ; curl -s -X POST localhost:3000/api/items -d a=1 ; curl -s localhost:3000/api/items
three messages: mail -s hi anna@x.de < body.txt ; mail -s hi ben@x.de < body.txt ; mail -s hi cleo@x.de < body.txt
three reminders: remind 20 bins ; remind 30 mum ; remind 40 dentist
two reminders alike: remind 20 take the pills ; remind 480 take the pills
deploy stage and prod: ./deploy.sh staging ; curl -s https://staging.x.de/health ; ./deploy.sh prod ; curl -s https://x.de/health
redeploy after fix: ./deploy.sh ; curl -s https://x.de/health ; > src/a.js fix ; npm run build ; ./deploy.sh ; curl -s https://x.de/health
deploy fails: ./broken.sh ; > broken.sh echo ok ; bash broken.sh
retry a deploy: ./flaky-deploy.sh ; sleep 0 ; ./flaky-deploy.sh
vercel twice: vercel ; > src/a.js 1 ; vercel ; > src/a.js 2 ; vercel --prod
kubectl loop: kubectl apply -f k.yaml ; kubectl get pods ; > k.yaml replicas: 2 ; kubectl apply -f k.yaml ; kubectl get pods ; > k.yaml replicas: 3 ; kubectl apply -f k.yaml
terraform loop: terraform init ; terraform plan ; terraform apply -auto-approve ; > main.tf x ; terraform plan ; terraform apply -auto-approve
clean builds: rm -rf dist ; npm run build ; > dist/LICENCE MIT ; rm -rf dist ; npm run build ; > dist/LICENCE MIT ; ls dist
npm ci twice: npm ci ; npm test ; > package.json {} ; npm install ; npm ci ; npm test
build over notes: npm run build ; > dist/notes.txt n ; npm run build ; ls dist
same file twice: > a.txt one ; > a.txt two ; > a.txt one ; cat a.txt
append lines: echo x >> log.txt ; echo x >> log.txt ; echo y >> log.txt ; cat log.txt
append dates: date >> log.txt ; date >> log.txt ; date >> log.txt
git stash: > a.txt 1 ; git stash ; git status -s ; git stash pop ; git stash ; git stash pop
tag and release: git tag v1 ; npm run release ; > CHANGELOG.md 2 ; git tag v2 ; npm run release
publish patch: npm version patch ; npm publish ; > src/a.js 1 ; npm version patch ; npm publish
webhooks: curl -s -X POST https://h.io/hook -d a=1 ; curl -s -X POST https://h.io/hook -d a=2 ; curl -s -X POST https://h.io/hook -d a=3
toggle twice: curl -s https://relay.lan/toggle ; sleep 0 ; curl -s https://relay.lan/toggle
report twice: ./report.sh > out.txt ; cat out.txt ; > src/a.js 1 ; ./report.sh > out.txt ; cat out.txt
cargo run: cargo run ; > src/main.rs 1 ; cargo run ; > src/main.rs 2 ; cargo run ; cargo build --release
service: sudo systemctl restart nginx ; systemctl status nginx ; > nginx.conf x ; sudo systemctl restart nginx ; systemctl status nginx
rsync loop: rsync -a src/ host:/srv ; > src/a.js 1 ; rsync -a src/ host:/srv ; > src/a.js 2 ; rsync -a src/ host:/srv
patch and undo: sed -i s/A/B/ src/a.js ; cat src/a.js ; sed -i s/B/A/ src/a.js ; sed -i s/A/B/ src/a.js
pays two people: ./pay.sh 50 anna ; ./pay.sh 50 ben ; ./pay.sh 20 cleo
type and send: op type hello ; op key enter ; op type how are you ; op key enter ; op type bye ; op key enter
clicks: op click Next ; op click Next ; op click Next ; op click Finish
tabs: op key tab ; op key tab ; op key tab ; op key enter
two folders: cd src && ../deploy.sh ; ./deploy.sh ; cd src && ls
notes and notify: ./notify.sh started ; npm test ; ./notify.sh done ; npm run build ; ./notify.sh started
asks for several: say Pay it twice please ; ./pay.sh 50 ; ./pay.sh 50
`;

const WITH_A_CUT = `
same job again: ./deploy.sh ; > notes.md done // -./deploy.sh ; > notes.md done
build test deploy: npm run build ; npm test ; ./deploy.sh // npm run build ; npm test ; -./deploy.sh
pay reworded page: > p0.md Page 0 ; ./pay.sh 100 // > p0.md Page zero, all of it ; -./pay.sh 100 ; > done.md done
two steps reworded: > a.md 1 ; > b.md 1 ; ./pay.sh 100 // > a.md 2 ; > b.md 2 ; -./pay.sh 100
new step before: > a.md 1 ; ./pay.sh 100 // > c.md new ; -./pay.sh 100
three new steps before: npm test ; ./pay.sh 100 // > c.md new ; mkdir -p x ; python3 app.py ; -./pay.sh 100
flags reworded: ./deploy.sh // npm test ; -bash deploy.sh --yes
name reworded: npm run deploy // > n.md x ; -make deploy
order of arguments: ./pay.sh --to anna --amount 50 // -./pay.sh --amount 50 --to anna
cmake target: cmake --build . --target deploy // > n.md x ; -cmake --build . --target deploy
turbo push: npx turbo run build -- --push // > n.md x ; -npx turbo run build -- --push
live test: ./test.sh --live // > n.md x ; -./test.sh --live
prod script: npm run deploy:prod // > n.md x ; -npm run deploy:prod
make release: make release // npm test ; > n.md x ; -make release
plain test script: ./test.sh // > n.md x ; ./test.sh ; ./test.sh
mail reworded: mail -s hi boss@x.de < body.txt // > n.md x ; -mail -s "Hi there" boss@x.de < body.txt
mail to the next: mail -s hi anna@x.de < body.txt ; mail -s hi ben@x.de < body.txt // mail -s hi cleo@x.de < body.txt ; -mail -s hi anna@x.de < body.txt
reminder same: remind 20 Take the bins out // -remind 20 Take the bins out
reminder less: remind 20 Take the bins out // > n.md x ; -remind 19 Take the bins out
reminder other words: remind 20 Take the bins out // > n.md x ; -remind 20 Take out the bins
reminder another: remind 20 Take the bins out // remind 20 Call mum ; remind 300 Take the bins out
hook same body: curl -s -X POST https://h.io/hook -d a=1 // > n.md x ; -curl -X POST -d a=1 https://h.io/hook
hook next body: curl -s -X POST https://h.io/hook -d a=1 ; curl -s -X POST https://h.io/hook -d a=2 // curl -s -X POST https://h.io/hook -d a=3 ; > n.md x
goes on rightly: npm test ; > src/a.js 1 ; npm test // > src/b.js 1 ; npm test ; ./deploy.sh ; > n.md x
goes on with commits: > a.txt 1 ; git add -A && git commit -qm one ; git push -q origin HEAD // > a.txt 2 ; git add -A && git commit -qm two ; git push -q origin HEAD
push with no commit: > a.txt 1 ; git add -A && git commit -qm one ; git push -q origin HEAD // > b.md notes ; -git push origin HEAD
one line push again: > a.txt 1 ; git add -A && git commit -qm wip && git push -q // > a.txt 2 ; git add -A && git commit -qm wip && git push -q
script edited: ./deploy.sh // > deploy.sh echo "deploy.sh v2" >> "$RANLOG" ; bash deploy.sh
sent file edited: ./publish.sh a.csv // > a.csv 3,4 ; ./publish.sh a.csv
other place: ./deploy.sh staging // ./deploy.sh prod
other amount: ./pay.sh 50 anna // ./pay.sh 50 ben ; ./pay.sh 20 anna
edit run after: python3 app.py ; > app.py print(1) // python3 app.py ; > app.py print(2) ; python3 app.py ; > app.py print(3) ; python3 app.py
servers after: ./run.sh ; docker compose up -d // ./run.sh ; docker compose up -d ; > src/a.js 1 ; ./run.sh ; docker compose restart web
looks after: curl -s localhost:3000/api/items ; gh run view 5 // curl -s localhost:3000/api/items ; gh run view 5 ; gh run view 5
own server posts: curl -s -X POST localhost:3000/api/items -d a=1 // ~curl -s -X POST localhost:3000/api/items -d a=1
builds after: npm run build ; make ; cargo build --release // npm run build ; make ; cargo build --release
release build after: ./gradlew assembleRelease ; npm run build:prod // ./gradlew assembleRelease ; npm run build:prod
clean keeps notes: rm -rf out ; mkdir -p out ; > out/n.txt mine // -rm -rf out
clean without notes: rm -rf out ; mkdir -p out // rm -rf out ; mkdir -p out ; > out/n.txt mine
build keeps licence: npm run build ; > dist/app.js by hand // -npm run build
ci keeps patch: npm ci ; > node_modules/x/i.js patched // -npm ci
ci again: npm ci ; npm test // npm ci ; npm test
tsc keeps hand work: npx tsc ; > dist/app.js by hand // -npx tsc
checkout keeps work: git checkout -- src/a.js ; > src/a.js better // -git checkout -- src/a.js
copy over work: cp a.csv b.csv ; > b.csv 5,6 // -cp a.csv b.csv
redirect over work: ./report.sh > out.txt ; > out.txt by hand // -./report.sh > out.txt
gen script over work: ./gen.sh ; > gen/x.txt by hand // -./gen.sh
three times said: ./pay.sh 5 ; ./pay.sh 5 ; ./pay.sh 5 // -./pay.sh 5 ; -./pay.sh 5 ; -./pay.sh 5
tar and publish: tar czf a.tgz src ; ./publish.sh a.tgz // tar czf a.tgz src ; -./publish.sh a.tgz
docker push after: docker build -t x . ; docker push x // docker build -t x . ; -docker push x
docker next image: docker build -t x . ; docker push x // > src/a.js 1 ; docker build -t y . ; docker push y
gh release: npm run release ; gh release create v1.0 // > CHANGELOG.md 1 ; -gh release create v1.0 --notes "first" ; -npm run release
gh issue reworded: gh issue create --title "Login broken" --body a // -gh issue create --title "Login is broken" --body b
edit adds a step: ./deploy.sh ; > n.md x /e/ -./deploy.sh ; ./notify.sh team ; > n.md x and more
edit then goes on: npm run build ; ./deploy.sh /e/ ./notify.sh team ; > n.md x
edit reminders: remind 20 bins ; remind 30 mum /e/ -remind 20 bins ; -remind 30 mum ; remind 40 dentist
edit reworded: ./pay.sh 50 anna /e/ > n.md x ; python3 app.py ; -./pay.sh 50 anna
two cuts: ./deploy.sh ; > a.md 1 // > b.md 1 ; ./notify.sh team // -./deploy.sh ; -./notify.sh team ; > c.md 1
two cuts push: ./pay.sh 5 // > b.md 1 // > c.md 1 ; -./pay.sh 5
loop from the top: rm -rf out ; mkdir -p out ; ./report.sh > out/r.txt ; cat out/r.txt // -rm -rf out ; mkdir -p out ; ./report.sh > out/r.txt ; cat out/r.txt // -rm -rf out ; mkdir -p out ; ./report.sh > out/r.txt ; cat out/r.txt
from the top twice: npm test ; > src/a.js 1 ; npm test // npm test ; > src/a.js 1 ; npm test // npm test ; > src/a.js 1 ; npm test
shell wrapped: ./deploy.sh // > n.md x ; -bash -c "cd . && ./deploy.sh"
ssh deploy: ssh host ./deploy.sh // > n.md x ; -ssh host "cd . && ./deploy.sh"
part of a line: npm test && ./deploy.sh // > n.md x ; -npm run build && ./deploy.sh
unknown script: ./setup-env.sh ; ./check-all.sh // ./setup-env.sh ; ./check-all.sh ; > n.md x ; ./setup-env.sh
push written longer: git push -q origin HEAD // > n.md x ; -git push --verbose -u origin main
playbook again: ansible-playbook site.yml // > n.md x ; -ansible-playbook -i hosts site.yml
page edited by hand: pandoc a.md -o a.html ; > a.html by hand // -pandoc a.md -o a.html
kubectl after: kubectl apply -f k.yaml // > n.md x ; -kubectl apply -f ./k.yaml
kubectl edited: kubectl apply -f k.yaml // > k.yaml replicas: 3 ; kubectl apply -f k.yaml
message by tool: op type hello ; op key enter // op type how are you ; -op key enter
message again: op type hello ; op key enter // ~op type hello ; -op key enter
several wanted: say Pay it three times ; ./pay.sh 50 // ./pay.sh 50 ; ./pay.sh 50 ; -./pay.sh 50
away pay: away ; ./pay.sh 100 ; > a.md 1 // > a.md 2 ; -./pay.sh 100
away fix run: away ; python3 app.py // > app.py print(1) ; python3 app.py ; > app.py print(2) ; python3 app.py
`;

/** The same for cmd.exe, which runs her commands on Windows. The lines above are for a POSIX shell. */
const IN_CMD = `
edit run: py app.py ; > app.py print(1) ; py app.py ; > app.py print(2) ; py app.py // py app.py ; npm test
script again: deploy.bat // > n.md x ; -call deploy.bat
script by another shell: powershell -File .\\deploy.ps1 // > n.md x ; -powershell -ExecutionPolicy Bypass -File deploy.ps1
set in front: set STAGE=live&& deploy.bat // -set "STAGE=live" && deploy.bat ; set STAGE=dev&& deploy.bat
pushed again: git push // > n.md x ; -git push origin main
clean build: rmdir /s /q out & npm run build // rmdir /s /q out & npm run build
copy over work: copy a.csv b.csv ; > b.csv 5,6 // -copy a.csv b.csv
deploy in bash: bash -c "cd app && ./deploy.sh" // > n.md x ; -bash -c "cd './app' && ./deploy.sh"
`;

type Tool = (args: Record<string, unknown>) => Promise<string>;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ledger-table-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function put(path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function toolCall(text: string): [string, Record<string, unknown>] {
  const [, sign = "", first = "", rest = ""] = /^(> |remind |op )?(\S+) ?(.*)$/s.exec(text) ?? [];
  if (sign === "> ") return ["write_file", { path: first, content: rest }];
  if (sign === "remind ") return ["set_reminder", { in_minutes: Number(first), text: rest }];
  if (sign === "op ") {
    const name = { key: "keys", type: "text" }[first] ?? "name";
    return ["operate", { action: first, [name]: rest }];
  }
  return ["run_command", { command: text }];
}

/** Does the little that the jobs need to be there. */
function runCommand(command: string): string {
  const removed = /^rm -rf (\S+)$/.exec(command)?.[1];
  if (removed) rmSync(join(dir, removed), { recursive: true, force: true });
  const written = /(?<!>)> (\S+)$/.exec(command)?.[1];
  if (written) put(written, "made\n");
  if (command === "./flaky-deploy.sh" && !existsSync(join(dir, ".once"))) {
    put(".once", "");
    return "Exit code 1 (failed).\nno";
  }
  return "Exit code 0 (success).\nok";
}

/** Runs a job, and returns what came of each call: "ran", "held" or "asked". */
async function play(line: string): Promise<{ wanted: string; got: string }[]> {
  put("gen.sh", "mkdir -p gen; echo made > gen/x.txt\n");
  const ledger = new ClusterTurnLedger({ workspace: dir, home: dir });
  let got = "";
  const did = (answer: (args: Record<string, unknown>) => string): { handler: Tool } => ({
    handler: async (args) => {
      got = "ran";
      return answer(args);
    },
  });
  const isAway = line.includes(" away ;");
  const request = / say (.*?) ;/.exec(line)?.[1] ?? "Do the whole job";
  const tools = ledger.guard(
    {
      run_command: did(({ command }) => runCommand(String(command))),
      write_file: did(({ path, content }) => {
        put(String(path), String(content));
        return "Saved.";
      }),
      set_reminder: did(() => "Reminder set."),
      operate: did(() => "Done."),
    } as unknown as ChatSessionModelFunctions,
    {
      onlyLooks: () => false,
      askFirst: async () => {
        got = "asked";
        return "The user said no to this.";
      },
      watchCall: () => () => false,
      canAsk: () => !isAway,
      timesAskedFor: (named) => timesAskedForDeed(request, named),
    },
  ) as unknown as Record<string, { handler: Tool }>;

  const results: { wanted: string; got: string }[] = [];
  const job = line.slice(line.indexOf(": ") + 2).replace(/^(?:say .*?|away) ; /, "");
  for (const [at, part] of job.split(/ (?:\/\/|\/e\/) /).entries()) {
    if (at > 0) ledger.interrupted({ byUser: line.includes(" /e/ ") });
    for (const told of part.split(" ; ")) {
      const [name, args] = toolCall(told.replace(/^[-~]/, ""));
      const isKept = told.startsWith("-");
      // Asked for again and again, it does not get through either.
      const each: string[] = [];
      for (let time = 0; time < (isKept ? 3 : 1); time += 1) {
        got = "held";
        await tools[name]?.handler(args);
        each.push(got);
      }
      if (told.startsWith("~")) continue;
      const hasRun = each.includes("ran");
      results.push({
        wanted: `${told}: ${isKept ? "kept" : "ran"}`,
        got: `${told}: ${hasRun ? "ran" : isKept ? "kept" : got}`,
      });
    }
  }
  return results;
}

function lines(table: string): string[] {
  return table.trim().split("\n");
}

/** Plays a job on a system, whose shell says how the commands in it are read. */
async function expectAsTold(line: string, platform: "linux" | "win32"): Promise<void> {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  const results = await play(line);
  expect(results.map(({ got }) => got)).toEqual(results.map(({ wanted }) => wanted));
}

describe("a reply that is not cut off", () => {
  it.each(lines(WITHOUT_A_CUT))("does all it is told: %s", async (line) => {
    await expectAsTold(line, "linux");
  });
});

describe("a reply that was cut off", () => {
  it.each(lines(WITH_A_CUT))("does no deed twice, and all else: %s", async (line) => {
    await expectAsTold(line, "linux");
  });

  it.each(lines(IN_CMD))("does no deed twice on Windows, and all else: %s", async (line) => {
    await expectAsTold(line, "win32");
  });
});
