/** Thrown when a sealed column holds plaintext or a ciphertext that belongs to another row. */
export class SealedFieldRejectedError extends Error {
  readonly code = "SEALED_FIELD_REJECTED" as const;
  readonly context: string;
  constructor(context: string, why: "plaintext" | "foreign", cause?: unknown) {
    super(
      why === "plaintext"
        ? `Rejected an unencrypted value in encrypted column "${context}": it was not written by this store (an older version or tampering).`
        : `Rejected an encrypted value in "${context}" that does not belong to that row or column.`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = "SealedFieldRejectedError";
    this.context = context;
  }
}
