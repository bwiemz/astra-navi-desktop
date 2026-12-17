export interface WingetResolvedHash {
  sha256: string;
  matchedFile: string | null;
  resolved: boolean;
}

export interface UpdateWingetManifestOptions {
  rootDir?: string;
  outDir?: string;
  version?: string;
  checksumsPath?: string;
  checksumsText?: string;
  repoSlug?: string;
  packageFamilyName?: string;
  x64NsisSha256?: string;
  arm64NsisSha256?: string;
  x64MsixSha256?: string;
  x64MsixSignatureSha256?: string;
  arm64MsixSha256?: string;
  arm64MsixSignatureSha256?: string;
  requireAllHashes?: boolean;
  dryRun?: boolean;
}

export interface UpdateWingetManifestResult {
  ok: true;
  dryRun: boolean;
  version: string;
  msixQuad: string;
  outDir: string;
  writtenFiles: string[];
  hashes: {
    x64Nsis: WingetResolvedHash;
    arm64Nsis: WingetResolvedHash;
    x64Msix: WingetResolvedHash;
    x64MsixSig: WingetResolvedHash;
    arm64Msix: WingetResolvedHash;
    arm64MsixSig: WingetResolvedHash;
  };
  files: Record<
    | "AstraNavi.Desktop.yaml"
    | "AstraNavi.Desktop.installer.yaml"
    | "AstraNavi.Desktop.locale.en-US.yaml",
    string
  >;
}

export declare const WINGET_HASH_PLACEHOLDERS: Readonly<{
  x64Nsis: string;
  arm64Nsis: string;
  x64Msix: string;
  x64MsixSignature: string;
  arm64Msix: string;
  arm64MsixSignature: string;
}>;

export declare function parseSha256Sums(text: string): Map<string, string>;

export declare function buildWingetManifestFiles(input: {
  version: string;
  repoSlug?: string;
  packageFamilyName?: string;
  checksums?: Map<string, string>;
  x64NsisSha256?: string;
  arm64NsisSha256?: string;
  x64MsixSha256?: string;
  x64MsixSignatureSha256?: string;
  arm64MsixSha256?: string;
  arm64MsixSignatureSha256?: string;
  requireAllHashes?: boolean;
}): {
  version: string;
  msixQuad: string;
  repoSlug: string;
  hashes: UpdateWingetManifestResult["hashes"];
  files: UpdateWingetManifestResult["files"];
};

export declare function updateWingetManifests(
  options?: UpdateWingetManifestOptions,
): Promise<UpdateWingetManifestResult>;
