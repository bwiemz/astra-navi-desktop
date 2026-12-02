export class ContractNotReadyError extends Error {
  readonly contractName: string;
  readonly targetPath: string;
  readonly detail: string;

  constructor(contractName: string, targetPath: string, detail: string) {
    super(`[CONTRACT MISSING] ${contractName} (${targetPath}): ${detail}`);
    this.name = "ContractNotReadyError";
    this.contractName = contractName;
    this.targetPath = targetPath;
    this.detail = detail;
  }
}

export class ContractMismatchError extends Error {
  readonly contractName: string;
  readonly targetPath: string;
  readonly detail: string;

  constructor(contractName: string, targetPath: string, detail: string) {
    super(`[CONTRACT MISMATCH] ${contractName} (${targetPath}): ${detail}`);
    this.name = "ContractMismatchError";
    this.contractName = contractName;
    this.targetPath = targetPath;
    this.detail = detail;
  }
}

export class InvariantViolationError extends Error {
  readonly invariant: string;

  constructor(invariant: string, detail: string) {
    super(`[INVARIANT VIOLATION] ${invariant}: ${detail}`);
    this.name = "InvariantViolationError";
    this.invariant = invariant;
  }
}
