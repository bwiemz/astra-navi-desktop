import { describe, expect, it } from "vitest";
import { writtenIn } from "../src/core/writtenIn.ts";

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
