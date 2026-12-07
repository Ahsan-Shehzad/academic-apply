"use strict";
const {
  JobSchema,
  canonicalUrl,
  deadlineInfo,
  isOfficialAcademicUrl,
  now,
} = require("./core.cjs");
const { safeUrl, suitable } = require("./discovery.cjs");
const { roleMatches } = require("./search-intelligence.cjs");
const { advancedMatch } = require("./search-options.cjs");
const { sourceOutcome } = require("./source-access.cjs");
const {
  planLinkedInStrategyWithAi,
  enrichLinkedInJobsWithAi,
} = require("./ai-extractor.cjs");
const {
  LinkedInSafetyGuard,
  LINKEDIN_SAFE_LIMITS,
  jitterDelay,
} = require("./linkedin-safety.cjs");

function profileFocusSummary(profile) {
  if (!profile || typeof profile !== "object") return "";
  return [
    profile.headline,
    profile.summary,
    profile.researchInterests,
    Array.isArray(profile.expertise) ? profile.expertise.join(", ") : profile.expertise,
  ]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 400);
}

/**
 * Dedicated account-safe AI-assisted LinkedIn Jobs + Hiring Posts workflow.
 */
async function runLinkedInWorkflow(
  { store, discovery, portalMcp },
  search,
  task,
  signal,
  options = {},
) {
  const beforeIds = new Set(store.list("jobs").map((j) => j.id));
  const settings = store.settings?.() || {};
  const safetyGuard = portalMcp?.safetyGuard || new LinkedInSafetyGuard(store);
  const scheduled = !!options?.scheduled;
  const check = safetyGuard.canRun({
    scheduled,
    forceCooldownBypass: !!options?.forceCooldownBypass,
  });

  if (!check.allowed) {
    const blockedMsg =
      check.blockedBy === "circuit_breaker"
        ? `LinkedIn safety lock active (${check.remainingMinutes} min remaining): ${check.circuitReason}`
        : check.blockedBy === "daily_limit"
          ? `LinkedIn daily safety cap (${check.maxDailyRuns} runs / 24h) reached. Next safe run in ${check.remainingMinutes} min.`
          : `LinkedIn safety cooldown active (${check.remainingMinutes} min until next safe run).`;
    task?.({
      message: blockedMsg,
      level: check.blockedBy === "circuit_breaker" ? "warning" : "info",
    });
    const isWarning = check.blockedBy === "circuit_breaker" || !scheduled;
    return {
      jobIds: [],
      added: 0,
      updated: 0,
      failed: check.blockedBy === "circuit_breaker" ? 1 : 0,
      skipped: true,
      sourcesChecked: 0,
      strategy: "linkedin",
      safetyStatus: check,
      sourceReport: [
        sourceOutcome(
          { id: "linkedin", name: "LinkedIn Safe Workflow" },
          {
            status:
              check.blockedBy === "circuit_breaker"
                ? "restricted"
                : isWarning
                  ? "temporary_error"
                  : "available",
            candidateCount: 0,
            savedCount: 0,
            message: blockedMsg,
            action:
              check.blockedBy === "circuit_breaker"
                ? "Verify LinkedIn in a normal Chrome window, then clear the safety lock in Edit Search."
                : "Wait for the safety cooldown window so LinkedIn never flags your account.",
          },
        ),
      ],
      message: blockedMsg,
    };
  }

  if (!portalMcp) {
    throw new Error(
      "Chrome portal automation is unavailable. Restart AcademicApply and try again.",
    );
  }

  safetyGuard.recordRunStart();
  const pacing = options?.pacing ?? true;
  const profile = store.get("profile", "main")?.data;
  const cloudConsent = !!settings.cloudConsent;
  const providers = discovery?.providers;
  let totalPagesVisited = 0;
  let securityTripped = false;

  try {
    let aiPlan = null;
    if (cloudConsent && providers?.run) {
      task?.({
        progress: 10,
        message: "AI Strategist: selecting minimal high-yield LinkedIn queries...",
      });
      aiPlan = await planLinkedInStrategyWithAi(providers, {
        roles: search.roles || [],
        keywords: search.keywords || "",
        countries: search.countries || [],
        profileSummary: profileFocusSummary(profile),
        signal,
      }).catch(() => null);
    }

    const locationStr = (search.countries || []).join(", ");
    const rolesStr = (search.roles || []).join(", ");
    const maxLinkedInResults = Math.min(
      60,
      Math.max(20, Number(search.maxResults) || 35),
    );

    task?.({
      progress: 22,
      message:
        aiPlan?.jobTargets?.length
          ? `Searching LinkedIn Jobs in Chrome (${aiPlan.jobTargets.length} AI-planned queries, paced for account safety)...`
          : "Searching LinkedIn Jobs in Chrome (paced for account safety)...",
    });

    const jobsRes = await portalMcp.scrapePortal(
      "linkedin",
      search.keywords || "computer science",
      locationStr,
      maxLinkedInResults,
      signal,
      {
        roles: rolesStr,
        safetyGuard,
        plannedTargets: aiPlan?.jobTargets,
        maxPagesTotal: LINKEDIN_SAFE_LIMITS.maxJobSearchPages,
        maxPaneClicks: LINKEDIN_SAFE_LIMITS.maxPaneClicks,
        maxDirectDetailGotos: LINKEDIN_SAFE_LIMITS.maxDirectDetailGotos,
        detailLimit: LINKEDIN_SAFE_LIMITS.maxPaneClicks,
        pacing,
      },
    );
    totalPagesVisited += jobsRes.stats?.pagesVisited || 0;
    securityTripped = securityTripped || !!jobsRes.securityTripped;

    let postsRes = {
      portal: "linkedin_posts",
      gated: !!jobsRes.gated,
      securityTripped: false,
      warnings: [],
      jobs: [],
      stats: { pagesVisited: 0 },
    };

    if (!jobsRes.gated && !jobsRes.securityTripped) {
      task?.({
        progress: 52,
        message:
          "Cooling briefly between LinkedIn sections before scanning Hiring Posts...",
      });
      await jitterDelay(
        safetyGuard.limits.delays.beforePostsMs,
        signal,
        pacing,
      );
      task?.({
        progress: 58,
        message: "Scanning LinkedIn Hiring Posts for faculty/postdoc announcements...",
      });
      postsRes = await portalMcp
        .scrapeLinkedInPosts(
          search.keywords || "computer science",
          locationStr,
          rolesStr,
          15,
          signal,
          {
            safetyGuard,
            plannedQueries: aiPlan?.postQueries,
            maxPagesTotal: LINKEDIN_SAFE_LIMITS.maxPostSearchPages,
            pacing,
          },
        )
        .catch((err) => ({
          portal: "linkedin_posts",
          gated: false,
          securityTripped: false,
          warnings: [`LinkedIn Hiring Posts: ${err.message}`],
          jobs: [],
          stats: { pagesVisited: 0 },
        }));
      totalPagesVisited += postsRes.stats?.pagesVisited || 0;
      securityTripped = securityTripped || !!postsRes.securityTripped;
    }

    let jobListings = Array.isArray(jobsRes.jobs) ? jobsRes.jobs : [];
    if (cloudConsent && providers?.run && jobListings.length) {
      const targetRoles = search.roles || [];
      if (targetRoles.length) {
        jobListings = [...jobListings].sort(
          (a, b) =>
            Number(roleMatches(b.title || "", targetRoles)) -
            Number(roleMatches(a.title || "", targetRoles)),
        );
      }
      task?.({
        progress: 76,
        message: `AI screening & enriching ${Math.min(25, jobListings.length)} prioritized LinkedIn Jobs (${postsRes.jobs?.length || 0} Hiring Posts extracted)...`,
      });
      jobListings = await enrichLinkedInJobsWithAi(providers, jobListings, {
        roles: targetRoles,
        keywords: search.keywords || "",
        countries: search.countries || [],
        signal,
      }).catch(() => jobListings);
    }

    const combined = [
      ...jobListings.map((r) => ({ ...r, _origin: "LinkedIn Jobs" })),
      ...(postsRes.jobs || []).map((r) => ({
        ...r,
        _origin: "LinkedIn Hiring Posts",
      })),
    ];

    const savedIds = [];
    const seenKeys = new Set();
    let added = 0;
    let updated = 0;
    const skipReasons = {
      officialOnly: 0,
      roleMismatch: 0,
      countryMismatch: 0,
      expired: 0,
      advancedFilter: 0,
      budget: 0,
    };
    const cap = Math.max(50, search.maxResults || settings.maxResults || 30);

    const recordSkip = (job) => {
      if (deadlineInfo(job).kind === "expired") skipReasons.expired++;
      else if (!roleMatches(job.title, search.roles || []))
        skipReasons.roleMismatch++;
      else if (
        job.country !== "Unknown" &&
        !search.countries.includes(job.country)
      )
        skipReasons.countryMismatch++;
      else if (search.filters?.officialOnly && !job.official)
        skipReasons.officialOnly++;
      else if (!suitable(job, search)) skipReasons.advancedFilter++;
      else skipReasons.advancedFilter++;
    };

    for (const rawItem of combined) {
      if (signal?.aborted) throw new Error("Search cancelled");
      if (!rawItem?.url || !rawItem?.title) continue;
      let cleanUrl = rawItem.url;
      try {
        cleanUrl = canonicalUrl(rawItem.url);
      } catch {}
      const dedupeKey = rawItem.postingKey
        ? `${cleanUrl}::${rawItem.postingKey}`
        : cleanUrl;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      try {
        await safeUrl(cleanUrl);
      } catch {
        continue;
      }

      const applyUrl = rawItem.applicationUrl || cleanUrl;
      const description =
        rawItem.description && rawItem.description.length >= 120
          ? rawItem.description
          : `${rawItem.title}\nInstitution: ${rawItem.institution || "Not identified"}\nCountry: ${rawItem.country || "Unknown"}\n${rawItem.description || ""}`.padEnd(
              130,
              " ",
            );
      const job = JobSchema.parse({
        title: rawItem.title,
        institution: rawItem.institution || "Institution not identified",
        country: rawItem.country || "Unknown",
        url: cleanUrl,
        applicationUrl: applyUrl,
        ...(rawItem.postingKey ? { postingKey: rawItem.postingKey } : {}),
        description,
        focus: rawItem.focus || description.slice(0, 700),
        ...(rawItem.eligibility ? { eligibility: rawItem.eligibility } : {}),
        ...(rawItem.requiredDocuments
          ? { requiredDocuments: rawItem.requiredDocuments }
          : {}),
        deadline: rawItem.deadline ?? null,
        ...(rawItem.deadlineText ? { deadlineText: rawItem.deadlineText } : {}),
        official:
          !!rawItem.official ||
          isOfficialAcademicUrl(applyUrl) ||
          isOfficialAcademicUrl(cleanUrl),
        verification: {
          status: rawItem.browserVerified ? "browser_verified" : "mcp_reported",
          url: cleanUrl,
          at: now(),
        },
      });

      if (
        !suitable(job, search) ||
        !advancedMatch(job, search, profile)
      ) {
        recordSkip(job);
        continue;
      }
      if (savedIds.length >= cap) {
        skipReasons.budget++;
        continue;
      }

      const saved = discovery.save(job, `LinkedIn workflow (${rawItem._origin})`);
      savedIds.push(saved.job.id);
      if (saved.isNew) added++;
      else updated++;
    }

    const warnings = [
      ...(jobsRes.warnings || []),
      ...(postsRes.warnings || []),
    ];
    const skipDetails = Object.entries(skipReasons)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${n} ${k}`)
      .join(", ");
    const totalSkipped = Object.values(skipReasons).reduce((a, b) => a + b, 0);
    const totalDistinct = [...new Set(savedIds)];
    const finalAdded = totalDistinct.filter((id) => !beforeIds.has(id)).length;
    const finalUpdated = totalDistinct.length - finalAdded;
    const statusText = securityTripped
      ? "LinkedIn requested a security check — 24h safety lock engaged automatically."
      : jobsRes.gated
        ? "LinkedIn requires sign-in in Chrome (Connectors -> Sign in to portals)."
        : `LinkedIn Safe Workflow saved ${finalAdded} new and refreshed ${finalUpdated} listings across ${totalPagesVisited} paced page(s).`;

    task?.({
      progress: 100,
      message: statusText,
      level: securityTripped || jobsRes.gated ? "warning" : "info",
    });

    return {
      jobIds: totalDistinct,
      added: finalAdded,
      updated: finalUpdated,
      failed: securityTripped || jobsRes.gated ? 1 : 0,
      sourcesChecked: totalPagesVisited,
      strategy: "linkedin",
      safetyStatus: safetyGuard.status(),
      sourceReport: [
        sourceOutcome(
          { id: "linkedin", name: "LinkedIn Safe Workflow (Jobs + Posts)" },
          {
            status: securityTripped
              ? "restricted"
              : jobsRes.gated
                ? "needs_browser"
                : "available",
            candidateCount: combined.length,
            savedCount: totalDistinct.length,
            skippedCount: totalSkipped,
            skipReasons,
            message: `${statusText}${skipDetails ? ` (filtered: ${skipDetails})` : ""}${warnings.length ? ` · ${warnings.join(" | ")}` : ""}`,
            action: securityTripped
              ? "Verify your LinkedIn account in normal Chrome, then clear the safety lock in Edit Search."
              : jobsRes.gated
                ? "Sign in to LinkedIn via Connectors -> Sign in to portals."
                : skipReasons.officialOnly && !totalDistinct.length
                  ? "Disable 'Official employer listings only' to keep Easy Apply / LinkedIn-hosted roles."
                  : "",
          },
        ),
      ],
      message: `${statusText}${skipDetails ? ` (${skipDetails})` : ""}`,
    };
  } finally {
    if (!securityTripped) {
      safetyGuard.recordRunEnd({
        pagesVisited: totalPagesVisited,
        status: "ready",
      });
    }
  }
}

module.exports = {
  runLinkedInWorkflow,
};
