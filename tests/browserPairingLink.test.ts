import { describe, expect, it } from "vitest";
import { buildBrowserPairingUrl, parsePairingUri } from "../src/core/qrCode.ts";
import { stationPage } from "../src/core/stationPage.ts";

/**
 * The address in the QR code for an iPhone or any browser. It carries the same one-time code a
 * person would type, and only in the part behind the "#", which a browser never sends.
 */
describe("the pairing address for a phone without the app", () => {
  const address = "https://192.168.1.20:47821";

  it("holds the code behind the # and nowhere else", () => {
    const url = new URL(buildBrowserPairingUrl({ address, code: "482913" }));
    expect(url.origin).toBe(address);
    expect(url.hash).toBe("#pair=482913");
    // What a browser asks the server for, and what it names as the page it came from.
    expect(`${url.pathname}${url.search}`).toBe("/");
    url.hash = "";
    expect(url.href).not.toContain("482913");
  });

  it("is made for addresses in the home network only, and for whole codes only", () => {
    for (const wrong of ["https://8.8.8.8:47821", "http://192.168.1.20:47821", "https://astra.example"]) {
      expect(() => buildBrowserPairingUrl({ address: wrong, code: "482913" }), wrong).toThrow();
    }
    for (const wrong of ["", "4829", "482913&x=1", "482913#", "48 29 13"]) {
      expect(() => buildBrowserPairingUrl({ address, code: wrong }), wrong).toThrow();
    }
  });

  it("is what her page takes, and the page clears it from the address before it uses it", () => {
    const page = stationPage("nonce");
    const pattern = /\/(\^#pair=[^/]+\$)\/\.exec\(location\.hash\)/.exec(page)?.[1];
    if (!pattern) throw new Error("her page does not read a carried code");
    const { hash } = new URL(buildBrowserPairingUrl({ address, code: "482913" }));
    expect(new RegExp(pattern).exec(hash)?.[1]).toBe("482913");
    const after = page.slice(page.indexOf("^#pair="));
    const cleared = after.indexOf("history.replaceState");
    const used = after.indexOf('"/pair"');
    expect(cleared).toBeGreaterThan(-1);
    expect(used).toBeGreaterThan(cleared);
  });

  it("is not taken for the app's own pairing address, which also carries the certificate", () => {
    expect(() => parsePairingUri(buildBrowserPairingUrl({ address, code: "482913" }))).toThrow();
  });
});
