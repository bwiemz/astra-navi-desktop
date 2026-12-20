import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { redactDataImageUris } from "../continuity.ts";
import {
  CrossDeviceConfirmationRequiredError,
  CrossDeviceNotImplementedError,
  CrossDevicePolicyError,
  CrossDeviceValidationError,
  sanitizeOutboundPayload,
  type CrossDeviceApprovalToken,
  type CrossDeviceDispatcher,
} from "../crossDevice.ts";
import type { CameraBorrowPurpose } from "../phone.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  exceedsJsonDepth,
  field,
  publicView,
  readBinary,
  readJson,
  readJsonWithLimit,
  Refusal,
  sendJson,
  type Tally,
} from "./httpShared.ts";
import {
  CAMERA_NONCE_RE,
  CAMERA_PURPOSES,
  CAMERA_REQUEST_ID_RE,
  COMMAND_NONCE_RE,
  COMMAND_NONCE_TTL_MS,
  MAX_CAMERA_JSON_BYTES,
  MAX_CAMERA_UPLOAD_BYTES,
  MAX_COMMAND_NONCES,
  MAX_PENDING_CAMERA_REQUESTS,
  PNG_MAGIC,
  type CameraUploadWaitResult,
  type CameraWaiter,
  type PendingCameraRequest,
  type StationDeps,
  type StationEvent,
  type StoredDevice,
} from "./types.ts";

export interface CommandCameraHost {
  readonly deps: StationDeps;
  readonly defaultCrossDevice: CrossDeviceDispatcher;
  readonly says: Tally;
  readonly commandNonces: Map<string, number>;
  readonly pendingCameraRequests: Map<string, PendingCameraRequest>;
  readonly cameraWaiters: Map<string, CameraWaiter>;
  now(): number;
  requireOwnerRole(device: StoredDevice): void;
  requireFreshAuth(request: IncomingMessage, device: StoredDevice): void;
  broadcast(event: StationEvent): void;
  broadcastToTarget(event: StationEvent, targetDeviceId?: string, ownerOnly?: boolean): void;
}

function resolveCrossDevice(host: CommandCameraHost): CrossDeviceDispatcher {
  const configured =
    typeof host.deps.crossDevice === "function"
      ? host.deps.crossDevice()
      : host.deps.crossDevice;
  return configured ?? host.defaultCrossDevice;
}

function claimCommandNonce(
  commandNonces: Map<string, number>,
  deviceId: string,
  rawNonce: unknown,
  now: number,
): void {
  if (rawNonce === undefined || rawNonce === null || rawNonce === "") return;
  if (typeof rawNonce !== "string" || !COMMAND_NONCE_RE.test(rawNonce.trim())) {
    throw new Refusal(400, "Command nonce must be 8-128 safe characters.");
  }
  for (const [k, exp] of commandNonces) {
    if (exp <= now) commandNonces.delete(k);
  }
  const key = `${deviceId}:${rawNonce.trim()}`;
  if (commandNonces.has(key)) {
    throw new Refusal(409, "Duplicate command nonce rejected.");
  }
  while (commandNonces.size >= MAX_COMMAND_NONCES) {
    const oldest = commandNonces.keys().next().value;
    if (oldest) commandNonces.delete(oldest);
    else break;
  }
  commandNonces.set(key, now + COMMAND_NONCE_TTL_MS);
}

export async function handleCommandRoute(
  host: CommandCameraHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  host.requireFreshAuth(request, device);
  const now = host.now();
  if (host.says.over(device.id, now)) {
    throw new Refusal(429, "That is a lot of commands. Give her a minute.");
  }
  host.says.add(device.id, now);

  const body = await readJson(request);
  if (exceedsJsonDepth(body)) {
    throw new Refusal(400, "Command payload exceeds maximum nesting depth.");
  }
  const rawCommand = field(body, "command");
  const command = typeof rawCommand === "string" ? rawCommand.trim() : "";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(command)) {
    throw new Refusal(400, "Give a valid cross-device command name.");
  }
  const rawArgs = field(body, "args") ?? field(body, "params");
  if (
    rawArgs !== undefined &&
    (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
  ) {
    throw new Refusal(400, "Command args must be a plain object.");
  }
  const args = (rawArgs as Record<string, unknown> | undefined) ?? {};
  claimCommandNonce(
    host.commandNonces,
    device.id,
    field(body, "nonce") ?? field(body, "idempotencyKey"),
    now,
  );

  if (host.deps.onCommand) {
    const outcome = await host.deps.onCommand({
      command,
      args,
      device: publicView(device),
    });
    if (!outcome.ok) {
      throw new Refusal(
        400,
        withoutSecrets(redactDataImageUris(outcome.error ?? "Command failed.")),
      );
    }
    const commandId = outcome.commandId ?? randomUUID();
    host.broadcastToTarget(
      {
        type: "command-progress",
        commandId,
        command,
        status: "completed",
      },
      undefined,
      true,
    );
    const sanitizedResult =
      outcome.result !== undefined ? sanitizeOutboundPayload(outcome.result) : undefined;
    sendJson(response, 202, {
      ok: true,
      commandId,
      command,
      status: "completed",
      ...(sanitizedResult !== undefined ? { result: sanitizedResult } : {}),
    });
    return;
  }

  const rawApprovalToken = field(body, "approvalToken");
  const approvalToken =
    rawApprovalToken !== undefined
      ? (rawApprovalToken as CrossDeviceApprovalToken)
      : undefined;
  const rawTaskId = field(body, "taskId");
  const taskId = typeof rawTaskId === "string" && rawTaskId.trim() ? rawTaskId.trim() : undefined;
  const rawGrantId = field(body, "grantId");
  const grantId =
    typeof rawGrantId === "string" && rawGrantId.trim() ? rawGrantId.trim() : undefined;

  const dispatcher = resolveCrossDevice(host);
  try {
    const receipt = await dispatcher.dispatchCommand({
      command,
      params: args,
      deviceId: device.id,
      deviceName: device.name,
      role: device.role ?? "owner",
      userId: device.userId,
      authSource: "paired_device",
      ...(approvalToken !== undefined ? { approvalToken } : {}),
      ...(taskId ? { taskId } : {}),
      ...(grantId ? { grantId } : {}),
    });
    if ((command === "chat" || command === "say") && typeof args["text"] === "string") {
      const spokenText = args["text"].trim();
      if (spokenText) {
        host.broadcast({ type: "said", text: spokenText, from: device.name });
      }
    }
    host.broadcastToTarget(
      {
        type: "command-progress",
        commandId: receipt.commandId,
        command: receipt.command,
        status: "completed",
      },
      undefined,
      true,
    );
    sendJson(response, 202, {
      ok: true,
      commandId: receipt.commandId,
      command: receipt.command,
      status: receipt.status,
      ...(receipt.result !== undefined ? { result: receipt.result } : {}),
    });
  } catch (error) {
    if (error instanceof CrossDeviceConfirmationRequiredError) {
      sendJson(response, 409, {
        ok: false,
        confirmationRequired: true,
        approvalToken: error.approvalToken,
        approvalId: error.approvalId,
        actionDigest: error.actionDigest,
        command: error.command,
        summary: error.summary,
        expiresAt: error.expiresAt,
        error: error.message,
      });
      return;
    }
    if (error instanceof CrossDeviceNotImplementedError) {
      throw new Refusal(501, error.message);
    }
    if (error instanceof CrossDevicePolicyError) {
      throw new Refusal(403, error.message);
    }
    if (error instanceof CrossDeviceValidationError) {
      throw new Refusal(400, error.message);
    }
    throw new Refusal(
      400,
      withoutSecrets(redactDataImageUris(error instanceof Error ? error.message : String(error))),
    );
  }
}

export function pendingCameraRequestsFor(
  host: Pick<CommandCameraHost, "pendingCameraRequests" | "now">,
  deviceId: string,
): {
  requestId: string;
  nonce: string;
  purpose: CameraBorrowPurpose;
  facing?: "back" | "front";
  expiresAt: number;
}[] {
  const now = host.now();
  const visible: {
    requestId: string;
    nonce: string;
    purpose: CameraBorrowPurpose;
    facing?: "back" | "front";
    expiresAt: number;
  }[] = [];
  for (const [id, entry] of host.pendingCameraRequests) {
    if (entry.expiresAt <= now) {
      host.pendingCameraRequests.delete(id);
      continue;
    }
    if (entry.deviceId === "local" || entry.deviceId === deviceId) {
      visible.push({
        requestId: entry.requestId,
        nonce: entry.nonce,
        purpose: entry.purpose,
        ...(entry.facing ? { facing: entry.facing } : {}),
        expiresAt: entry.expiresAt,
      });
    }
  }
  return visible;
}

export function createCameraRequest(
  host: Pick<CommandCameraHost, "pendingCameraRequests" | "now" | "broadcastToTarget">,
  input: {
    purpose: CameraBorrowPurpose;
    facing?: "back" | "front";
    timeoutMs?: number;
    deviceId?: string;
  },
): {
  requestId: string;
  nonce: string;
  purpose: CameraBorrowPurpose;
  facing?: "back" | "front";
  expiresAt: number;
} {
  const now = host.now();
  for (const [id, entry] of host.pendingCameraRequests) {
    if (entry.expiresAt <= now) host.pendingCameraRequests.delete(id);
  }
  while (host.pendingCameraRequests.size >= MAX_PENDING_CAMERA_REQUESTS) {
    const oldest = host.pendingCameraRequests.keys().next().value;
    if (oldest) host.pendingCameraRequests.delete(oldest);
    else break;
  }
  const timeoutMs =
    input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs)
      ? Math.max(5_000, Math.min(120_000, Math.trunc(input.timeoutMs)))
      : 60_000;
  const requestId = randomBytes(16).toString("base64url");
  const nonce = randomBytes(16).toString("base64url");
  const expiresAt = now + timeoutMs;
  const entry: PendingCameraRequest = {
    requestId,
    nonce,
    deviceId: input.deviceId ?? "local",
    purpose: input.purpose,
    ...(input.facing ? { facing: input.facing } : {}),
    expiresAt,
  };
  host.pendingCameraRequests.set(requestId, entry);
  host.broadcastToTarget(
    {
      type: "camera-request",
      requestId,
      nonce,
      purpose: entry.purpose,
      ...(entry.facing ? { facing: entry.facing } : {}),
      expiresAt,
    },
    entry.deviceId,
    true,
  );
  return {
    requestId,
    nonce,
    purpose: entry.purpose,
    ...(entry.facing ? { facing: entry.facing } : {}),
    expiresAt,
  };
}

export function cancelCameraRequest(
  host: Pick<CommandCameraHost, "pendingCameraRequests" | "cameraWaiters" | "broadcastToTarget">,
  requestId: string,
  reason = "Cancelled on phone.",
): boolean {
  const pending = host.pendingCameraRequests.get(requestId);
  if (!pending) return false;
  host.pendingCameraRequests.delete(requestId);
  const waiter = host.cameraWaiters.get(requestId);
  if (waiter) {
    host.cameraWaiters.delete(requestId);
    clearTimeout(waiter.timer);
    waiter.cleanup?.();
    waiter.resolve({ cancelled: true, requestId, reason });
  }
  host.broadcastToTarget({ type: "camera-gone", requestId, reason: "cancelled" }, undefined, true);
  return true;
}

export function waitForCameraUpload(
  host: Pick<CommandCameraHost, "pendingCameraRequests" | "cameraWaiters" | "broadcastToTarget">,
  requestId: string,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<CameraUploadWaitResult> {
  if (signal?.aborted) {
    host.pendingCameraRequests.delete(requestId);
    host.broadcastToTarget({ type: "camera-gone", requestId, reason: "cancelled" }, undefined, true);
    return Promise.resolve({ cancelled: true, requestId, reason: "Aborted on desktop." });
  }
  return new Promise((resolve, reject) => {
    const clamped = Math.max(1000, Math.min(120_000, Math.trunc(timeoutMs)));
    const onAbort = (): void => {
      host.cameraWaiters.delete(requestId);
      clearTimeout(timer);
      host.pendingCameraRequests.delete(requestId);
      host.broadcastToTarget({ type: "camera-gone", requestId, reason: "cancelled" }, undefined, true);
      resolve({ cancelled: true, requestId, reason: "Aborted on desktop." });
    };
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      cleanup();
      host.cameraWaiters.delete(requestId);
      host.pendingCameraRequests.delete(requestId);
      host.broadcastToTarget({ type: "camera-gone", requestId, reason: "expired" }, undefined, true);
      reject(new Error(`Timed out waiting for phone camera upload (${requestId}).`));
    }, clamped);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    host.cameraWaiters.set(requestId, { resolve, reject, timer, cleanup });
  });
}

export function handleCameraPendingRoute(
  host: CommandCameraHost,
  response: ServerResponse,
  device: StoredDevice,
): void {
  host.requireOwnerRole(device);
  sendJson(response, 200, {
    requests: pendingCameraRequestsFor(host, device.id),
  });
}

export async function handleCameraCancelRoute(
  host: CommandCameraHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const body = await readJson(request);
  const requestId = String(field(body, "requestId") ?? "").trim();
  const rawReason = field(body, "reason");
  const reason =
    typeof rawReason === "string" && rawReason.trim()
      ? withoutSecrets(redactDataImageUris(rawReason.trim())).slice(0, 160)
      : "Declined on phone.";
  const pending = requestId ? host.pendingCameraRequests.get(requestId) : undefined;
  if (
    !pending ||
    !CAMERA_REQUEST_ID_RE.test(requestId) ||
    (pending.deviceId !== device.id && pending.deviceId !== "local")
  ) {
    throw new Refusal(404, "That camera request is no longer waiting.");
  }
  cancelCameraRequest(host, requestId, reason);
  sendJson(response, 200, { ok: true, requestId, cancelled: true });
}

export async function handleCameraRequestRoute(
  host: CommandCameraHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const body = await readJson(request);
  const purpose = String(field(body, "purpose") ?? "").trim();
  if (!CAMERA_PURPOSES.has(purpose)) {
    throw new Refusal(
      400,
      "Camera request purpose must be document_scan, two_factor_qr, or snapshot.",
    );
  }
  const rawFacing = field(body, "facing");
  if (rawFacing !== undefined && rawFacing !== "back" && rawFacing !== "front") {
    throw new Refusal(400, "Camera facing must be back or front.");
  }
  const rawTimeout = field(body, "timeoutMs");
  const created = createCameraRequest(host, {
    purpose: purpose as CameraBorrowPurpose,
    ...(rawFacing ? { facing: rawFacing } : {}),
    ...(typeof rawTimeout === "number" ? { timeoutMs: rawTimeout } : {}),
    deviceId: device.id,
  });
  sendJson(response, 202, {
    ok: true,
    requestId: created.requestId,
    nonce: created.nonce,
    purpose: created.purpose,
    expiresAt: created.expiresAt,
  });
}

export async function handleCameraUploadRoute(
  host: CommandCameraHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const contentType =
    (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  let requestId: string;
  let suppliedNonce: string | undefined;
  let mimeType: string;
  let imageBytes: Buffer;

  if (contentType === "application/json") {
    const body = await readJsonWithLimit(request, MAX_CAMERA_JSON_BYTES);
    requestId = String(field(body, "requestId") ?? "").trim();
    const rawNonce = field(body, "nonce");
    if (rawNonce !== undefined && rawNonce !== null && rawNonce !== "") {
      suppliedNonce = typeof rawNonce === "string" ? rawNonce.trim() : "__invalid__";
    }
    mimeType = String(field(body, "mimeType") ?? "").trim().toLowerCase();
    if (mimeType !== "image/jpeg" && mimeType !== "image/png") {
      throw new Refusal(415, "Only image/jpeg and image/png camera uploads are allowed.");
    }
    const rawB64 = field(body, "dataBase64");
    if (typeof rawB64 !== "string" || !rawB64.trim()) {
      throw new Refusal(400, "Missing camera image dataBase64 payload.");
    }
    const cleanedB64 = rawB64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedB64) || cleanedB64.length % 4 === 1) {
      throw new Refusal(400, "Malformed base64 camera payload.");
    }
    imageBytes = Buffer.from(cleanedB64, "base64");
  } else if (contentType === "image/jpeg" || contentType === "image/png") {
    const headerId = request.headers["x-camera-request-id"];
    requestId = typeof headerId === "string" ? headerId.trim() : "";
    const headerNonce = request.headers["x-camera-nonce"];
    if (typeof headerNonce === "string" && headerNonce.trim()) {
      suppliedNonce = headerNonce.trim();
    }
    mimeType = contentType;
    imageBytes = await readBinary(request, MAX_CAMERA_UPLOAD_BYTES);
  } else {
    throw new Refusal(
      415,
      "Camera upload requires application/json, image/jpeg, or image/png.",
    );
  }

  if (imageBytes.length === 0) {
    throw new Refusal(400, "Camera upload payload is empty.");
  }
  if (imageBytes.length > MAX_CAMERA_UPLOAD_BYTES) {
    throw new Refusal(413, "Camera image exceeds the 4 MiB upload limit.");
  }

  const isJpeg =
    mimeType === "image/jpeg" &&
    imageBytes.length >= 3 &&
    imageBytes[0] === 0xff &&
    imageBytes[1] === 0xd8 &&
    imageBytes[2] === 0xff;
  const isPng =
    mimeType === "image/png" &&
    imageBytes.length >= 8 &&
    imageBytes.subarray(0, 8).equals(PNG_MAGIC);
  if (!isJpeg && !isPng) {
    throw new Refusal(415, "Uploaded camera bytes do not match image/jpeg or image/png.");
  }

  const now = host.now();
  const pending =
    requestId && CAMERA_REQUEST_ID_RE.test(requestId)
      ? host.pendingCameraRequests.get(requestId)
      : undefined;
  if (
    !pending ||
    pending.expiresAt <= now ||
    (pending.deviceId !== device.id && pending.deviceId !== "local")
  ) {
    if (pending && pending.expiresAt <= now) {
      host.pendingCameraRequests.delete(requestId);
    }
    throw new Refusal(400, "Unknown, expired, or already-used camera requestId.");
  }
  if (suppliedNonce !== undefined) {
    const expectedBuf = Buffer.from(pending.nonce, "utf8");
    const actualBuf = CAMERA_NONCE_RE.test(suppliedNonce)
      ? Buffer.from(suppliedNonce, "utf8")
      : Buffer.alloc(0);
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new Refusal(400, "Camera request nonce mismatch.");
    }
  }

  // Consume single-use request atomically before dispatching to listeners.
  host.pendingCameraRequests.delete(requestId);
  const typedMime = mimeType as "image/jpeg" | "image/png";

  const waiter = host.cameraWaiters.get(requestId);
  if (waiter) {
    host.cameraWaiters.delete(requestId);
    clearTimeout(waiter.timer);
    waiter.cleanup?.();
    waiter.resolve({
      cancelled: false,
      requestId,
      mimeType: typedMime,
      data: imageBytes,
      deviceId: device.id,
      deviceName: device.name,
    });
  }

  await host.deps.onCameraUpload?.({
    requestId,
    mimeType: typedMime,
    data: imageBytes,
    device: publicView(device),
  });

  host.broadcastToTarget(
    {
      type: "camera-ready",
      requestId,
      mimeType: typedMime,
      bytes: imageBytes.length,
    },
    undefined,
    true,
  );
  host.broadcastToTarget(
    {
      type: "camera-gone",
      requestId,
      reason: "completed",
    },
    undefined,
    true,
  );

  sendJson(response, 200, {
    ok: true,
    requestId,
    mimeType: typedMime,
    bytes: imageBytes.length,
  });
}
