import { describe, expect, it } from "vitest";
import { asksToKeep, saysSheKeptIt } from "../src/core/claims.ts";
import { checkReply, type FinishedReply } from "../src/core/followThrough.ts";
import { SAVE_OFFER_LINES, saveOfferLine } from "../src/core/savedTasks.ts";

/**
 * Asked in German to remember an amount and its date, she said "Ich merk mir das mit dem heutigen
 * Datum" and called nothing, in 1 of 5 trials. The check that has her do it after all read English,
 * Japanese and Chinese only.
 */

function turn(over: Partial<FinishedReply> & { text: string }): FinishedReply {
  const { text, ...rest } = over;
  return {
    message: { text },
    reply: "",
    saidBeforeLastTool: "",
    steps: 0,
    toolsDone: 0,
    actionsRun: 0,
    refused: false,
    handsOff: true,
    hadNotes: false,
    onScreen: null,
    turnsSinceTool: 0,
    offeredFewer: false,
    language: "en",
    has: () => true,
    offered: () => true,
    offeredCount: 5,
    aborted: () => false,
    userWentOn: () => false,
    onEpistemicDecision: () => undefined,
    secondLook: () => Promise.resolve(null),
    ...rest,
  } as FinishedReply;
}

describe("asked to remember in German, French or Spanish", () => {
  it("hears that he asks for it", () => {
    for (const ask of [
      "Merk dir das bitte, mit dem Datum.",
      "Merke dir, dass mein Zug um 9 geht.",
      "Meine Schwester heißt Dana. Merk dir das.",
      "Das ist die neue Nummer, merk sie dir bitte.",
      "Vergiss nicht, dass Bo Nüsse nicht verträgt.",
      "Kannst du dir das bitte merken?",
      "Notier dir das bitte.",
      "Retiens que ma sœur s'appelle Dana.",
      "Souviens-toi que je suis allergique aux noix.",
      "N'oublie pas que le train part à 9 h.",
      "Note bien : le loyer est de 850 euros.",
      "Recuerda que mi hermana se llama Dana.",
      "Mi número nuevo es el 12. Apúntalo, por favor.",
      "No olvides que soy alérgica a las nueces.",
    ]) {
      expect(asksToKeep(ask), ask).toBe(true);
    }
  });

  it("does not hear it in anything else", () => {
    for (const ask of [
      "Merk dir das nicht, das war nur ein Test.",
      "Ich merke dir an, dass du müde bist.",
      "Woran merke ich, dass der Akku voll ist?",
      "Was hast du dir gemerkt?",
      "Speichere das als Datei auf dem Schreibtisch.",
      "Notiere das in der Datei liste.txt.",
      "Ne retiens pas ça.",
      "Qu'est-ce que tu as retenu ?",
      "Note ça dans un fichier sur le bureau.",
      "¿Recuerdas cómo se llama mi hermana?",
      "Recuérdame a las 9 que llame a Bo.",
      "Anota esto en el archivo lista.txt.",
      "Can you merge the notes?",
      "Which note bien is this?",
    ]) {
      expect(asksToKeep(ask), ask).toBe(false);
    }
  });

  it("hears that she says she kept it", () => {
    for (const reply of [
      "Der neue monatliche Abschlag beträgt 85,00 € und gilt erstmals ab dem 2. Januar 2027. Ich merk mir das mit dem heutigen Datum, 2026-12-30.",
      "Alles klar, ich merke es mir.",
      "Das merke ich mir!",
      "Ich habe mir das notiert.",
      "Hab ich mir gemerkt, Captain.",
      "Ist notiert.",
      "Gespeichert!",
      "Ich werde mir das merken, damit du es nicht vergisst.",
      "C'est noté.",
      "Je m'en souviendrai.",
      "Je le retiens, promis.",
      "J'ai bien noté la date.",
      "Lo apunto, Captain.",
      "Sí, lo recordaré.",
      "Queda anotado.",
      "He guardado la fecha.",
      // She is asked to speak of herself by name.
      "Der neue monatliche Abschlag beträgt 85,00 € und gilt erstmals ab dem 2. Januar 2027. Astra merkt sich das.",
      "Das merkt sich Astra.",
      "Astra hat sich das notiert.",
      "Astra notiert das für dich.",
      "Astra hält das für dich fest.",
      "Astra wird sich das merken.",
      "Astra Navi speichert das, Captain.",
      "Ich habe es aber notiert, falls du es später brauchst.",
      "Astra retient ça.",
      "Astra le note tout de suite.",
      "Astra l'a noté.",
      "Astra s'en souviendra.",
      "Astra va le retenir.",
      "Je prends note.",
      "Je l'ai noté, si tu en as besoin.",
      "Astra lo apunta.",
      "Astra lo ha guardado.",
      "Astra lo recordará.",
      "Astra toma nota.",
      "He anotado la fecha, si la necesitas.",
    ]) {
      expect(saysSheKeptIt(reply), reply).toBe(true);
    }
  });

  it("does not take a denial, an offer, a question or a file for it", () => {
    for (const reply of [
      "Ich habe das nicht gespeichert.",
      "Das kann ich mir leider nicht merken.",
      "Wenn du willst, merke ich mir das.",
      "Ich merke mir das, wenn du möchtest.",
      "Soll ich mir das merken?",
      "Ich habe die Liste als Datei liste.txt gespeichert.",
      "Das habe ich mir schon früher notiert.",
      "Der Abschlag beträgt 85,00 € und gilt ab dem 2. Januar.",
      "Ich merke, dass du müde bist.",
      "Je ne l'ai pas noté.",
      "Si tu veux, je le note.",
      "Je peux le retenir.",
      "La note est de 85 euros.",
      "No lo he guardado.",
      "¿Quieres que lo apunte?",
      "Si quieres, lo apunto.",
      "Puedo guardarlo.",
      "Astra hat das nicht notiert.",
      "Astra kann sich das leider nicht merken.",
      "Astra merkt sich das, wenn du möchtest.",
      "Astra merkt, dass du müde bist.",
      "Astra speichert alles auf diesem Rechner.",
      "Astra hat die Datei gespeichert.",
      "Wenn du willst, habe ich es gleich notiert.",
      "Astra ne l'a pas noté.",
      "Astra peut le noter, si tu veux.",
      "Astra le retient, si tu veux.",
      "Astra no lo ha guardado.",
      "Astra lo apunta, si quieres.",
      "Astra recuerda a tu hermana Dana.",
      "The total is 85 euros.",
    ]) {
      expect(saysSheKeptIt(reply), reply).toBe(false);
    }
  });

  it("has her do it after all, and asks for the answer in his language", async () => {
    const text = "Merk dir das bitte, mit dem Datum.";
    const reply = "Das gilt ab dem 2. Januar 2027. Ich merk mir das mit dem heutigen Datum.";
    const { falseClaim, followUps } = await checkReply(turn({ text, reply }));
    expect(falseClaim).toBe(true);
    expect(followUps[0]?.correction?.hintTool).toBe("remember");
    expect(followUps[0]?.correction?.text).toContain("answer in German");

    const kept = await checkReply(
      turn({ text, reply, steps: 1, actionsRun: 1, toolsDone: 1 }),
    );
    expect(kept.falseClaim).toBe(false);
  });
});

describe("her offer to save a task", () => {
  it("is in the language of her reply while she is set to English", () => {
    expect(saveOfferLine("en", "Ich habe die Dateien in den Ordner gelegt und die Liste ist fertig.")).toBe(
      SAVE_OFFER_LINES.de,
    );
    expect(saveOfferLine("en", "J'ai mis les fichiers dans le dossier et la liste est prête.")).toBe(
      SAVE_OFFER_LINES.fr,
    );
    expect(saveOfferLine("en", "He puesto los archivos en la carpeta y la lista está lista.")).toBe(
      SAVE_OFFER_LINES.es,
    );
    expect(saveOfferLine("en", "I put the files into the folder, and the list is done.")).toBe(
      SAVE_OFFER_LINES.en,
    );
    expect(saveOfferLine("en", "OK.")).toBe(SAVE_OFFER_LINES.en);
    // Set to Japanese or Chinese, she speaks that.
    expect(saveOfferLine("ja", "Ich habe die Dateien in den Ordner gelegt.")).toBe(SAVE_OFFER_LINES.ja);
  });
});
