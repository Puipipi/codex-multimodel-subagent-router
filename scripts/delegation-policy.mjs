/**
 * Deterministic Task Delegation Policy, Role Router & Cache-Aware Lease Hints (P2).
 *
 * Synthesizes authoritative patterns from:
 * - Yeachan-Heo/oh-my-codex (`src/team/delegation-policy.ts`, `src/team/role-router.ts`):
 *   - Narrow tasks (`mode: "none"`) stay in parent to eliminate one-shot cold subagent overhead
 *   - Broad tasks map to built-in Codex roles or the dedicated computer-use route
 * - 0xNatoshi/jev-codex-router (`server/routing_policy.py`):
 *   - Orthogonal cache-heat tie-breaking (`read_pct`, `age_s`, `context_k`)
 *   - Routing lease hints (`one_call`, `tool_chain`, `user_turn`)
 *   - Mandatory frontier review classification (`requiresFrontierReview`)
 *
 * Preserves our hard invariant: never silently substitutes models or overrides
 * explicit user/peak-valley executor settings; emits advisory policy metadata only.
 */

const NARROW_TASK_PATTERNS = [
  /\b(?:fix\s+a?\s*typo|typo|copy\s+edit|one[-\s]?line|single[-\s]?line|single[-\s]?file|rename\s+one)\b/i,
  /(?:改个错别字|错别字|改一行|单行修改|只改文案|改一下文案|重命名一个)/,
];

const BROAD_TASK_PATTERNS = [
  /\b(?:broad|large|cross[-\s]?cutting|end[-\s]?to[-\s]?end|multi[-\s]?file|repo[-\s]?wide)\b/i,
  /\b(?:debug|root[-\s]?cause|flaky|regression|investigat(?:e|ion)|analy[sz]e|diagnos(?:e|is))\b/i,
  /\b(?:review|audit|security|concurrency|migration|architecture|refactor|test|coverage|verify|qa)\b/i,
  /\b(?:search|map|trace|find\s+references|explore|codebase)\b/i,
  /(?:全仓|跨文件|多文件|重构|排查|根因|调试|审查|审计|架构|迁移|回归测试|写测试|遍历搜索)/,
];

const FRONTIER_REVIEW_PATTERNS = [
  /\b(?:final\s+review|independent\s+review|security\s+audit|architecture\s+review|concurrency|auth\/permissions|public\s+api\s+compatibility)\b/i,
  /(?:最终审查|独立审查|安全审计|架构评审|并发安全|权限审计)/,
];

const COMPUTER_USE_PATTERNS = [
  /\b(?:click|screenshot|desktop\s+gui|browser\s+automation|computer[-\s]?use|ui\s+automation)\b/i,
  /(?:电脑操作|桌面操作|点一下界面|操作浏览器|自动化点击|截屏操作)/,
];

const ROLE_RULES = [
  {
    role: "explorer",
    slot: "explorer",
    review: true,
    patterns: [
      ...FRONTIER_REVIEW_PATTERNS,
      /\b(?:code\s+review|pr\s+review|audit\s+diff|review\s+changes|verifier|independent verification)\b/i,
      /(?:代码审查|审查改动|复核\s*diff|挑毛病|独立验收|独立复核)/,
    ],
    lease: "one_call",
    reason: "Use explorer for independent read-only review.",
  },
  {
    role: "worker",
    slot: "worker",
    patterns: [
      /\b(?:write\s+(?:unit\s+|integration\s+|regression\s+)?tests?|add\s+(?:unit\s+|integration\s+|regression\s+)?tests?|unit\s+tests?|integration\s+tests?|regression\s+tests?|run\s+tests?|coverage|qa\s+verify)\b/i,
      /(?:补测试|写单测|跑测试|回归验证|测试覆盖)/,
    ],
    lease: "tool_chain",
    reason: "Use worker for writing and running tests.",
  },
  {
    role: "explorer",
    slot: "explorer",
    patterns: [
      /\b(?:find\s+references|where\s+is|map\s+the\s+codebase|search\s+files|trace\s+call|read[-\s]?only\s+inspect|locate\s+symbol)\b/i,
      /(?:查一下在哪|搜索源码|定位代码|只读分析|梳理调用链|看源代码)/,
    ],
    lease: "user_turn",
    reason: "Read-only codebase discovery maps to the explorer role.",
  },
];

export function classifyTaskDelegation({
  taskText = "",
  taskKind = "coding",
  cacheState = null,
} = {}) {
  const text = String(taskText || "").trim();

  if (taskKind === "computer-use" || COMPUTER_USE_PATTERNS.some((re) => re.test(text))) {
    return {
      mode: "delegate",
      role: null,
      slot: "computer-use",
      requires_frontier_review: false,
      recommended_lease: "tool_chain",
      cache_advice: evaluateCacheHeatAdvice(cacheState),
      reason: "Dedicated computer-use work delegates to native computer-use profile.",
    };
  }

  if (!text) {
    return {
      mode: "optional",
      role: "worker",
      slot: "worker",
      requires_frontier_review: false,
      recommended_lease: "tool_chain",
      cache_advice: evaluateCacheHeatAdvice(cacheState),
      reason: "No task description supplied; default bounded worker guidance applies.",
    };
  }

  const isBroad = BROAD_TASK_PATTERNS.some((re) => re.test(text));
  const isNarrow = NARROW_TASK_PATTERNS.some((re) => re.test(text)) && !isBroad;
  if (isNarrow) {
    return {
      mode: "none",
      role: null,
      slot: null,
      requires_frontier_review: false,
      recommended_lease: "one_call",
      cache_advice: evaluateCacheHeatAdvice(cacheState),
      reason: "Narrow single-step edit; keep in parent to avoid cold subagent startup overhead.",
    };
  }

  const requiresFrontierReview = FRONTIER_REVIEW_PATTERNS.some((re) => re.test(text));
  for (const rule of ROLE_RULES) {
    if (rule.patterns.some((re) => re.test(text))) {
      return {
        mode: "delegate",
        role: rule.role,
        slot: rule.slot,
        ...(rule.review ? {duty:'verifier'} : {}),
        requires_frontier_review: requiresFrontierReview || rule.review === true,
        recommended_lease: rule.lease,
        cache_advice: evaluateCacheHeatAdvice(cacheState),
        reason: rule.reason,
      };
    }
  }

  return {
    mode: isBroad ? "delegate" : "optional",
    role: "worker",
    slot: "worker",
    requires_frontier_review: requiresFrontierReview,
    recommended_lease: isBroad ? "tool_chain" : "one_call",
    cache_advice: evaluateCacheHeatAdvice(cacheState),
    reason: isBroad
      ? "Multi-step or cross-file task; delegate bounded slices to worker."
      : "Standard coding task; delegate if multi-step or reuse existing warm worker.",
  };
}

/**
 * Evaluates prompt-cache warmth as a tie-breaker (adapted from jev-codex-router).
 * Cache warmth never lowers required capability and never silently substitutes a model.
 */
export function evaluateCacheHeatAdvice(cacheState) {
  if (!cacheState || typeof cacheState !== "object") {
    return { status: "unknown", prefer_keep_warm: false, reason: "no_cache_telemetry" };
  }
  const readPct = Number(cacheState.read_pct);
  const ageSec = Number(cacheState.age_s);
  const contextK = Number(cacheState.context_k);
  const hot = Number.isFinite(readPct) && readPct >= 50 && (!Number.isFinite(ageSec) || ageSec <= 300);
  const largeContext = Number.isFinite(contextK) && contextK >= 32;
  if (hot && largeContext) {
    return {
      status: "hot_large_context",
      prefer_keep_warm: true,
      reason: "High prompt-cache hit rate on a large context; prefer reusing the warm child if model matches.",
    };
  }
  if (hot) {
    return {
      status: "hot",
      prefer_keep_warm: true,
      reason: "Prompt cache is hot; prefer reusing the warm child when model matches.",
    };
  }
  return {
    status: Number.isFinite(ageSec) && ageSec <= 3600 ? "warming" : "cold",
    prefer_keep_warm: false,
    reason: "Cache is cold or warming; reuse still saves bootstrap context when available.",
  };
}
