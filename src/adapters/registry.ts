import { CliError } from "../cli/errors.js";
import { adocContentAdapter } from "./adoc/index.js";
import type { ContentAdapter } from "./types.js";

/**
 * 内容适配器（Content Adapter）注册表：
 * 根据文档节点解析出的原始 MIME/类型选择对应适配器；
 * 对尚未支持的类型统一抛出 UNSUPPORTED_CONTENT_TYPE 并附带实际内容类型信息。
 */

export class ContentAdapterRegistry {
  private readonly adapters: ContentAdapter[] = [];

  public register(adapter: ContentAdapter): void {
    const existingIndex = this.adapters.findIndex((a) => a.id === adapter.id);
    if (existingIndex >= 0) {
      this.adapters[existingIndex] = adapter;
    } else {
      this.adapters.push(adapter);
    }
  }

  public resolve(rawContentType: string): ContentAdapter | undefined {
    return this.adapters.find((adapter) => adapter.canHandle(rawContentType));
  }

  public getOrThrow(
    rawContentType: string,
    extraDetails: Record<string, unknown> = {},
  ): ContentAdapter {
    const adapter = this.resolve(rawContentType);
    if (!adapter) {
      throw new CliError(
        "UNSUPPORTED_CONTENT_TYPE",
        `不支持的文档内容类型：${rawContentType || "unknown"}。当前仅支持文字文档（adoc / application/x-alidocs-word）。`,
        {
          contentType: rawContentType || "unknown",
          supportedContentTypes: this.listSupportedRawContentTypes(),
          supportedAdapters: this.adapters.map((a) => a.id),
          ...extraDetails,
        },
      );
    }
    return adapter;
  }

  public listAdapters(): readonly ContentAdapter[] {
    return [...this.adapters];
  }

  public listSupportedRawContentTypes(): string[] {
    return this.adapters.flatMap((a) => [...a.supportedRawContentTypes]);
  }
}

export function createDefaultContentAdapterRegistry(): ContentAdapterRegistry {
  const registry = new ContentAdapterRegistry();
  registry.register(adocContentAdapter);
  return registry;
}
