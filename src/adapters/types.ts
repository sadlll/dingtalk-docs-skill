import type {
  UpdateMode,
  UpdateModeHandler,
  UpdateModeRegistry,
  UpdatePlan,
  UpdatePlanContext,
} from "../doc/update-pipeline.js";

/**
 * 内容适配器（Content Adapter）与规范化文档块（Block）核心类型定义。
 * 通过该边界隔离不同文档节点类型（首期为文字文档 adoc，未来可扩展 axls/able/amind）的读取与更新语义。
 */

export type JsonMlElement = [string, ...unknown[]];
export type JsonMlNode = string | JsonMlElement;

export interface RawDeltaEntry {
  version: number;
  operations: string | unknown[];
}

export interface AlidocsPackagePart {
  id?: string;
  type?: string;
  version?: number;
  data?: {
    body?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface WhiteboardPreviewSummary {
  layout: "swimlane" | "flow";
  title?: string;
  height: number;
  stageWidth: number;
  stageHeight: number;
  recommendedHeight: number;
  laneCount: number;
  stageCount: number;
  nodeCount: number;
  edgeCount: number;
  lanes?: string[];
  stages?: string[];
}

export interface MindmapTopic {
  text: string;
  children?: MindmapTopic[];
}

export interface MindmapTree {
  schemaVersion: "1.0";
  root: MindmapTopic;
}

export type FlowchartNodeType = "start" | "action" | "decision" | "end";

export interface FlowchartLane {
  id: string;
  text: string;
}

export interface FlowchartNode {
  id: string;
  laneId: string;
  type: FlowchartNodeType;
  text: string;
}

export interface FlowchartEdge {
  source: string;
  target: string;
  label?: string;
}

export interface FlowchartGraph {
  schemaVersion: "1.0";
  lanes: FlowchartLane[];
  nodes: FlowchartNode[];
  edges: FlowchartEdge[];
}

export interface RoadmapPhase {
  title: string;
  items: Array<{ title: string; startDate: string; endDate: string }>;
}

export interface Roadmap {
  timeZone: string;
  phases: RoadmapPhase[];
  milestones: Array<{ title: string; date: string }>;
}

export interface TableCellMetadata {
  /** 从 1 开始的可见左上角行号 */
  row: number;
  /** 从 1 开始的可见左上角列号 */
  column: number;
  /** 行合并跨度（>= 1） */
  rowSpan: number;
  /** 列合并跨度（>= 1） */
  colSpan: number;
  /** 单元格纯文本单行预览（已脱敏与截断） */
  textPreview: string;
  /** 当前单元格底色（如 "#E8F2FE"），无底色时为 null */
  background: string | null;
  /** 当前单元格统一文字颜色（所有非空文本共用同一自定义色时为该色值；无色、空格或混合色时为 null） */
  textColor: string | null;
  /** 当前单元格内去重后的自定义文字颜色列表（按文档出现顺序；无自定义文字色时为空数组） */
  textColors: string[];
  /** 单元格内非空文本是否存在混合文字颜色（含多色混排或自定义文字色与默认色混排） */
  hasMixedTextColors: boolean;
}

export interface TableMetadata {
  /** 表格可见总行数 */
  rowCount: number;
  /** 表格可见总列数 */
  columnCount: number;
  /** 按可见行优先顺序排列的物理单元格元数据列表（不含纵向合并续占位与尾部零宽空格） */
  cells: TableCellMetadata[];
}

export interface PluginPartPreview {
  whiteboard?: WhiteboardPreviewSummary;
}

export interface PluginPartInit {
  partId: string;
  partType: string;
  data: Record<string, unknown>;
  /** 可选本地预览元信息（不发送至远端 /s/delta，仅供 --dry-run / addedBlocks 展示） */
  preview?: PluginPartPreview;
}

export interface AlidocsPackage {
  version?: number;
  type?: string;
  main?: string;
  parts?: Record<string, AlidocsPackagePart>;
  [key: string]: unknown;
}

export interface NormalizedBlock {
  /** 在原始 JSONML 根节点子项中的 0-based 位置索引，包含未规范化为文档块的子项 */
  index: number;
  /** 稳定块标识（优先取 JSONML attrs.uuid，缺失时回退为确定性索引标识） */
  blockId: string;
  /** 原始 JSONML uuid（若缺失则与 blockId 一致） */
  uuid: string;
  /** JSONML 原始标签名（如 p、h1、code、table 等） */
  tag: string;
  /** 规范化语义块类型（如 paragraph、heading、bullet_list_item、table、card 等） */
  type: string;
  /** 是否为保留块（Opaque Block）：无法无损转纯 Markdown，读取时以显式占位注释保留 */
  opaque: boolean;
  /** 标记为保留块时的原因说明 */
  opaqueReason?: string;
  /** 保留块的只读细分类型 */
  opaqueSubtype?: string;
  /** 保留块的只读纯文本摘要 */
  opaqueSummary?: string;
  /** 可解码的单树内嵌脑图，仅通过 CLI 的 JSON 块读取输出。 */
  mindmap?: MindmapTree;
  /** 原生画布流程图的泳道、节点和连线。 */
  flowchart?: FlowchartGraph;
  /** 内嵌路线图从插件部件恢复的日历日规格。 */
  roadmap?: Roadmap;
  /** 表格结构化元数据（普通简单表格与复杂表格均输出，排除分栏布局）。 */
  table?: TableMetadata;
  /** 该块渲染后的 Markdown 文本（保留块为占位注释） */
  markdown: string;
  /** 该块提取出的纯文本内容 */
  text: string;
  /** 原始 JSONML 块节点，供下游写入/回写复用 */
  raw: JsonMlElement;
}

export interface RenderMarkdownOptions {
  withIds?: boolean;
}

export interface NormalizedDocument {
  /** 规范化内容类型短名（如 "adoc"） */
  contentType: string;
  /** 钉钉包内原始 MIME 类型（如 "application/x-alidocs-word"） */
  rawContentType: string;
  /** 主部件 ID（pkg.main） */
  mainPartId: string;
  /** root 节点属性对象 */
  rootAttrs: Record<string, unknown>;
  /** 折叠全部未合并增量后的完整 JSONML body 树 */
  body: JsonMlElement;
  /** 同文档包内折叠全部未合并增量后的完整部件映射（含主文档与插件 part） */
  parts?: Record<string, AlidocsPackagePart>;
  /** 规范化文档块（Block）列表 */
  blocks: NormalizedBlock[];
  /** 保留块（Opaque Block）总数 */
  opaqueBlockCount: number;
  /** 文档中是否包含保留块 */
  hasOpaqueBlocks: boolean;
  /** 渲染文档为 Markdown，支持 --with-ids 附带稳定 blockId 与类型 */
  renderMarkdown(options?: RenderMarkdownOptions): string;
}

export interface AdapterParseInput {
  rawContentType: string;
  mainPartId: string;
  part: AlidocsPackagePart;
  body: JsonMlElement;
  /** 同文档包内折叠全部未合并增量后的完整部件映射（含主文档与插件 part） */
  parts?: Record<string, AlidocsPackagePart>;
  /** 在生成派生展示文本时移除已注册的敏感信息。 */
  redactText?: (text: string) => string;
}

export interface AdapterUpdatePlanInput extends UpdatePlanContext {
  mode: UpdateMode;
  modeRegistry?: UpdateModeRegistry;
}

export interface ContentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly supportedRawContentTypes: readonly string[];
  /** 可选：该内容类型支持的更新模式列表（如 ["append", "replace", "overwrite"]） */
  readonly supportedUpdateModes?: readonly UpdateMode[];
  canHandle(rawContentType: string): boolean;
  parse(input: AdapterParseInput): NormalizedDocument;
  /** 可选：写前同步 Fail-Fast 内容预检（在发起任何远端 HTTP/WS 请求之前执行） */
  preflightUpdateContent?(
    content: string,
    options: { mode?: UpdateMode; contentBaseDir?: string },
  ): void;
  /** 可选：查询指定更新模式处理器及其声明式能力元数据 */
  getUpdateModeHandler?(
    mode: UpdateMode,
    modeRegistry?: UpdateModeRegistry,
  ): UpdateModeHandler | undefined;
  /** 可选：为该内容类型规划写前 OT 操作序列、风险摘要与写后回读校验器 */
  planUpdate?(input: AdapterUpdatePlanInput): UpdatePlan;
}
