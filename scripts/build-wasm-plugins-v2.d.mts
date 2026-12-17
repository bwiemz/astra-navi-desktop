export function resolveHostWasmtime(): string | null;

export function smokeWasmPluginsV2(options?: {
  readonly stagingRoot?: string;
  readonly wasmtimeBin?: string;
}): Promise<
  Array<{
    readonly plugin: string;
    readonly ok: boolean;
    readonly detail?: string;
  }>
>;
