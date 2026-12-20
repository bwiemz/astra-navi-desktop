import type { SettingsBridge } from "../../../shared/settings.ts";
import type {
  Slip39GenerateRequest,
  SovereignRecoveryStatusView,
} from "../../../shared/v80SovereignRecoveryIpc.ts";
import type { Slip39GenerationResult } from "../../../core/slip39Recovery.ts";

/**
 * Interactive controller for Settings -> *Sovereign Recovery & PQC Transport* (Phase v8.0 Track 1).
 *
 * Strictly uses `document.createElement` / `textContent` / `replaceChildren` (zero unsafe DOM HTML sinks).
 */

export interface SovereignRecoveryPanelHandle {
  refreshStatus(): Promise<void>;
}

function presetToRequest(preset: string, passphrase: string): Slip39GenerateRequest {
  if (preset === "2of3-multi-custody") {
    return {
      groupThreshold: 2,
      groups: [
        { label: "Home Safe", memberThreshold: 1, memberCount: 1 },
        { label: "Family", memberThreshold: 2, memberCount: 3 },
        { label: "Friends", memberThreshold: 2, memberCount: 3 },
      ],
      passphrase,
      iterationExponent: 0,
      extendable: true,
      secretSource: "current-recovery-key",
    };
  }
  if (preset === "1of1-single-group-2of3") {
    return {
      groupThreshold: 1,
      groups: [{ label: "Primary Shamir Group", memberThreshold: 2, memberCount: 3 }],
      passphrase,
      iterationExponent: 0,
      extendable: true,
      secretSource: "current-recovery-key",
    };
  }
  return {
    groupThreshold: 2,
    groups: [
      { label: "Personal Vault", memberThreshold: 1, memberCount: 1 },
      { label: "Trusted Circle", memberThreshold: 2, memberCount: 3 },
    ],
    passphrase,
    iterationExponent: 0,
    extendable: true,
    secretSource: "current-recovery-key",
  };
}

export function mountSovereignRecoveryPanel(
  bridge: Pick<SettingsBridge, "sovereignRecovery">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): SovereignRecoveryPanelHandle | null {
  const doc = options.doc ?? document;
  const root = doc.getElementById("sovereign-recovery-root");
  const api = bridge.sovereignRecovery;
  if (!root || !api) return null;

  const badgeEl = doc.getElementById("sovereign-pqc-badge");
  const summaryEl = doc.getElementById("sovereign-status-summary");
  const stationTlsStatusEl = doc.getElementById("sovereign-station-tls-status");
  const stationStrictPqcEl = doc.getElementById(
    "sovereign-station-strict-pqc",
  ) as HTMLInputElement | null;
  const transportsEl = doc.getElementById("sovereign-transports-list");
  const diagBtn = doc.getElementById("sovereign-pqc-diag-btn") as HTMLButtonElement | null;
  const refreshBtn = doc.getElementById("sovereign-refresh-btn") as HTMLButtonElement | null;
  const diagOutEl = doc.getElementById("sovereign-pqc-diag-output");

  const anlifePassEl = doc.getElementById("sovereign-anlife-passphrase") as HTMLInputElement | null;
  const anlifePathEl = doc.getElementById("sovereign-anlife-path") as HTMLInputElement | null;
  const anlifeExportBtn = doc.getElementById("sovereign-anlife-export-btn") as HTMLButtonElement | null;
  const anlifeVerifyBtn = doc.getElementById("sovereign-anlife-verify-btn") as HTMLButtonElement | null;
  const anlifeStatusEl = doc.getElementById("sovereign-anlife-status");

  const slipBackupStatusEl = doc.getElementById("sovereign-slip39-backup-status");
  const presetEl = doc.getElementById("sovereign-slip39-preset") as HTMLSelectElement | null;
  const slipPassEl = doc.getElementById("sovereign-slip39-passphrase") as HTMLInputElement | null;
  const genBtn = doc.getElementById("sovereign-slip39-generate-btn") as HTMLButtonElement | null;
  const loadQuorumBtn = doc.getElementById(
    "sovereign-slip39-load-quorum-btn",
  ) as HTMLButtonElement | null;
  const genStatusEl = doc.getElementById("sovereign-slip39-gen-status");
  const shardsListEl = doc.getElementById("sovereign-slip39-shards-list");
  const restoreInputEl = doc.getElementById(
    "sovereign-slip39-restore-input",
  ) as HTMLTextAreaElement | null;
  const newPassEl = doc.getElementById(
    "sovereign-slip39-new-passphrase",
  ) as HTMLInputElement | null;
  const verifyBtn = doc.getElementById("sovereign-slip39-verify-btn") as HTMLButtonElement | null;
  const restoreBtn = doc.getElementById("sovereign-slip39-restore-btn") as HTMLButtonElement | null;
  const redeemBtn = doc.getElementById("sovereign-slip39-redeem-btn") as HTMLButtonElement | null;
  const restoreStatusEl = doc.getElementById("sovereign-slip39-restore-status");

  let lastGenerated: Slip39GenerationResult | null = null;

  const renderStatus = (view: SovereignRecoveryStatusView): void => {
    const pqcReady = view.pqcTls.tlsHybridGroupSupported && view.pqcTls.fips203MlKem768Supported;
    if (badgeEl) {
      badgeEl.className = pqcReady ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-err";
      badgeEl.textContent = pqcReady
        ? `${view.pqcTls.requiredGroup} · ${view.pqcTls.minVersion} Active`
        : "PQC TLS Runtime Unavailable";
    }
    if (summaryEl) {
      summaryEl.textContent =
        `Runtime: Node ${view.pqcTls.nodeVersion} (OpenSSL ${view.pqcTls.opensslVersion}) · ` +
        `Archive: ${view.anlifeSchema} (${view.anlifeCipherSuite}, ${view.mlKemCiphertextBytes} B ML-KEM-768 ct) · ` +
        `SLIP-0039: ${view.slip39WordlistCount} words (zero cloud escrow).`;
    }
    if (stationStrictPqcEl) {
      stationStrictPqcEl.checked = view.stationTls.strictPqcOnly === true;
    }
    if (stationTlsStatusEl) {
      const st = view.stationTls;
      stationTlsStatusEl.textContent =
        `Mode: ${st.modeLabel} · Curve: ${st.ecdhCurve} · ` +
        `Live connections: PQC=${st.pqcConnections}, Classical TLS 1.3=${st.classicalTls13Connections}, ` +
        `Rejected=${st.rejectedConnections}` +
        (st.lastNegotiatedGroup ? ` · Last negotiated group: ${st.lastNegotiatedGroup}` : "");
    }
    if (slipBackupStatusEl) {
      const b = view.slip39Backup;
      if (b && view.slip39BackupValid !== false) {
        slipBackupStatusEl.textContent =
          `Active vault SLIP-0039 shard backup verified on disk (${b.groupThreshold}-of-${b.groupCount} groups, ` +
          `ID #${b.identifier}, fingerprint ${b.fingerprintSha256.slice(0, 16)}…, created ${b.createdAt}, ` +
          `independent of your standalone recovery key, zero secret bytes stored).`;
      } else if (view.slip39BackupStale === true) {
        slipBackupStatusEl.textContent =
          "Previous SLIP-0039 shard backup no longer matches the active vault key slot (e.g. after vault key rotation or legacy slot replacement). Generate fresh shards while unlocked.";
      } else {
        slipBackupStatusEl.textContent =
          "No SLIP-0039 shard backup recorded for the active vault yet. Generate shards while the vault is unlocked (preserves your existing recovery key).";
      }
    }
    if (transportsEl) {
      transportsEl.replaceChildren(
        ...view.transports.map((t) => {
          const card = doc.createElement("div");
          card.className = "mcp-card";
          const head = doc.createElement("div");
          head.className = "mcp-head";
          const title = doc.createElement("strong");
          title.textContent = t.transport;
          const b = doc.createElement("span");
          b.className = "mcp-badge mcp-badge-ok";
          b.textContent = `${t.minVersion} · Fail-Closed`;
          head.append(title, b);
          const meta = doc.createElement("p");
          meta.className = "why";
          meta.textContent = `Group: ${t.ecdhCurve} · Pre-transmit DER SHA-256 pinning: ${t.preTransmitCertPinning ? "Enforced" : "Off"}`;
          card.append(head, meta);
          return card;
        }),
      );
    }
    if (view.lastDiagnostic && diagOutEl) {
      const d = view.lastDiagnostic;
      diagOutEl.textContent =
        `${d.ok ? "PASS" : "FAIL"} — Negotiated ${d.negotiatedProtocol ?? "none"} / ${d.negotiatedGroup ?? "none"} ` +
        `(${d.negotiatedCipher ?? "unknown"}), ClientHello ${d.clientHelloBytes} B across ${d.segmentsSent} segments ` +
        `(${d.fragmentedSegmentBytes} B/seg), classical downgrade rejected: ${d.classicalDowngradeRejected ? "YES" : "NO"} ` +
        `(${d.latencyMs} ms). ${d.guidance}`;
    }
  };

  const renderGeneratedShards = (gen: Slip39GenerationResult): void => {
    if (!shardsListEl) return;
    shardsListEl.replaceChildren(
      ...gen.groups.map((grp) => {
        const card = doc.createElement("div");
        card.className = "mcp-card";
        card.dataset["slip39Group"] = String(grp.groupIndex);
        const head = doc.createElement("div");
        head.className = "mcp-head";
        const title = doc.createElement("strong");
        title.textContent = `${grp.label} (${grp.memberThreshold}-of-${grp.memberCount})`;
        const b = doc.createElement("span");
        b.className = "mcp-badge mcp-badge-ok";
        b.textContent = `RS1024 · ID #${gen.identifier}`;
        head.append(title, b);
        card.append(head);

        for (const share of grp.shares) {
          const row = doc.createElement("p");
          row.className = "why";
          row.dataset["slip39Share"] = `${grp.groupIndex}:${share.memberIndex}`;
          const label = doc.createElement("strong");
          label.textContent = `Share ${share.memberIndex + 1}/${grp.memberCount} (${share.wordCount} words): `;
          const code = doc.createElement("code");
          code.textContent = share.mnemonic;
          row.append(label, code);
          card.append(row);
        }
        return card;
      }),
    );
  };

  const refreshStatus = async (): Promise<void> => {
    try {
      const view = await api.status();
      renderStatus(view);
    } catch (err: unknown) {
      if (summaryEl) {
        summaryEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  refreshBtn?.addEventListener("click", () => {
    void refreshStatus();
  });

  stationStrictPqcEl?.addEventListener("change", async () => {
    const strictPqcOnly = stationStrictPqcEl.checked;
    if (stationTlsStatusEl) {
      stationTlsStatusEl.textContent = strictPqcOnly
        ? "Switching Station to strict PQC-only (X25519MLKEM768)…"
        : "Switching Station to phone-compatible Hybrid PQC TLS 1.3…";
    }
    try {
      const view = await api.setStationStrictPqcOnly({ strictPqcOnly });
      renderStatus(view);
    } catch (err: unknown) {
      stationStrictPqcEl.checked = !strictPqcOnly;
      if (stationTlsStatusEl) {
        stationTlsStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  diagBtn?.addEventListener("click", async () => {
    if (diagOutEl) diagOutEl.textContent = "Running live fragmented X25519MLKEM768 ClientHello diagnostic…";
    try {
      const d = await api.runPqcDiagnostic({ segmentSizeBytes: 700 });
      if (diagOutEl) {
        diagOutEl.textContent =
          `${d.ok ? "PASS" : "FAIL"} — Negotiated ${d.negotiatedProtocol ?? "none"} / ${d.negotiatedGroup ?? "none"} ` +
          `(${d.negotiatedCipher ?? "unknown"}), ClientHello ${d.clientHelloBytes} B across ${d.segmentsSent} segments ` +
          `(${d.fragmentedSegmentBytes} B/seg), classical downgrade rejected: ${d.classicalDowngradeRejected ? "YES" : "NO"} ` +
          `(${d.latencyMs} ms). ${d.guidance}`;
      }
    } catch (err: unknown) {
      if (diagOutEl) {
        diagOutEl.textContent = `Diagnostic error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  });

  anlifeExportBtn?.addEventListener("click", async () => {
    const passphrase = anlifePassEl?.value ?? "";
    const outputPath = anlifePathEl?.value.trim() || undefined;
    if (anlifeStatusEl) anlifeStatusEl.textContent = "Exporting hybrid X25519 + ML-KEM-768 .anlife v2 archive…";
    try {
      const res = await api.anlifeExportHybrid({
        passphrase,
        ...(outputPath ? { outputPath } : {}),
      });
      if (!anlifeStatusEl) return;
      if (res.ok) {
        if (anlifePathEl && !anlifePathEl.value.trim()) anlifePathEl.value = res.summary.outputPath;
        anlifeStatusEl.textContent =
          `Exported hybrid .anlife v2 (${res.summary.cipherSuite}, ${res.summary.mlKemCiphertextBytes} B ML-KEM-768 ct, ` +
          `${res.summary.compressedBytes} B total, SHA-256 ${res.summary.manifestSha256.slice(0, 16)}…) to ${res.summary.outputPath}.`;
      } else if (res.canceled) {
        anlifeStatusEl.textContent = "Hybrid .anlife export canceled.";
      } else {
        anlifeStatusEl.textContent = res.error;
      }
    } catch (err: unknown) {
      if (anlifeStatusEl) {
        anlifeStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  anlifeVerifyBtn?.addEventListener("click", async () => {
    const passphrase = anlifePassEl?.value ?? "";
    const inputPath = anlifePathEl?.value.trim() || undefined;
    if (anlifeStatusEl) anlifeStatusEl.textContent = "Verifying hybrid .anlife v2 archive…";
    try {
      const res = await api.anlifeVerifyHybrid({
        passphrase,
        ...(inputPath ? { inputPath } : {}),
      });
      if (!anlifeStatusEl) return;
      if (res.ok) {
        anlifeStatusEl.textContent =
          `Verified ${res.schema} (${res.cipherSuite}, PQC hybrid: ${res.pqcHybrid ? "YES" : "legacy"}, ` +
          `ML-KEM-768 ct: ${res.mlKemCiphertextBytes} B, SHA-256 ${res.manifestSha256.slice(0, 16)}…, ` +
          `${res.counts.coreFacts} core / ${res.counts.episodicEvents} episodic / ${res.counts.semanticNotes} notes).`;
      } else if (res.canceled) {
        anlifeStatusEl.textContent = "Verification canceled.";
      } else {
        anlifeStatusEl.textContent = res.error;
      }
    } catch (err: unknown) {
      if (anlifeStatusEl) {
        anlifeStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  genBtn?.addEventListener("click", async () => {
    const preset = presetEl?.value || "2of2-family-friends";
    const passphrase = slipPassEl?.value ?? "";
    if (genStatusEl) genStatusEl.textContent = "Generating two-level SLIP-0039 Shamir shards in RAM…";
    try {
      const res = await api.slip39Generate(presetToRequest(preset, passphrase));
      if (!res.ok) {
        if (genStatusEl) genStatusEl.textContent = res.error;
        return;
      }
      lastGenerated = res.result;
      renderGeneratedShards(res.result);
      if (slipBackupStatusEl) {
        const b = res.backupMetadata;
        slipBackupStatusEl.textContent =
          `Active vault recovery key backed up by ${b.groupThreshold}-of-${b.groupCount} SLIP-0039 shards ` +
          `(ID #${b.identifier}, fingerprint ${b.fingerprintSha256.slice(0, 16)}…, created ${b.createdAt}, zero secret bytes stored).`;
      }
      if (genStatusEl) {
        genStatusEl.textContent =
          `Generated ${res.result.groupThreshold}-of-${res.result.groupCount} group SLIP-0039 shards ` +
          `for active vault recovery key (${res.result.secretBits}-bit secret, fingerprint ${res.result.masterSecretFingerprintSha256.slice(0, 16)}…, ` +
          `zero cloud escrow).`;
      }
    } catch (err: unknown) {
      if (genStatusEl) {
        genStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  loadQuorumBtn?.addEventListener("click", () => {
    if (!lastGenerated || !restoreInputEl) {
      if (restoreStatusEl) restoreStatusEl.textContent = "Generate SLIP-0039 shards first.";
      return;
    }
    const picked: string[] = [];
    for (const grp of lastGenerated.groups.slice(0, lastGenerated.groupThreshold)) {
      for (const sh of grp.shares.slice(0, grp.memberThreshold)) {
        picked.push(sh.mnemonic);
      }
    }
    restoreInputEl.value = picked.join("\n");
    if (restoreStatusEl) {
      restoreStatusEl.textContent = `Loaded exact ${picked.length}-share threshold quorum into test-restore box.`;
    }
  });

  verifyBtn?.addEventListener("click", async () => {
    const lines = (restoreInputEl?.value ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      if (restoreStatusEl) restoreStatusEl.textContent = "Paste one or more SLIP-0039 share mnemonics first.";
      return;
    }
    let validCount = 0;
    const errors: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const check = await api.slip39VerifyShare(line);
      if (check.valid) validCount += 1;
      else errors.push(`Line ${i + 1}: ${check.error ?? check.errorCode ?? "invalid"}`);
    }
    if (restoreStatusEl) {
      restoreStatusEl.textContent =
        errors.length === 0
          ? `RS1024 checksum verified for all ${validCount}/${lines.length} share(s).`
          : `Verified ${validCount}/${lines.length} share(s). Errors: ${errors.join("; ")}`;
    }
  });

  restoreBtn?.addEventListener("click", async () => {
    const mnemonics = (restoreInputEl?.value ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const passphrase = slipPassEl?.value ?? "";
    if (restoreStatusEl) restoreStatusEl.textContent = "Testing two-level SLIP-0039 Shamir reconstruction…";
    try {
      const res = await api.slip39TestRestore({
        mnemonics,
        passphrase,
        ...(lastGenerated
          ? { expectedFingerprintSha256: lastGenerated.masterSecretFingerprintSha256 }
          : {}),
      });
      if (!restoreStatusEl) return;
      if (res.ok) {
        const matchNote =
          res.matchesExpected === true
            ? " (exact fingerprint match!)"
            : res.matchesExpected === false
              ? " (passphrase or secret differs from generated fingerprint)"
              : "";
        restoreStatusEl.textContent =
          `RESTORE OK (unlocks real vault: ${res.unlocksRealVault ? "YES" : "NO"}) — Reconstructed ${res.recoveredBits}-bit vault recovery key from ${res.usedSharesCount} share(s) ` +
          `across ${res.usedGroupsCount}/${res.groupCount} group(s), fingerprint ${res.fingerprintSha256.slice(0, 16)}…${matchNote}`;
      } else {
        restoreStatusEl.textContent = `RESTORE REFUSED (${res.errorCode}): ${res.error}`;
      }
    } catch (err: unknown) {
      if (restoreStatusEl) {
        restoreStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  redeemBtn?.addEventListener("click", async () => {
    const mnemonics = (restoreInputEl?.value ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const passphrase = slipPassEl?.value ?? "";
    const newPassphrase = newPassEl?.value ?? "";
    if (mnemonics.length === 0) {
      if (restoreStatusEl) {
        restoreStatusEl.textContent = "Paste your SLIP-0039 share mnemonics before redeeming vault access.";
      }
      return;
    }
    if (restoreStatusEl) {
      restoreStatusEl.textContent = "Redeeming SLIP-0039 shards to unlock and recover encrypted vault…";
    }
    try {
      const res = await api.slip39RecoverVault({
        mnemonics,
        passphrase,
        ...(newPassphrase.length > 0 ? { newPassphrase } : {}),
      });
      if (!restoreStatusEl) return;
      if (res.ok) {
        if (newPassEl) newPassEl.value = "";
        restoreStatusEl.textContent =
          `VAULT RECOVERED via SLIP-0039 (unlocked: ${res.unlocked ? "YES" : "relaunching"}, ` +
          `OS keyring rebound: ${res.reboundToKeyring ? "YES" : "NO"}, ` +
          `new passphrase bound: ${res.passphraseSet ? "YES" : "NO"}).`;
        void refreshStatus();
      } else {
        restoreStatusEl.textContent = `VAULT RECOVERY REFUSED (${res.errorCode}): ${res.error}`;
      }
    } catch (err: unknown) {
      if (restoreStatusEl) {
        restoreStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  if (options.autoLoad !== false) {
    void refreshStatus();
  }

  return { refreshStatus };
}
