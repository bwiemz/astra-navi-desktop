export interface CommittedFormalAttestationCheck {
  readonly ok: boolean;
  readonly attestationPath: string;
  readonly pluginsChecked: number;
  readonly failures: readonly string[];
}

export function verifyCommittedFormalAttestation(options?: {
  readonly repoRoot?: string;
}): Promise<CommittedFormalAttestationCheck>;
