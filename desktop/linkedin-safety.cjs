"use strict";
const LINKEDIN_SAFETY_RECORD_ID = "linkedin-safety";
const LINKEDIN_SAFE_LIMITS = {
  maxJobSearchPages: 6,
  maxPostSearchPages: 3,
  maxPaneClicks: 20,
  maxDirectDetailGotos: 4,
  maxDailyRuns: 6,
  minScheduledIntervalMs: 4 * 60 * 60 * 1000,
  minManualIntervalMs: 10 * 60 * 1000,
  circuitBreakerHours: 24,
  delays: {
    betweenSearchPagesMs: [3500, 7500],
    betweenPaneClicksMs: [900, 2200],
    betweenScrollStepsMs: [700, 1500],
    beforePostsMs: [4000, 7000],
  },
};

const SECURITY_URL_RE = /\/checkpoint\/|\/challenge\/|\/uas\/login|[?&]error=captcha/i;
const SECURITY_TEXT_RE =
  /security verification|let's do a quick security check|unusual activity|temporarily restricted|account has been restricted|your account is restricted|too many requests|verify you are human|complete this puzzle|suspicious activity/i;
const AUTHWALL_RE =
  /authwall|\/login(?:\?|$|\/)|sign in to view|join now|join linkedin|log in or sign up|sign in \| linkedin/i;

/**
 * Inspect navigation status, URL, title, and page text for LinkedIn rate limits or security gates.
 * Returns { kind: "none" | "authwall" | "security", reason: string }.
 */
function detectLinkedInRiskSignal({
  url = "",
  status = 0,
  title = "",
  bodyText = "",
  authwallPresent = false,
} = {}) {
  const code = Number(status) || 0;
  const targetUrl = String(url || "");
  const pageTitle = String(title || "");
  const snippet = String(bodyText || "").slice(0, 4000);

  if (code === 429 || code === 999) {
    return {
      kind: "security",
      reason: `LinkedIn returned HTTP ${code} rate-limit response.`,
    };
  }
  if (SECURITY_URL_RE.test(targetUrl)) {
    return {
      kind: "security",
      reason: "LinkedIn presented a security checkpoint or challenge URL.",
    };
  }
  if (SECURITY_TEXT_RE.test(pageTitle + "\n" + snippet)) {
    return {
      kind: "security",
      reason: "LinkedIn displayed a security check or unusual-activity warning.",
    };
  }
  if (
    authwallPresent ||
    (/linkedin\.com\/(?:authwall|uas\/login|login)/i.test(targetUrl) &&
      snippet.trim().length < 4000) ||
    (snippet.trim().length < 4000 &&
      !/jobs|results|search \| linkedin/i.test(pageTitle) &&
      AUTHWALL_RE.test(pageTitle + "\n" + snippet))
  ) {
    return {
      kind: "authwall",
      reason: "LinkedIn requires sign-in in Chrome.",
    };
  }
  return { kind: "none", reason: "" };
}

/**
 * Wait a randomized human-like duration inside [min, max] ms, cancellable by AbortSignal.
 */
async function jitterDelay(rangeMs, signal, enabled = true) {
  if (!enabled) return 0;
  signal?.throwIfAborted?.();
  const min = Array.isArray(rangeMs) ? Number(rangeMs[0]) || 0 : Number(rangeMs) || 0;
  const max = Array.isArray(rangeMs) ? Number(rangeMs[1]) || min : min;
  if (max <= 0) return 0;
  const waitMs = Math.round(min + Math.random() * Math.max(0, max - min));
  if (waitMs <= 0) return 0;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, waitMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("Aborted"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
  return waitMs;
}

/**
 * Persistent rate-limit, cooldown, session budget, and circuit-breaker guard for LinkedIn.
 */
class LinkedInSafetyGuard {
  constructor(store = null, limits = {}) {
    this.store = store || null;
    this.memory = null;
    this.limits = {
      ...LINKEDIN_SAFE_LIMITS,
      ...(limits || {}),
      delays: {
        ...LINKEDIN_SAFE_LIMITS.delays,
        ...(limits?.delays || {}),
      },
    };
  }

  read() {
    const fallback = {
      id: LINKEDIN_SAFETY_RECORD_ID,
      lastRunAt: null,
      recentRuns: [],
      circuitBrokenUntil: null,
      circuitReason: "",
      triggeredAt: null,
      lastStatus: "ready",
      totalPagesLastRun: 0,
    };
    const stored =
      this.store?.get?.("metadata", LINKEDIN_SAFETY_RECORD_ID) || this.memory;
    if (!stored || typeof stored !== "object") return fallback;
    return {
      ...fallback,
      ...stored,
      recentRuns: Array.isArray(stored.recentRuns) ? stored.recentRuns : [],
    };
  }

  write(patch) {
    const next = { ...this.read(), ...patch, id: LINKEDIN_SAFETY_RECORD_ID };
    this.memory = next;
    this.store?.put?.("metadata", next);
    return next;
  }

  pruneRuns(runs, nowMs = Date.now()) {
    const cutoff = nowMs - 24 * 60 * 60 * 1000;
    return (runs || []).filter((ts) => {
      const parsed = Date.parse(ts);
      return Number.isFinite(parsed) && parsed >= cutoff && parsed <= nowMs + 60000;
    });
  }

  status(nowMs = Date.now()) {
    const state = this.read();
    const recentRuns = this.pruneRuns(state.recentRuns, nowMs);
    const lockUntilMs = Date.parse(state.circuitBrokenUntil || 0);
    if (Number.isFinite(lockUntilMs) && lockUntilMs > nowMs) {
      return {
        allowed: false,
        blockedBy: "circuit_breaker",
        remainingMs: lockUntilMs - nowMs,
        remainingMinutes: Math.ceil((lockUntilMs - nowMs) / 60000),
        nextAllowedAt: new Date(lockUntilMs).toISOString(),
        circuitBrokenUntil: state.circuitBrokenUntil,
        circuitReason:
          state.circuitReason || "LinkedIn security check or rate limit detected.",
        lastRunAt: state.lastRunAt,
        recentRunsLast24h: recentRuns.length,
        maxDailyRuns: this.limits.maxDailyRuns,
        totalPagesLastRun: state.totalPagesLastRun || 0,
        limits: this.limits,
      };
    }

    if (recentRuns.length >= this.limits.maxDailyRuns) {
      const oldestMs = Date.parse(recentRuns[0]);
      const nextMs = oldestMs + 24 * 60 * 60 * 1000;
      return {
        allowed: false,
        blockedBy: "daily_limit",
        remainingMs: Math.max(0, nextMs - nowMs),
        remainingMinutes: Math.max(1, Math.ceil((nextMs - nowMs) / 60000)),
        nextAllowedAt: new Date(nextMs).toISOString(),
        circuitBrokenUntil: null,
        circuitReason: "",
        lastRunAt: state.lastRunAt,
        recentRunsLast24h: recentRuns.length,
        maxDailyRuns: this.limits.maxDailyRuns,
        totalPagesLastRun: state.totalPagesLastRun || 0,
        limits: this.limits,
      };
    }

    const lastMs = Date.parse(state.lastRunAt || 0);
    const manualNextMs = Number.isFinite(lastMs)
      ? lastMs + this.limits.minManualIntervalMs
      : 0;
    const cooldownActive = manualNextMs > nowMs;

    return {
      allowed: !cooldownActive,
      blockedBy: cooldownActive ? "cooldown" : "",
      remainingMs: cooldownActive ? manualNextMs - nowMs : 0,
      remainingMinutes: cooldownActive
        ? Math.max(1, Math.ceil((manualNextMs - nowMs) / 60000))
        : 0,
      nextAllowedAt: cooldownActive ? new Date(manualNextMs).toISOString() : null,
      circuitBrokenUntil: null,
      circuitReason: "",
      lastRunAt: state.lastRunAt,
      recentRunsLast24h: recentRuns.length,
      maxDailyRuns: this.limits.maxDailyRuns,
      totalPagesLastRun: state.totalPagesLastRun || 0,
      limits: this.limits,
    };
  }

  canRun(
    { scheduled = false, forceCooldownBypass = false } = {},
    nowMs = Date.now(),
  ) {
    const info = this.status(nowMs);
    if (info.blockedBy === "circuit_breaker" || info.blockedBy === "daily_limit") {
      return info;
    }
    const state = this.read();
    const lastMs = Date.parse(state.lastRunAt || 0);
    if (scheduled && Number.isFinite(lastMs)) {
      const nextSched = lastMs + this.limits.minScheduledIntervalMs;
      if (nextSched > nowMs) {
        return {
          ...info,
          allowed: false,
          blockedBy: "cooldown",
          remainingMs: nextSched - nowMs,
          remainingMinutes: Math.ceil((nextSched - nowMs) / 60000),
          nextAllowedAt: new Date(nextSched).toISOString(),
        };
      }
    }
    if (!scheduled && info.blockedBy === "cooldown" && !forceCooldownBypass) {
      return info;
    }
    return {
      ...info,
      allowed: true,
      blockedBy: "",
      remainingMs: 0,
      remainingMinutes: 0,
      nextAllowedAt: null,
    };
  }

  recordRunStart(nowMs = Date.now()) {
    const state = this.read();
    const recentRuns = this.pruneRuns(state.recentRuns, nowMs);
    const iso = new Date(nowMs).toISOString();
    recentRuns.push(iso);
    return this.write({
      lastRunAt: iso,
      recentRuns,
      circuitBrokenUntil: null,
      circuitReason: "",
      lastStatus: "running",
    });
  }

  recordRunEnd({ pagesVisited = 0, status = "ready" } = {}) {
    return this.write({
      totalPagesLastRun: Math.max(0, Number(pagesVisited) || 0),
      lastStatus: status,
    });
  }

  tripCircuitBreaker(reason = "", nowMs = Date.now()) {
    const until = new Date(
      nowMs + this.limits.circuitBreakerHours * 60 * 60 * 1000,
    ).toISOString();
    return this.write({
      circuitBrokenUntil: until,
      circuitReason:
        String(reason || "").trim() ||
        "LinkedIn requested a security check or returned rate limiting.",
      triggeredAt: new Date(nowMs).toISOString(),
      lastStatus: "circuit_broken",
    });
  }

  reset({ clearDailyCount = false } = {}) {
    const state = this.read();
    return this.write({
      circuitBrokenUntil: null,
      circuitReason: "",
      triggeredAt: null,
      lastRunAt: null,
      lastStatus: "ready",
      ...(clearDailyCount ? { recentRuns: [] } : { recentRuns: state.recentRuns }),
    });
  }
}

const PORTAL_GATES_RECORD_ID = "portal-session-gates";
const CLOUDFLARE_CHALLENGE_RE =
  /just a moment\.\.\.|verify you are human|checking your browser|cf-turnstile|pardon our interruption|attention required! \| cloudflare|enable javascript and cookies to continue/i;

/**
 * Detect Cloudflare / anti-bot gates vs login walls on non-LinkedIn portals so
 * subsequent searches do not repeatedly launch login or challenge pages.
 */
function detectPortalGateSignal({
  url = "",
  status = 0,
  title = "",
  bodyText = "",
  hasTurnstile = false,
} = {}) {
  const code = Number(status) || 0;
  const text = `${String(title || "")}\n${String(bodyText || "").slice(0, 4000)}`;
  if (hasTurnstile || code === 403 || code === 429 || code === 503 || CLOUDFLARE_CHALLENGE_RE.test(text)) {
    return {
      kind: "cloudflare",
      reason:
        code >= 400
          ? `Portal returned HTTP ${code} verification gate.`
          : "Portal presented a Cloudflare or human-verification check.",
    };
  }
  if (
    /\/login|\/signin|\/auth(?:wall)?/i.test(String(url || "")) ||
    (String(bodyText || "").trim().length < 4000 &&
      AUTHWALL_RE.test(text))
  ) {
    return {
      kind: "authwall",
      reason: "Portal redirected to a sign-in page.",
    };
  }
  return { kind: "none", reason: "" };
}

/**
 * Persistent memory of authwall/Cloudflare-gated portals so new searches skip them
 * instead of re-opening login/challenge pages until the user signs in or resets.
 */
class PortalGateStore {
  constructor(store = null) {
    this.store = store || null;
    this.memory = {};
  }

  readAll() {
    const stored = this.store?.get?.("metadata", PORTAL_GATES_RECORD_ID);
    const gates = stored?.gates && typeof stored.gates === "object" ? stored.gates : this.memory;
    return { ...(gates || {}) };
  }

  writeAll(gates) {
    this.memory = gates;
    this.store?.put?.("metadata", { id: PORTAL_GATES_RECORD_ID, gates });
    return gates;
  }

  recordGate(portalId, { kind = "authwall", reason = "", url = "" } = {}, nowMs = Date.now()) {
    if (!portalId) return null;
    const ttlHours = kind === "cloudflare" ? 6 : kind === "security" ? 24 : 12;
    const gates = this.readAll();
    const entry = {
      portalId,
      kind,
      reason: String(reason || "").slice(0, 300),
      url: String(url || "").slice(0, 400),
      at: new Date(nowMs).toISOString(),
      until: new Date(nowMs + ttlHours * 60 * 60 * 1000).toISOString(),
    };
    gates[portalId] = entry;
    this.writeAll(gates);
    return entry;
  }

  getGate(portalId, nowMs = Date.now()) {
    const entry = this.readAll()[portalId];
    if (!entry) return null;
    const untilMs = Date.parse(entry.until || 0);
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
    return entry;
  }

  listGates(nowMs = Date.now()) {
    const out = {};
    for (const [id, entry] of Object.entries(this.readAll())) {
      const untilMs = Date.parse(entry?.until || 0);
      if (Number.isFinite(untilMs) && untilMs > nowMs) out[id] = entry;
    }
    return out;
  }

  clearGates(portalIds = null) {
    if (!Array.isArray(portalIds) || !portalIds.length) {
      return this.writeAll({});
    }
    const gates = this.readAll();
    for (const id of portalIds) {
      delete gates[id];
      if (id === "linkedin") delete gates.linkedin_posts;
    }
    return this.writeAll(gates);
  }
}

module.exports = {
  LINKEDIN_SAFETY_RECORD_ID,
  LINKEDIN_SAFE_LIMITS,
  PORTAL_GATES_RECORD_ID,
  LinkedInSafetyGuard,
  PortalGateStore,
  detectLinkedInRiskSignal,
  detectPortalGateSignal,
  jitterDelay,
};
