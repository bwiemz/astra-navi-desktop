import { describe, expect, it } from "vitest";
import { BANK_PAGE_DOMAINS, isBankPage, isBankPageHost } from "../src/core/bankingSites.ts";
import {
  isBankPageWithoutDots,
  lacksFirstLetterOf,
  mayBeMisreadBankPage,
} from "../src/core/misreadAddress.ts";

describe("an address read from a picture", () => {
  // As the readers gave them for real Chrome windows on these banks.
  it.each([
    ["126.cor/account", "n26.com"],
    ["cch.com", "ccb.com"],
    ["bung.com/home", "bunq.com"],
    ["Icl.fr", "lcl.fr"],
    ["min.ing.ni/banking", "mijn.ing.nl"],
    ["mijning.nl/banking", "mijn.ing.nl"],
    ["wwwcommbank.com.au/netbank", "www.commbank.com.au"],
    ["mabanque.bnpparibasfr/connexion", "mabanque.bnpparibas/fr"],
    ["online.nordea.fifaccounts", "online.nordea.fi/accounts"],
    ["rakuten-bank.co.p", "rakuten-bank.co.jp"],
    ["online.barclays.co.ul/accounts", "online.barclays.co.uk"],
    ["revolul.com", "revolut.com"],
    ["capitallone.com/login", "capitalone.com"],
    ["clientscapitalone.com/login", "clients.capitalone.com"],
  ])("may be a bank's with a letter misread: %s", (read, bank) => {
    expect(isBankPage(bank)).toBe(true);
    expect(isBankPage(read) || mayBeMisreadBankPage(read)).toBe(true);
  });

  it("is a bank's without its dots only when all of its name is", () => {
    for (const read of [
      "paypalcom",
      "paypalcom/signin",
      "wwwingnl/particulier",
      "N26com",
      "easyweb.tdcom/waw",
      "https://mijn.ingnl/login",
      "online.citicom:443/US",
      "secure.bnz.conz",
      "app.n26com",
    ]) {
      expect(isBankPageWithoutDots(read), read).toBe(true);
    }
    for (const read of [
      "newsexampleorg",
      "bank",
      "banking",
      "paypal",
      "githubcom/paypalcom",
      "github.com/tdcom",
      "tdcom.example.org",
      // A bank's page for programmers, with all its dots.
      "developer.revolut.com",
      "",
    ]) {
      expect(isBankPageWithoutDots(read), read).toBe(false);
    }
  });

  // Well-known sites, among them the short names that lie closest to a bank's.
  it.each(
    `github.com google.com docs.google.com mail.google.com youtube.com wikipedia.org amazon.com
    reddit.com facebook.com instagram.com linkedin.com x.com t.co bbc.com bbc.co.uk abc.com cbc.ca
    nbc.com cnbc.com cbs.com cnn.com bing.com ibm.com ups.com usps.com dhl.com hp.com lg.com kia.com
    bmw.com sap.com mi.com vice.com time.com wired.com live.com office.com zoom.us slack.com
    notion.so trello.com figma.com npmjs.com nodejs.org python.org rust-lang.org kernel.org
    nu.nl nos.nl ns.nl bol.com tweakers.net marktplaats.nl hosting.nl training.nl spiegel.de
    bahn.de lemonde.fr sncf.fr corriere.it elpais.com globo.com naver.com daum.net qq.com baidu.com
    irs.gov nhs.uk gov.uk europa.eu mit.edu localhost example.org a.co wise.example discovery.com
    developer.revolut.com press.robinhood.com`.split(/\s+/),
  )("is not held back on an ordinary site: %s", (host) => {
    expect([isBankPageHost(host), mayBeMisreadBankPage(host)]).toEqual([false, false]);
    expect(mayBeMisreadBankPage(`https://www.${host}/a/b?c=paypal.com`)).toBe(false);
  });

  it("is not in doubt when it is a bank's, or a file's name", () => {
    for (const bank of [...BANK_PAGE_DOMAINS].slice(0, 200)) {
      expect(mayBeMisreadBankPage(bank), bank).toBe(false);
    }
    for (const text of ["bank.ts", "", "no address", "chrome://settings", "192.168.1.1:8080/a"]) {
      expect(mayBeMisreadBankPage(text), text).toBe(false);
    }
  });

  it.each([
    ["ing.com/maps", "bing.com/maps"],
    ["ing.com", "https://www.ring.com/products"],
    ["ING.com/news", "king.com/news"],
    ["ank.barclays.co.uk", "bank.barclays.co.uk"],
  ])("lost its first letter when another reading has it: %s beside %s", (read, other) => {
    // As the readers did it: "www." is not on show in the bar, so the name itself is cut.
    const shown = other.replace("https://www.", "");
    expect(lacksFirstLetterOf(read, shown)).toBe(true);
    expect(lacksFirstLetterOf(shown, read)).toBe(false);
  });

  it.each([
    // The reload arrow, the mark of a secure page and a cursor read as a letter: a bank all the same.
    ["ing.com/login", "cing.com/login"],
    ["ing.com", "2ing.com"],
    ["ing.com", "ling.com"],
    // The same address, one that differs elsewhere, one that differs in its first letter only.
    ["ing.com/a", "ing.com/b"],
    ["ing.com", "bing.co"],
    ["web.archive.org", "veb.archive.org"],
    ["ing.com", "thing.com"],
  ])("did not lose it: %s beside %s", (read, other) => {
    expect(lacksFirstLetterOf(read, other)).toBe(false);
  });
});
