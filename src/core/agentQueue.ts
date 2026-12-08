import {
  AgentQueueManager as AgentQueueManagerImpl,
  setDefaultWorkspaceWorkflowRuntime as setDefaultWorkspaceWorkflowRuntimeImpl,
} from "./agentQueueCore.ts";

export * from "./agentQueueCore.ts";
export const AgentQueueManager = AgentQueueManagerImpl;
export type AgentQueueManager = AgentQueueManagerImpl;
export const setDefaultWorkspaceWorkflowRuntime = setDefaultWorkspaceWorkflowRuntimeImpl;
export { registerWorkspaceWorkflowSubsystem } from "./workflowRunner.ts";
