import { describe, expect, it } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { CANONICAL_SENSITIVE_WINDOW_TITLE_RE, isPrivateWindowTitle } from "../src/core/privacyDefaults.ts";

describe("private windows and sign-in pages in the languages browsers come in", () => {
  const policy = new ExclusionPolicy();

  it.each([
    "Rezept – Mozilla Firefox Privater Modus",
    "Neuer Inkognito-Tab – Google Chrome (Inkognito)",
    "Recette — Mozilla Firefox (Navigation privée)",
    "Receta — Mozilla Firefox (Navegación privada)",
    "Nueva pestaña de Incógnito",
    "Ricetta — Mozilla Firefox (Navigazione anonima)",
    "Nova guia anônima - Google Chrome (Navegação anônima)",
    "Recept — Mozilla Firefox (Privénavigatie)",
    "Przepis — Mozilla Firefox (tryb prywatny)",
    "Рецепт — Приватный просмотр",
    "Новая вкладка (Инкогнито)",
    "새 시크릿 모드 탭",
  ])("%s is private", (title) => {
    expect(policy.isExcluded({ app: "Browser", title })).toBe(true);
    expect(isPrivateWindowTitle(title)).toBe(true);
  });

  it.each([
    "Anmelden – Google Konten",
    "Iniciar sesión: Cuentas de Google",
    "Connexion - Comptes Google",
    "Accedi - Account Google",
    "ing.nl - Inloggen",
    "Вход – Google Аккаунты",
    "로그인 - Google 계정",
    "Neues Passwort und Mot de passe",
  ])("%s is where a password is typed", (title) => {
    expect(CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(title)).toBe(true);
  });

  it.each([
    "Auto anmelden: diese Papiere brauchen Sie",
    "Kurs anmelden oder abmelden | VHS",
    "ing.nl inloggen - Search",
    "Problème de connexion au bureau",
    "Der private Modus der Reichen",
    "Navigation im Auto",
    "Вход в парк бесплатный",
  ])("%s is an ordinary page", (title) => {
    expect(CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(title)).toBe(false);
    expect(policy.isExcluded({ app: "Browser", title })).toBe(false);
  });
});
