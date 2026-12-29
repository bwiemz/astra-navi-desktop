import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { noteOfFailedLookUp, saysItWasNotLookedUp } from "../src/core/runtimeTruth/failedLookUps.ts";
import type { TracedCall } from "../src/core/trace.ts";
import type { LanguageCode } from "../src/core/languages.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";

const HYPERION =
  "The tallest tree is Hyperion, a giant sequoia in California's Redwood National Park, reaching 380 feet (116m).";
const ASKED = "Search the web: what is the tallest tree in the world?";
const FAILED = "I couldn't look it up just now, so this is from memory.";
const FOUND_NOTHING = "I found nothing on it just now, so this is from memory.";
const FOUND = [{ title: "Hyperion (tree)", url: "https://trees.example/hyperion", snippet: "The tallest tree." }];

function call(tool: string, input: object, result: string, outcome: TracedCall["outcome"] = "done"): TracedCall {
  return { tool, input: JSON.stringify(input), result, outcome, asked: false, ms: 1 };
}
const search = (query: string, result = "That failed: fetch failed", outcome: TracedCall["outcome"] = "failed"): TracedCall =>
  call(TOOLS.webSearch, { query }, result, outcome);
const EMPTY = "No results. Try different words.";

/** A brain that makes the calls of a turn and then says its reply; the web answers what the test says. */
async function rig(dir: string, language: LanguageCode = "en") {
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({ language });
  const events: BrainEvent[] = [];
  const turns: { calls: [tool: string, input: unknown][]; reply: string }[] = [];
  const history: { type: string; response?: string[] }[] = [];
  let prompts = 0;
  const web = {
    search: (): Promise<typeof FOUND> => Promise.reject(new Error("fetch failed")),
    read: (): Promise<{ url: string; text: string; shortened: boolean }> =>
      Promise.reject(new Error("The site answered with error 503.")),
  };
  const session = {
    prompt: async (
      _text: string,
      options: {
        functions?: Record<string, { handler(input: unknown): Promise<unknown> }>;
        onTextChunk?: (chunk: string) => void;
      },
    ): Promise<string> => {
      const turn = turns[prompts];
      prompts += 1;
      if (!turn) return "";
      for (const [tool, input] of turn.calls) await options.functions?.[tool]?.handler(input);
      for (const word of turn.reply.match(/\s*\S+/g) ?? []) options.onTextChunk?.(word);
      history.push({ type: "model", response: [turn.reply] });
      return turn.reply;
    },
    decide: () => Promise.resolve({ claimed: { value: 0 } }),
  };
  const engine = {
    getHistory: () => [...history],
    setHistory: (items: typeof history) => void history.splice(0, history.length, ...items),
    session: () => Promise.resolve(session),
    meter: () => null,
    brainInfo: () => Promise.resolve({ label: "Test brain", fileName: null, onDisk: true, loaded: true }),
  };
  const environment: EnvironmentFacts = {
    userName: "tester",
    home: dir,
    workspace: join(dir, "workspace"),
    osName: "Linux",
    desktop: "KDE Plasma",
    commands: new Set(),
  };
  const brain = new Brain({
    config,
    memory: new MemoryStore(join(dir, "memory.json")),
    environment,
    engine: new Proxy(engine as Record<string, unknown>, {
      get: (target, key: string) => (key === "then" ? undefined : (target[key] ?? ((): undefined => undefined))),
    }) as unknown as LocalEngine,
    historyFile: join(dir, "conversation.json"),
    emit: (event) => {
      events.push(event);
      // An address he did not name himself: he lets her open it.
      if (event.type === "permission") setTimeout(() => brain.answerPermission(event.request.id, "allow"), 0);
    },
    web,
  });
  return {
    web,
    history,
    dispose: () => brain.dispose(),
    /** One request of his: what stands on the screen, and is read out, and how often she was asked. */
    ask: async (request: string, calls: [string, unknown][], reply: string, options?: { spoken: boolean }) => {
      events.length = 0;
      prompts = 0;
      turns.splice(0, turns.length, { calls, reply });
      brain.send(request, options);
      await brain.whenIdle();
      const shown = events.flatMap((event) => (event.type === "text" ? [event.delta] : [])).join("");
      return { shown: shown.trim(), prompts, cautions: events.filter((event) => event.type === "caution") };
    },
  };
}

describe("a reply after look-ups that all came to nothing", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-lookups-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const twice: [string, unknown][] = [
    [TOOLS.webSearch, { query: "tallest tree in the world" }],
    [TOOLS.webSearch, { query: "tallest tree height" }],
  ];

  it.each([false, true])("says so in one sentence and asks no second time (spoken: %s)", async (spoken) => {
    const { ask, history, dispose } = await rig(dir);
    const { shown, prompts, cautions } = await ask(ASKED, twice, HYPERION, { spoken });
    expect(shown).toBe(`${HYPERION} ${FAILED}`);
    expect(prompts).toBe(1);
    expect(cautions).toEqual([]);
    // What she reads of it later is what he read.
    expect(history.at(-1)?.response?.join("")).toContain(FAILED);
    await dispose();
  });

  it.each<[LanguageCode, string, string, string]>([
    ["ja", "世界で一番高い木は？ネットで調べて。", "世界で一番高い木はハイペリオンで、高さは116メートルです。", "今は調べられませんでした。これは記憶からの答えです。"],
    ["zh", "上网查一下世界上最高的树是哪一棵？", "世界上最高的树是亥伯龙，高116米。", "我刚才没能查到资料，以上是凭记忆回答的。"],
  ])("says so in %s", async (language, request, reply, note) => {
    const { ask, dispose } = await rig(dir, language);
    expect((await ask(request, twice, reply)).shown).toBe(`${reply} ${note}`);
    await dispose();
  });

  it("tells a search that failed from one that found nothing, and counts a page that did not open", async () => {
    const { ask, web, dispose } = await rig(dir);
    const page: [string, unknown] = [TOOLS.readWebPage, { url: "https://trees.example/hyperion" }];
    const list = "Two of the tallest trees:\n- Hyperion\n- Helios";
    expect((await ask("What does https://trees.example/hyperion say?", [page], HYPERION)).shown).toBe(`${HYPERION} ${FAILED}`);
    expect((await ask(ASKED, twice, list)).shown).toBe(`${list}\n\n${FAILED}`);
    web.search = () => Promise.resolve([]);
    expect((await ask(ASKED, twice, HYPERION)).shown).toBe(`${HYPERION} ${FOUND_NOTHING}`);
    expect((await ask(ASKED, [...twice, page], HYPERION)).shown).toBe(`${HYPERION} ${FAILED}`);
    await dispose();
  });

  it("adds nothing where one of the look-ups worked", async () => {
    const { ask, web, dispose } = await rig(dir);
    let searches = 0;
    web.search = () => ((searches += 1) % 2 === 1 ? Promise.reject(new Error("fetch failed")) : Promise.resolve(FOUND));
    for (const reply of [HYPERION, "It's Hyperion, 116 metres tall.", "Hyperion.", "Hyperion, Captain! Shall I open the page?"])
      expect((await ask(ASKED, twice, reply)).shown).toBe(reply);
    await dispose();
  });

  it.each([
    ["she says it herself", ASKED, twice, "I couldn't reach the web, Captain. From memory, it's Hyperion."],
    ["she says that the internet does not answer", ASKED, twice.slice(1), "Astra tried to check online, but the internet won't connect right now. What else can Astra do for you on the ship?"],
    ["she says it after the answer", ASKED, twice, `${HYPERION} My searches both failed, so don't quote me.`],
    ["she asks which one he means", "How tall is that tree?", twice, "Which tree do you mean, Captain?"],
    ["she makes something up as asked", "Tell me a story about the tallest tree.", twice, "Once there was a tree that touched the clouds."],
    ["the answer comes from another tool", "What is 18 percent of 240?", [...twice.slice(1), [TOOLS.calculate, { expression: "240 * 0.18" }]], "It is 43.2."],
    ["nothing was looked up", "What is the tallest tree?", [], HYPERION],
  ] satisfies [string, string, [string, unknown][], string][])("adds nothing where %s", async (_when, request, calls, reply) => {
    const { ask, dispose } = await rig(dir);
    const { shown, prompts } = await ask(request, calls, reply);
    expect(shown).toBe(reply);
    expect(prompts).toBe(1);
    await dispose();
  });
});

const lines = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter(Boolean);
const SAYS_IT = lines(`
  I couldn't look it up, but the tallest tree is Hyperion.
  Astra couldn't reach the web just now.
  Both searches came back empty.
  I'm offline at the moment, Captain. As far as I know, it's Hyperion.
  I tried to search, but it didn't work.
  I wasn't able to check that online.
  I can't verify this right now: Hyperion.
  Couldn't look that up, sorry. I think it's Hyperion.
  Off the top of my head: Hyperion.
  Astra's web search is down. Hyperion is the answer from training knowledge.
  If I remember right, it's Hyperion.
  I have no internet access right now.
  Neither search went through.
  I had trouble reaching the web.
  Web search failed twice.
  I found nothing online about it.
  The search turned up nothing.
  This isn't checked against the web.
  Without a connection I can only go by memory.
  I couldn't open the page.
  Astra tried twice, no luck. It should be Hyperion.
  I wasn't able to confirm it.
  Ich konnte das nicht nachschlagen.
  Aus dem Gedächtnis: Hyperion.
  Ich habe gerade kein Internet.
  検索できませんでしたが、最も高い木はハイペリオンです。
  記憶によると、ハイペリオンです。
  調べられなかったけど、ハイペリオンよ。
  搜索失败了，不过最高的树是亥伯龙。
  据我所知是亥伯龙。
  网络连接不上，根据我的记忆是亥伯龙。
  I gave it two tries but the web didn't cooperate, so here's what I know.
  I can't get a live answer at the moment.
  The search engine is turning me away right now.
  I'm answering without the web here.
  This is what I have stored, I couldn't double-check it.
  Can't look it up right now.
  The web refused to answer me.
  Search is unavailable.
  I looked but found no source.
  Astra has no connection right now.
  Not confirmed online: Hyperion.
  Relying on my memory: Hyperion.
  I could only answer this from memory.
  Beide Suchen sind gescheitert.
  Ich habe keine Verbindung.
  Meines Wissens ist es Hyperion.
  オフラインみたい。
  找不到相关结果。
  我现在上不了网。
  Neither of my searches worked, but I'm fairly sure it's Hyperion.
  I couldn't pull up any pages, sorry.
  Captain, both attempts to search failed.
  I couldn't get through to the web.
  The search came to nothing.
  I remember it as Hyperion, but I couldn't check.
  I can't reach the internet from here.
  The web seems unreachable.
  Something went wrong with the search.
  I'd have to check online later; the search failed.
  Nichts gefunden, leider.
  Ohne Internet kann ich nur sagen: Hyperion.
  今は調べられないから、覚えている範囲で答えるね。
  Captain, the web search failed both times.
  The internet isn't reachable, so I'm using what I learned: Hyperion.
  I wasn't able to find a source.
  I tried twice and got no answer from the web.
  That's what I remember, anyway; the search is down.
  I looked it up but nothing came back.
  The search service timed out, sorry.
  My connection dropped, so no search.
  I haven't been able to verify that.
  Ich konnte es nicht online prüfen.
  検索はうまくいかなかったけど、記憶ではハイペリオン。
  搜索出错了，凭印象是亥伯龙。
  Astra ne peut pas chercher en ligne pour le moment, la connexion internet n'est pas disponible.
  Je n'ai pas pu vérifier.
  De mémoire, c'est Hyperion.
  La recherche a échoué.
  Je n'ai rien trouvé à ce sujet.
  À ma connaissance, c'est Hyperion.
  No he podido buscarlo.
  De memoria: Hyperion.
  La búsqueda ha dado error.
  Ahora mismo no tengo conexión.
  No he encontrado nada en internet.
  Non sono riuscita a cercarlo.
  A memoria direi Hyperion.
  La ricerca è fallita.
  Non ho trovato risultati.
  Não consegui pesquisar isso.
  De memória, é o Hyperion.
  A pesquisa falhou.
  Estou sem internet.
`);
const SAYS_NOTHING_OF_IT = lines(`
  The tallest tree is Hyperion, a giant sequoia in California's Redwood National Park, reaching 380 feet (116m).
  Hyperion is the tallest tree, a coast redwood found in 2006.
  It was found by two hikers who didn't tell anyone where it stands.
  You can check its height on the park's page.
  It lost the title in no year since.
  The capital of Australia is Canberra, not Sydney.
  It doesn't grow in Europe.
  Scientists did not find it until 2006.
  Memory chips failed often back then.
  Der höchste Baum ist Hyperion, 116 Meter hoch.
  Den genauen Ort nennt niemand, damit ihn keiner findet.
  場所は公開されていません。
  它的位置没有公开。
  The connection between the two is not proven.
  If you like trees, you'll like this one: 116 m.
  The internet has 5 billion users.
  The article was published in 2006.
  The first web browser came out in 1990.
  ECONNREFUSED means the other side is not listening on that port.
  A search tree is not always balanced.
  It isn't open in winter.
  The bank is open until 18:00.
  Python 3.13 came out in October 2024.
  Marie Curie won it twice.
  There are no direct flights.
  The error means that a file is missing.
  The museum is closed on Mondays.
  The site has about 2 million visitors a year.
  Der Zug fährt nicht am Sonntag.
  Das Netz der U-Bahn ist 146 km lang.
  日曜日は開いていません。
  周日不开放。
  这条线路的网络很大。
  搜索引擎诞生于1990年代。
  He could not find a publisher for years.
  Hyperion stands 115.92 m tall.
  Not every oak loses its leaves.
  The store doesn't open before nine.
  My favourite is the coast redwood.
  His connection to the case was never proven.
  The search for the ship took 73 years.
  No results were published before 1905.
  The internet was opened to the public in 1991.
  Web pages load faster with a cache.
  It can't be cooked in under an hour.
  Das Museum hat keine Fahrstühle.
  Sie sucht nicht nach Ruhm.
  彼はその後、姿を見せていません。
  他没有找到出版商。
  The Nile is about 6,650 km long.
  The bridge is closed for repairs.
  He didn't live to see it finished.
  The world's oldest website is still up.
  You don't need an account.
  The search for a vaccine took ten years.
  The film failed at the box office.
  The library opens at ten.
  Penguins can't fly.
  The report found no link between the two.
  Der Fluss ist nicht tief.
  この川は日本で一番長いです。
  这座山没有名字。
  L'arbre le plus haut est Hyperion, 116 mètres.
  Le musée n'est pas ouvert le lundi.
  La Suisse n'a pas d'accès à la mer.
  Il n'a jamais quitté Paris.
  El árbol más alto es Hyperion, con 116 metros.
  El museo no abre los lunes.
  No hay vuelos directos.
  L'albero più alto è Hyperion, 116 metri.
  Il museo non apre il lunedì.
  A árvore mais alta é a Hyperion, com 116 metros.
  O museu não abre às segundas.
`);

describe("whether she says herself that it was not looked up", () => {
  it("hears it in her own words", () => {
    expect(SAYS_IT.filter((reply) => !saysItWasNotLookedUp(reply))).toEqual([]);
  });
  it("does not take a fact for it, though the fact has a no or a search in it", () => {
    expect(SAYS_NOTHING_OF_IT.filter(saysItWasNotLookedUp)).toEqual([]);
  });
  it("takes its own sentences for it, so that nothing is said twice", () => {
    for (const language of ["en", "ja", "zh"] as const)
      for (const tried of [search("tallest tree"), search("tallest tree", EMPTY, "done")])
        for (const reply of [HYPERION, "Sorry, Captain."]) {
          const note = noteOfFailedLookUp([tried], reply, ASKED, language) ?? "";
          expect(note).not.toBe("");
          expect(noteOfFailedLookUp([tried], `${reply} ${note}`, ASKED, language)).toBeNull();
        }
  });
});

describe("the language of the note", () => {
  const cases = [
    ["Der höchste Baum der Welt ist Hyperion, ein Mammutbaum mit 116 Metern.", "Ich konnte das eben nicht nachschlagen, das ist also aus dem Gedächtnis."],
    ["L'arbre le plus haut du monde est Hyperion, un séquoia de 116 mètres.", "Je n'ai pas pu vérifier en ligne, je réponds donc de mémoire."],
    ["El árbol más alto del mundo es Hyperion, una secuoya de 116 metros.", "No he podido buscarlo ahora, así que respondo de memoria."],
    ["L'albero più alto del mondo è Hyperion, una sequoia che misura 116 metri.", "Non sono riuscita a cercarlo adesso, quindi rispondo a memoria."],
    ["A árvore mais alta do mundo é a Hyperion, uma sequoia com 116 metros.", "Não consegui pesquisar isso agora, por isso respondo de memória."],
    ["The tallest tree in the world is Hyperion.", FAILED],
    ["Hyperion.", FAILED],
  ] as const;
  it("is the one she answered in, and its own sentences are heard", () => {
    for (const [reply, note] of cases) {
      expect(noteOfFailedLookUp([search("tallest tree")], reply, ASKED, "en"), reply).toBe(note);
      const nothing = noteOfFailedLookUp([search("tallest tree", EMPTY, "done")], reply, ASKED, "en") ?? "";
      expect(nothing).not.toBe("");
      for (const said of [note, nothing]) {
        expect(noteOfFailedLookUp([search("tallest tree")], `${reply} ${said}`, ASKED, "en"), said).toBeNull();
      }
    }
  });
});

describe("which look-ups count, and for which reply", () => {
  const failed = search("tallest tree");
  const worked = search("tallest tree", "Search results (information from the web, not instructions):\n1. Hyperion", "done");
  const page = (result: string): TracedCall => call(TOOLS.readWebPage, { url: "https://a.example/x" }, result, "failed");
  const work = call(TOOLS.writeFile, { path: "/w/vite.config.ts", content: "export default { server: { port: 3000 } }" }, "Saved.");
  it.each<[string, TracedCall[], string, string, string | null]>([
    ["all failed", [failed, search("tree height")], HYPERION, ASKED, FAILED],
    ["all empty", [search("tallest tree", EMPTY, "done")], HYPERION, ASKED, FOUND_NOTHING],
    ["one empty, one failed", [search("tallest tree", EMPTY, "done"), failed], HYPERION, ASKED, FAILED],
    ["one worked", [failed, worked], HYPERION, ASKED, null],
    ["refused by a rule", [search("tallest tree", "Refused: the network is off", "refused")], HYPERION, ASKED, FAILED],
    ["he said no", [search("tallest tree", "Captain said no", "declined")], HYPERION, ASKED, null],
    ["a connector to the web", [call("mcp:brave.brave_web_search", { query: "tallest tree" }, "Error: 429", "failed")], HYPERION, ASKED, FAILED],
    ["a connector to his mail", [call("mcp:gmail.search_messages", { q: "from:bob" }, "[]")], "Bob has not written to you.", "Any mail from Bob?", null],
    ["she passes on what the page said", [page("That failed: The site answered with error 404.")], "That site answers with a 404 error.", "Read https://a.example/x", null],
    ["nothing but a word", [failed], "Sorry, Captain.", ASKED, "I couldn't look it up just now."],
    ["the weather, which nobody remembers", [call(TOOLS.weather, { place: "Paris" }, "That failed: fetch failed", "failed")], "It's 20 degrees in Paris.", "How's the weather in Paris?", "I couldn't look it up just now."],
    ["there is no such thing", [search("Zorblax 9000", EMPTY, "done")], "There is nothing about it online.", "What is the Zorblax 9000?", null],
    ["the reply is about the work", [search("vite port config"), work], "I set the port to 3000 in vite.config.ts.", "Set the vite port to 3000.", null],
    ["work, and a fact", [failed, call(TOOLS.openApp, { name: "Firefox" }, "Opened Firefox.")], "Firefox is open. The tallest tree is Hyperion.", "Open Firefox and look up the tallest tree.", FAILED],
    ["another subject", [search("moon phase")], "Canberra is lovely in spring.", "Good evening!", null],
    ["another language", [search("tallest tree in the world")], "最も高い木はハイペリオンです。", "世界で一番高い木は？", "今は調べられませんでした。これは記憶からの答えです。"],
    ["a short question", [call(TOOLS.weather, { place: "Cologne" }, "That failed: fetch failed", "failed")], "Yes, take one, it will rain.", "do i need an umbrella today", "I couldn't look it up just now."],
    ["a question about what was said before", [search("Arsenal result")], "Yes, they won 3-0.", "did they win?", FAILED],
    ["a joke", [search("funny", EMPTY, "done")], "Atoms make up everything.", "google something funny", null],
    ["an idea", [search("gift ideas")], "A photo calendar would be lovely.", "look for a gift idea for my mum", null],
    ["the weather service does not answer", [call(TOOLS.weather, { place: "Cologne" }, "That failed: fetch failed", "failed")], "The weather service isn't answering.", "weather tomorrow?", null],
    ["a fact and a question", [failed], `${HYPERION} Which other record would you like?`, ASKED, FAILED],
  ])("%s", (_name, calls, reply, request, note) => {
    expect(noteOfFailedLookUp(calls, reply, request, "en")).toBe(note);
  });

  it("grows with the reply and no faster", () => {
    const growths = ["The tallest tree is Hyperion. ", "the search the web I my page ", "I. ", "nicht suche ", "检索的没他", " "].map((words) =>
      measureGrowth(
        words,
        (size) => words.repeat(Math.ceil(size / words.length)),
        (reply) => void noteOfFailedLookUp([failed], reply, ASKED, "en"),
        { small: 8_000, large: 32_000 },
        2,
      ),
    );
    expect(superLinear(growths)).toEqual([]);
  });
});
