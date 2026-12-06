export {
  ContractMismatchError,
  ContractNotReadyError,
  InvariantViolationError,
} from "./helpers/errors.ts";

export {
  CONTRACT_TARGETS,
  REPO_ROOT,
  assertContractExports,
  assertFileExists,
  probeContractTarget,
  probeTargetModule,
  type ContractTargetKey,
  type ContractTargetSpec,
} from "./helpers/contractProbe.ts";

export {
  createE2eSandbox,
  escapeToRootPrefix,
  probeCapabilities,
  type E2eSandbox,
  type HostCapabilities,
  type TlsCertBundle,
} from "./helpers/sandbox.ts";

export {
  bwrapForOptionalPart,
  bwrapRequired,
  probeTestBwrap,
  requireBwrap,
  type BwrapAvailability,
} from "../helpers/bwrap.ts";

export { measureCpuTime, type CpuTimed } from "./helpers/cpuTime.ts";

export {
  spawnAstraCli,
  spawnNodeScript,
  type CliRunOptions,
  type CliRunResult,
} from "./helpers/cliClient.ts";

export {
  daemonAddressFor,
  startDaemonClient,
  type DaemonAddress,
  type DaemonFraming,
  type DaemonHandle,
  type DaemonStartOptions,
} from "./helpers/daemonClient.ts";

export {
  openSseStream,
  pairAndSignInStation,
  requestHttpJson,
  requestLocalApi,
  requestStation,
  startTestStation,
  type HttpRequestOptions,
  type HttpResponse,
  type SseEvent,
  type SseStreamHandle,
  type StationAuthSession,
  type StationInstanceLike,
  type StationPairedDevice,
  type StationStartOverrides,
  type TestStationHandle,
} from "./helpers/httpClients.ts";

export {
  JsonRpcError,
  createLoopbackHttpMcpServer,
  createMcpHttpClient,
  createMcpStdioClient,
  createTestMcpHub,
  type McpClientHandle,
  type McpHubLike,
  type McpInitializeResult,
  type McpResourceDescriptor,
  type McpResourceReadResult,
  type McpToolCallResult,
  type McpToolDescriptor,
} from "./helpers/mcpClients.ts";

export {
  createLocalTestHttpServer,
  createLoopbackOpenAiServer,
  type LocalHttpRequestHandler,
  type RecordedHttpRequest,
  type TestHttpServerHandle,
} from "./helpers/testHttpServer.ts";

export {
  createTestDryRunner,
  loadPathsModule,
  loadSecretsModule,
  loadSemanticBridgeModule,
  openTestActionLog,
  openTestMemory,
  openTestStore,
  runTestMicroSandbox,
  type ActionChainProofLike,
  type ActionChainVerificationLike,
  type ActionLogLike,
  type CausalDryRunResultLike,
  type CausalDryRunnerLike,
  type HerStoreLike,
  type MemoryRecordLike,
  type MemoryStoreLike,
  type MicroSandboxResultLike,
  type PathsModuleLike,
  type SecretsModuleLike,
  type SemanticBridgeModuleLike,
} from "./helpers/core.ts";

export {
  assertExcerptsStoredWhole,
  assertFileMode,
  assertLocalOnlyFailClosed,
  assertMcpToolPrefix,
  assertNoSecretsInOutput,
  assertSanitizedOutboundPayload,
  assertValidResolutionTier,
  assertZeroAiCalls,
} from "./helpers/assertions.ts";
