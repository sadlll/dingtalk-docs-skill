import {
  createDefaultContentAdapterRegistry,
  type ContentAdapterRegistry,
} from "../adapters/registry.js";
import type {
  FlowchartGraph,
  NormalizedBlock,
  Roadmap,
  WhiteboardPreviewSummary,
} from "../adapters/types.js";
import { CliError, type TransportKind } from "../cli/errors.js";
import type { DingTalkHttpClient } from "../transport/http-client.js";
import {
  submitCollabDelta,
  type CollabOperationEnvelope,
  type SubmitCollabDeltaResult,
} from "../transport/ws-client.js";
import {
  readDocumentNode,
  type ReadDocumentNodeResult,
} from "./http-reader.js";
import type { AffectedOpaqueBlockSummary } from "./modes/opaque-risk.js";
import type { BlockLocatorOptions } from "./modes/target.js";

/**
 * 共享文档安全写入管线：
 * 供 append、insert、replace、delete、overwrite、inline、table-style、table-merge 更新模式共同复用。
 *
 * 强制安全执行顺序：
 * 1. 纯 HTTP 读取目标文字文档，获取最新修订版本（Revision）、docKey、accessToken 与规范化块列表
 * 2. 乐观锁校验：声明 requiresExplicitRevision / strictRevisionCheck 的模式提交必须传入 --revision 且强制校验；其余模式可用 --force 跳过前置校验
 * 3. 调用对应更新模式（Update Mode）处理器生成变更计划（OT 操作序列、目标块、新增块、风险评估、回读校验器）
 * 4. --dry-run 门禁：直接返回变更计划，零 WebSocket 建连、零远端写入
 * 5. 模式级写前硬护栏（如 overwrite 的 UNSUPPORTED_OVERWRITE_RISK）
 * 6. --yes 确认门禁：未显式传入 --yes 时拒绝提交，返回 CONFIRMATION_REQUIRED
 * 7. 原生 WebSocket /ws/editing/v3.2 提交 /create -> /s/delta -> ack
 * 8. 纯 HTTP 回读校验。声明 requiresCompactedVerification 的模式收到 ack 后如尚无可核验的压缩快照，返回已提交待核验
 */

export const VALID_UPDATE_MODES = [
  "append",
  "insert",
  "replace",
  "delete",
  "overwrite",
  "inline",
  "table-style",
  "table-merge",
] as const;

export type UpdateMode = (typeof VALID_UPDATE_MODES)[number];
export type InsertPosition = "before" | "after";

export function isUpdateMode(value: string): value is UpdateMode {
  return (VALID_UPDATE_MODES as readonly string[]).includes(value);
}

export interface ImageBlockPreviewMeta {
  name: string;
  width: number;
  height: number;
  size: number;
  alt?: string;
  resourceId?: string;
  src?: string;
}

export interface BlockPreview {
  index?: number;
  blockId: string;
  type: string;
  opaque?: boolean;
  opaqueSubtype?: string;
  opaqueSummary?: string;
  text: string;
  markdown: string;
  image?: ImageBlockPreviewMeta;
  whiteboard?: WhiteboardPreviewSummary;
  flowchart?: FlowchartGraph;
  roadmap?: Roadmap;
}

export interface UpdateRiskSummary {
  level: "low" | "medium" | "high";
  affectsOpaqueBlocks: boolean;
  affectedOpaqueBlocks: Array<
    Pick<AffectedOpaqueBlockSummary, "blockId" | "type"> & Partial<AffectedOpaqueBlockSummary>
  >;
  summary: string;
}

export interface UpdateVerificationContext {
  baseRevision: number;
  ackVersion: number;
}

export interface UpdateVerificationResult {
  ok: boolean;
  checkedBlockIds: string[];
  matchedBlockCount: number;
  reasons: string[];
}

export interface UpdatePrepareBeforeWriteContext {
  httpClient: DingTalkHttpClient;
  current: ReadDocumentNodeResult;
}

export interface UpdatePlan {
  mode: UpdateMode;
  operations: CollabOperationEnvelope[];
  targetBlocks: BlockPreview[];
  addedBlocks: BlockPreview[];
  removedBlocks?: BlockPreview[];
  riskSummary: UpdateRiskSummary;
  /** 当目标节点已与预期结果完全一致时短路返回 no-op（零 WebSocket 连接、不递增修订版本） */
  noOp?: boolean;
  /** 模式级写前阻断错误（例如 overwrite 在未传 --force 时命中保留块），允许 --dry-run 先预览风险，真正提交时阻断 */
  preWriteError?: CliError;
  /** 全部写前门禁（revision / --dry-run / preWriteError / --yes）通过后、WS 提交前的异步准备钩子（如本地 PNG 纯 HTTP 上传） */
  prepareBeforeWrite?: (
    context: UpdatePrepareBeforeWriteContext,
  ) => Promise<void>;
  /** 写后纯 HTTP 回读校验钩子 */
  verifyReadBack(
    readBack: ReadDocumentNodeResult,
    context: UpdateVerificationContext,
  ): UpdateVerificationResult;
  /** 可选模式扩展摘要字段 */
  extraData?: Record<string, unknown>;
}

export interface TableCellCoordinate {
  row: number;
  column: number;
}

export interface UpdatePlanContext extends BlockLocatorOptions {
  nodeId: string;
  current: ReadDocumentNodeResult;
  markdownContent: string;
  contentBaseDir?: string;
  dryRun: boolean;
  force: boolean;
  position?: InsertPosition;
  cell?: TableCellCoordinate;
  redactText?: (text: string) => string;
  generateUuid?: () => string;
}

export interface UpdateModeHandler {
  readonly mode: UpdateMode;
  /** 提交（非 --dry-run 且带 --yes）时是否必须显式传入 --revision */
  readonly requiresExplicitRevision?: boolean;
  /** 传入 --revision 时是否禁止通过 --force 跳过前置版本冲突校验 */
  readonly strictRevisionCheck?: boolean;
  /** 写后是否要求基于覆盖 ack 的压缩快照执行三态核验（verified / pending / WRITE_VERIFICATION_FAILED） */
  readonly requiresCompactedVerification?: boolean;
  /** 缺失 --revision 时的模式展示标签（如 "表格合并（--mode table-merge）"） */
  readonly revisionRequiredLabel?: string;
  /** 提交结果不明确时的防重复动作提示（默认 "避免重复提交"） */
  readonly ambiguousCommitActionLabel?: string;
  plan(context: UpdatePlanContext): UpdatePlan;
}

export class UpdateModeRegistry {
  private readonly handlers = new Map<UpdateMode, UpdateModeHandler>();

  constructor(initialHandlers: readonly UpdateModeHandler[] = []) {
    for (const handler of initialHandlers) {
      this.register(handler);
    }
  }

  public register(handler: UpdateModeHandler): this {
    this.handlers.set(handler.mode, handler);
    return this;
  }

  public get(mode: UpdateMode): UpdateModeHandler | undefined {
    return this.handlers.get(mode);
  }

  public listModes(): UpdateMode[] {
    return [...this.handlers.keys()];
  }

  public getOrThrow(mode: string): UpdateModeHandler {
    const handler = isUpdateMode(mode) ? this.handlers.get(mode) : undefined;
    if (!handler) {
      const supported = this.listModes();
      throw new CliError(
        "INVALID_ARGUMENT",
        `不支持的更新模式（--mode）：${mode || "(空)"}。当前可用模式：${supported.join(", ")}`,
        {
          mode,
          supportedModes: supported,
        },
      );
    }
    return handler;
  }
}

export function toBlockPreview(
  block: NormalizedBlock,
  indexOverride?: number,
): BlockPreview {
  return {
    index: indexOverride ?? block.index,
    blockId: block.blockId,
    type: block.type,
    opaque: block.opaque,
    ...(block.opaqueSubtype ? { opaqueSubtype: block.opaqueSubtype } : {}),
    ...(block.opaqueSummary ? { opaqueSummary: block.opaqueSummary } : {}),
    text: block.text,
    markdown: block.markdown,
  };
}

export interface ExecuteDocumentUpdateOptions extends BlockLocatorOptions {
  nodeId: string;
  mode: UpdateMode;
  markdownContent: string;
  contentBaseDir?: string;
  expectedRevision?: number;
  dryRun: boolean;
  yes: boolean;
  force: boolean;
  position?: InsertPosition;
  cell?: TableCellCoordinate;
  httpClient: DingTalkHttpClient;
  adapterRegistry?: ContentAdapterRegistry;
  /** 可选：测试或调用方覆写模式处理器注册表；省略时通过命中的 ContentAdapter.planUpdate 调度 */
  modeRegistry?: UpdateModeRegistry;
  wsTimeoutMs?: number;
  WebSocketImpl?: typeof WebSocket;
  generateUuid?: () => string;
  /** 写后回读若仍存在未压缩增量（appliedDeltaCount > 0），短暂等待服务端快照压缩的间隔毫秒数（默认 500ms） */
  readBackSettleMs?: number;
  /** 写后等待服务端快照压缩的最大复读次数（默认 2 次；若首次已压缩则 0 次额外等待） */
  readBackMaxSettleRetries?: number;
}

export interface ExecuteDocumentUpdateResult {
  nodeId: string;
  transport: TransportKind;
  data: Record<string, unknown>;
}

function resolveUpdateModeHandler(
  mode: UpdateMode,
  modeRegistry: UpdateModeRegistry | undefined,
  adapterRegistry: ContentAdapterRegistry,
): UpdateModeHandler | undefined {
  if (modeRegistry) {
    return modeRegistry.getOrThrow(mode);
  }
  for (const adapter of adapterRegistry.listAdapters()) {
    const handler = adapter.getUpdateModeHandler?.(mode);
    if (handler) {
      return handler;
    }
  }
  return undefined;
}

export async function executeDocumentUpdate(
  options: ExecuteDocumentUpdateOptions,
): Promise<ExecuteDocumentUpdateResult> {
  const {
    nodeId,
    mode,
    markdownContent,
    contentBaseDir,
    expectedRevision,
    dryRun,
    yes,
    force,
    blockId,
    blockIds,
    startBlockId,
    endBlockId,
    match,
    position,
    cell,
    httpClient,
    adapterRegistry,
    modeRegistry,
    wsTimeoutMs,
    WebSocketImpl,
    generateUuid,
    readBackSettleMs = 500,
    readBackMaxSettleRetries = 2,
  } = options;

  // 0. 解析适配器注册表与模式处理器元数据（若传入自定义 modeRegistry，则尽早暴露无效 --mode）
  const resolvedAdapterRegistry =
    adapterRegistry ?? createDefaultContentAdapterRegistry();
  const initialModeHandler = resolveUpdateModeHandler(
    mode,
    modeRegistry,
    resolvedAdapterRegistry,
  );

  if (cell && mode !== "inline") {
    throw new CliError("INVALID_ARGUMENT", "--row 与 --column 仅适用于 段内更新（--mode inline）的表格单元格替换。");
  }
  if (
    initialModeHandler?.requiresExplicitRevision &&
    !dryRun &&
    yes &&
    expectedRevision === undefined
  ) {
    const modeLabel =
      initialModeHandler.revisionRequiredLabel ?? `更新模式（--mode ${mode}）`;
    throw new CliError(
      "INVALID_ARGUMENT",
      `${modeLabel}提交需要 --revision，请先预检并使用返回的 baseRevision。`,
      { field: "revision" },
    );
  }

  // 0.5 在发起任何网络请求前执行同步 Fail-Fast 预检（如 table-style / table-merge 声明式规则校验、本地 PNG 校验）
  if (mode !== "delete" && mode !== "inline") {
    for (const adapter of resolvedAdapterRegistry.listAdapters()) {
      adapter.preflightUpdateContent?.(markdownContent, { mode, contentBaseDir });
    }
  }

  // 1. 纯 HTTP 读取最新文档节点与权威修订版本（Revision），并解析对应内容适配器
  const current = await readDocumentNode({
    nodeId,
    httpClient,
    registry: resolvedAdapterRegistry,
  });

  const modeHandler =
    current.adapter.getUpdateModeHandler?.(mode, modeRegistry) ?? initialModeHandler;

  // 2. 乐观锁前置修订版本校验
  const strictRevisionCheck = Boolean(modeHandler?.strictRevisionCheck);
  if (
    expectedRevision !== undefined &&
    expectedRevision !== current.revision &&
    (strictRevisionCheck || !force)
  ) {
    throw new CliError(
      "REVISION_CONFLICT",
      `文档修订版本冲突：预期 revision=${expectedRevision}，服务端当前为 ${current.revision}。${strictRevisionCheck ? "请重新读取并预检。" : "请重新读取后再更新，或显式使用 --force 跳过前置版本校验。"}`,
      {
        stage: "pre_check",
        nodeId,
        expectedRevision,
        currentRevision: current.revision,
      },
    );
  }

  // 3. 通过命中的内容适配器（ContentAdapter）计算变更计划，实现读写双向内容类型隔离
  const planContext: UpdatePlanContext = {
    nodeId,
    current,
    markdownContent,
    contentBaseDir,
    dryRun,
    force,
    blockId,
    blockIds,
    startBlockId,
    endBlockId,
    match,
    position,
    cell,
    redactText: (text) => httpClient.redactor.redactString(text),
    generateUuid,
  };

  let plan: UpdatePlan;
  if (current.adapter.planUpdate) {
    plan = current.adapter.planUpdate({
      ...planContext,
      mode,
      modeRegistry,
    });
  } else if (modeRegistry) {
    plan = modeRegistry.getOrThrow(mode).plan(planContext);
  } else {
    throw new CliError(
      "UNSUPPORTED_CONTENT_TYPE",
      `内容适配器（${current.adapter.id}）不支持文档写入更新操作。`,
      {
        nodeId,
        adapterId: current.adapter.id,
        contentType: current.document.rawContentType,
        mode,
      },
    );
  }

  const planBlocks = {
    targetBlocks: plan.targetBlocks,
    addedBlocks: plan.addedBlocks,
    ...(plan.removedBlocks ? { removedBlocks: plan.removedBlocks } : {}),
    ...(plan.removedBlocks?.length ? { removedBlockCount: plan.removedBlocks.length } : {}),
  };

  // 4. --dry-run 预览：返回完整变更计划，零 WS 建连、零远端变更
  if (dryRun) {
    return {
      nodeId,
      transport: "http",
      data: {
        mode: plan.mode,
        dryRun: true,
        applied: false,
        ...(plan.noOp !== undefined ? { noOp: plan.noOp } : {}),
        baseRevision: current.revision,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        forced: force,
        currentBlockCount: current.document.blocks.length,
        ...planBlocks,
        operationCount: plan.operations.length,
        riskSummary: plan.riskSummary,
        ...(plan.extraData ?? {}),
      },
    };
  }

  // 5. 模式级写前阻断护栏（例如 #6 overwrite 命中保留块且未传 --force）
  if (plan.preWriteError) {
    throw plan.preWriteError;
  }

  const requiresCompactedVerification = Boolean(
    modeHandler?.requiresCompactedVerification,
  );

  // 5.5 目标内容/样式已与预期完全一致时短路返回 no-op（零 WebSocket 连接、不递增修订版本）
  if (plan.noOp) {
    return {
      nodeId,
      transport: "http",
      data: {
        mode: plan.mode,
        dryRun: false,
        applied: false,
        noOp: true,
        baseRevision: current.revision,
        newRevision: current.revision,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        forced: force,
        verified: true,
        ...(requiresCompactedVerification ? { verificationStatus: "verified" } : {}),
        ...planBlocks,
        operationCount: 0,
        riskSummary: plan.riskSummary,
        ...(plan.extraData ?? {}),
      },
    };
  }

  // 6. 显式确认门禁（未传 --yes 拒绝建立 WS 或提交写入）
  if (!yes) {
    throw new CliError(
      "CONFIRMATION_REQUIRED",
      "写操作需要显式确认：请先使用 --dry-run 预览变更计划，确认无误后传入 --yes 执行写入。",
      {
        mode: plan.mode,
        nodeId,
        baseRevision: current.revision,
        addedBlockCount: plan.addedBlocks.length,
        ...planBlocks,
        operationCount: plan.operations.length,
        riskSummary: plan.riskSummary,
        ...(requiresCompactedVerification ? plan.extraData : {}),
      },
    );
  }

  // 6.5 门禁全部通过后执行写前异步准备（例如串行纯 HTTP 上传本地 PNG 并回填真实媒体字段）
  if (plan.prepareBeforeWrite) {
    await plan.prepareBeforeWrite({ httpClient, current });
  }

  // 7. 原生 WebSocket 提交增量操作序列
  let wsResult: SubmitCollabDeltaResult;
  try {
    wsResult = await submitCollabDelta({
      collabWsUrl: httpClient.config.collabWsUrl,
      accessToken: current.accessToken,
      docKey: current.docKey,
      contextVersion: current.revision,
      operations: plan.operations,
      redactor: httpClient.redactor,
      timeoutMs: wsTimeoutMs ?? httpClient.config.wsTimeoutMs,
      WebSocketImpl,
    });
  } catch (error) {
    if (
      !requiresCompactedVerification ||
      !(error instanceof CliError) ||
      error.details?.submissionStatus !== "unknown"
    ) {
      throw error;
    }
    const repeatAction = modeHandler?.ambiguousCommitActionLabel ?? "避免重复提交";
    throw new CliError(
      error.errorCode,
      `提交结果不明确。请先用 doc read 回读当前状态，${repeatAction}。${error.message}`,
      { ...error.details, nodeId, mode, baseRevision: current.revision, ...(plan.extraData ?? {}) },
    );
  }

  // 8. 写后自动纯 HTTP 回读。段内更新与表格着色等待覆盖 ack 的压缩快照，再比较目标结构。
  const acknowledgedWrite = {
    mode: plan.mode,
    dryRun: false,
    applied: true,
    baseRevision: current.revision,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    forced: force,
    ackVersion: wsResult.ackVersion,
    ...planBlocks,
    operationCount: plan.operations.length,
    riskSummary: plan.riskSummary,
    ...(plan.extraData ?? {}),
  };
  let readBack: ReadDocumentNodeResult | undefined;
  let readBackError: string | undefined;
  let snapshotCompacted = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      readBack = await readDocumentNode({ nodeId, httpClient, registry: resolvedAdapterRegistry });
      readBackError = undefined;
      snapshotCompacted =
        readBack.appliedDeltaCount === 0 &&
        (!requiresCompactedVerification || readBack.baseVersion >= wsResult.ackVersion);
    } catch (error) {
      if (!requiresCompactedVerification) throw error;
      readBackError = httpClient.redactor.redactString(
        error instanceof Error ? error.message : String(error),
      );
    }
    if (snapshotCompacted || !(attempt < readBackMaxSettleRetries)) break;
    if (readBackSettleMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, readBackSettleMs));
    }
  }

  const verificationSnapshot = {
    ...(readBack ? {
      readBackRevision: readBack.revision,
      readBackBaseVersion: readBack.baseVersion,
      readBackAppliedDeltaCount: readBack.appliedDeltaCount,
    } : {}),
    snapshotCompacted,
  };
  if (!readBack || (requiresCompactedVerification && !snapshotCompacted)) {
    return {
      nodeId,
      transport: "ws",
      data: {
        ...acknowledgedWrite,
        verified: false,
        verificationStatus: "pending",
        message: "已提交，待核验。请先用 doc read 回读压缩快照。",
        verification: {
          ...verificationSnapshot,
          readBackTransport: "http",
          ...(readBackError ? { readBackError } : {}),
        },
      },
    };
  }

  const verificationReasons: string[] = [];
  if (readBack.revision <= current.revision) {
    verificationReasons.push(
      `回读修订版本未递增：写前为 ${current.revision}，回读为 ${readBack.revision}`,
    );
  }
  if (readBack.revision < wsResult.ackVersion) {
    verificationReasons.push(
      `回读修订版本落后于 WS ack：ack=${wsResult.ackVersion}，回读=${readBack.revision}`,
    );
  }

  const modeVerification = plan.verifyReadBack(readBack, {
    baseRevision: current.revision,
    ackVersion: wsResult.ackVersion,
  });
  verificationReasons.push(...modeVerification.reasons);

  if (verificationReasons.length > 0 || !modeVerification.ok) {
    throw new CliError(
      "WRITE_VERIFICATION_FAILED",
      `写后纯 HTTP 回读校验失败：${verificationReasons.join("；") || "回读内容与预期变更不匹配"}`,
      {
        nodeId,
        mode: plan.mode,
        baseRevision: current.revision,
        ackVersion: wsResult.ackVersion,
        ...verificationSnapshot,
        checkedBlockIds: modeVerification.checkedBlockIds,
        matchedBlockCount: modeVerification.matchedBlockCount,
        reasons: verificationReasons,
      },
    );
  }

  return {
    nodeId,
    transport: "ws",
    data: {
      ...acknowledgedWrite,
      newRevision: readBack.revision,
      verified: true,
      ...(requiresCompactedVerification ? { verificationStatus: "verified" } : {}),
      verification: {
        ...verificationSnapshot,
        readBackTransport: "http",
        checkedBlockIds: modeVerification.checkedBlockIds,
        matchedBlockCount: modeVerification.matchedBlockCount,
      },
    },
  };
}
