import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { answerInHisLanguage, languageOfMessage, writtenIn } from "../src/core/writtenIn.ts";

describe("the language a text is written in", () => {
  it.each([
    ["en", "What is the tallest tree in the world?"],
    ["en", "Please look up the opening hours of the museum."],
    ["de", "Was ist der höchste Baum der Welt?"],
    ["de", "Kannst du mir bitte das Wetter für morgen sagen?"],
    ["fr", "Quel est le plus grand arbre du monde ?"],
    ["es", "¿Cuál es el árbol más alto del mundo?"],
    ["it", "Qual è l'albero più alto del mondo?"],
    ["pt", "Qual é a árvore mais alta do mundo? Não sei."],
    ["ja", "世界で一番高い木は？"],
    ["zh", "世界上最高的树是哪一棵？"],
  ])("is %s: %s", (language, text) => {
    expect(writtenIn(text, "en")).toBe(language);
  });

  it("is not guessed from a word or two, and Chinese characters alone follow the setting", () => {
    for (const text of ["", "Hyperion", "mv a.txt b.txt", "OK!", "Berlin 2024"]) expect(writtenIn(text, "en"), text).toBeNull();
    expect(writtenIn("天気予報", "ja")).toBe("ja");
    expect(writtenIn("天气预报", "zh")).toBe("zh");
  });
});

describe("what is said to her with a message in another language than English", () => {
  it.each([
    ["German", "Schau bitte nach, was das Wetter morgen macht."],
    ["French", "Peux-tu regarder quel temps il fait à Paris ?"],
    ["Spanish", "¿Qué tiempo hace en Madrid? Busca en la web, por favor."],
    ["Japanese", "東京について、三つの文で教えてください。"],
    ["Chinese", "请告诉我北京的历史。"],
    ["German", 'Was heißt „The cat is on the mat“ und ist das ein guter Satz?'],
  ])("%s: %s", (language, text) => {
    expect(answerInHisLanguage(text, "en")).toBe(` This message is in ${language}: answer in ${language}.`);
  });

  it("is nothing for English, for a word of another language, a translation or a chosen language", () => {
    for (const text of [
      "What is the tallest tree in the world?",
      "What does 猫 mean?",
      'How do you say "der Hund ist nicht im Garten und die Katze auch nicht"?',
      "Was ist der höchste Baum der Welt? Antworte auf Englisch.",
      "Übersetze das bitte: Der Hund ist im Garten.",
      "这句话用英语怎么说？我喜欢猫。",
      "ok",
      "mv notes.txt old",
    ]) {
      expect(answerInHisLanguage(text, "en"), text).toBe("");
    }
    for (const set of ["ja", "zh"] as const) expect(answerInHisLanguage("Was ist das für ein Baum und wie hoch ist er?", set)).toBe("");
  });
});

describe("the language he writes a message in", () => {
  it.each([
    ["de", "Welche Stadt ist größer, Köln oder Bonn?"],
    ["de", "Fasse ~/Documents/club.txt in zwei Sätzen zusammen."],
    ["de", "Öffne Firefox"],
    ["fr", "Cherche sur internet combien d’habitants a Marseille."],
    ["fr", "Résume ~/Documents/club.txt en deux phrases."],
    ["es", "Resume ~/Documents/club.txt en dos frases."],
    ["es", "Dame tres consejos para dormir mejor."],
    ["es", "Busca en internet cuántos habitantes tiene Valencia."],
    ["it", "Riassumi ~/Documents/club.txt in due frasi."],
    ["pt", "Resuma C:\\Users\\alex\\club.txt em duas frases."],
    ["zh", "请用两句话总结 ~/Documents/club.txt。"],
    ["ja", "https://example.com/the/museum/of/art を二文で要約して"],
    ["en", "What does 猫 mean?"],
    ["en", "Summarize ~/Documents/der/die/das.txt for me, please."],
  ])("is %s: %s", (language, text) => {
    expect(languageOfMessage(text, "en")).toBe(language);
  });

  // Seen on the PC: these were answered in English.
  it.each([
    ["de", "Was kosten die neuen Regale laut ~/Documents/club.txt?"],
    ["de", "Was sagt Bo?"],
    ["de", "Wann kommt Bo?"],
    ["de", "Kosten die Regale viel?"],
    ["fr", "Que dit Bo ?"],
    ["fr", "Combien coûtent les étagères ?"],
    ["fr", "Où habite Anna ?"],
    ["es", "Cuanto cuestan los estantes"],
    ["es", "Que dice Bo"],
    ["es", "¿Quién es Ana?"],
    ["it", "Quanto costa lo scaffale?"],
    ["pt", "Quanto custa a estante?"],
  ])("is %s, in a short question: %s", (language, text) => {
    expect(languageOfMessage(text, "en")).toBe(language);
  });

  it("is not guessed from the foreign name in an English request", () => {
    for (const text of [
      "who sang La Vie en Rose",
      "la la land soundtrack",
      "Van der Waals force explained",
      "define die Zeitung",
      "Payment due per invoice",
      "Configure deployment target for CI E2E test.",
      "Create es.json",
      "Was it good?",
      "Was Die Hard good?",
      "What is the weather in Des Moines?",
      "Is Los Angeles big?",
      "How do I get to La Paz?",
      "Tell me about Le Mans.",
    ]) {
      expect([null, "en"], text).toContain(languageOfMessage(text, "en"));
    }
  });

  it("takes no longer for a message that is one endless name, path or quote", () => {
    for (const piece of ["a.", "a-", "~/", "www.", "/", "@", '"', "`", "“", "'", "d'", "é", "a:\\"]) {
      const began = performance.now();
      languageOfMessage(piece.repeat(60_000), "en");
      languageOfMessage(`${piece.repeat(60_000)} `, "en");
      expect(performance.now() - began, piece).toBeLessThan(500);
    }
  });
});

describe("the topic of an earlier talk", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-topic-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const lineAbout = async (recentTopic: string): Promise<string> => {
    const store = new CompanionStateStore(join(dir, `${randomUUID()}.json`), {
      encryptedStore: new EncryptedStore({ dataDir: dir, passphrase: "topic-passphrase" }),
    });
    await store.update({ recentTopic, readOutsideText: false, turnOfferedMcp: false, visualTaint: false });
    await store.flush();
    return store.formatRapportAside().line ?? "";
  };

  it("is told to her, but not when it speaks of a language: she answered the next talk in that one", async () => {
    expect(await lineAbout("the reading club in January")).toContain("topic=the reading club in January");
    for (const topic of ["one sentence in Japanese about cats", "ein Satz auf Französisch", "用日语写一句话"]) {
      const line = await lineAbout(topic);
      expect(line).toContain("rapport=");
      expect(line).not.toContain("topic=");
    }
  });
});
