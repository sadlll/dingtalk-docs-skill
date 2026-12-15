/**
 * dingtalk-docs-skill（dtdoc）公共模块导出边界，供下游文档读写模块与外部集成复用。
 */

export {
  ADOC_RAW_CONTENT_TYPE,
  CALLOUT_ALERT_BGCOLORS,
  CALLOUT_ALERT_TYPES,
  DEFAULT_MAX_LOCAL_PNG_BYTES,
  FORMULA_PLUGIN_TYPE,
  TEXT_DIAGRAM_PLUGIN_TYPE,
  WHITEBOARD_FENCE_LANGUAGES,
  WHITEBOARD_PLUGIN_TYPE,
  adocContentAdapter,
  applyUploadedImageResult,
  buildCalloutMetadata,
  createWhiteboardCardNode,
  extractWhiteboardSummaryLabels,
  formatOpaquePlaceholder,
  getElementAttrs,
  getElementChildren,
  inspectLocalPngFile,
  isJsonMlElement,
  isWhiteboardFenceLanguage,
  markdownToAdoc,
  markdownToAdocBlocks,
  normalizeAdocBody,
  parseAndValidateWhiteboardSpec,
  parseMarkdownInlines,
  preflightLocalImagesInMarkdown,
  renderAdocMarkdown,
  resolveCalloutAlertType,
  verifyUploadedImagesInReadBack,
  verifyWhiteboardPluginPart,
  type CalloutAlertType,
  type InspectedLocalPng,
  type MarkdownToAdocOptions,
  type MarkdownToAdocResult,
  type NormalizeAdocOptions,
  type NormalizedWhiteboardSpec,
  type ParseMarkdownInlinesOptions,
  type ParsedMarkdownImage,
  type PendingLocalImage,
  type WhiteboardEdgeSpec,
  type WhiteboardGroupSpec,
  type WhiteboardLaneSpec,
  type WhiteboardLayout,
  type WhiteboardNodeKind,
  type WhiteboardNodeSpec,
  type WhiteboardPreviewSummary,
  type WhiteboardSpec,
  type WhiteboardStageSpec,
} from "./adapters/adoc/index.js";
export {
  ContentAdapterRegistry,
  createDefaultContentAdapterRegistry,
} from "./adapters/registry.js";
export type {
  AdapterParseInput,
  AdapterUpdatePlanInput,
  AlidocsPackage,
  AlidocsPackagePart,
  ContentAdapter,
  FlowchartEdge,
  FlowchartGraph,
  FlowchartLane,
  FlowchartNode,
  FlowchartNodeType,
  JsonMlElement,
  JsonMlNode,
  NormalizedBlock,
  NormalizedDocument,
  PluginPartInit,
  RawDeltaEntry,
  RenderMarkdownOptions,
  TableCellMetadata,
  TableMetadata,
} from "./adapters/types.js";
export { PlaywrightLoginProvider } from "./auth/playwright-login-provider.js";
export {
  buildCookieHeader,
  deleteWebSession,
  extractDocAtoken,
  extractXsrfToken,
  hasAuthCookie,
  loadWebSession,
  parseCookieHeader,
  registerSessionSecrets,
  saveWebSession,
} from "./auth/session-store.js";
export type {
  LoginProvider,
  LoginProviderContext,
  ResolvedWebSession,
  SessionCookie,
  StoredWebSession,
  WebSessionSource,
} from "./auth/types.js";
export {
  CliError,
  ERROR_EXIT_CODES,
  getExitCodeForError,
  type CliErrorResponse,
  type CliResponse,
  type CliSuccessResponse,
  type ErrorCode,
  type TransportKind,
} from "./cli/errors.js";
export {
  runCli,
  type CliDependencies,
  type CliRunResult,
  type OutputWriter,
  type StdinInput,
} from "./cli/run-cli.js";
export {
  DEFAULT_ALIDOCS_BASE_URL,
  DEFAULT_COLLAB_BASE_URL,
  DEFAULT_COLLAB_WS_URL,
  DEFAULT_LOGIN_TIMEOUT_MS,
  DEFAULT_WS_TIMEOUT_MS,
  getDefaultConfigDir,
  resolveRuntimeConfig,
  type RuntimeConfig,
} from "./config/runtime.js";
export {
  foldDocumentDeltas,
  type AnyDeltaOperationValue,
  type DeltaOperationEnvelope,
  type DeltaOperationValue,
  type FoldDeltasInput,
  type FoldDeltasResult,
  type InitWePluginOperationValue,
  type PluginDeltaOperationValue,
  type SetDataPluginOperationValue,
} from "./doc/delta-folder.js";
export {
  readDocumentNode,
  readDocumentNodeMetadata,
  type ReadDocumentNodeMetadataResult,
  type ReadDocumentNodeOptions,
  type ReadDocumentNodeResult,
} from "./doc/http-reader.js";
export {
  appendUpdateModeHandler,
  createDefaultUpdateModeRegistry,
  deleteUpdateModeHandler,
  inlineUpdateModeHandler,
  insertUpdateModeHandler,
  overwriteUpdateModeHandler,
  replaceUpdateModeHandler,
  UpdateModeRegistry,
  type AffectedOpaqueBlockSummary,
  type OverwriteRiskSummary,
} from "./doc/modes/index.js";
export { parseNodeRef, type ParsedNodeRef } from "./doc/node-ref.js";
export {
  executeDocumentRename,
  MAX_DOCUMENT_TITLE_LENGTH,
  validateAndNormalizeDocumentTitle,
  type ExecuteDocumentRenameOptions,
  type ExecuteDocumentRenameResult,
} from "./doc/rename-pipeline.js";
export {
  executeDocumentUpdate,
  isUpdateMode,
  toBlockPreview,
  VALID_UPDATE_MODES,
  type BlockPreview,
  type ExecuteDocumentUpdateOptions,
  type ExecuteDocumentUpdateResult,
  type ImageBlockPreviewMeta,
  type InsertPosition,
  type UpdateMode,
  type UpdateModeHandler,
  type UpdatePlan,
  type UpdatePlanContext,
  type UpdatePrepareBeforeWriteContext,
  type UpdateRiskSummary,
  type UpdateVerificationContext,
  type UpdateVerificationResult,
} from "./doc/update-pipeline.js";
export {
  extractSensitiveCookieValues,
  SecretRedactor,
  type CookieNameValue,
} from "./security/redaction.js";
export { isPlainObject } from "./utils/guards.js";
export {
  runLiveSmoke,
  type LiveSmokeOptions,
  type LiveSmokeReport,
  type LiveSmokeRunResult,
  type LiveSmokeStepResult,
} from "./smoke/live-smoke.js";
export {
  buildTempSmokeTitle,
  runLiveWriteSmoke,
  type LiveWriteSmokeOptions,
  type LiveWriteSmokeRenameSummary,
  type LiveWriteSmokeReport,
  type LiveWriteSmokeRunResult,
} from "./smoke/live-write-smoke.js";
export {
  CHROME_USER_AGENT,
  DingTalkHttpClient,
  type AuthProbeResult,
  type DingTalkHttpClientOptions,
  type HttpRequestOptions,
  type RawHttpRequestOptions,
} from "./transport/http-client.js";
export {
  signOssV1Request,
  uploadLocalPngToDingTalk,
  type UploadLocalPngInput,
  type UploadedPngMediaResult,
} from "./transport/oss-image-uploader.js";
export {
  COLLAB_OT_ALG,
  COLLAB_WS_PATH,
  submitCollabDelta,
  type CollabOperationEnvelope,
  type SubmitCollabDeltaOptions,
  type SubmitCollabDeltaResult,
} from "./transport/ws-client.js";
