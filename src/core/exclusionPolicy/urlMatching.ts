import { posix } from "node:path";
import {
  normalizeFileUriCandidate,
  normalizeLeadingEncodedUrlPrefix,
} from "../privacyDefaults.ts";
import { safePercentDecode } from "../riskRules.ts";
import {
  FILE_URI_PREFIX_RE,
  decodeAtRuns,
  expandBracketedIpv6HostForms,
  trimTrailing,
  urlPatternHasExplicitPort,
} from "./pathPatterns.ts";
import type { ExclusionRule } from "./types.ts";

export interface UrlMatchDeps {
  readonly rules: readonly ExclusionRule[];
  readonly urlRegExpsFor: (glob: string) => RegExp[];
  readonly matchesPath: (rawPath: string) => boolean;
  /** The built-in rule for banks: `host` as found in `address`. Null without the built-in rules. */
  readonly isBankHost: ((host: string, address: string) => boolean) | null;
}

export function matchesExcludedUrl(rawUrl: string, deps: UrlMatchDeps): boolean {
    const trimmed = rawUrl.trim();
    if (!trimmed) return false;
    const normalizedFileUri = normalizeFileUriCandidate(trimmed);
    if (normalizedFileUri !== null) {
      return deps.matchesPath(normalizedFileUri);
    }
    const decodedTrimmed = safePercentDecode(trimmed);
    if (FILE_URI_PREFIX_RE.test(trimmed) || FILE_URI_PREFIX_RE.test(decodedTrimmed)) {
      return deps.matchesPath(trimmed);
    }
    const whatwgClean = trimmed.replace(/[\t\r\n]+/g, "");
    if (!whatwgClean) return false;

    const hostCandidates = new Set<string>();
    const hostPortCandidates: Array<{ host: string; port: string }> = [];
    const seenHostPort = new Set<string>();
    const addHostPort = (host: string, port: string): void => {
      if (!host || !port) return;
      const key = `${host}|${port}`;
      if (seenHostPort.has(key)) return;
      seenHostPort.add(key);
      hostPortCandidates.push({ host, port });
    };
    const withPortCandidates = new Set<string>();
    const portlessCandidates = new Set<string>();

    const collectUrlForms = (input: string): void => {
      const fullLower = input.toLowerCase();
      withPortCandidates.add(fullLower);
      const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input);
      try {
        const parsed = new URL(hasScheme ? input : `https://${input}`);
        let rawHostLower = parsed.hostname.toLowerCase();
        const hostWithAt = decodeAtRuns(rawHostLower);
        const hostAtIdx = hostWithAt.lastIndexOf("@");
        if (hostAtIdx >= 0) {
          rawHostLower = hostWithAt.slice(hostAtIdx + 1);
        }
        const hostLower = trimTrailing(rawHostLower, ".");
        if (hostLower) hostCandidates.add(hostLower);
        const decodedHost = trimTrailing(safePercentDecode(rawHostLower).toLowerCase(), ".");
        if (decodedHost) hostCandidates.add(decodedHost);
        const scheme = hasScheme ? parsed.protocol.toLowerCase() : "";
        const rawAuthority = parsed.host.toLowerCase();
        const afterSchemeInInput = (
          hasScheme ? input.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "") : input.replace(/^\/\/+/, "")
        ).split(/[/?#\\]/, 1)[0] ?? "";
        const authHostPortRaw = afterSchemeInInput.split("@").pop() ?? "";
        const rawBracketHostMatch = /^(\[[^\]]+\])/.exec(authHostPortRaw.toLowerCase());
        const rawBracketHost = rawBracketHostMatch?.[1] ?? "";
        if (rawBracketHost) hostCandidates.add(rawBracketHost);
        const explicitPortMatch = /:(\d+)$/.exec(authHostPortRaw);
        const explicitPort = parsed.port || explicitPortMatch?.[1] || "";
        const portSuffix = parsed.port ? `:${parsed.port}` : "";
        const explicitPortSuffix = explicitPort ? `:${explicitPort}` : "";
        const baseHosts = [hostLower, decodedHost, rawBracketHost].filter(Boolean);
        const hosts = new Set<string>();
        for (const h of baseHosts) {
          hosts.add(h);
          if (h.startsWith("[") && h.endsWith("]")) {
            for (const eh of expandBracketedIpv6HostForms(h)) {
              hosts.add(eh);
              hostCandidates.add(eh);
            }
          }
        }
        if (explicitPort) {
          for (const h of hosts) {
            addHostPort(h, explicitPort);
          }
        }
        const authorities = new Set<string>([rawAuthority].filter(Boolean));
        for (const h of hosts) {
          authorities.add(`${h}${portSuffix}`);
          if (explicitPortSuffix) {
            authorities.add(`${h}${explicitPortSuffix}`);
          }
        }
        const rawPath = parsed.pathname;
        const decodedPath = safePercentDecode(rawPath);
        const collapsedRaw = posix.normalize(
          decodedPath.replace(/\\/g, "/").replace(/\/{2,}/g, "/"),
        );
        const collapsedPath = collapsedRaw.startsWith("/") ? collapsedRaw : `/${collapsedRaw}`;
        const rawSearch = parsed.search;
        const decodedSearch = safePercentDecode(rawSearch);
        const rawHash = parsed.hash;
        const decodedHash = safePercentDecode(rawHash);

        for (const [pVar, sVar, hVar] of [
          [rawPath, rawSearch, rawHash],
          [decodedPath, decodedSearch, decodedHash],
          [collapsedPath, decodedSearch, decodedHash],
        ] as const) {
          const pLower = pVar.toLowerCase();
          const pClean = trimTrailing(pLower, "/");
          const sLower = sVar.toLowerCase();
          const hLower = hVar.toLowerCase();
          const qhLower = `${sLower}${hLower}`;
          if (hasScheme) {
            for (const authority of authorities) {
              const oap = `${authority}${pClean}`;
              const full = `${authority}${pLower}${sLower}`;
              withPortCandidates.add(`${scheme}//${oap}`);
              withPortCandidates.add(`${scheme}//${full}`);
              withPortCandidates.add(oap);
              withPortCandidates.add(full);
              if (qhLower) {
                const oapQh = `${oap}${qhLower}`;
                const fullQh = `${authority}${pLower}${qhLower}`;
                withPortCandidates.add(`${scheme}//${oapQh}`);
                withPortCandidates.add(`${scheme}//${fullQh}`);
                withPortCandidates.add(oapQh);
                withPortCandidates.add(fullQh);
              }
            }
            if (parsed.port || explicitPort) {
              for (const h of hosts) {
                const pOap = `${h}${pClean}`;
                const pFull = `${h}${pLower}${sLower}`;
                portlessCandidates.add(`${scheme}//${pOap}`);
                portlessCandidates.add(`${scheme}//${pFull}`);
                portlessCandidates.add(pOap);
                portlessCandidates.add(pFull);
                if (qhLower) {
                  const pOapQh = `${pOap}${qhLower}`;
                  const pFullQh = `${h}${pLower}${qhLower}`;
                  portlessCandidates.add(`${scheme}//${pOapQh}`);
                  portlessCandidates.add(`${scheme}//${pFullQh}`);
                  portlessCandidates.add(pOapQh);
                  portlessCandidates.add(pFullQh);
                }
              }
            }
          } else {
            for (const authority of authorities) {
              const oap = `${authority}${pClean}`;
              const full = `${authority}${pLower}${sLower}`;
              withPortCandidates.add(oap);
              withPortCandidates.add(full);
              withPortCandidates.add(`https://${oap}`);
              withPortCandidates.add(`http://${oap}`);
              withPortCandidates.add(`https://${full}`);
              withPortCandidates.add(`http://${full}`);
              if (qhLower) {
                const oapQh = `${oap}${qhLower}`;
                const fullQh = `${authority}${pLower}${qhLower}`;
                withPortCandidates.add(oapQh);
                withPortCandidates.add(fullQh);
                withPortCandidates.add(`https://${oapQh}`);
                withPortCandidates.add(`http://${oapQh}`);
                withPortCandidates.add(`https://${fullQh}`);
                withPortCandidates.add(`http://${fullQh}`);
              }
            }
            if (parsed.port || explicitPort) {
              for (const h of hosts) {
                const pOap = `${h}${pClean}`;
                const pFull = `${h}${pLower}${sLower}`;
                portlessCandidates.add(pOap);
                portlessCandidates.add(pFull);
                portlessCandidates.add(`https://${pOap}`);
                portlessCandidates.add(`http://${pOap}`);
                portlessCandidates.add(`https://${pFull}`);
                portlessCandidates.add(`http://${pFull}`);
                if (qhLower) {
                  const pOapQh = `${pOap}${qhLower}`;
                  const pFullQh = `${h}${pLower}${qhLower}`;
                  portlessCandidates.add(pOapQh);
                  portlessCandidates.add(pFullQh);
                  portlessCandidates.add(`https://${pOapQh}`);
                  portlessCandidates.add(`http://${pOapQh}`);
                  portlessCandidates.add(`https://${pFullQh}`);
                  portlessCandidates.add(`http://${pFullQh}`);
                }
              }
            }
          }
        }
      } catch {
        const hasSchemeNow = /^[a-z][a-z0-9+.-]*:\/\//i.test(input);
        const schemePrefix = hasSchemeNow
          ? `${(input.split("://", 1)[0] ?? "").toLowerCase()}://`
          : "";
        const afterScheme = (
          hasSchemeNow
            ? input.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
            : input.replace(/^\/\/+/, "")
        ).replace(/\\/g, "/");
        const delimIdx = afterScheme.search(/[/?#]/);
        const rawAuthPart = delimIdx >= 0 ? afterScheme.slice(0, delimIdx) : afterScheme;
        const rawTail = delimIdx >= 0 ? afterScheme.slice(delimIdx) : "";
        if (!/\s/.test(rawAuthPart)) {
          // Strip userinfo up to the last `@` (including `%40` / `%2540` / `%25%34%30`) before percent-decoding
          // host/path, preserving `%2F`/`%3F`/`%23`/`%5C` boundaries inside userinfo.
          const authWithAt = decodeAtRuns(rawAuthPart);
          const atIdx = authWithAt.lastIndexOf("@");
          const hostSideRaw = atIdx >= 0 ? authWithAt.slice(atIdx + 1) : authWithAt;
          const decodedHostSide = safePercentDecode(hostSideRaw).replace(/\\/g, "/");
          const decodedTail = safePercentDecode(rawTail).replace(/\\/g, "/");
          const hostDelimIdx = decodedHostSide.search(/[/?#]/);
          const hostPortRaw = (
            hostDelimIdx >= 0 ? decodedHostSide.slice(0, hostDelimIdx) : decodedHostSide
          ).trim();
          const extraTail = hostDelimIdx >= 0 ? decodedHostSide.slice(hostDelimIdx) : "";
          const fullRawTail = `${extraTail}${rawTail}`;
          const fullDecodedTail = `${extraTail}${decodedTail}`;
          if (hostPortRaw && !/\s/.test(hostPortRaw)) {
            const hostPortLower = hostPortRaw.toLowerCase();
            const hostPortMatch = hostPortLower.startsWith("[")
              ? /^(\[[^\]]+\])(?::(\d+)\.*)?$/.exec(hostPortLower)
              : /^([^:]+?)(?::(\d+)\.*)?$/.exec(hostPortLower);
            const cleanHost = trimTrailing(hostPortMatch?.[1] ?? hostPortLower, ".");
            const cleanPort = hostPortMatch?.[2] ?? "";
            if (cleanHost && !/[\s/\\?#]/.test(cleanHost)) {
              const expandedHosts =
                cleanHost.startsWith("[") && cleanHost.endsWith("]")
                  ? expandBracketedIpv6HostForms(cleanHost)
                  : [cleanHost];
              for (const h of expandedHosts) {
                hostCandidates.add(h);
                if (cleanPort) {
                  addHostPort(h, cleanPort);
                }
              }
              const splitTail = (t: string): [string, string] => {
                const qIdx = t.search(/[?#]/);
                return qIdx >= 0 ? [t.slice(0, qIdx), t.slice(qIdx)] : [t, ""];
              };
              const [rawPathOnly, rawQueryOnly] = splitTail(fullRawTail);
              const [decPathOnly, decQueryOnly] = splitTail(fullDecodedTail);
              const collapsedRaw = posix.normalize(
                (decPathOnly || "/").replace(/\\/g, "/").replace(/\/{2,}/g, "/"),
              );
              const collapsedPath = collapsedRaw.startsWith("/")
                ? collapsedRaw
                : `/${collapsedRaw}`;

              for (const [pVar, qVar] of [
                [rawPathOnly, rawQueryOnly],
                [decPathOnly, decQueryOnly],
                [collapsedPath, decQueryOnly],
              ] as const) {
                const pLower = pVar.toLowerCase();
                const pClean = trimTrailing(pLower, "/");
                const qLower = qVar.toLowerCase();
                for (const h of expandedHosts) {
                  const normAuth = cleanPort ? `${h}:${cleanPort}` : h;
                  if (hasSchemeNow) {
                    withPortCandidates.add(`${schemePrefix}${normAuth}${pClean}`);
                    withPortCandidates.add(`${schemePrefix}${normAuth}${pLower}${qLower}`);
                    withPortCandidates.add(`${normAuth}${pClean}`);
                    withPortCandidates.add(`${normAuth}${pLower}${qLower}`);
                    if (cleanPort) {
                      portlessCandidates.add(`${schemePrefix}${h}${pClean}`);
                      portlessCandidates.add(`${schemePrefix}${h}${pLower}${qLower}`);
                      portlessCandidates.add(`${h}${pClean}`);
                      portlessCandidates.add(`${h}${pLower}${qLower}`);
                    }
                  } else {
                    withPortCandidates.add(`${normAuth}${pClean}`);
                    withPortCandidates.add(`${normAuth}${pLower}${qLower}`);
                    withPortCandidates.add(`https://${normAuth}${pClean}`);
                    withPortCandidates.add(`http://${normAuth}${pClean}`);
                    withPortCandidates.add(`https://${normAuth}${pLower}${qLower}`);
                    withPortCandidates.add(`http://${normAuth}${pLower}${qLower}`);
                    if (cleanPort) {
                      portlessCandidates.add(`${h}${pClean}`);
                      portlessCandidates.add(`${h}${pLower}${qLower}`);
                      portlessCandidates.add(`https://${h}${pClean}`);
                      portlessCandidates.add(`http://${h}${pClean}`);
                      portlessCandidates.add(`https://${h}${pLower}${qLower}`);
                      portlessCandidates.add(`http://${h}${pLower}${qLower}`);
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    const normalizedInput = normalizeLeadingEncodedUrlPrefix(whatwgClean);
    collectUrlForms(normalizedInput);
    if (whatwgClean !== normalizedInput) {
      collectUrlForms(whatwgClean);
    }
    const labelSchemeMatch = /^(?!https?:)([A-Za-z0-9+._-]+):\/\//i.exec(normalizedInput);
    if (
      labelSchemeMatch &&
      (normalizedInput !== whatwgClean || !/^(?:ftp|ftps|wss?):\/\//i.test(normalizedInput))
    ) {
      collectUrlForms(`//${normalizedInput.slice(labelSchemeMatch[0].length)}`);
    }

    for (const hostLower of hostCandidates) {
      if (deps.isBankHost?.(hostLower, whatwgClean)) return true;
    }

    for (const rule of deps.rules) {
      // Locked banking domains are already evaluated by `isBankHost` above so public
      // developer/docs subdomains (e.g. `developer.paypal.com`) stay exempt while explicit
      // user-defined rules still match every subdomain.
      if (rule.locked && rule.id === "locked-default-banking-sites") continue;
      for (const pat of rule.urls) {
        const cleanPat = trimTrailing(pat.trim().toLowerCase(), ".");
        if (
          !cleanPat.includes("://") &&
          !cleanPat.includes("/") &&
          !cleanPat.includes("?") &&
          !cleanPat.includes("#")
        ) {
          const portRuleMatch = /^(\[[^\]]+\]|[^:/?#@]+):(\d+|\*)$/.exec(cleanPat);
          if (portRuleMatch) {
            const patHost = trimTrailing(portRuleMatch[1] ?? "", ".");
            const patPort = portRuleMatch[2] ?? "";
            const patForms =
              patHost.startsWith("[") && patHost.endsWith("]")
                ? expandBracketedIpv6HostForms(patHost)
                : [patHost];
            for (const { host: hostLower, port: inputPort } of hostPortCandidates) {
              if (patPort !== "*" && inputPort !== patPort) continue;
              if (patHost.startsWith("*.")) {
                const suffix = patHost.slice(1);
                if (hostLower === patHost.slice(2) || hostLower.endsWith(suffix)) return true;
              } else if (
                patForms.some((p) => hostLower === p) ||
                (!patHost.startsWith("[") && hostLower.endsWith(`.${patHost}`))
              ) {
                return true;
              }
            }
            continue;
          }
          // Domain-level rule e.g. `bank.example.com`, `*.bank.example.com`, or `[::1]`
          const patForms =
            cleanPat.startsWith("[") && cleanPat.endsWith("]")
              ? expandBracketedIpv6HostForms(cleanPat)
              : [cleanPat];
          for (const hostLower of hostCandidates) {
            if (cleanPat.startsWith("*.")) {
              const suffix = cleanPat.slice(1);
              if (hostLower === cleanPat.slice(2) || hostLower.endsWith(suffix)) return true;
            } else if (
              patForms.some((p) => hostLower === p) ||
              hostLower.endsWith(`.${cleanPat}`)
            ) {
              return true;
            }
          }
          continue;
        }
        const regexes = deps.urlRegExpsFor(pat);
        const allowPortless = !urlPatternHasExplicitPort(pat);
        for (const re of regexes) {
          for (const c of withPortCandidates) {
            if (re.test(c)) return true;
          }
          if (allowPortless) {
            for (const c of portlessCandidates) {
              if (re.test(c)) return true;
            }
          }
        }
      }
    }
    return false;
}
