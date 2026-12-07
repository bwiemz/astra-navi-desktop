import type { QrMatrix } from "../../../core/qrCode.ts";
import {
  TAILSCALE_MESH_WIZARD_ROOT_ID,
  type PrivateMeshDiscoveryResult,
  type PrivateMeshKind,
  type TailscaleMeshWizardApi,
} from "../../../shared/tailscaleMesh.ts";

/**
 * Standalone, strictly text-only DOM (`textContent` only, zero raw HTML injection sinks)
 * Guided Tailscale / WireGuard Private Mesh Setup Wizard targeting `#tailscale-mesh-wizard-root`.
 *
 * Never edits `settings.html` or `settings.ts`; Phase 1 integration mounts this module in 1 line.
 */

export interface WizardDomElement {
  className: string;
  textContent: string | null;
  hidden: boolean;
  disabled?: boolean;
  type?: string;
  value?: string;
  placeholder?: string;
  dataset: Record<string, string | undefined>;
  setAttribute(name: string, value: string): void;
  appendChild(node: WizardDomElement): WizardDomElement;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface WizardDomDocument {
  createElement(tag: string): WizardDomElement;
  createElementNS(ns: string, tag: string): WizardDomElement;
  getElementById?(id: string): WizardDomElement | null;
}

export interface TailscaleMeshWizardHandle {
  refresh(): Promise<void>;
  unmount(): void;
}

function getDoc(): WizardDomDocument | null {
  const doc = (globalThis as { document?: WizardDomDocument }).document;
  return doc ?? null;
}

function el(
  doc: WizardDomDocument,
  tag: string,
  className?: string,
  text?: string,
): WizardDomElement {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function appendAll(parent: WizardDomElement, children: readonly WizardDomElement[]): void {
  for (const child of children) parent.appendChild(child);
}

function renderQrMatrixSvg(
  doc: WizardDomDocument,
  container: WizardDomElement,
  matrix: QrMatrix,
): void {
  const svgNs = "http://www.w3.org/2000/svg";
  const quiet = 4;
  const total = matrix.size + quiet * 2;
  const svg = doc.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", `0 0 ${total} ${total}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "QR code for certificate-pinned Private Mesh pairing");

  const bg = doc.createElementNS(svgNs, "rect");
  bg.setAttribute("width", String(total));
  bg.setAttribute("height", String(total));
  bg.setAttribute("fill", "#ffffff");
  svg.appendChild(bg);

  const parts: string[] = [];
  for (let r = 0; r < matrix.size; r += 1) {
    const row = matrix.modules[r];
    if (!row) continue;
    for (let c = 0; c < matrix.size; c += 1) {
      if (row[c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  const path = doc.createElementNS(svgNs, "path");
  path.setAttribute("d", parts.join(""));
  path.setAttribute("fill", "#11162a");
  svg.appendChild(path);

  container.textContent = "";
  container.appendChild(svg);
}

function formatFingerprintPreview(fp: string | null): string {
  if (!fp) return "Not available (start Astra Station first)";
  return `${fp.slice(0, 12)}…${fp.slice(-12)} (64-hex SHA-256 pinned)`;
}

/**
 * Mounts the Guided Tailscale / WireGuard Private Mesh Setup Wizard inside `container`
 * (typically `#tailscale-mesh-wizard-root`). Safe against XSS: uses `textContent` only.
 */
export interface MountTailscaleMeshWizardOptions {
  /** Whether to immediately invoke `api.discover()` on mount. Defaults to `true`. */
  autoDiscover?: boolean;
}

export function mountTailscaleMeshWizard(
  container: WizardDomElement | null,
  api: TailscaleMeshWizardApi,
  docOverride?: WizardDomDocument,
  options?: MountTailscaleMeshWizardOptions,
): TailscaleMeshWizardHandle {
  const doc = docOverride ?? getDoc();
  if (!container || !doc) {
    return {
      refresh: async () => undefined,
      unmount: () => undefined,
    };
  }
  const autoDiscover = options?.autoDiscover !== false;

  let disposed = false;
  let lastDiscovery: PrivateMeshDiscoveryResult | null = null;

  const root = el(doc, "section", "mesh-wizard");
  root.setAttribute("aria-label", "Private Mesh Setup Wizard (Tailscale / WireGuard)");

  const heading = el(doc, "h3", "mesh-wizard-title", "Private Mesh Remote Access (Tailscale / WireGuard)");
  const lead = el(
    doc,
    "p",
    "mesh-wizard-lead",
    "Reach Astra away from home over your private tailnet or WireGuard tunnel with mandatory 64-hex SHA-256 TLS certificate pinning. Raw 100.64.0.0/10 subnet trust is never enabled.",
  );

  const summaryBox = el(doc, "div", "mesh-wizard-summary");
  const statusLine = el(
    doc,
    "p",
    "mesh-wizard-status",
    autoDiscover
      ? "Checking local private mesh interfaces…"
      : 'Click "Scan mesh interfaces" to check local Tailscale / WireGuard interfaces.',
  );
  statusLine.setAttribute("role", "status");
  const fpLine = el(doc, "p", "mesh-wizard-fp", "Certificate pin: —");
  const ifaceList = el(doc, "ul", "mesh-wizard-ifaces");
  const guideList = el(doc, "ol", "mesh-wizard-guide");
  appendAll(summaryBox, [statusLine, fpLine, ifaceList, guideList]);

  const controls = el(doc, "div", "mesh-wizard-controls");
  const scanBtn = el(doc, "button", "quiet", "Scan mesh interfaces");
  scanBtn.type = "button";
  scanBtn.dataset["action"] = "scan";

  const meshLabel = el(doc, "label", "mesh-wizard-label", "Mesh type");
  const meshSelect = el(doc, "select", "mesh-wizard-select");
  meshSelect.setAttribute("aria-label", "Private mesh type");
  const optTs = el(doc, "option", undefined, "Tailscale (100.64.0.0/10 or *.ts.net)");
  optTs.value = "tailscale";
  const optWg = el(doc, "option", undefined, "WireGuard (private wg* tunnel IP)");
  optWg.value = "wireguard";
  appendAll(meshSelect, [optTs, optWg]);
  meshSelect.value = "tailscale";
  meshLabel.appendChild(meshSelect);

  const addrLabel = el(doc, "label", "mesh-wizard-label", "Station HTTPS mesh endpoint");
  const addrInput = el(doc, "input", "mesh-wizard-input");
  addrInput.type = "url";
  addrInput.value = "";
  addrInput.placeholder = "https://100.64.x.y:47821 or https://my-pc.tailnet.ts.net:47821";
  addrInput.setAttribute("aria-label", "Station HTTPS mesh endpoint");
  addrLabel.appendChild(addrInput);

  const btnRow = el(doc, "div", "mesh-wizard-actions");
  const validateBtn = el(doc, "button", "quiet", "Validate pinned endpoint");
  validateBtn.type = "button";
  validateBtn.dataset["action"] = "validate";
  const pairBtn = el(doc, "button", "primary", "Generate pinned mesh QR & link");
  pairBtn.type = "button";
  pairBtn.dataset["action"] = "pair";
  appendAll(btnRow, [scanBtn, validateBtn, pairBtn]);

  const feedback = el(doc, "p", "mesh-wizard-feedback", "");
  feedback.setAttribute("role", "status");

  const pairingBox = el(doc, "div", "mesh-wizard-pairing");
  pairingBox.hidden = true;
  const qrHolder = el(doc, "div", "mesh-wizard-qr");
  const codeLine = el(doc, "p", "mesh-wizard-code", "");
  const linkPre = el(doc, "pre", "mesh-wizard-link", "");
  appendAll(pairingBox, [qrHolder, codeLine, linkPre]);

  appendAll(controls, [meshLabel, addrLabel, btnRow, feedback, pairingBox]);
  appendAll(root, [heading, lead, summaryBox, controls]);

  container.textContent = "";
  container.appendChild(root);

  const renderDiscovery = (info: PrivateMeshDiscoveryResult): void => {
    if (disposed) return;
    lastDiscovery = info;
    if (info.detected) {
      const tsState = info.tailscaleRunning
        ? "Tailscale running"
        : info.tailscaleInstalled
          ? `Tailscale installed (${info.tailscaleBackendState ?? "idle"})`
          : "Tailscale CLI not installed";
      statusLine.textContent = `Detected ${info.recommendedEndpoints.length} private mesh endpoint(s). ${tsState}.`;
    } else {
      statusLine.textContent =
        "No Tailscale (100.64.0.0/10) or WireGuard (wg*) interface detected yet.";
    }
    fpLine.textContent = `Certificate pin: ${formatFingerprintPreview(info.certFingerprintSha256)}`;

    ifaceList.textContent = "";
    for (const rec of info.recommendedEndpoints) {
      const li = el(doc, "li", "mesh-wizard-iface-item");
      const pick = el(doc, "button", "quiet", `Use ${rec.label}`);
      pick.type = "button";
      pick.addEventListener("click", () => {
        meshSelect.value = rec.mesh;
        addrInput.value = rec.addr;
        feedback.textContent = `Selected ${rec.addr} (${rec.mesh}).`;
      });
      li.appendChild(pick);
      ifaceList.appendChild(li);
    }

    guideList.textContent = "";
    for (const step of info.guidanceSteps) {
      guideList.appendChild(el(doc, "li", undefined, step));
    }

    if (!(addrInput.value ?? "").trim() && info.recommendedEndpoints[0]) {
      meshSelect.value = info.recommendedEndpoints[0].mesh;
      addrInput.value = info.recommendedEndpoints[0].addr;
    }
  };

  const refresh = async (): Promise<void> => {
    if (disposed) return;
    scanBtn.disabled = true;
    statusLine.textContent = "Scanning local Tailscale / WireGuard interfaces…";
    try {
      const info = await api.discover();
      renderDiscovery(info);
    } catch (error) {
      if (!disposed) {
        statusLine.textContent =
          error instanceof Error ? error.message : "Could not inspect private mesh interfaces.";
      }
    } finally {
      if (!disposed) scanBtn.disabled = false;
    }
  };

  const onScanClick = (): void => {
    void refresh();
  };

  const onValidateClick = (): void => {
    const mesh: PrivateMeshKind = meshSelect.value === "wireguard" ? "wireguard" : "tailscale";
    const addr = (addrInput.value ?? "").trim();
    validateBtn.disabled = true;
    feedback.textContent = "Validating endpoint and TLS certificate pin…";
    const knownFp = lastDiscovery?.certFingerprintSha256?.trim() ?? "";
    void api
      .validate(
        knownFp
          ? { addr, mesh, certFingerprintSha256: knownFp }
          : { addr, mesh, useStationFingerprint: true },
      )
      .then((res) => {
        if (disposed) return;
        if (res.ok) {
          feedback.textContent = `Valid pinned ${res.mesh} endpoint: ${res.normalizedAddr} (SHA-256 ${res.certFingerprintSha256.slice(0, 12)}…${res.certFingerprintSha256.slice(-8)}).`;
        } else {
          feedback.textContent = `Blocked (${res.code}): ${res.reason}`;
        }
      })
      .catch((error: unknown) => {
        if (!disposed) {
          feedback.textContent =
            error instanceof Error ? error.message : "Validation failed.";
        }
      })
      .finally(() => {
        if (!disposed) validateBtn.disabled = false;
      });
  };

  const onPairClick = (): void => {
    const mesh: PrivateMeshKind = meshSelect.value === "wireguard" ? "wireguard" : "tailscale";
    const addr = (addrInput.value ?? "").trim();
    pairBtn.disabled = true;
    pairingBox.hidden = true;
    feedback.textContent = "Generating certificate-pinned mesh pairing link…";
    void api
      .createPairing({ addr, mesh })
      .then((res) => {
        if (disposed) return;
        if (!res.ok) {
          feedback.textContent = `Cannot pair (${res.code}): ${res.reason}`;
          return;
        }
        renderQrMatrixSvg(doc, qrHolder, res.qrMatrix);
        const until = new Date(res.expiresAt).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        });
        codeLine.textContent = `One-time code ${res.code.slice(0, 3)} ${res.code.slice(3)} · valid until ${until} · TLS pin ${res.certFingerprintSha256.slice(0, 12)}…`;
        linkPre.textContent = res.deepLink;
        pairingBox.hidden = false;
        feedback.textContent = `Ready. Scan QR or open the astranavi://pair-mesh link on your phone (${res.mesh}).`;
      })
      .catch((error: unknown) => {
        if (!disposed) {
          feedback.textContent =
            error instanceof Error ? error.message : "Could not generate pairing link.";
        }
      })
      .finally(() => {
        if (!disposed) pairBtn.disabled = false;
      });
  };

  const onFieldEdit = (): void => {
    pairingBox.hidden = true;
    feedback.textContent = "";
  };

  meshSelect.addEventListener("change", onFieldEdit);
  addrInput.addEventListener("input", onFieldEdit);
  scanBtn.addEventListener("click", onScanClick);
  validateBtn.addEventListener("click", onValidateClick);
  pairBtn.addEventListener("click", onPairClick);

  if (autoDiscover) {
    void refresh();
  }

  return {
    refresh,
    unmount: () => {
      if (disposed) return;
      disposed = true;
      meshSelect.removeEventListener("change", onFieldEdit);
      addrInput.removeEventListener("input", onFieldEdit);
      scanBtn.removeEventListener("click", onScanClick);
      validateBtn.removeEventListener("click", onValidateClick);
      pairBtn.removeEventListener("click", onPairClick);
      container.textContent = "";
    },
  };
}

/** Convenience helper targeting `#tailscale-mesh-wizard-root` by default. */
export function mountTailscaleMeshWizardById(
  api: TailscaleMeshWizardApi,
  rootId = TAILSCALE_MESH_WIZARD_ROOT_ID,
  options?: MountTailscaleMeshWizardOptions,
): TailscaleMeshWizardHandle {
  const doc = getDoc();
  const container = doc?.getElementById ? doc.getElementById(rootId) : null;
  return mountTailscaleMeshWizard(container, api, doc ?? undefined, options);
}
