import { describe, expect, it } from "vitest";
import { answerInHisLanguage, writtenIn } from "../src/core/writtenIn.ts";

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
