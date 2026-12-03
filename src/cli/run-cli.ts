import { PlaywrightLoginProvider } from "../auth/playwright-login-provider.js";
import {
  deleteWebSession,
  extractXsrfToken,
  hasAuthCookie,
  loadWebSession,
  registerSessionSecrets,
  saveWebSession,
} from "../auth/session-store.js";
import type { LoginProvider } from "../auth/types.js";
import {
  resolveRuntimeConfig,
  type RuntimeConfig,
} from "../config/runtime.js";
import { SecretRedactor } from "../security/redaction.js";
import { DingTalkHttpClient } from "../transport/http-client.js";
import {
  CliError,
  getExitCodeForError,
  type CliErrorResponse,
  type CliResponse,
  type CliSuccessResponse,
} from "./errors.js";

export interface OutputWriter {
  write(chunk: string): void;
}

export interface CliDependencies {
  env?: NodeJS.ProcessEnv;
  loginProvider?: LoginProvider;
  stdout?: OutputWriter;
  stderr?: OutputWriter;
  fetchImpl?: typeof fetch;
}

export interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  response: CliResponse;
}

function parseLoginTimeoutMs(argv: string[], defaultMs: number): number {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--timeout") {
      const rawTimeout = Number(argv[i + 1]);
      if (!Number.isFinite(rawTimeout) || rawTimeout <= 0) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "参数 --timeout 必须为正整数（毫秒）。",
        );
      }
      return rawTimeout;
    }
    if (token?.startsWith("--timeout=")) {
      const rawTimeout = Number(token.slice("--timeout=".length));
      if (!Number.isFinite(rawTimeout) || rawTimeout <= 0) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "参数 --timeout 必须为正整数（毫秒）。",
        );
      }
      return rawTimeout;
    }
  }
  return defaultMs;
}

async function handleAuthCommand(
  action: string | undefined,
  argv: string[],
  context: {
    config: RuntimeConfig;
    redactor: SecretRedactor;
    deps: CliDependencies;
    emitStderr: (line: string) => void;
  },
): Promise<CliSuccessResponse> {
  const { config, redactor, deps, emitStderr } = context;

  if (action === "login") {
    const loginProvider = deps.loginProvider ?? new PlaywrightLoginProvider();
    const timeoutMs = parseLoginTimeoutMs(argv.slice(2), config.loginTimeoutMs);

    const cookies = await loginProvider.login({
      baseUrl: config.alidocsBaseUrl,
      chromeProfileDir: config.chromeProfileDir,
      timeoutMs,
      onLog: (message) => emitStderr(`[dtdoc] ${message}`),
    });

    registerSessionSecrets(redactor, cookies);

    const validCookies = cookies.filter(
      (c) => c.name.trim().length > 0 && c.value.length > 0,
    );
    if (validCookies.length === 0) {
      throw new CliError(
        "AUTH_EXPIRED",
        "未采集到有效的网页会话 Cookie，请重新执行 dtdoc auth login。",
      );
    }

    const stored = saveWebSession(
      config.sessionPath,
      validCookies,
      config.alidocsBaseUrl,
      redactor,
    );

    return {
      ok: true,
      command: "auth.login",
      transport: "playwright",
      data: {
        authenticated: true,
        sessionPath: config.sessionPath,
        cookieCount: stored.cookies.length,
        cookieNames: stored.cookies.map((c) => c.name),
        hasAuthCookie: hasAuthCookie(stored.cookies),
        hasXsrfToken: Boolean(extractXsrfToken(stored.cookies)),
        savedAt: stored.savedAt,
      },
    };
  }

  if (action === "status") {
    const session = loadWebSession(
      config.sessionPath,
      config.cookieEnv,
      redactor,
    );
    if (!session) {
      throw new CliError(
        "AUTH_MISSING",
        "未找到本地网页会话，且未设置 DINGTALK_COOKIE 环境变量。请先执行 dtdoc auth login 登录。",
        {
          sessionPath: config.sessionPath,
          checkedEnv: "DINGTALK_COOKIE",
        },
      );
    }

    const httpClient = new DingTalkHttpClient({
      config,
      session,
      redactor,
      fetchImpl: deps.fetchImpl,
    });
    await httpClient.probeLoginStatus();

    return {
      ok: true,
      command: "auth.status",
      transport: "http",
      data: {
        authenticated: true,
        source: session.source,
        ...(session.sessionPath ? { sessionPath: session.sessionPath } : {}),
        ...(session.savedAt ? { savedAt: session.savedAt } : {}),
        cookieCount: session.cookies.length,
        hasAuthCookie: session.hasAuthCookie,
        hasXsrfToken: Boolean(session.xsrfToken),
      },
    };
  }

  if (action === "logout") {
    const { removed } = deleteWebSession(config.sessionPath);
    const envFallbackActive = Boolean(config.cookieEnv);
    if (envFallbackActive) {
      emitStderr(
        "[dtdoc] 本地网页会话已清除，但当前环境仍设置了 DINGTALK_COOKIE 环境变量兜底。",
      );
    }

    return {
      ok: true,
      command: "auth.logout",
      data: {
        removed,
        sessionPath: config.sessionPath,
        envFallbackActive,
      },
    };
  }

  throw new CliError(
    "INVALID_ARGUMENT",
    `不支持的命令：${argv.join(" ") || "(空)"}`,
  );
}

export async function runCli(
  argv: string[],
  deps: CliDependencies = {},
): Promise<CliRunResult> {
  const env = deps.env ?? process.env;
  const config = resolveRuntimeConfig(env);
  const redactor = new SecretRedactor();
  if (config.cookieEnv) {
    redactor.registerCookieHeader(config.cookieEnv);
  }

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  const emitStderr = (line: string): void => {
    const safeLine = redactor.redactString(line);
    const chunk = safeLine.endsWith("\n") ? safeLine : `${safeLine}\n`;
    stderrChunks.push(chunk);
    deps.stderr?.write(chunk);
  };

  const emitResponse = (
    response: CliResponse,
    exitCode: number,
  ): CliRunResult => {
    const redactedResponse = redactor.redactValue(response);
    const serialized = `${redactor.redactString(JSON.stringify(redactedResponse))}\n`;
    stdoutChunks.push(serialized);
    deps.stdout?.write(serialized);
    return {
      exitCode,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      response: redactedResponse,
    };
  };

  const [group, action] = argv;
  const commandName =
    group && action ? `${group}.${action}` : group || "dtdoc";

  try {
    if (group === "auth") {
      const response = await handleAuthCommand(action, argv, {
        config,
        redactor,
        deps,
        emitStderr,
      });
      return emitResponse(response, 0);
    }

    throw new CliError(
      "INVALID_ARGUMENT",
      `不支持的命令：${argv.join(" ") || "(空)"}`,
    );
  } catch (err) {
    if (err instanceof CliError) {
      const errorResponse: CliErrorResponse = {
        ok: false,
        command: commandName,
        errorCode: err.errorCode,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      };
      emitStderr(`[dtdoc] ${err.errorCode}: ${err.message}`);
      return emitResponse(errorResponse, getExitCodeForError(err.errorCode));
    }

    const fallbackMessage =
      err instanceof Error ? err.message : "发生未知内部错误";
    const errorResponse: CliErrorResponse = {
      ok: false,
      command: commandName,
      errorCode: "PROTOCOL_ERROR",
      message: fallbackMessage,
    };
    emitStderr(`[dtdoc] PROTOCOL_ERROR: ${fallbackMessage}`);
    return emitResponse(errorResponse, getExitCodeForError("PROTOCOL_ERROR"));
  }
}
