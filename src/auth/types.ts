/**
 * 网页会话（Web Session）与登录提供方（LoginProvider）领域类型
 */

export interface SessionCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface StoredWebSession {
  version: 1;
  savedAt: string;
  baseUrl: string;
  cookies: SessionCookie[];
}

export type WebSessionSource = "file" | "env";

export interface ResolvedWebSession {
  source: WebSessionSource;
  sessionPath?: string;
  savedAt?: string;
  cookies: SessionCookie[];
  cookieHeader: string;
  xsrfToken?: string;
  hasAuthCookie: boolean;
}

export interface LoginProviderContext {
  baseUrl: string;
  chromeProfileDir: string;
  timeoutMs: number;
  onLog?: (message: string) => void;
}

export interface LoginProvider {
  login(context: LoginProviderContext): Promise<SessionCookie[]>;
}
