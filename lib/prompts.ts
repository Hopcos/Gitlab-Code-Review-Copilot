const COMPARE = `用表格列出，每行一项：| 资料中的要求 | 代码位置 | 状态 |。状态只用"已实现""部分实现""未找到""与资料不一致"。
- 代码位置必须附引用；"未找到"仅表示在本 MR 中没有看到，可能在其他 MR 或已有代码中实现，先查找相关代码再下结论。
- 表格后另列资料未提及、但本 MR 做了的重要改动。
- 只列可以在代码中核对的要求，忽略背景介绍和排期。`;

export const COMPARE_PROMPT = `对照参考资料检查本 MR 是否完整、正确地实现了需求。\n${COMPARE}\n最后列出最需要人确认的几项。`;

export const ISSUES_PROMPT = '检查整个 MR 有哪些值得人工确认的问题，重点关注资金、数据一致性、并发、安全和异常处理。用 record_findings 记录每个疑点，正文按严重程度简要汇总；没有就直说。';

/** 「先人后 AI」：避免 AI 的结论先入为主。附加在针对整个 MR 的提问之后。 */
export const REVIEW_FIRST_NOTE = '用户开启了"先人后 AI"模式：疑点只通过 record_findings 提交，正文不要透露任何疑点的内容、位置或所在文件，只说明提交了几条。';

export const guidePrompt = (hasRefs: boolean, reviewFirst = false) => [
  '为这个 MR 生成导读，帮助我高效审阅。包括：',
  `1. 改动意图：两三句话说明目的${hasRefs ? '。' : '；如果能查到相关 Jira 单，结合需求说明。'}`,
  hasRefs && `2. 需求对照：${COMPARE}`,
  `${hasRefs ? 3 : 2}. 建议阅读顺序：按理解成本由低到高分组，每组写明先看哪里（附引用）和看什么。`,
  reviewFirst ? '另外检查潜在问题，用 record_findings 记录。' : `${hasRefs ? 4 : 3}. 需要重点看的地方：最多 5 处，附引用，说明为什么有风险。`,
  '不要逐个文件复述改动。',
].filter(Boolean).join('\n');
