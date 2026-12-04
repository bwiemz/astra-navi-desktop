/**
 * A `fetch` for calls that carry a key or the user's words to a configured address (a model
 * provider, an inference or voice server, an OCR or vision service). It follows a redirect
 * only to the same origin (scheme, host and port) as the address asked for, and only a few
 * times: a local server's trailing-slash 301 still works. A redirect anywhere else is an
 * error, so neither the key (`fetch` keeps `x-api-key` and `x-goog-api-key` across origins)
 * nor the request body is ever sent there.
 */

export const MAX_SAME_ORIGIN_REDIRECTS = 3;

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/** `fetchImpl`, following redirects only within the origin of the address asked for. */
export function sameOriginRedirectsOnly(
  fetchImpl: typeof fetch,
  maxRedirects: number = MAX_SAME_ORIGIN_REDIRECTS,
): typeof fetch {
  const wrapped = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    // A Request carries its own body, which cannot be sent twice: no redirect is followed.
    if (typeof input !== "string" && !(input instanceof URL)) {
      return fetchImpl(input, { ...init, redirect: "error" });
    }
    let url = new URL(urlOf(input));
    const { origin } = url;
    let method = (init?.method ?? "GET").toUpperCase();
    let body = init?.body;
    for (let hops = 0; ; hops += 1) {
      const res = await fetchImpl(url.toString(), { ...init, method, body, redirect: "manual" });
      const location = isRedirectStatus(res.status) ? res.headers.get("location") : null;
      if (location === null) return res;
      await res.body?.cancel().catch(() => undefined);
      const next = new URL(location, url);
      if (next.origin !== origin) {
        throw new Error(
          `Refused a redirect from ${origin} to another address (${next.origin}); nothing was sent there.`,
        );
      }
      if (hops >= maxRedirects) {
        throw new Error(`Too many redirects from ${origin} (more than ${maxRedirects}).`);
      }
      // As `fetch` does: 303, and 301/302 after a POST, turn into a GET without the body.
      if (
        (res.status === 303 && method !== "HEAD") ||
        ((res.status === 301 || res.status === 302) && method === "POST")
      ) {
        method = "GET";
        body = undefined;
      } else if (body !== undefined && body !== null && typeof body !== "string") {
        throw new Error(`Refused to send a streamed body again on a redirect from ${origin}.`);
      }
      url = next;
    }
  };
  return wrapped as typeof fetch;
}
