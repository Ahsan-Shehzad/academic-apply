"use strict";
const http = require("node:http");
const crypto = require("node:crypto");
const {
  SOURCES,
  ALL_COUNTRIES,
  canonicalUrl,
  isOfficialAcademicUrl,
} = require("./core.cjs");
const { extractListing, safeUrl, inferCountry } = require("./discovery.cjs");
const { roleMatches } = require("./search-intelligence.cjs");
const { searchUrl, sourceMatches } = require("./source-catalog.cjs");
const {
  LinkedInSafetyGuard,
  PortalGateStore,
  LINKEDIN_SAFE_LIMITS,
  detectLinkedInRiskSignal,
  detectPortalGateSignal,
  jitterDelay,
} = require("./linkedin-safety.cjs");

const MAJOR_PORTALS = [
  "linkedin",
  "indeed",
  "the",
  "higheredjobs",
  "researchgatejobs",
  "academicpositions",
  "glassdoor",
  "seek",
  "interfolio",
];
const REGIONAL_PORTALS = ["bayt", "gulftalent", "naukrigulf"];

const PORTAL_TOOL_MAP = {
  search_linkedin_jobs: "linkedin",
  search_indeed_jobs: "indeed",
  search_glassdoor_jobs: "glassdoor",
  search_higheredjobs: "higheredjobs",
  search_times_higher_education: "the",
  search_academic_positions: "academicpositions",
  search_interfolio_jobs: "interfolio",
  search_researchgate_jobs: "researchgatejobs",
  search_seek_jobs: "seek",
};

const LOGIN_PATTERNS =
  /sign in to view|join now|log in or sign up|authwall|checkpoint\/challenge|verify you are human|just a moment\.\.\.|enable javascript and cookies|^forbidden$|access denied|accept only necessary cookies/i;

const PORTAL_CARD_SELECTORS = {
  linkedin:
    ".jobs-search-results__list-item, .scaffold-layout__list-item, .base-card, [data-job-id], [componentkey^='job-card-component-ref-'], a[href*='/jobs/view/']",
  indeed: ".job_seen_beacon, [data-jk], .resultContent, .tapItem",
  glassdoor:
    "[data-test='jobListing'], .JobCard_jobCardContainer__arQlW, li.react-job-listing",
  researchgatejobs: "a[href*='/job/'], a[href^='job/']",
  seek: "[data-testid='job-card'], article[data-card-type='JobCard'], a[data-testid='job-title'], a[href*='/job/']",
  the: "a[href*='/unijobs/listing/'], .lister__item, .job-listing",
  academicpositions: "a[href*='/ad/']",
  interfolio: "a[href*='apply.interfolio.com/'], tr[data-id], .job-item",
  higheredjobs: "a[href*='details.cfm'], .record",
  bayt: "li[data-js-job], a[href*='/jobs/']",
  gulftalent: "a[href*='/jobs/']",
  naukrigulf: "a[href*='-jobs-']",
  linkedin_posts:
    ".feed-shared-update-v2, [data-urn*='activity'], .reusable-search__result-container, div[data-view-name='feed-full-update'], [role='listitem'][componentkey^='update-card-focus']",
  default:
    "script[type='application/ld+json'], a[href*='/job/'], a[href*='/jobs/'], a[href*='/ad/'], a[href*='details.cfm']",
};

const PORTAL_READY_SELECTORS = {
  linkedin: `${PORTAL_CARD_SELECTORS.linkedin}, #username, .authwall-join-form, [data-test-id='login-form'], .artdeco-empty-state`,
  linkedin_posts: `${PORTAL_CARD_SELECTORS.linkedin_posts}, #username, .authwall-join-form, [data-test-id='login-form'], .artdeco-empty-state`,
  indeed: `${PORTAL_CARD_SELECTORS.indeed}, #login-email-input, .cf-turnstile, .jobsearch-NoResult-message`,
  glassdoor: `${PORTAL_CARD_SELECTORS.glassdoor}, input[name='email'], [data-test='no-results']`,
  researchgatejobs: `${PORTAL_CARD_SELECTORS.researchgatejobs}, input[name='login']`,
  seek: `${PORTAL_CARD_SELECTORS.seek}, [data-automation='searchNoResults']`,
  the: `${PORTAL_CARD_SELECTORS.the}, .no-results`,
  academicpositions: `${PORTAL_CARD_SELECTORS.academicpositions}, .no-results`,
  interfolio: `${PORTAL_CARD_SELECTORS.interfolio}, input[type='password']`,
  higheredjobs: `${PORTAL_CARD_SELECTORS.higheredjobs}, #pardon-our-interruption`,
  bayt: `${PORTAL_CARD_SELECTORS.bayt}, input[type='password']`,
  gulftalent: `${PORTAL_CARD_SELECTORS.gulftalent}, input[type='password']`,
  naukrigulf: `${PORTAL_CARD_SELECTORS.naukrigulf}, input[type='password']`,
  default: `${PORTAL_CARD_SELECTORS.default}, input[type='password']`,
};

async function waitForPortalResults(page, portalId, maxWaitMs = 10000) {
  const readySelector =
    PORTAL_READY_SELECTORS[portalId] || PORTAL_READY_SELECTORS.default;
  const cardSelector =
    PORTAL_CARD_SELECTORS[portalId] || PORTAL_CARD_SELECTORS.default;

  if (typeof page.waitForSelector === "function") {
    await page
      .waitForSelector(readySelector, {
        state: "attached",
        timeout: Math.min(5500, maxWaitMs),
      })
      .catch(() => {});
  }

  // Adaptive DOM-stability polling: stop fast when cards stabilize, wait longer while still hydrating.
  const started = Date.now();
  let lastCards = -1;
  let lastTextLen = -1;
  let stableChecks = 0;
  let checks = 0;

  while (Date.now() - started < maxWaitMs) {
    checks++;
    const probe = await page
      .evaluate((sel) => {
        const cards = document.querySelectorAll(sel).length;
        const text = (document.body?.innerText || "").slice(0, 4000);
        const gated =
          cards === 0 &&
          text.trim().length < 4000 &&
          /sign in to view|join now|log in or sign up|authwall|checkpoint\/challenge|verify you are human|just a moment\.\.\./i.test(
            text,
          );
        return { cards, textLen: text.trim().length, gated };
      }, cardSelector)
      .catch(() => null);

    if (!probe || typeof probe.cards !== "number") break;
    if (probe.gated) break;

    if (probe.cards > 0) {
      if (probe.cards === lastCards) {
        stableChecks++;
        if (stableChecks >= 2) break;
      } else {
        stableChecks = 0;
      }
    } else {
      const elapsed = Date.now() - started;
      if (
        probe.textLen === lastTextLen &&
        probe.textLen >= 450 &&
        (elapsed >= 2000 || checks >= 5)
      ) {
        stableChecks++;
        if (stableChecks >= 2) break;
      } else if (probe.textLen !== lastTextLen) {
        stableChecks = 0;
      }
    }

    lastCards = probe.cards;
    lastTextLen = probe.textLen;
    if (typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(400);
    } else {
      break;
    }
  }
}

async function scrollPortalResults(page, portalId, targetCount = 20, opts = {}) {
  const cardSelector =
    PORTAL_CARD_SELECTORS[portalId] || PORTAL_CARD_SELECTORS.default;
  let previousCount = await page
    .evaluate((sel) => document.querySelectorAll(sel).length, cardSelector)
    .catch(() => 0);
  let stagnantSteps = 0;

  for (let step = 0; step < 6; step++) {
    if (previousCount >= targetCount) break;
    if (opts.pacing && opts.signal?.aborted) break;
    const scrolled = await page
      .evaluate(() => {
        const scroller =
          document.querySelector(
            ".jobs-search-results-list, .scaffold-layout__list, [data-testid='lazy-column'], [role='main']",
          ) || document.scrollingElement || document.documentElement;
        if (!scroller) return false;
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const stepPx = 650 + Math.floor(Math.random() * 250);
        const nextTop = Math.min(maxTop, (scroller.scrollTop || 0) + stepPx);
        const moved = nextTop > (scroller.scrollTop || 0);
        scroller.scrollTop = nextTop;
        window.scrollBy(0, stepPx);
        return moved;
      })
      .catch(() => false);

    if (opts.pacing) {
      await jitterDelay(LINKEDIN_SAFE_LIMITS.delays.betweenScrollStepsMs, opts.signal, true).catch(() => {});
    }
    if (typeof page.waitForFunction === "function") {
      await page
        .waitForFunction(
          ({ sel, prev }) => document.querySelectorAll(sel).length > prev,
          { sel: cardSelector, prev: previousCount },
          { timeout: 1500 },
        )
        .catch(() => {});
    }

    const nextCount = await page
      .evaluate((sel) => document.querySelectorAll(sel).length, cardSelector)
      .catch(() => previousCount);
    if (nextCount > previousCount) {
      previousCount = nextCount;
      stagnantSteps = 0;
    } else {
      stagnantSteps++;
      if (!scrolled || stagnantSteps >= 2) break;
    }
  }
}

async function nextPortalPageUrl(portalId, baseUrl, pageIndex, page) {
  if (pageIndex <= 0) return baseUrl;
  try {
    const u = new URL(baseUrl);
    if (portalId === "linkedin") {
      u.searchParams.set("start", String(pageIndex * 25));
      return u.toString();
    }
    if (portalId === "indeed") {
      u.searchParams.set("start", String(pageIndex * 10));
      return u.toString();
    }
    const nextHref = await page
      .evaluate(() => {
        const el = document.querySelector(
          'a[rel="next"], a[aria-label*="Next" i]',
        );
        return el?.getAttribute("href") || "";
      })
      .catch(() => "");
    if (!nextHref || typeof nextHref !== "string") return null;
    const resolved = new URL(nextHref, page.url() || baseUrl);
    if (resolved.toString() === baseUrl || resolved.toString() === page.url())
      return null;
    return resolved.hostname === u.hostname ? resolved.toString() : null;
  } catch {
    return null;
  }
}

async function waitForDetailContent(page, portalId, timeoutMs = 8000) {
  if (typeof page.waitForFunction !== "function") return;
  const selector =
    portalId === "linkedin"
      ? ".jobs-description__content, .jobs-box__html-content, .show-more-less-html__markup, [data-testid='expandable-text-box'], #username, .authwall-join-form"
      : "#jobDescriptionText, script[type='application/ld+json'], main, article";
  await page
    .waitForFunction(
      (sel) => {
        const el = document.querySelector(sel);
        if (el && (el.innerText || el.textContent || "").trim().length >= 200)
          return true;
        return /sign in to view|authwall|checkpoint\/challenge|just a moment/i.test(
          (document.body?.innerText || "").slice(0, 2000),
        );
      },
      selector,
      { timeout: timeoutMs },
    )
    .catch(() => {});
}

function firstQueryTerms(query) {
  const parts = String(query || "")
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts.slice(0, 3) : ["computer science"];
}

function locationTerms(location) {
  const parts = String(location || "")
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return [];
  // Prioritize major markets first when many countries are passed so a small first-alphabet country
  // (e.g. Bahrain before UAE/Saudi Arabia/Qatar) does not monopolize single-location portal URLs.
  const priority = new Map(
    [
      "United States",
      "United Kingdom",
      "Germany",
      "United Arab Emirates",
      "Saudi Arabia",
      "Singapore",
      "Australia",
      "Netherlands",
      "Switzerland",
      "Qatar",
      "Canada",
      "France",
      "Ireland",
      "Sweden",
      "Norway",
      "Denmark",
      "Bahrain",
      "Oman",
      "Kuwait",
    ].map((c, i) => [c.toLowerCase(), i]),
  );
  return [...new Set(parts)].sort(
    (a, b) =>
      (priority.get(a.toLowerCase()) ?? 99) -
      (priority.get(b.toLowerCase()) ?? 99),
  );
}

const LINKEDIN_GEO_IDS = {
  austria: "103883259",
  belgium: "100565514",
  bulgaria: "105333783",
  croatia: "104688944",
  cyprus: "106774002",
  czechia: "104508036",
  "czech republic": "104508036",
  denmark: "104514075",
  estonia: "102974008",
  finland: "100456013",
  france: "105015875",
  germany: "101282230",
  greece: "104677530",
  hungary: "100288700",
  iceland: "105238872",
  ireland: "104738515",
  italy: "103350119",
  latvia: "104341318",
  liechtenstein: "100878084",
  lithuania: "101464403",
  luxembourg: "104042105",
  malta: "100961908",
  netherlands: "102890719",
  norway: "103819153",
  poland: "105072130",
  portugal: "100364837",
  romania: "106670623",
  slovakia: "103119917",
  slovenia: "106137034",
  spain: "105646813",
  sweden: "105117694",
  switzerland: "106693272",
  "united kingdom": "101165590",
  uk: "101165590",
  australia: "101452733",
  qatar: "104170880",
  bahrain: "100425729",
  kuwait: "103239229",
  oman: "103619019",
  "saudi arabia": "100459316",
  ksa: "100459316",
  "united arab emirates": "104305776",
  uae: "104305776",
  "united states": "103644278",
  usa: "103644278",
  canada: "101174742",
  singapore: "102454443",
};

function lookupLinkedInGeoId(location) {
  const key = String(location || "").trim().toLowerCase();
  if (!key) return "";
  return LINKEDIN_GEO_IDS[key] || "";
}

function normalizeTargetCountries(location) {
  const parts = locationTerms(location);
  const resolved = new Set();
  for (const part of parts) {
    if (ALL_COUNTRIES.includes(part)) resolved.add(part);
    else {
      const inferred = inferCountry(part);
      if (inferred !== "Unknown") resolved.add(inferred);
    }
  }
  return resolved;
}

const HIRING_POST_RE =
  /\b(hiring|looking for|we are recruiting|recruiting|open position|openings?|vacancy|vacancies|apply now|application deadline|postdoc|postdoctoral|assistant professor|associate professor|lecturer|faculty position|research fellow|research scientist|phd position|phd student|fully funded|join our lab|join our team|tenure[- ]track)\b/i;

/**
 * Build role-aware LinkedIn query variants for either structured Jobs or Hiring Posts search.
 */
function buildLinkedInQueries(query, roles, location, mode = "jobs") {
  const keywords = firstQueryTerms(query);
  const rawRoles = Array.isArray(roles)
    ? roles
    : String(roles || "").split(/[,;\n]+/);
  const cleanRoles = [
    ...new Set(rawRoles.map((r) => String(r || "").trim()).filter(Boolean)),
  ];
  const seen = new Set();
  const queries = [];
  const pushQuery = (q) => {
    const clean = String(q || "").replace(/\s+/g, " ").trim();
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    queries.push(clean);
  };

  if (mode === "posts") {
    const locs = locationTerms(location);
    const primaryKw = keywords[0] || "computer science";
    const secondaryKw = keywords[1] || "";
    const topRoles = cleanRoles.length
      ? cleanRoles.slice(0, 3)
      : ["Assistant Professor", "Postdoc", "Lecturer"];
    const roleGroup = [...new Set([...topRoles.slice(0, 2), "faculty"])]
      .map((r) => (/\s/.test(r) ? `"${r}"` : r))
      .join(" OR ");
    const kwExpr = /\s/.test(primaryKw) ? `"${primaryKw}"` : primaryKw;
    if (locs.length && !/remote|worldwide/i.test(locs[0])) {
      const locClause = locs
        .slice(0, 3)
        .map((l) => (/\s/.test(l) ? `"${l}"` : l))
        .join(" OR ");
      pushQuery(`hiring (${roleGroup}) ${kwExpr} (${locClause})`);
    }
    for (const role of topRoles) {
      const hasRole = primaryKw.toLowerCase().includes(role.toLowerCase());
      pushQuery(hasRole ? `hiring ${primaryKw}` : `hiring ${role} ${primaryKw}`);
    }
    pushQuery(`open position ${primaryKw}`);
    if (secondaryKw) pushQuery(`hiring ${topRoles[0]} ${secondaryKw}`);
    return queries.slice(0, 4);
  }

  if (cleanRoles.length) {
    const topRoles = cleanRoles.slice(0, 4);
    const topKws = keywords.slice(0, 2);
    for (const role of topRoles) {
      for (const kw of topKws) {
        const hasRole = kw.toLowerCase().includes(role.toLowerCase());
        pushQuery(hasRole ? kw : `${role} ${kw}`);
      }
    }
    for (const kw of keywords) pushQuery(kw);
    return queries.slice(0, 6);
  }

  for (const kw of keywords) pushQuery(kw);
  return queries.slice(0, 4);
}

/**
 * Click a LinkedIn job card in the left list pane and read the rendered right detail pane.
 */
async function clickLinkedInCardAndReadPane(
  page,
  jobId,
  waitTimeoutMs = 5500,
  expectedTitle = "",
) {
  if (!jobId || typeof page.evaluate !== "function") return null;
  const titlePrefix = String(expectedTitle || "")
    .replace(/\s*\(Verified job\)\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 22)
    .toLowerCase();
  const before = await page
    .evaluate((id) => {
      const lazyCols = [...document.querySelectorAll('[data-testid="lazy-column"]')];
      const sduiPane = lazyCols.length > 1 ? lazyCols[1] : null;
      const pane =
        document.querySelector(
          ".jobs-description__content, .jobs-box__html-content, .show-more-less-html__markup, .jobs-details__main-content",
        ) ||
        sduiPane?.querySelector("[data-testid='expandable-text-box']") ||
        sduiPane ||
        document.querySelector("[data-testid='expandable-text-box']");
      const prevText = (pane?.innerText || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 140);
      const cardEl =
        document.querySelector(`[data-job-id="${id}"] a`) ||
        document.querySelector(`[data-job-id="${id}"]`) ||
        document.querySelector(`[componentkey="job-card-component-ref-${id}"] a`) ||
        document.querySelector(`[componentkey="job-card-component-ref-${id}"]`) ||
        document.querySelector(`a[href*="/jobs/view/${id}"]`);
      if (!cardEl || typeof cardEl.click !== "function")
        return { clicked: false, prevText };
      cardEl.scrollIntoView?.({ block: "center" });
      cardEl.click();
      return { clicked: true, prevText };
    }, jobId)
    .catch(() => null);

  if (!before || Array.isArray(before) || !before.clicked) return null;

  if (typeof page.waitForFunction === "function") {
    await page
      .waitForFunction(
        ({ id, prev, titlePrefix }) => {
          const lazyCols = [...document.querySelectorAll('[data-testid="lazy-column"]')];
          const sduiPane = lazyCols.length > 1 ? lazyCols[1] : null;
          const pane =
            document.querySelector(
              ".jobs-description__content, .jobs-box__html-content, .show-more-less-html__markup, .jobs-details__main-content",
            ) ||
            sduiPane?.querySelector("[data-testid='expandable-text-box']") ||
            sduiPane ||
            document.querySelector("[data-testid='expandable-text-box']");
          const txt = (pane?.innerText || "").replace(/\s+/g, " ").trim();
          if (txt.length < 150) return false;
          if (sduiPane && titlePrefix) {
            const hdr = (sduiPane.innerText || "").replace(/\s+/g, " ").trim().toLowerCase();
            return location.href.includes(id) && hdr.includes(titlePrefix);
          }
          return !prev || txt.slice(0, 140) !== prev;
        },
        { id: jobId, prev: before.prevText || "", titlePrefix },
        { timeout: waitTimeoutMs },
      )
      .catch(() => {});
  }

  // Expand truncated "… more" description in the right detail pane if present.
  await page
    .evaluate(() => {
      const lazyCols = [...document.querySelectorAll('[data-testid="lazy-column"]')];
      const sduiPane = lazyCols.length > 1 ? lazyCols[1] : null;
      const root =
        document.querySelector(".jobs-details__main-content") ||
        sduiPane ||
        document;
      const moreBtn = root.querySelector('[data-testid="expandable-text-button"]');
      if (moreBtn && /more/i.test(moreBtn.innerText || "")) {
        moreBtn.click?.();
      }
    })
    .catch(() => {});

  const detail = await page
    .evaluate(
      ({ id, prev, titlePrefix }) => {
        const clean = (v) => String(v || "").replace(/\s+/g, " ").trim();
        const lazyCols = [...document.querySelectorAll('[data-testid="lazy-column"]')];
        const sduiPane = lazyCols.length > 1 ? lazyCols[1] : null;
        if (sduiPane && titlePrefix) {
          const hdr = clean(sduiPane.innerText || "").toLowerCase();
          if (!hdr.includes(titlePrefix)) return null;
        }
        const pane =
          document.querySelector(
            ".jobs-description__content, .jobs-box__html-content, .show-more-less-html__markup, .jobs-details__main-content",
          ) ||
          sduiPane?.querySelector("[data-testid='expandable-text-box']") ||
          sduiPane ||
          document.querySelector("[data-testid='expandable-text-box']");
        const description = clean(pane?.innerText || pane?.textContent || "").slice(
          0,
          6000,
        );
        if (description.length < 150) return null;
        if (!sduiPane && prev && description.slice(0, 140) === prev) return null;
        let inst = clean(
          document.querySelector(
            ".job-details-jobs-unified-top-card__company-name, .jobs-unified-top-card__company-name, .jobs-details__main-content a[href*='/company/'], .jobs-details__main-content a[href*='/school/']",
          )?.textContent ||
            sduiPane?.querySelector("a[href*='/company/'], a[href*='/school/']")
              ?.textContent,
        );
        let loc = clean(
          document.querySelector(
            ".job-details-jobs-unified-top-card__tertiary-description-container, .job-details-jobs-unified-top-card__primary-description-container .tvm__text, .jobs-unified-top-card__bullet",
          )?.textContent,
        );
        if (!loc && sduiPane) {
          const sduiLines = (sduiPane.innerText || "")
            .split(/\r?\n+/)
            .map((l) => clean(l))
            .filter(Boolean);
          const locLine =
            sduiLines.find(
              (l) => /·/.test(l) && !/people clicked apply|applicant/i.test(l),
            ) ||
            sduiLines[2] ||
            "";
          loc = locLine.split("·")[0].trim();
        }
        let externalApply = "";
        for (const a of document.querySelectorAll(
          ".jobs-apply-button--top-card a[href], .jobs-s-apply a[href], .jobs-details__main-content a[href]",
        )) {
          const href = a.getAttribute("href") || "";
          if (!/^https?:\/\//i.test(href)) continue;
          try {
            const u = new URL(href);
            if (!/(\.|^)linkedin\.com$/i.test(u.hostname)) {
              externalApply = u.toString();
              break;
            }
          } catch {}
        }
        return {
          jobId: id,
          description,
          institution: inst,
          location: loc,
          applicationUrl: externalApply,
        };
      },
      { id: jobId, prev: before.prevText || "", titlePrefix },
    )
    .catch(() => null);

  if (!detail || Array.isArray(detail) || typeof detail.description !== "string")
    return null;
  return detail;
}

/**
 * Expand truncated LinkedIn feed posts and extract candidate hiring posts with outbound links.
 */
async function extractLinkedInPostsFromPage(page, maxPosts = 20) {
  await page
    .evaluate(() => {
      let clicks = 0;
      for (const btn of document.querySelectorAll(
        "button.feed-shared-inline-show-more-text__see-more-less-toggle, button[aria-label*='see more' i], button.see-more, button[data-testid='expandable-text-button']",
      )) {
        if (clicks >= 25) break;
        const txt = (btn.innerText || btn.textContent || "").trim().toLowerCase();
        if (txt.includes("see more") || txt.includes("more")) {
          btn.click?.();
          clicks++;
        }
      }
    })
    .catch(() => {});
  if (typeof page.waitForTimeout === "function") {
    await page.waitForTimeout(250).catch(() => {});
  }

  const url = page.url();
  const title = await page.title().catch(() => "");
  const bodyText = await page
    .evaluate(() => (document.body?.innerText || "").slice(0, 8000))
    .catch(() => "");

  const raw = await page
    .evaluate((limit) => {
      const clean = (v) => String(v || "").replace(/\s+/g, " ").trim();
      const absUrl = (href) => {
        if (!href || !String(href).trim()) return "";
        try {
          const u = new URL(href, location.href);
          if (u.protocol !== "https:") return "";
          if (
            /(\.|^)linkedin\.com$/i.test(u.hostname) &&
            /^\/safety\/go\/?$/i.test(u.pathname)
          ) {
            const unwrapped = u.searchParams.get("url");
            return unwrapped && /^https:\/\//i.test(unwrapped) ? unwrapped : "";
          }
          return u.toString();
        } catch {
          return "";
        }
      };
      const authwallPresent = Boolean(
        document.querySelector(
          "#username, .authwall-join-form, [data-test-id='login-form']",
        ),
      );
      const rehydrationText = [
        ...document.querySelectorAll("script"),
      ]
        .map((s) => s.textContent || "")
        .filter((t) => t.includes("__como_rehydration__") || t.includes("urn:li:"))
        .join("\n");
      const findUrnForCoreKey = (coreKey) => {
        if (!coreKey || !rehydrationText) return "";
        const idx = rehydrationText.indexOf(coreKey);
        if (idx < 0) return "";
        const after = rehydrationText.slice(idx, idx + 1200);
        const before = rehydrationText.slice(Math.max(0, idx - 400), idx);
        const m =
          after.match(/urn:li:(?:activity|ugcPost):\d+/i) ||
          before.match(/urn:li:(?:activity|ugcPost):\d+/i);
        return m ? m[0] : "";
      };
      const cards = document.querySelectorAll(
        ".feed-shared-update-v2, [data-urn*='activity'], .reusable-search__result-container, div[data-view-name='feed-full-update'], [role='listitem'][componentkey^='update-card-focus']",
      );
      const posts = [];
      const seen = new Set();
      for (const card of cards) {
        if (posts.length >= limit) break;
        const ckey = card.getAttribute("componentkey") || "";
        const coreKey = ckey
          .replace(/^update-card-focus/, "")
          .replace(/FeedType_.*$/, "");
        const urn =
          card.getAttribute("data-urn") ||
          card.getAttribute("data-chameleon-result-urn") ||
          card.querySelector("[data-urn]")?.getAttribute("data-urn") ||
          findUrnForCoreKey(coreKey) ||
          "";
        const permalinkEl = card.querySelector(
          "a[href*='/feed/update/'], a[href*='/posts/']",
        );
        let postUrl = absUrl(permalinkEl?.getAttribute("href") || "");
        if (!postUrl && /urn:li:(activity|ugcPost):\d+/i.test(urn)) {
          const m = urn.match(/urn:li:(?:activity|ugcPost):\d+/i);
          if (m) postUrl = `https://www.linkedin.com/feed/update/${m[0]}/`;
        }
        if (postUrl) postUrl = postUrl.split("?")[0];
        if (!postUrl) continue;
        if (seen.has(postUrl)) continue;
        seen.add(postUrl);

        let author = clean(
          card.querySelector(
            ".update-components-actor__name, .update-components-actor__title, .feed-shared-actor__name",
          )?.textContent,
        ).slice(0, 140);
        if (!author) {
          for (const a of card.querySelectorAll(
            "a[href*='/in/'], a[href*='/company/'], a[href*='/school/']",
          )) {
            const label = clean(a.textContent).replace(/\s*•\s*(?:1st|2nd|3rd\+?)\s*$/i, "").trim();
            if (label && label.length >= 2) {
              author = label.slice(0, 140);
              break;
            }
          }
        }
        const headline = clean(
          card.querySelector(
            ".update-components-actor__description, .feed-shared-actor__description",
          )?.textContent,
        ).slice(0, 200);
        const textNode = card.querySelector(
          ".feed-shared-update-v2__description, .update-components-text, .attributed-text-segment-list__content, [data-testid='expandable-text-box']",
        );
        const text = clean(
          textNode?.innerText ||
            textNode?.textContent ||
            card.innerText ||
            card.textContent,
        ).slice(0, 2500);
        if (text.length < 60) continue;

        const outboundLinks = [];
        const seenLinks = new Set();
        for (const a of card.querySelectorAll("a[href]")) {
          const href = absUrl(a.getAttribute("href"));
          if (!href || seenLinks.has(href)) continue;
          try {
            const u = new URL(href);
            if (
              /(\.|^)linkedin\.com$/i.test(u.hostname) &&
              /\/(in|company|school|showcase|feed\/hashtag|search\/)/i.test(u.pathname)
            )
              continue;
            seenLinks.add(href);
            outboundLinks.push({
              url: href,
              text: clean(a.textContent || a.getAttribute("aria-label")).slice(0, 100),
            });
          } catch {}
        }

        posts.push({ postUrl, author, headline, text, outboundLinks });
      }
      return { authwallPresent, posts };
    }, maxPosts)
    .catch(() => ({ authwallPresent: false, posts: [] }));

  const posts = Array.isArray(raw?.posts)
    ? raw.posts.filter((p) => p.text.length >= 80 && HIRING_POST_RE.test(p.text))
    : [];
  const trimmedBody = bodyText.trim();
  const gated =
    (Boolean(raw?.authwallPresent) && posts.length === 0) ||
    (posts.length === 0 &&
      trimmedBody.length < 4000 &&
      LOGIN_PATTERNS.test(title + "\n" + trimmedBody.slice(0, 3000)));
  return { url, title, gated, posts };
}

function portalSearchTarget(portalId, query, location, geoId = "") {
  if (portalId === "linkedin_posts") {
    const q = encodeURIComponent(query || "hiring postdoc professor");
    return {
      source: {
        id: "linkedin_posts",
        name: "LinkedIn Hiring Posts",
        base: "https://www.linkedin.com",
        countries: null,
      },
      url: `https://www.linkedin.com/search/results/content/?keywords=${q}&sortBy=%22date_posted%22&origin=FACETED_SEARCH`,
    };
  }
  const source = SOURCES.find((s) => s.id === portalId);
  if (!source) throw new Error(`Unknown portal: ${portalId}`);
  if (portalId === "linkedin") {
    const q = encodeURIComponent(query || "computer science");
    const loc = location ? `&location=${encodeURIComponent(location)}` : "";
    const resolvedGeo = String(geoId || lookupLinkedInGeoId(location) || "").trim();
    const geo = resolvedGeo ? `&geoId=${encodeURIComponent(resolvedGeo)}` : "";
    return {
      source,
      url: `https://www.linkedin.com/jobs/search/?keywords=${q}${loc}${geo}&f_TPR=r2592000`,
    };
  }
  if (portalId === "interfolio") {
    const q = encodeURIComponent(query || "computer science");
    return {
      source,
      url: `https://apply.interfolio.com/search?q=${q}`,
    };
  }
  if (portalId === "researchgatejobs") {
    const q = encodeURIComponent(firstQueryTerms(query)[0] || "computer science");
    return {
      source,
      url: `https://www.researchgate.net/jobs?query=${q}`,
    };
  }
  return {
    source,
    url: searchUrl(source, {
      query,
      countries: location ? [location] : [],
    }),
  };
}

function portalLoginUrl(portalId) {
  switch (portalId) {
    case "linkedin":
      return "https://www.linkedin.com/login";
    case "indeed":
      return "https://secure.indeed.com/auth";
    case "glassdoor":
      return "https://www.glassdoor.com/profile/login_input.htm";
    case "researchgatejobs":
      return "https://www.researchgate.net/login";
    case "interfolio":
      return "https://account.interfolio.com/login";
    default: {
      const source = SOURCES.find((s) => s.id === portalId);
      return source ? source.base + "/" : "https://www.google.com";
    }
  }
}

async function extractPortalCardsFromPage(page, portalId, maxResults = 25) {
  const url = page.url();
  const bodyText = await page
    .evaluate(() => (document.body?.innerText || "").slice(0, 8000))
    .catch(() => "");
  const title = await page.title().catch(() => "");
  const trimmedBody = bodyText.trim();
  const gated =
    trimmedBody.length < 4000 &&
    !/jobs|results|posting/i.test(title) &&
    LOGIN_PATTERNS.test(title + "\n" + trimmedBody.slice(0, 3000));

  const cards = await page.evaluate(
    ({ portalId, maxResults }) => {
      const clean = (v) =>
        String(v || "")
          .replace(/\s+/g, " ")
          .trim();
      const absUrl = (href) => {
        if (!href || !String(href).trim()) return "";
        try {
          const u = new URL(href, location.href);
          if (u.protocol !== "https:") return "";
          return u.toString();
        } catch {
          return "";
        }
      };
      const out = [];
      const seen = new Set();
      const push = (item) => {
        if (!item?.url || seen.has(item.url) || out.length >= maxResults) return;
        seen.add(item.url);
        out.push({
          url: item.url,
          title: clean(item.title).slice(0, 300),
          institution: clean(item.institution).slice(0, 250),
          location: clean(item.location).slice(0, 200),
          snippet: clean(item.snippet).slice(0, 1200),
        });
      };

      // 1. JSON-LD JobPosting entries if embedded on the search page
      for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const walk = (node) => {
            if (!node || typeof node !== "object") return;
            if (Array.isArray(node)) return node.forEach(walk);
            if (
              node["@type"] === "JobPosting" ||
              (Array.isArray(node["@type"]) && node["@type"].includes("JobPosting"))
            ) {
              const u = absUrl(node.url || location.href);
              if (u)
                push({
                  url: u,
                  title: node.title,
                  institution: node.hiringOrganization?.name || "",
                  location:
                    node.jobLocation?.address?.addressCountry ||
                    node.jobLocation?.address?.addressLocality ||
                    "",
                  snippet: node.description || "",
                });
            }
            if (node["@graph"]) walk(node["@graph"]);
            if (node.itemListElement) walk(node.itemListElement);
            if (node.item) walk(node.item);
          };
          walk(JSON.parse(el.textContent || "{}"));
        } catch {}
      }

      // 2. Portal-specific selectors
      if (portalId === "linkedin") {
        // 2a. Classic LinkedIn DOM with /jobs/view/ anchors
        for (const card of document.querySelectorAll(
          ".jobs-search-results__list-item, .scaffold-layout__list-item, .base-card, [data-job-id], li.ember-view",
        )) {
          const link = card.querySelector(
            'a[href*="/jobs/view/"], a.job-card-list__title--link, a.base-card__full-link',
          );
          if (!link) continue;
          const u = absUrl(link.getAttribute("href"));
          if (!u || !/\/jobs\/view\//i.test(u)) continue;
          const cleanU = u.split("?")[0];
          const t =
            card.querySelector(
              ".job-card-list__title, .base-search-card__title, strong, h3",
            )?.textContent || link.textContent;
          const inst = card.querySelector(
            ".job-card-container__primary-description, .artdeco-entity-lockup__subtitle, .base-search-card__subtitle, h4",
          )?.textContent;
          const loc = card.querySelector(
            ".job-card-container__metadata-wrapper, .job-search-card__location",
          )?.textContent;
          push({ url: cleanU, title: t, institution: inst, location: loc });
        }
        // 2b. Modern 2026 signed-in LinkedIn SDUI job cards (`componentkey="job-card-component-ref-<id>"`)
        for (const card of document.querySelectorAll(
          '[componentkey^="job-card-component-ref-"]',
        )) {
          const key = card.getAttribute("componentkey") || "";
          const m = key.match(/(\d{7,})/);
          if (!m) continue;
          const jobUrl = `https://www.linkedin.com/jobs/view/${m[1]}/`;
          const rawLines = (card.innerText || card.textContent || "")
            .split(/\r?\n+/)
            .map((s) => clean(s))
            .filter(
              (s) =>
                s &&
                !/^(actively reviewing applicants|be an early applicant|promoted|easy apply|applied|saved|verified job)$/i.test(
                  s,
                ),
            );
          const first = (rawLines[0] || "").replace(/\s*\(Verified job\)\s*/i, "").trim();
          const second = (rawLines[1] || "").replace(/\s*\(Verified job\)\s*/i, "").trim();
          const titleLine =
            first && second && first === second
              ? first
              : first || second;
          const rest = rawLines.filter((s) => s.replace(/\s*\(Verified job\)\s*/i, "").trim() !== titleLine);
          const instLine = rest[0] || "";
          const locLine = rest[1] || "";
          if (!titleLine) continue;
          push({
            url: jobUrl,
            title: titleLine,
            institution: instLine,
            location: locLine,
            snippet: rawLines.join(" · "),
          });
        }
      } else if (portalId === "indeed") {
        for (const card of document.querySelectorAll(
          ".job_seen_beacon, [data-jk], .resultContent, .tapItem",
        )) {
          const link =
            card.querySelector('a[data-jk], a.jcs-JobTitle, h2 a[href]') ||
            (card.matches("a[href]") ? card : null);
          const jk =
            link?.getAttribute("data-jk") || card.getAttribute("data-jk");
          const rawHref = link?.getAttribute("href");
          const u = jk
            ? `https://www.indeed.com/viewjob?jk=${encodeURIComponent(jk)}`
            : absUrl(rawHref);
          if (!u) continue;
          const t =
            card.querySelector("h2, .jobTitle, a.jcs-JobTitle")?.textContent ||
            link?.textContent;
          const inst = card.querySelector(
            '[data-testid="company-name"], .companyName',
          )?.textContent;
          const loc = card.querySelector(
            '[data-testid="text-location"], .companyLocation',
          )?.textContent;
          const snip = card.querySelector(
            '.job-snippet, [data-testid="jobsnippet_footer"]',
          )?.textContent;
          push({
            url: u,
            title: t,
            institution: inst,
            location: loc,
            snippet: snip,
          });
        }
      } else if (portalId === "glassdoor") {
        for (const card of document.querySelectorAll(
          '[data-test="jobListing"], .JobCard_jobCardContainer__arQlW, li.react-job-listing',
        )) {
          const link = card.querySelector(
            'a[data-test="job-title"], a[href*="job-listing"], a[href*="jobListing"]',
          );
          if (!link) continue;
          const u = absUrl(link.getAttribute("href"));
          if (!u) continue;
          const inst = card.querySelector(
            '[data-test="employer-short-name"], .EmployerProfile_compactEmployerName__LE242',
          )?.textContent;
          const loc = card.querySelector(
            '[data-test="emp-location"]',
          )?.textContent;
          push({
            url: u,
            title: link.textContent,
            institution: inst,
            location: loc,
          });
        }
      } else if (portalId === "researchgatejobs") {
        const byHref = new Map();
        for (const a of document.querySelectorAll('a[href*="/job/"], a[href^="job/"]')) {
          const u = absUrl(a.getAttribute("href"));
          if (!u || !/\/job\/\d+/i.test(u)) continue;
          const txt = clean(a.textContent);
          const card = a.closest("article, li, div[class*='item'], div[class*='job'], div");
          const prev = byHref.get(u);
          if (!prev || (txt && !/^view$/i.test(txt) && txt.length > prev.title.length)) {
            byHref.set(u, {
              url: u,
              title: txt && !/^view$/i.test(txt) ? txt : prev?.title || "",
              snippet: card ? clean(card.innerText || card.textContent).slice(0, 700) : "",
            });
          }
        }
        for (const item of byHref.values()) {
          if (item.title && item.title.length >= 6) push(item);
        }
      }

      // 3. Generic anchor extraction for academic & regional portals
      if (
        ![
          "linkedin",
          "indeed",
          "glassdoor",
          "researchgatejobs",
        ].includes(portalId)
      ) {
        const jobLinkRe =
          portalId === "academicpositions"
            ? /\/ad\/[^/]+/i
            : /(?:\/jobs?\/[^/]+|\/viewjob|\/rc\/clk|\/jobs\/view\/|\/job-listing\/|\/partner\/jobListing|\/unijobs\/listing\/|\/ad\/[^/]+|\/vacanc[^/]*\/|\/position[s]?\/|\/display-job\/|\/ledige-stillinger\/|\/Offres\/|\/en\/jobs\/\d|\/en\/[^/]+\/jobs\/[^/]+-\d+|\/available-jobs\/job|\/details\.cfm|\/job-detail\/|\/stellenangebote--|\/stellenangebot\/|\/offre[^/]*\/|\/lediga-jobb\/|\/annonser\/\d|\/ajo\/jobs\/\d|^\/\d{5,}\/?$)/i;
        const skipTextRe =
          /privacy|cookie|contact|sign in|register|job alert|search jobs|browse jobs|all jobs|terms|help/i;
        for (const a of document.querySelectorAll("a[href]")) {
          if (out.length >= maxResults) break;
          const u = absUrl(a.getAttribute("href"));
          if (!u) continue;
          let parsed;
          try {
            parsed = new URL(u);
          } catch {
            continue;
          }
          const pathAndQuery = parsed.pathname + parsed.search;
          if (!jobLinkRe.test(pathAndQuery) && !jobLinkRe.test(parsed.pathname))
            continue;
          const card = a.closest(
            "article, li, .job, .vacancy, .result, .card, tr, div[class*='job'], div[class*='result']",
          );
          const heading =
            card?.querySelector("h1, h2, h3, h4")?.textContent || a.textContent;
          const label = clean(
            heading ||
              a.getAttribute("aria-label") ||
              a.getAttribute("title") ||
              a.textContent,
          );
          if (label.length < 6 || skipTextRe.test(label)) continue;
          const inst =
            card?.querySelector(
              "[class*='company'], [class*='employer'], [class*='org'], [class*='institution'], [data-testid='company-name']",
            )?.textContent || "";
          const loc =
            card?.querySelector("[class*='location'], [class*='country']")
              ?.textContent || "";
          push({
            url: u,
            title: label,
            institution: inst,
            location: loc,
            snippet: card ? clean(card.innerText || card.textContent).slice(0, 700) : "",
          });
        }
      }
      return out;
    },
    { portalId, maxResults },
  );

  return {
    url,
    title,
    bodyText: trimmedBody,
    gated: gated && cards.length === 0,
    cards,
  };
}

async function capturePortalSnapshot(page) {
  return page
    .evaluate(() => {
      const clean = (v) => String(v || "").replace(/\s+/g, " ").trim();
      const links = [];
      const seen = new Set();
      for (const a of document.querySelectorAll("a[href]")) {
        if (links.length >= 80) break;
        try {
          const u = new URL(a.getAttribute("href"), location.href);
          if (u.protocol !== "https:") continue;
          const href = u.toString();
          if (seen.has(href)) continue;
          const text = clean(a.textContent || a.getAttribute("aria-label"));
          if (text.length < 4) continue;
          seen.add(href);
          links.push({ url: href, text: text.slice(0, 140) });
        } catch {}
      }
      return {
        url: location.href,
        text: (document.body?.innerText || "").slice(0, 14000),
        links,
      };
    })
    .catch(() => null);
}

function tripLinkedInCircuit(guard, reason, warnings) {
  guard?.tripCircuitBreaker(reason);
  warnings.push(
    `LinkedIn safety circuit breaker triggered (24h lock): ${reason} Sign in and verify in Chrome via Connectors before resetting.`,
  );
  return true;
}

class PortalMcpServer {
  constructor(options = {}) {
    this.browser = options.browser || null;
    this.validateUrl = options.validateUrl || safeUrl;
    this.searchFn = options.searchFn || null;
    this.aiCardExtractor = options.aiCardExtractor || null;
    this.aiPostExtractor = options.aiPostExtractor || null;
    this.safetyGuard = options.safetyGuard || null;
    this.gateStore =
      options.gateStore ||
      (options.safetyGuard?.store
        ? new PortalGateStore(options.safetyGuard.store)
        : null);
    this.server = null;
    this.token = crypto.randomBytes(24).toString("hex");
    this.port = 0;
    this.sessions = new Set();
    this.chain = Promise.resolve();
    this.linkedInGeoCache = new Map();
  }

  async resolveLinkedInGeoId(page, location) {
    const clean = String(location || "").trim();
    if (!clean) return "";
    const staticId = lookupLinkedInGeoId(clean);
    if (staticId) return staticId;
    const key = clean.toLowerCase();
    if (this.linkedInGeoCache.has(key)) return this.linkedInGeoCache.get(key) || "";
    if (!page || typeof page.evaluate !== "function") return "";
    const resolved = await page
      .evaluate(async (loc) => {
        try {
          const r = await fetch(
            `/jobs-guest/api/typeaheadHits?typeaheadType=GEO&query=${encodeURIComponent(loc)}`,
          );
          if (!r.ok) return "";
          const arr = await r.json();
          if (!Array.isArray(arr) || !arr.length) return "";
          const exact =
            arr.find(
              (x) => String(x?.displayName || "").trim().toLowerCase() === loc.toLowerCase(),
            ) || arr[0];
          return exact?.id ? String(exact.id) : "";
        } catch {
          return "";
        }
      }, clean)
      .catch(() => "");
    this.linkedInGeoCache.set(key, resolved || "");
    return resolved || "";
  }

  tools() {
    const portalSchema = {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search keywords (e.g. 'speech AI', 'assistant professor computer science')",
        },
        roles: {
          type: "string",
          description: "Comma-separated target roles (e.g. 'Assistant Professor, Lecturer, Postdoc')",
        },
        location: {
          type: "string",
          description: "Country, city, or region filter",
        },
        maxResults: {
          type: "integer",
          description: "Maximum vacancy records to collect (default 20, max 50)",
        },
      },
      required: ["query"],
    };
    const list = [
      {
        name: "search_all_major_portals",
        description:
          "Search major authenticated & JS-rendered portals (LinkedIn Jobs & Hiring Posts, Indeed, Glassdoor, HigherEdJobs, Times Higher Education, AcademicPositions, Interfolio, ResearchGate, Seek) in Chrome and extract structured vacancies.",
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            roles: { type: "string" },
            location: { type: "string" },
            portals: {
              type: "array",
              items: { type: "string" },
              description: "Optional subset of portal IDs",
            },
            maxResults: { type: "integer" },
          },
          required: ["query"],
        },
      },
      {
        name: "search_linkedin_all",
        description:
          "Deep LinkedIn academic discovery: searches both LinkedIn Jobs (with role-targeted queries, split-pane descriptions, and external apply links) and LinkedIn Hiring Posts.",
        annotations: { readOnlyHint: true },
        inputSchema: portalSchema,
      },
      {
        name: "search_linkedin_posts",
        description:
          "Search LinkedIn Hiring Posts (/search/results/content/) in Chrome for faculty, lecturer, and postdoc hiring announcements and unwrap lnkd.in links.",
        annotations: { readOnlyHint: true },
        inputSchema: portalSchema,
      },
      {
        name: "search_portal_jobs",
        description:
          "Search any AcademicApply portal adapter using the persistent Chrome browser.",
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          properties: {
            portal: { type: "string", description: "Connector ID (e.g. indeed, linkedin, glassdoor, the, higheredjobs)" },
            query: { type: "string" },
            roles: { type: "string" },
            location: { type: "string" },
            maxResults: { type: "integer" },
          },
          required: ["portal", "query"],
        },
      },
    ];
    for (const [name, portal] of Object.entries(PORTAL_TOOL_MAP)) {
      const source = SOURCES.find((s) => s.id === portal);
      list.push({
        name,
        description: `Search ${source?.name || portal} via AcademicApply's persistent Chrome session and extract vacancy URLs and descriptions.`,
        annotations: { readOnlyHint: true },
        inputSchema: portalSchema,
      });
    }
    return list;
  }

  async scrapePortal(portalId, query, location, maxResults = 20, signal, opts = {}) {
    if (this.searchFn)
      return this.searchFn(portalId, { query, roles: opts?.roles, location, maxResults }, signal);
    if (!this.browser)
      throw new Error("Browser service is unavailable for portal search.");
    const isLinkedIn = portalId === "linkedin";
    const guard =
      opts?.safetyGuard ||
      this.safetyGuard ||
      (isLinkedIn ? new LinkedInSafetyGuard(null) : null);
    const pacing = opts?.pacing ?? Boolean(this.safetyGuard);
    if (this.gateStore && !opts?.ignoreGates) {
      const rememberedGate = this.gateStore.getGate(portalId);
      if (rememberedGate) {
        const srcName = SOURCES.find((s) => s.id === portalId)?.name || portalId;
        return {
          portal: portalId,
          gated: true,
          gateSkipped: true,
          gateKind: rememberedGate.kind,
          securityTripped: rememberedGate.kind === "security",
          warnings: [
            rememberedGate.kind === "cloudflare"
              ? `${srcName} skipped to avoid repeating Cloudflare checks (${rememberedGate.reason}). Open in Chrome via Connectors to verify once manually.`
              : `${srcName} skipped to avoid opening a login page again (${rememberedGate.reason}). Use Connectors -> Sign in to portals once.`,
          ],
          jobs: [],
          stats: { pagesVisited: 0, paneClicks: 0, directGotos: 0 },
        };
      }
    }
    if (isLinkedIn && guard) {
      const lockStatus = guard.status();
      if (lockStatus.blockedBy === "circuit_breaker") {
        return {
          portal: portalId,
          gated: true,
          securityTripped: true,
          warnings: [
            `LinkedIn safety lock active (${lockStatus.remainingMinutes} min remaining): ${lockStatus.circuitReason}`,
          ],
          jobs: [],
          stats: { pagesVisited: 0, paneClicks: 0, directGotos: 0 },
        };
      }
    }
    const targetCountries = normalizeTargetCountries(location);
    const locs = locationTerms(location);
    let searchPairs = [];
    if (Array.isArray(opts?.plannedTargets) && opts.plannedTargets.length) {
      searchPairs = opts.plannedTargets
        .map((t) => ({
          q: String(t?.q || t?.query || "").trim(),
          loc: String(t?.loc ?? t?.location ?? "").trim(),
        }))
        .filter((t) => t.q)
        .slice(0, 4);
    } else {
      const queries = isLinkedIn
        ? buildLinkedInQueries(query, opts?.roles, location, "jobs")
        : firstQueryTerms(query);
      const searchLocs = locs.length
        ? isLinkedIn
          ? locs.slice(0, 2)
          : ["indeed", "glassdoor"].includes(portalId)
            ? locs.slice(0, 2)
            : [locs[0]]
        : [""];
      const maxPairs = isLinkedIn ? 3 : portalId === "indeed" ? 3 : 2;
      for (const loc of searchLocs) {
        for (const q of queries) {
          searchPairs.push({ q, loc });
          if (searchPairs.length >= maxPairs) break;
        }
        if (searchPairs.length >= maxPairs) break;
      }
    }
    const context = await this.browser.launch();
    const page = await context.newPage();
    if (isLinkedIn && typeof page.setViewportSize === "function") {
      await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
    }
    const collected = new Map();
    const warnings = [];
    let gated = false;
    let securityTripped = false;
    const maxPagesTotal = Number.isFinite(Number(opts?.maxPagesTotal))
      ? Number(opts.maxPagesTotal)
      : isLinkedIn
        ? LINKEDIN_SAFE_LIMITS.maxJobSearchPages
        : 4;
    const maxPaneClicks = Number.isFinite(Number(opts?.maxPaneClicks))
      ? Number(opts.maxPaneClicks)
      : isLinkedIn
        ? LINKEDIN_SAFE_LIMITS.maxPaneClicks
        : 0;
    const maxDirectDetailGotos = Number.isFinite(Number(opts?.maxDirectDetailGotos))
      ? Number(opts.maxDirectDetailGotos)
      : isLinkedIn
        ? LINKEDIN_SAFE_LIMITS.maxDirectDetailGotos
        : Math.min(5, maxResults);
    const defaultDetailLimit = isLinkedIn ? Math.min(maxPaneClicks, 15) : 5;
    const detailLimit = Math.min(
      maxResults,
      opts?.detailLimit !== undefined && Number.isFinite(Number(opts.detailLimit))
        ? Math.max(0, Number(opts.detailLimit))
        : defaultDetailLimit,
    );
    const roleList = (
      Array.isArray(opts?.roles)
        ? opts.roles
        : String(opts?.roles || "").split(/[,;\n]+/)
    )
      .map((r) => String(r || "").trim())
      .filter(Boolean);
    let prefetchedDetails = 0;
    let pagesVisited = 0;
    let directGotos = 0;
    try {
      const maxPagesPerPair = isLinkedIn ? 2 : 2;
      const pairStates = searchPairs.map(({ q, loc }) => {
        const cachedGeoId = isLinkedIn
          ? lookupLinkedInGeoId(loc) ||
            this.linkedInGeoCache.get(String(loc || "").trim().toLowerCase()) ||
            ""
          : "";
        const { source, url } = portalSearchTarget(portalId, q, loc, cachedGeoId);
        return {
          q,
          loc,
          cachedGeoId,
          source,
          baseUrl: url,
          nextUrl: url,
          done: false,
          retriedGeoForLoc: false,
        };
      });

      // Visit breadth-first across targets (page 0 of every country/query before page 1)
      // so multi-country searches do not exhaust their page budget on the first country.
      for (let pageIdx = 0; pageIdx < maxPagesPerPair; pageIdx++) {
        if (signal?.aborted) throw new Error("Portal search cancelled");
        if (collected.size >= maxResults || pagesVisited >= maxPagesTotal) break;
        for (const pair of pairStates) {
          if (signal?.aborted) throw new Error("Portal search cancelled");
          if (collected.size >= maxResults || pagesVisited >= maxPagesTotal) break;
          if (gated || securityTripped) break;
          if (pair.done) continue;

          for (let attempt = 0; attempt < 2; attempt++) {
            const pageUrl = pageIdx === 0 ? pair.baseUrl : pair.nextUrl;
            if (!pageUrl) {
              pair.done = true;
              break;
            }
            if (pagesVisited > 0 && pacing) {
              await jitterDelay(
                isLinkedIn
                  ? LINKEDIN_SAFE_LIMITS.delays.betweenSearchPagesMs
                  : [1800, 3600],
                signal,
                true,
              );
            }
            try {
              const portalStartedAt = Date.now();
              await this.validateUrl(pageUrl);
              pagesVisited++;
              const response = await page.goto(pageUrl, {
                waitUntil: "domcontentloaded",
                timeout: 30000,
              });
              if (isLinkedIn && guard) {
                const preRisk = detectLinkedInRiskSignal({
                  url: page.url() || pageUrl,
                  status: response?.status?.() || 0,
                  title: await page.title().catch(() => ""),
                });
                if (
                  preRisk.kind === "security" &&
                  tripLinkedInCircuit(guard, preRisk.reason, warnings)
                ) {
                  securityTripped = true;
                  gated = true;
                  pair.done = true;
                  break;
                }
              }
              await waitForPortalResults(page, portalId, 10000);
              await scrollPortalResults(
                page,
                portalId,
                Math.min(25, maxResults - collected.size),
                { pacing, signal },
              );
              const extracted = await extractPortalCardsFromPage(
                page,
                portalId,
                Math.max(maxResults * 2, maxResults - collected.size),
              );
              if (isLinkedIn && guard) {
                const postRisk = detectLinkedInRiskSignal({
                  url: extracted.url || page.url(),
                  status: response?.status?.() || 0,
                  title: extracted.title || "",
                  bodyText: extracted.bodyText || "",
                  authwallPresent: extracted.gated && !extracted.cards.length,
                });
                if (
                  postRisk.kind === "security" &&
                  tripLinkedInCircuit(guard, postRisk.reason, warnings)
                ) {
                  securityTripped = true;
                  gated = true;
                  pair.done = true;
                  break;
                }
              }
              if (!isLinkedIn && !extracted.cards.length) {
                const portalGate = detectPortalGateSignal({
                  url: extracted.url || page.url(),
                  status: response?.status?.() || 0,
                  title: extracted.title || "",
                  bodyText: extracted.bodyText || "",
                });
                if (portalGate.kind === "cloudflare") {
                  gated = true;
                  this.gateStore?.recordGate(portalId, {
                    kind: "cloudflare",
                    reason: portalGate.reason,
                    url: extracted.url || pageUrl,
                  });
                  warnings.push(
                    `${pair.source.name} showed a Cloudflare human-verification check (${portalGate.reason}). Automated tools cannot solve Cloudflare; use Connectors -> Sign in / Open in Chrome to verify once manually.`,
                  );
                  pair.done = true;
                  break;
                }
                if (portalGate.kind === "authwall") extracted.gated = true;
              }
              if (extracted.gated) {
                gated = true;
                this.gateStore?.recordGate(portalId, {
                  kind: securityTripped ? "security" : "authwall",
                  reason: `${pair.source.name} requires sign-in`,
                  url: extracted.url || pageUrl,
                });
                warnings.push(
                  `${pair.source.name} requires sign-in or human verification in Chrome (${Math.round((Date.now() - portalStartedAt) / 1000)}s). Use Sign in to portals in Connectors.`,
                );
                pair.done = true;
                break;
              }
              if (extracted.cards.length) {
                this.gateStore?.clearGates([portalId]);
              }
              if (
                !extracted.cards.length &&
                this.aiCardExtractor &&
                (extracted.bodyText?.length || 0) >= 350
              ) {
                const snapshot = await capturePortalSnapshot(page);
                if (snapshot) {
                  const aiCards = await this.aiCardExtractor(snapshot, {
                    portalId,
                    query: pair.q,
                    location: pair.loc,
                    maxResults: Math.max(maxResults, 12),
                    signal,
                  }).catch(() => []);
                  if (aiCards?.length) extracted.cards = aiCards;
                }
              }
              if (!extracted.cards.length) {
                if (pageIdx === 0)
                  warnings.push(
                    `${pair.source.name}: 0 cards extracted (${Math.round((Date.now() - portalStartedAt) / 1000)}s).`,
                  );
                pair.done = true;
                break;
              }
              let addedOnPage = 0;
              const addedUrls = [];
              for (const card of extracted.cards) {
                let cleanUrl = card.url;
                try {
                  cleanUrl = canonicalUrl(cleanUrl);
                } catch {}
                const inferred = inferCountry(
                  `${card.location || ""} ${card.title || ""} ${card.snippet || ""}`,
                );
                if (
                  targetCountries.size &&
                  inferred !== "Unknown" &&
                  !targetCountries.has(inferred)
                )
                  continue;
                const resolvedCountry =
                  inferred !== "Unknown"
                    ? inferred
                    : targetCountries.size === 1
                      ? [...targetCountries][0]
                      : pair.loc && ALL_COUNTRIES.includes(pair.loc)
                        ? pair.loc
                        : pair.source.countries?.length === 1
                          ? pair.source.countries[0]
                          : "Unknown";
                if (!collected.has(cleanUrl) && collected.size < maxResults) {
                  collected.set(cleanUrl, {
                    ...card,
                    url: cleanUrl,
                    portal: portalId,
                    sourceName: pair.source.name,
                    country: resolvedCountry,
                  });
                  addedUrls.push(cleanUrl);
                  addedOnPage++;
                }
              }
              if (
                isLinkedIn &&
                pageIdx === 0 &&
                addedOnPage === 0 &&
                pair.loc &&
                !pair.cachedGeoId &&
                !pair.retriedGeoForLoc &&
                pagesVisited < maxPagesTotal
              ) {
                const dynamicGeoId = await this.resolveLinkedInGeoId(page, pair.loc);
                if (dynamicGeoId) {
                  pair.retriedGeoForLoc = true;
                  pair.cachedGeoId = dynamicGeoId;
                  pair.baseUrl = portalSearchTarget(
                    portalId,
                    pair.q,
                    pair.loc,
                    dynamicGeoId,
                  ).url;
                  continue;
                }
              }
              if (addedOnPage === 0 && pageIdx === 0) {
                warnings.push(
                  `${pair.source.name}: ${extracted.cards.length} card(s) extracted for '${pair.loc || "Any"}' were outside target countries.`,
                );
              }
              if (isLinkedIn && addedUrls.length && prefetchedDetails < detailLimit) {
                const paneCap = Math.min(detailLimit, maxPaneClicks || detailLimit);
                const paneTargets = roleList.length
                  ? addedUrls.filter((u) =>
                      roleMatches(collected.get(u)?.title || "", roleList),
                    )
                  : addedUrls;
                for (const u of paneTargets) {
                  if (signal?.aborted) throw new Error("Portal search cancelled");
                  if (prefetchedDetails >= paneCap) break;
                  const jobId = u.match(/\/jobs\/view\/(\d+)/)?.[1];
                  if (!jobId) continue;
                  if (prefetchedDetails > 0 && pacing) {
                    await jitterDelay(
                      LINKEDIN_SAFE_LIMITS.delays.betweenPaneClicksMs,
                      signal,
                      true,
                    );
                  }
                  const item = collected.get(u);
                  const pane = await clickLinkedInCardAndReadPane(
                    page,
                    jobId,
                    5500,
                    item?.title || "",
                  );
                  if (!pane) continue;
                  if (item) {
                    let verifiedAppUrl = "";
                    if (pane.applicationUrl) {
                      try {
                        await this.validateUrl(pane.applicationUrl);
                        verifiedAppUrl = pane.applicationUrl;
                      } catch {}
                    }
                    item.prefetchedDetail = {
                      ...pane,
                      applicationUrl: verifiedAppUrl,
                    };
                    prefetchedDetails++;
                  }
                }
              }
              if (addedOnPage === 0) {
                pair.done = true;
              } else if (pageIdx + 1 < maxPagesPerPair) {
                pair.nextUrl = await nextPortalPageUrl(
                  portalId,
                  pair.baseUrl,
                  pageIdx + 1,
                  page,
                );
                if (!pair.nextUrl) pair.done = true;
              }
            } catch (error) {
              if (signal?.aborted) throw error;
              warnings.push(`${pair.source.name}: ${error.message}`);
              pair.done = true;
            }
            break;
          }
        }
        if (gated || securityTripped) break;
      }

      // Enrich top cards (prioritize role-matching cards when roles are provided)
      const collectedItems = [...collected.values()];
      if (isLinkedIn && roleList.length) {
        collectedItems.sort(
          (a, b) =>
            Number(roleMatches(b.title || "", roleList)) -
            Number(roleMatches(a.title || "", roleList)),
        );
      }
      const jobs = [];
      let enriched = 0;
      for (const item of collectedItems) {
        if (signal?.aborted) throw new Error("Portal search cancelled");
        const cardDesc = [
          item.title,
          item.institution ? `Institution: ${item.institution}` : "",
          item.location || item.country ? `Location: ${item.location || item.country}` : "",
          item.snippet || "",
        ]
          .filter(Boolean)
          .join("\n");
        let record = {
          url: item.url,
          title: item.title,
          institution: item.institution || "Institution not identified",
          country: item.country || "Unknown",
          description:
            (item.snippet || "").length >= 150
              ? item.snippet
              : cardDesc.length >= 150
                ? cardDesc
                : item.snippet || cardDesc,
          applicationUrl: item.url,
          official: isOfficialAcademicUrl(item.url),
          browserVerified: false,
        };
        if (item.prefetchedDetail?.description?.length >= 150) {
          enriched++;
          const pane = item.prefetchedDetail;
          const paneCountry = inferCountry(
            `${pane.location || item.location || ""} ${pane.description.slice(0, 1000)}`,
          );
          const applyTarget = pane.applicationUrl || item.url;
          record = {
            ...record,
            institution: pane.institution || record.institution,
            country:
              paneCountry && paneCountry !== "Unknown"
                ? paneCountry
                : item.country || "Unknown",
            description: pane.description,
            applicationUrl: applyTarget,
            official: isOfficialAcademicUrl(applyTarget) || isOfficialAcademicUrl(item.url),
            browserVerified: true,
          };
        } else if (
          !gated &&
          !securityTripped &&
          enriched < detailLimit &&
          directGotos < maxDirectDetailGotos &&
          (!isLinkedIn || !roleList.length || roleMatches(item.title || "", roleList))
        ) {
          enriched++;
          directGotos++;
          if (directGotos > 1 && pacing) {
            await jitterDelay(LINKEDIN_SAFE_LIMITS.delays.betweenSearchPagesMs, signal, true);
          }
          try {
            await this.validateUrl(item.url);
            const detailResp = await page.goto(item.url, {
              waitUntil: "domcontentloaded",
              timeout: 22000,
            });
            if (isLinkedIn && guard) {
              const detailRisk = detectLinkedInRiskSignal({
                url: page.url() || item.url,
                status: detailResp?.status?.() || 0,
                title: await page.title().catch(() => ""),
              });
              if (
                detailRisk.kind === "security" &&
                tripLinkedInCircuit(guard, detailRisk.reason, warnings)
              ) {
                securityTripped = true;
                gated = true;
                jobs.push(record);
                continue;
              }
            }
            await waitForDetailContent(page, portalId, 8000);
            const html = await page.content();
            const source = SOURCES.find((s) => s.id === portalId) || {};
            const parsed = extractListing(html, page.url(), source);
            let bestDesc = portalId === "linkedin" ? "" : parsed.description || "";
            const blockedTitle = /access restricted|just a moment|verify you are human|forbidden|access denied|attention required/i.test(
              parsed.title || "",
            );
            if (!blockedTitle && bestDesc.length < 150) {
              const renderedText = await page
                .evaluate(() => {
                  const box = document.querySelector(
                    "#jobDescriptionText, .jobs-description__content, .jobs-box__html-content, [data-testid='expandable-text-box'], main, article",
                  );
                  return (box?.innerText || document.body?.innerText || "")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 6000);
                })
                .catch(() => "");
              if (renderedText.length >= 150 && !LOGIN_PATTERNS.test(renderedText.slice(0, 600))) {
                bestDesc = renderedText;
              }
            }
            if (!blockedTitle && bestDesc.length < 150 && parsed.description) {
              bestDesc = parsed.description;
            }
            if (
              !blockedTitle &&
              bestDesc.length >= 150 &&
              !/access restricted|just a moment|verify you are human|enable cookies/i.test(
                bestDesc.slice(0, 400),
              )
            ) {
              const cleanParsedTitle =
                portalId === "linkedin"
                  ? item.title
                  : parsed.title && !/^jobs \| linkedin$/i.test(parsed.title)
                    ? parsed.title
                    : item.title;
              const detailCountry =
                parsed.country && parsed.country !== "Unknown"
                  ? parsed.country
                  : inferCountry(`${item.location || ""} ${bestDesc.slice(0, 1000)}`);
              const safeAppUrl =
                portalId === "linkedin" &&
                /linkedin\.com/i.test(parsed.applicationUrl || "") &&
                parsed.applicationUrl !== item.url
                  ? item.url
                  : parsed.applicationUrl || item.url;
              record = {
                ...parsed,
                url: item.url,
                applicationUrl: safeAppUrl,
                title: cleanParsedTitle,
                institution:
                  parsed.institution && parsed.institution !== "Institution not identified"
                    ? parsed.institution
                    : item.institution || "Institution not identified",
                country:
                  detailCountry && detailCountry !== "Unknown"
                    ? detailCountry
                    : item.country || "Unknown",
                description: bestDesc,
                official: isOfficialAcademicUrl(page.url || item.url, source),
                browserVerified: true,
              };
            }
          } catch {}
        }
        jobs.push(record);
      }
      return {
        portal: portalId,
        gated,
        securityTripped,
        warnings,
        jobs,
        stats: {
          pagesVisited,
          paneClicks: prefetchedDetails,
          directGotos,
        },
      };
    } finally {
      await page.close().catch(() => {});
    }
  }

  /**
   * Search LinkedIn content posts for academic hiring announcements and extract structured vacancies.
   */
  async scrapeLinkedInPosts(query, location, roles = "", maxResults = 15, signal, opts = {}) {
    if (this.searchFn)
      return this.searchFn(
        "linkedin_posts",
        { query, roles, location, maxResults },
        signal,
      );
    if (!this.browser)
      throw new Error("Browser service is unavailable for portal search.");
    const guard = opts?.safetyGuard || this.safetyGuard || new LinkedInSafetyGuard(null);
    const pacing = opts?.pacing ?? Boolean(this.safetyGuard);
    const lockStatus = guard.status();
    if (lockStatus.blockedBy === "circuit_breaker") {
      return {
        portal: "linkedin_posts",
        gated: true,
        securityTripped: true,
        warnings: [
          `LinkedIn safety lock active (${lockStatus.remainingMinutes} min remaining): ${lockStatus.circuitReason}`,
        ],
        jobs: [],
        stats: { pagesVisited: 0 },
      };
    }
    const maxPagesTotal = Number.isFinite(Number(opts?.maxPagesTotal))
      ? Number(opts.maxPagesTotal)
      : LINKEDIN_SAFE_LIMITS.maxPostSearchPages;
    const postQueries = (
      Array.isArray(opts?.plannedQueries) && opts.plannedQueries.length
        ? opts.plannedQueries
        : buildLinkedInQueries(query, roles, location, "posts")
    ).slice(0, maxPagesTotal);
    const targetCountries = normalizeTargetCountries(location);
    const context = await this.browser.launch();
    const page = await context.newPage();
    const collectedPosts = new Map();
    const warnings = [];
    let gated = false;
    let securityTripped = false;
    let pagesVisited = 0;
    try {
      for (const q of postQueries) {
        if (signal?.aborted) throw new Error("Portal search cancelled");
        if (collectedPosts.size >= Math.max(maxResults, 20) || pagesVisited >= maxPagesTotal)
          break;
        if (pagesVisited > 0 && pacing) {
          await jitterDelay(LINKEDIN_SAFE_LIMITS.delays.betweenSearchPagesMs, signal, true);
        }
        const { source, url } = portalSearchTarget("linkedin_posts", q, location);
        try {
          const started = Date.now();
          await this.validateUrl(url);
          pagesVisited++;
          const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
          const preRisk = detectLinkedInRiskSignal({
            url: page.url() || url,
            status: response?.status?.() || 0,
            title: await page.title().catch(() => ""),
          });
          if (
            preRisk.kind === "security" &&
            tripLinkedInCircuit(guard, preRisk.reason, warnings)
          ) {
            securityTripped = true;
            gated = true;
            break;
          }
          await waitForPortalResults(page, "linkedin_posts", 10000);
          await scrollPortalResults(page, "linkedin_posts", Math.min(20, maxResults), {
            pacing,
            signal,
          });
          const extracted = await extractLinkedInPostsFromPage(
            page,
            Math.max(20, maxResults),
          );
          const postRisk = detectLinkedInRiskSignal({
            url: extracted.url || page.url(),
            status: response?.status?.() || 0,
            title: extracted.title || "",
            authwallPresent: extracted.gated && !extracted.posts.length,
          });
          if (
            postRisk.kind === "security" &&
            tripLinkedInCircuit(guard, postRisk.reason, warnings)
          ) {
            securityTripped = true;
            gated = true;
            break;
          }
          if (extracted.gated) {
            gated = true;
            warnings.push(
              `${source.name} requires sign-in in Chrome (${Math.round((Date.now() - started) / 1000)}s). Use Sign in to portals in Connectors.`,
            );
            break;
          }
          for (const post of extracted.posts) {
            if (!collectedPosts.has(post.postUrl)) {
              collectedPosts.set(post.postUrl, post);
            }
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          warnings.push(`${source.name}: ${error.message}`);
        }
      }
    } finally {
      await page.close().catch(() => {});
    }

    if (gated || !collectedPosts.size) {
      if (!gated && !warnings.length) {
        warnings.push("LinkedIn Hiring Posts: 0 hiring posts found.");
      }
      return {
        portal: "linkedin_posts",
        gated,
        securityTripped,
        warnings,
        jobs: [],
        stats: { pagesVisited },
      };
    }

    if (typeof this.aiPostExtractor !== "function") {
      warnings.push(
        "Enable AI processing in Settings to extract structured vacancies from LinkedIn Hiring Posts.",
      );
      return {
        portal: "linkedin_posts",
        gated: false,
        securityTripped: false,
        warnings,
        jobs: [],
        stats: { pagesVisited },
      };
    }

    const roleList = (Array.isArray(roles) ? roles : String(roles || "").split(/[,;\n]+/))
      .map((r) => String(r || "").trim())
      .filter(Boolean);
    const extractedJobs = await this.aiPostExtractor(
      Array.from(collectedPosts.values()).slice(0, 15),
      {
        roles: roleList,
        keywords: query,
        countries: [...targetCountries],
        signal,
      },
    ).catch((err) => {
      warnings.push(`LinkedIn Hiring Posts AI extraction failed: ${err.message}`);
      return [];
    });

    const filteredJobs = (extractedJobs || []).filter((job) => {
      if (!targetCountries.size || !job?.country || job.country === "Unknown")
        return true;
      return targetCountries.has(job.country);
    });

    return {
      portal: "linkedin_posts",
      gated: false,
      securityTripped: false,
      warnings,
      jobs: filteredJobs.slice(0, maxResults),
      stats: { pagesVisited },
    };
  }

  _safetyCheck(opts = {}) {
    if (!this.safetyGuard || this.searchFn) return null;
    const check = this.safetyGuard.canRun({
      scheduled: !!opts.scheduled,
      forceCooldownBypass: !!opts.forceCooldownBypass,
    });
    if (check.allowed) return null;
    if (check.blockedBy === "circuit_breaker") {
      return `LinkedIn safety lock active (${check.remainingMinutes} min remaining): ${check.circuitReason}`;
    }
    if (check.blockedBy === "daily_limit") {
      return `Daily LinkedIn safety cap (${check.maxDailyRuns} runs / 24h) reached. Next safe run in ${check.remainingMinutes} min.`;
    }
    return `LinkedIn safety cooldown active (${check.remainingMinutes} min remaining before next safe run).`;
  }

  async callTool(name, args = {}, signal) {
    const query = String(args.query || "").trim() || "computer science";
    const roles = args.roles || "";
    const location = String(args.location || "").trim();
    const maxResults = Math.min(50, Math.max(5, Number(args.maxResults) || 20));
    const mergeJobs = (res, allJobs, seen, warnings, gatedPortals, portalLabel) => {
      if (res.gated) gatedPortals.push(portalLabel);
      warnings.push(...(res.warnings || []));
      for (const job of res.jobs || []) {
        let key = job.url;
        try {
          key = canonicalUrl(key);
        } catch {}
        if (job.postingKey) key = `${key}::${job.postingKey}`;
        if (!seen.has(key) && allJobs.length < maxResults) {
          seen.add(key);
          allJobs.push(job);
        }
      }
    };

    if (name === "search_linkedin_posts") {
      const blockedMsg = this._safetyCheck({ forceCooldownBypass: args.force === true });
      if (blockedMsg) {
        return { portal: "linkedin_posts", gated: true, warnings: [blockedMsg], jobs: [] };
      }
      if (!this.searchFn) this.safetyGuard?.recordRunStart();
      const res = await this.scrapeLinkedInPosts(query, location, roles, maxResults, signal);
      if (!this.searchFn && !res.securityTripped) {
        this.safetyGuard?.recordRunEnd({ pagesVisited: res.stats?.pagesVisited || 0 });
      }
      return res;
    }

    if (name === "search_linkedin_all") {
      const blockedMsg = this._safetyCheck({ forceCooldownBypass: args.force === true });
      if (blockedMsg) {
        return {
          portal: "linkedin_all",
          portals: ["linkedin", "linkedin_posts"],
          jobs: [],
          gatedPortals: ["linkedin"],
          warnings: [blockedMsg],
        };
      }
      if (!this.searchFn) this.safetyGuard?.recordRunStart();
      const allJobs = [];
      const gatedPortals = [];
      const warnings = [];
      const seen = new Set();
      const jobsCap = Math.max(10, Math.ceil(maxResults * 0.7));
      const jobsRes = await this.scrapePortal(
        "linkedin",
        query,
        location,
        jobsCap,
        signal,
        { roles, detailLimit: Math.min(15, jobsCap), maxDirectDetailGotos: 2 },
      );
      mergeJobs(jobsRes, allJobs, seen, warnings, gatedPortals, "linkedin");
      let totalPages = jobsRes.stats?.pagesVisited || 0;
      let tripped = !!jobsRes.securityTripped;
      if (!jobsRes.gated && !jobsRes.securityTripped && allJobs.length < maxResults) {
        if (this.safetyGuard && !this.searchFn) {
          await jitterDelay(LINKEDIN_SAFE_LIMITS.delays.beforePostsMs, signal, true);
        }
        const postsRes = await this.scrapeLinkedInPosts(
          query,
          location,
          roles,
          Math.max(10, maxResults - allJobs.length + 5),
          signal,
        );
        totalPages += postsRes.stats?.pagesVisited || 0;
        tripped = tripped || !!postsRes.securityTripped;
        mergeJobs(
          postsRes,
          allJobs,
          seen,
          warnings,
          gatedPortals,
          "linkedin_posts",
        );
      }
      if (!this.searchFn && !tripped) {
        this.safetyGuard?.recordRunEnd({ pagesVisited: totalPages });
      }
      return {
        portal: "linkedin_all",
        portals: ["linkedin", "linkedin_posts"],
        jobs: allJobs.slice(0, maxResults),
        gatedPortals,
        warnings,
      };
    }

    if (name === "search_all_major_portals") {
      const targetCountries = normalizeTargetCountries(location);
      const portalPool = [...new Set([...MAJOR_PORTALS, ...REGIONAL_PORTALS])];
      const regionalDefaultPortals = portalPool
        .filter((p) => {
          if (!targetCountries.size) return MAJOR_PORTALS.includes(p);
          const src = SOURCES.find((s) => s.id === p);
          if (!src) return false;
          if (!sourceMatches(src, { countries: [...targetCountries] }))
            return false;
          if (src.region === "All") return MAJOR_PORTALS.includes(p);
          return true;
        })
        .sort((a, b) => {
          const sa = SOURCES.find((s) => s.id === a);
          const sb = SOURCES.find((s) => s.id === b);
          const regionalA = sa?.region !== "All" ? 0 : 1;
          const regionalB = sb?.region !== "All" ? 0 : 1;
          if (regionalA !== regionalB) return regionalA - regionalB;
          const usOnlyPenalty = (id) =>
            id === "higheredjobs" &&
            targetCountries.size &&
            !targetCountries.has("United States")
              ? 1
              : 0;
          return usOnlyPenalty(a) - usOnlyPenalty(b);
        });
      const targetPortals = Array.isArray(args.portals) && args.portals.length
        ? args.portals.filter((p) => SOURCES.some((s) => s.id === p))
        : regionalDefaultPortals;
      const basePerPortal = Math.max(
        6,
        Math.ceil(maxResults / Math.max(1, targetPortals.length)) + 3,
      );
      const startedAt = Date.now();
      const allJobs = [];
      const gatedPortals = [];
      const warnings = [];
      const seen = new Set();
      let portalIndex = 0;
      for (const portalId of targetPortals) {
        if (signal?.aborted) throw new Error("Portal search cancelled");
        if (allJobs.length >= maxResults || Date.now() - startedAt > 240000) break;
        if (this.gateStore && !args.ignoreGates && !args.force) {
          const rememberedGate = this.gateStore.getGate(portalId);
          if (rememberedGate) {
            const srcName = SOURCES.find((s) => s.id === portalId)?.name || portalId;
            gatedPortals.push(portalId);
            warnings.push(
              rememberedGate.kind === "cloudflare"
                ? `${srcName} skipped automatically (Cloudflare verification needed — open in Chrome via Connectors once).`
                : `${srcName} skipped automatically to avoid launching a login page (${rememberedGate.reason}). Sign in once via Connectors.`,
            );
            continue;
          }
        }
        if (portalIndex > 0 && this.safetyGuard && !this.searchFn) {
          await jitterDelay([2000, 4000], signal, true);
        }
        portalIndex++;
        const perPortal =
          portalId === "linkedin"
            ? Math.min(maxResults, Math.max(basePerPortal, 14))
            : portalId === "indeed"
              ? Math.min(maxResults, Math.max(basePerPortal, 10))
              : basePerPortal;
        try {
          if (portalId === "linkedin") {
            const blockedMsg = this._safetyCheck({ forceCooldownBypass: args.force === true });
            if (blockedMsg) {
              gatedPortals.push("linkedin");
              warnings.push(blockedMsg);
              continue;
            }
            if (!this.searchFn) this.safetyGuard?.recordRunStart();
          }
          const res = await this.scrapePortal(
            portalId,
            query,
            location,
            perPortal,
            signal,
            {
              roles,
              detailLimit:
                portalId === "linkedin"
                  ? Math.min(15, perPortal)
                  : Math.min(6, perPortal),
              maxDirectDetailGotos: portalId === "linkedin" ? 2 : 6,
            },
          );
          mergeJobs(res, allJobs, seen, warnings, gatedPortals, portalId);
          let liPages = res.stats?.pagesVisited || 0;
          let liTripped = !!res.securityTripped;
          if (
            portalId === "linkedin" &&
            !res.gated &&
            !res.securityTripped &&
            allJobs.length < maxResults &&
            Date.now() - startedAt < 210000
          ) {
            if (this.safetyGuard && !this.searchFn) {
              await jitterDelay(LINKEDIN_SAFE_LIMITS.delays.beforePostsMs, signal, true);
            }
            const postsRes = await this.scrapeLinkedInPosts(
              query,
              location,
              roles,
              Math.min(15, Math.max(8, maxResults - allJobs.length)),
              signal,
            ).catch((error) => ({
              gated: false,
              warnings: [`LinkedIn Hiring Posts: ${error.message}`],
              jobs: [],
            }));
            liPages += postsRes.stats?.pagesVisited || 0;
            liTripped = liTripped || !!postsRes.securityTripped;
            mergeJobs(
              postsRes,
              allJobs,
              seen,
              warnings,
              gatedPortals,
              "linkedin_posts",
            );
          }
          if (portalId === "linkedin" && !this.searchFn && !liTripped) {
            this.safetyGuard?.recordRunEnd({ pagesVisited: liPages });
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          warnings.push(`${portalId}: ${error.message}`);
        }
      }
      return {
        jobs: allJobs.slice(0, maxResults),
        gatedPortals,
        warnings,
      };
    }
    const portalId =
      PORTAL_TOOL_MAP[name] ||
      (name === "search_portal_jobs" ? String(args.portal || "").trim() : "");
    if (!portalId) throw new Error(`Unknown MCP portal tool: ${name}`);
    return this.scrapePortal(portalId, query, location, maxResults, signal, {
      roles,
      detailLimit: portalId === "linkedin" ? Math.min(20, maxResults) : 8,
    });
  }

  async start() {
    if (this.server) return { endpoint: this.endpoint, token: this.token };
    this.server = http.createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        res.writeHead(403);
        res.end('{"error":"Unauthorized"}');
        return;
      }
      if (req.method === "DELETE") {
        const sid = req.headers["mcp-session-id"];
        if (sid) this.sessions.delete(sid);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405);
        res.end();
        return;
      }
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 200000) {
          res.writeHead(413);
          res.end();
          return;
        }
      }
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const send = (result, extraHeaders = {}) => {
        for (const [k, v] of Object.entries(extraHeaders))
          res.setHeader(k, v);
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      };
      if (msg.method === "initialize") {
        const sid = crypto.randomUUID();
        this.sessions.add(sid);
        return send(
          {
            protocolVersion: msg.params?.protocolVersion || "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: {
              name: "academicapply-portal-mcp",
              version: "1.0.0",
            },
          },
          { "Mcp-Session-Id": sid },
        );
      }
      if (msg.method === "tools/list") return send({ tools: this.tools() });
      if (msg.method !== "tools/call") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: "Method not found" },
          }),
        );
        return;
      }
      try {
        const operation = this.chain.then(() =>
          this.callTool(msg.params?.name, msg.params?.arguments || {}),
        );
        this.chain = operation.catch(() => {});
        const payload = await operation;
        send({
          structuredContent: payload,
          content: [{ type: "text", text: JSON.stringify(payload) }],
        });
      } catch (error) {
        send({
          isError: true,
          content: [{ type: "text", text: error.message }],
        });
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", resolve);
    });
    this.port = this.server.address().port;
    this.endpoint = `http://127.0.0.1:${this.port}/mcp`;
    return { endpoint: this.endpoint, token: this.token };
  }

  async openPortalsForLogin(portalIds = ["linkedin", "indeed", "glassdoor"]) {
    if (!this.browser)
      throw new Error("Chrome browser service is unavailable.");
    this.gateStore?.clearGates(portalIds);
    const targets = portalIds.map((id) => ({
      id,
      url: portalLoginUrl(id),
    }));
    if (typeof this.browser.openCleanChrome === "function") {
      const launchResult = await this.browser.openCleanChrome(
        targets.map((item) => item.url),
      );
      return {
        opened: targets,
        ...launchResult,
      };
    }
    const context = await this.browser.launch();
    const opened = [];
    for (const item of targets) {
      const page = await context.newPage();
      await page
        .goto(item.url, { waitUntil: "domcontentloaded", timeout: 35000 })
        .catch(() => {});
      await page.bringToFront().catch(() => {});
      opened.push(item);
    }
    return {
      opened,
      message:
        "Opened portal sign-in tabs in AcademicApply's Chrome window. Sign in to the portals you use, then run search or Test connector.",
    };
  }

  async close() {
    if (this.server) {
      this.server.closeAllConnections?.();
      this.server.close();
      this.server = null;
    }
  }
}

module.exports = {
  PortalMcpServer,
  MAJOR_PORTALS,
  PORTAL_TOOL_MAP,
  LINKEDIN_GEO_IDS,
  lookupLinkedInGeoId,
  portalSearchTarget,
  portalLoginUrl,
  extractPortalCardsFromPage,
  extractLinkedInPostsFromPage,
  buildLinkedInQueries,
};
