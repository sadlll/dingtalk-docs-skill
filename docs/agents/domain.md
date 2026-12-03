# 领域文档规范

本文件说明工程技能在探索本仓库代码库时，应如何读取与遵循领域文档。本仓库当前采用 **single-context（单上下文）** 布局。

## 探索代码前先阅读

- **根目录 `GLOSSARY.md`**；或者
- **根目录 `GLOSSARY-MAP.md`**（若存在）：指向各限界上下文各自的 `GLOSSARY.md`，按需阅读与当前主题相关的词汇表。
- **`docs/adr/`**：阅读与即将修改区域相关的架构决策记录（ADR）。在多上下文仓库中，还需检查 `src/<context>/docs/adr/` 下的上下文级决策记录。

如果上述文件当前尚不存在，**静默继续即可**。不要提醒文件缺失，也不要建议预先创建它们。当领域术语或架构决策真正需要沉淀时，`/domain-modeling`（经由 `/grill-with-docs` 与 `/improve-codebase-architecture` 触发）会按需惰性创建。

## 目录结构

单上下文仓库（绝大多数仓库及本仓库适用）：

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-event-sourced-orders.md
│   └── 0002-postgres-for-write-model.md
└── src/
```

多上下文仓库（根目录存在 `GLOSSARY-MAP.md` 时）：

```
/
├── GLOSSARY-MAP.md
├── docs/adr/                          ← 系统级架构决策
└── src/
    ├── ordering/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← 上下文专属决策
    └── billing/
        ├── GLOSSARY.md
        └── docs/adr/
```

## 遵循词汇表术语

当输出内容涉及领域概念（包括 Issue 标题、重构提案、问题假设、测试命名等）时，统一使用 `GLOSSARY.md` 中定义的标准术语，不要漂移为词汇表明确弃用的同义词。

如果所需概念尚未出现在词汇表中，这通常是一个信号：要么你在引入项目并不使用的自造词汇（需重新斟酌），要么确实存在术语空白（记录下来供 `/domain-modeling` 补齐）。

## 显式标注 ADR 冲突

如果你的方案或输出与现有 ADR 相冲突，必须明确指出，不得静默覆盖：

> *与 ADR-0007（事件溯源订单模型）存在冲突，但值得重新讨论，因为……*
