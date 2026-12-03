/**
 * dingtalk-docs-skill（dtdoc）公共模块导出边界，供下游文档读写模块与外部集成复用。
 */

export { PlaywrightLoginProvider } from "./auth/playwright-login-provider.js";
export {
  buildCookieHeader,
  deleteWebSession,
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
} from "./cli/run-cli.js";
export {
  DEFAULT_ALIDOCS_BASE_URL,
  DEFAULT_COLLAB_BASE_URL,
  DEFAULT_COLLAB_WS_URL,
  DEFAULT_LOGIN_TIMEOUT_MS,
  getDefaultConfigDir,
  resolveRuntimeConfig,
  type RuntimeConfig,
} from "./config/runtime.js";
export { SecretRedactor } from "./security/redaction.js";
export {
  CHROME_USER_AGENT,
  DingTalkHttpClient,
  type AuthProbeResult,
  type DingTalkHttpClientOptions,
  type HttpRequestOptions,
} from "./transport/http-client.js";
