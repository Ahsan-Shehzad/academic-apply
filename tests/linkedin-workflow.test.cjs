const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Store } = require("../desktop/store.cjs");
const { Discovery } = require("../desktop/discovery.cjs");
const { PortalMcpServer } = require("../desktop/portal-mcp.cjs");
const {
  LinkedInSafetyGuard,
  detectLinkedInRiskSignal,
} = require("../desktop/linkedin-safety.cjs");
const {
  planLinkedInStrategyWithAi,
  enrichLinkedInJobsWithAi,
  extractLinkedInPostsWithAi,
} = require("../desktop/ai-extractor.cjs");
const { runSearch } = require("../desktop/search-runner.cjs");

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "academic-linkedin-"));
  const store = await Store.open(root);
  return {
    root,
    store,
    cleanup: () => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("detectLinkedInRiskSignal separates security challenges and rate limits from guest authwalls", () => {
  assert.equal(
    detectLinkedInRiskSignal({ url: "https://www.linkedin.com/jobs/search/", status: 200, title: "Jobs | LinkedIn", bodyText: "Assistant Professor at NUS".repeat(250) }).kind,
    "none",
  );
  assert.equal(
    detectLinkedInRiskSignal({ url: "https://www.linkedin.com/jobs/search/", status: 999 }).kind,
    "security",
  );
  assert.equal(
    detectLinkedInRiskSignal({ url: "https://www.linkedin.com/checkpoint/challenge/AgE..." }).kind,
    "security",
  );
  assert.equal(
    detectLinkedInRiskSignal({ bodyText: "Let's do a quick security check before continuing." }).kind,
    "security",
  );
  assert.equal(
    detectLinkedInRiskSignal({ url: "https://www.linkedin.com/authwall", authwallPresent: true }).kind,
    "authwall",
  );
});

test("LinkedInSafetyGuard enforces cooldowns, rolling 24h cap, and 24h persistent circuit breaker", async () => {
  const f = await fixture();
  try {
    const guard = new LinkedInSafetyGuard(f.store);
    const t0 = Date.parse("2026-12-06T08:00:00Z");

    assert.equal(guard.canRun({ scheduled: false }, t0).allowed, true);
    guard.recordRunStart(t0);
    guard.recordRunEnd({ pagesVisited: 4 });

    // Immediate scheduled rerun is blocked by 4h scheduled cooldown
    const schedBlocked = guard.canRun({ scheduled: true }, t0 + 30 * 60 * 1000);
    assert.equal(schedBlocked.allowed, false);
    assert.equal(schedBlocked.blockedBy, "cooldown");

    // Immediate manual rerun is blocked by 10m manual cooldown unless bypassed
    assert.equal(guard.canRun({ scheduled: false }, t0 + 2 * 60 * 1000).allowed, false);
    assert.equal(
      guard.canRun({ scheduled: false, forceCooldownBypass: true }, t0 + 2 * 60 * 1000).allowed,
      true,
    );

    // Scheduled rerun after 4h+ is allowed
    assert.equal(
      guard.canRun({ scheduled: true }, t0 + 4 * 60 * 60 * 1000 + 1000).allowed,
      true,
    );

    // 6 runs within 24h hit rolling daily cap
    for (let i = 1; i < 6; i++) {
      guard.recordRunStart(t0 + i * 20 * 60 * 1000);
    }
    const dailyCap = guard.canRun(
      { scheduled: false, forceCooldownBypass: true },
      t0 + 130 * 60 * 1000,
    );
    assert.equal(dailyCap.allowed, false);
    assert.equal(dailyCap.blockedBy, "daily_limit");

    // Circuit breaker persists and CANNOT be bypassed by forceCooldownBypass
    guard.tripCircuitBreaker("HTTP 999 detected", t0 + 140 * 60 * 1000);
    const reloaded = new LinkedInSafetyGuard(f.store);
    const locked = reloaded.canRun(
      { scheduled: false, forceCooldownBypass: true },
      t0 + 200 * 60 * 1000,
    );
    assert.equal(locked.allowed, false);
    assert.equal(locked.blockedBy, "circuit_breaker");

    // Explicit user reset restores eligibility (once daily runs age out or cleared)
    reloaded.reset({ clearDailyCount: true });
    assert.equal(reloaded.canRun({ scheduled: false }, t0 + 201 * 60 * 1000).allowed, true);
  } finally {
    f.cleanup();
  }
});

test("PortalMcpServer enforces LinkedIn page budget and trips 24h circuit breaker on checkpoint/999", async () => {
  const f = await fixture();
  try {
    const guard = new LinkedInSafetyGuard(f.store);
    let gotoCount = 0;
    const checkpointPage = {
      url: () => "https://www.linkedin.com/checkpoint/challenge/123",
      title: async () => "Security Verification | LinkedIn",
      goto: async () => {
        gotoCount++;
        return { status: () => 200 };
      },
      waitForSelector: async () => {},
      waitForFunction: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => "Security verification check",
      close: async () => {},
    };
    const mcp = new PortalMcpServer({
      validateUrl: async () => {},
      safetyGuard: guard,
      browser: { launch: async () => ({ newPage: async () => checkpointPage }) },
    });
    const res = await mcp.scrapePortal(
      "linkedin",
      "speech AI, NLP, multimodal",
      "Singapore, United Kingdom, Germany",
      25,
      undefined,
      { pacing: false },
    );
    assert.equal(res.securityTripped, true);
    assert.equal(res.gated, true);
    assert.equal(gotoCount, 1);
    assert.equal(guard.status().blockedBy, "circuit_breaker");

    // Subsequent call does zero browser launches while circuit breaker is active
    let launchCalled = false;
    const blockedMcp = new PortalMcpServer({
      validateUrl: async () => {},
      safetyGuard: guard,
      browser: {
        launch: async () => {
          launchCalled = true;
          throw new Error("Should not launch Chrome during circuit breaker");
        },
      },
    });
    const res2 = await blockedMcp.scrapePortal("linkedin", "speech AI", "Singapore", 10);
    assert.equal(launchCalled, false);
    assert.equal(res2.securityTripped, true);
  } finally {
    f.cleanup();
  }
});

test("planLinkedInStrategyWithAi and enrichLinkedInJobsWithAi optimize queries and structure metadata", async () => {
  const calls = [];
  const mockProviders = {
    run: async (prompt, opts) => {
      calls.push({ prompt, opts });
      assert.equal(opts.webSearch, false);
      assert.equal(opts.effort, "low");
      assert.equal(opts.skipSkills, true);
      if (prompt.includes("jobTargets")) {
        return JSON.stringify({
          jobTargets: [
            { query: '("Assistant Professor" OR "Lecturer") "speech AI"', location: "United Kingdom" },
            { query: '("Postdoctoral" OR "Research Fellow") "speech AI"', location: "United Arab Emirates" },
          ],
          postQueries: ['hiring postdoc "speech AI"', 'hiring faculty "spoken language"'],
        });
      }
      return JSON.stringify({
        records: [
          {
            url: "https://www.linkedin.com/jobs/view/555001/",
            institution: "University of Edinburgh",
            country: "United Kingdom",
            eligibility: "PhD in Computer Science with speech processing publications",
            requiredDocuments: ["CV", "Research Statement"],
            deadline: "2026-12-30",
            deadlineText: "2026-12-30",
            relevant: true,
          },
          {
            url: "https://www.linkedin.com/jobs/view/555002/",
            institution: "Retail Corp",
            country: "United Kingdom",
            eligibility: "",
            requiredDocuments: [],
            deadline: null,
            deadlineText: "",
            relevant: false,
          },
        ],
      });
    },
  };

  const strategy = await planLinkedInStrategyWithAi(mockProviders, {
    roles: ["Assistant Professor", "Postdoctoral"],
    keywords: "speech AI, spoken language",
    countries: ["United Kingdom", "United Arab Emirates", "Saudi Arabia"],
  });
  assert.equal(strategy.jobTargets.length, 2);
  assert.equal(strategy.postQueries.length, 2);

  const enriched = await enrichLinkedInJobsWithAi(
    mockProviders,
    [
      {
        url: "https://www.linkedin.com/jobs/view/555001/",
        title: "Assistant Professor in Speech AI",
        institution: "Institution not identified",
        country: "Unknown",
        description: "Join University of Edinburgh for faculty research in speech AI and NLP. PhD required. Apply by December 30, 2026. ".repeat(2),
      },
      {
        url: "https://www.linkedin.com/jobs/view/555002/",
        title: "Sales Assistant",
        institution: "Retail Corp",
        country: "United Kingdom",
        description: "Store retail sales position in downtown mall. ".repeat(4),
      },
    ],
    { roles: ["Assistant Professor"], keywords: "speech AI", countries: ["United Kingdom"] },
  );
  assert.equal(enriched.length, 1);
  assert.equal(enriched[0].institution, "University of Edinburgh");
  assert.equal(enriched[0].country, "United Kingdom");
  assert.equal(enriched[0].deadline, "2026-12-30");
  assert.deepEqual(enriched[0].requiredDocuments, ["CV", "Research Statement"]);
});

test("runSearch with strategy='linkedin' executes dedicated account-safe workflow (Jobs + Posts) and respects scheduled cooldown", async () => {
  const f = await fixture();
  try {
    f.store.put("settings", {
      ...f.store.get("settings", "main"),
      cloudConsent: true,
      provider: "codex",
    });
    const guard = new LinkedInSafetyGuard(f.store);
    const provider = {
      run: async (prompt) => {
        if (prompt.includes("jobTargets")) {
          return JSON.stringify({
            jobTargets: [
              { query: '"Assistant Professor" "speech AI"', location: "United Kingdom" },
            ],
            postQueries: ['hiring postdoc "speech AI"'],
          });
        }
        if (prompt.includes("isHiringPost")) {
          return JSON.stringify({
            jobs: [
              {
                postUrl: "https://www.linkedin.com/feed/update/urn:li:activity:8080/",
                title: "Postdoctoral Fellow in Speech Processing",
                institution: "MBZUAI",
                country: "United Arab Emirates",
                applicationUrl: "https://careers.mbzuai.ac.ae/speech-postdoc",
                description:
                  "MBZUAI seeks a Postdoctoral Fellow working on Speech Processing and Spoken Language Modeling in Abu Dhabi. Submit CV, research statement, and publications online.",
                eligibility: "PhD in CS/EE",
                requiredDocuments: ["CV"],
                deadline: null,
                deadlineText: "Open until filled",
                isHiringPost: true,
              },
            ],
          });
        }
        return JSON.stringify({
          records: [
            {
              url: "https://www.linkedin.com/jobs/view/991100/",
              institution: "University of Edinburgh",
              country: "United Kingdom",
              eligibility: "PhD required",
              requiredDocuments: ["CV", "Cover Letter"],
              deadline: null,
              deadlineText: "Rolling",
              relevant: true,
            },
          ],
        });
      },
    };
    const discovery = new Discovery(f.store, provider);
    const paneDesc =
      "University of Edinburgh invites applications for Assistant Professor in Speech AI. " +
      "Requires PhD and strong publication record in speech and multimodal learning. ".repeat(4);

    let visitedSearchUrls = [];
    const jobsPage = {
      url: () => "https://www.linkedin.com/jobs/search/?keywords=Assistant%20Professor%20speech%20AI&location=United%20Kingdom&f_TPR=r2592000",
      title: async () => "Speech AI Jobs | LinkedIn",
      goto: async (u) => {
        visitedSearchUrls.push(u);
        return { status: () => 200 };
      },
      waitForSelector: async () => {},
      waitForFunction: async () => {},
      waitForTimeout: async () => {},
      evaluate: async (fn) => {
        const src = String(fn);
        if (src.includes("querySelectorAll(sel).length")) return 1;
        if (src.includes("scroller.scrollTop")) return false;
        if (src.includes("cardEl.click")) return { clicked: true, prevText: "" };
        if (src.includes("jobs-apply-button--top-card")) {
          return {
            jobId: "991100",
            description: paneDesc,
            institution: "University of Edinburgh",
            location: "Edinburgh, United Kingdom",
            applicationUrl: "https://elxw.fa.em3.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/123",
          };
        }
        if (src.includes("job-card-component-ref-")) {
          return [
            {
              url: "https://www.linkedin.com/jobs/view/991100/",
              title: "Assistant Professor in Speech AI",
              institution: "University of Edinburgh",
              location: "United Kingdom",
              snippet: "Faculty opening",
            },
          ];
        }
        if (src.includes("authwallPresent")) {
          return {
            authwallPresent: false,
            posts: [
              {
                postUrl: "https://www.linkedin.com/feed/update/urn:li:activity:8080/",
                author: "Prof. Ali",
                headline: "Faculty at MBZUAI",
                text: "We are hiring a Postdoctoral Fellow in Speech Processing at MBZUAI in Abu Dhabi! Apply directly at https://careers.mbzuai.ac.ae/speech-postdoc",
                outboundLinks: [
                  { url: "https://careers.mbzuai.ac.ae/speech-postdoc", text: "Apply" },
                ],
              },
            ],
          };
        }
        if (fn.length === 0) return "Speech AI Jobs | LinkedIn";
        return [];
      },
      content: async () => "<html></html>",
      close: async () => {},
    };

    const portalMcp = new PortalMcpServer({
      validateUrl: async () => {},
      safetyGuard: guard,
      aiPostExtractor: (posts, opts) =>
        extractLinkedInPostsWithAi(provider, posts, {
          ...opts,
          redirectResolver: async (u) => u,
        }),
      browser: { launch: async () => ({ newPage: async () => jobsPage }) },
    });

    const search = {
      id: "search-li-only",
      name: "LinkedIn Only Test",
      strategy: "linkedin",
      countries: ["United Kingdom", "United Arab Emirates"],
      roles: ["Assistant Professor", "Postdoctoral"],
      keywords: "speech AI",
      sources: [],
      maxResults: 30,
      filters: {},
    };

    const res = await runSearch(
      { store: f.store, discovery, portalMcp },
      search,
      () => {},
      undefined,
      undefined,
      { pacing: false },
    );

    assert.equal(res.strategy, "linkedin");
    assert.equal(res.added, 2);
    assert.equal(f.store.list("jobs").length, 2);
    assert.ok(visitedSearchUrls.every((u) => u.includes("linkedin.com")));

    // Scheduled rerun immediately after is skipped safely without touching Chrome
    const beforeGotoCount = visitedSearchUrls.length;
    const schedRes = await runSearch(
      { store: f.store, discovery, portalMcp },
      search,
      () => {},
      undefined,
      undefined,
      { scheduled: true, pacing: false },
    );
    assert.equal(schedRes.skipped, true);
    assert.equal(visitedSearchUrls.length, beforeGotoCount);
  } finally {
    f.cleanup();
  }
});

test("PortalGateStore and PortalMcpServer remember authwall and Cloudflare gates so new searches skip them until cleared", async () => {
  const f = await fixture();
  try {
    const { PortalGateStore } = require("../desktop/linkedin-safety.cjs");
    const guard = new LinkedInSafetyGuard(f.store);
    const gateStore = new PortalGateStore(f.store);
    let gotoCount = 0;

    const cloudflarePage = {
      url: () => "https://www.indeed.com/jobs?q=computer+science",
      title: async () => "Just a moment...",
      goto: async () => {
        gotoCount++;
        return { status: () => 403 };
      },
      waitForSelector: async () => {},
      waitForFunction: async () => {},
      waitForTimeout: async () => {},
      evaluate: async (fn) => {
        const src = String(fn);
        if (src.includes("querySelectorAll(sel).length")) return 0;
        if (src.includes("scroller.scrollTop")) return false;
        if (fn.length === 0) return "Verify you are human cf-turnstile Checking your browser";
        return [];
      },
      close: async () => {},
    };

    const mcp = new PortalMcpServer({
      validateUrl: async () => {},
      safetyGuard: guard,
      gateStore,
      browser: {
        launch: async () => ({ newPage: async () => cloudflarePage }),
        openCleanChrome: async (urls) => ({ urls }),
      },
    });

    // First search detects Cloudflare gate, stops immediately, and records gate
    const first = await mcp.scrapePortal("indeed", "computer science", "United Kingdom", 10, undefined, {
      pacing: false,
    });
    assert.equal(first.gated, true);
    assert.equal(gotoCount, 1);
    assert.equal(gateStore.getGate("indeed")?.kind, "cloudflare");

    // Second search skips Indeed completely without launching browser or opening login/challenge pages
    const second = await mcp.scrapePortal("indeed", "speech AI", "United Kingdom", 10, undefined, {
      pacing: false,
    });
    assert.equal(second.gateSkipped, true);
    assert.equal(second.gateKind, "cloudflare");
    assert.equal(gotoCount, 1);

    // Calling openPortalsForLogin clears the remembered gate for user re-verification
    await mcp.openPortalsForLogin(["indeed"]);
    assert.equal(gateStore.getGate("indeed"), null);
  } finally {
    f.cleanup();
  }
});

test("PublicPageBrowser attachRouteFilter permits stylesheets and images instead of blocking browser assets", async () => {
  const { PublicPageBrowser } = require("../desktop/public-page-browser.cjs");
  let routeHandler = null;
  const fakeTarget = {
    route: async (_pat, handler) => {
      routeHandler = handler;
    },
  };
  const browser = new PublicPageBrowser({ validateUrl: async () => true });
  await browser.attachRouteFilter(fakeTarget);

  let continued = false;
  let aborted = false;
  await routeHandler({
    request: () => ({
      method: () => "GET",
      resourceType: () => "stylesheet",
      url: () => "https://example.edu/styles.css",
    }),
    continue: async () => {
      continued = true;
    },
    abort: async () => {
      aborted = true;
    },
  });
  assert.equal(continued, true);
  assert.equal(aborted, false);
});

test("portalSearchTarget attaches LinkedIn geoId and scrapePortal dynamically resolves unmapped country geoId on mismatch", async () => {
  const {
    portalSearchTarget,
    lookupLinkedInGeoId,
    buildLinkedInQueries,
  } = require("../desktop/portal-mcp.cjs");

  assert.equal(lookupLinkedInGeoId("United Arab Emirates"), "104305776");
  assert.equal(lookupLinkedInGeoId("Saudi Arabia"), "100459316");
  assert.equal(lookupLinkedInGeoId("Qatar"), "104170880");

  const targetUae = portalSearchTarget("linkedin", "computer science", "United Arab Emirates");
  assert.ok(targetUae.url.includes("geoId=104305776"));

  const postQueries = buildLinkedInQueries(
    "computer science",
    ["Assistant Professor", "Lecturer"],
    "United Arab Emirates, Saudi Arabia, Qatar",
    "posts",
  );
  assert.ok(postQueries.some((q) => q.includes("United Arab Emirates")));

  const visited = [];
  let onRetry = false;
  const fakePage = {
    url: () => visited.at(-1) || "https://www.linkedin.com/jobs/search-results/",
    title: async () => "Jobs | LinkedIn",
    setViewportSize: async () => {},
    goto: async (u) => {
      visited.push(u);
      onRetry = u.includes("geoId=103619019");
      return { status: () => 200 };
    },
    waitForSelector: async () => {},
    waitForFunction: async () => {},
    waitForTimeout: async () => {},
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes("typeaheadHits")) return "103619019";
      if (src.includes("querySelectorAll(sel).length")) return 1;
      if (src.includes("scroller.scrollTop")) return false;
      if (src.includes("job-card-component-ref-")) {
        return onRetry
          ? [
              {
                url: "https://www.linkedin.com/jobs/view/777001/",
                title: "Assistant Professor of Computer Science",
                institution: "Sultan Qaboos University",
                location: "Muscat, Oman",
                snippet: "Faculty position in computer science at Sultan Qaboos University in Oman.",
              },
            ]
          : [
              {
                url: "https://www.linkedin.com/jobs/view/111001/",
                title: "Lecturer in Business",
                institution: "Dublin Business School",
                location: "Dublin, Ireland",
                snippet: "Dublin fallback result",
              },
            ];
      }
      if (fn.length === 0) return "Jobs | LinkedIn";
      return [];
    },
    content: async () => "<html></html>",
    close: async () => {},
  };

  const mcp = new PortalMcpServer({
    validateUrl: async () => {},
    browser: { launch: async () => ({ newPage: async () => fakePage }) },
  });
  const res = await mcp.scrapePortal("linkedin", "computer science", "Oman", 10, undefined, {
    pacing: false,
    plannedTargets: [{ q: "computer science", loc: "Oman" }],
    maxPagesTotal: 2,
    detailLimit: 0,
  });

  assert.equal(visited.length, 2);
  assert.ok(visited[1].includes("geoId=103619019"));
  assert.equal(res.jobs.length, 1);
  assert.equal(res.jobs[0].country, "Oman");
});

test("extractLinkedInPostsFromPage supports 2026 SDUI post cards, rehydration URNs, and safety/go unwrapping", async () => {
  const { extractLinkedInPostsFromPage } = require("../desktop/portal-mcp.cjs");
  const fakePage = {
    url: () => "https://www.linkedin.com/search/results/content/?keywords=hiring",
    title: async () => "Search | LinkedIn",
    waitForTimeout: async () => {},
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes("see more")) return undefined;
      if (src.includes("__como_rehydration__")) {
        return {
          authwallPresent: false,
          posts: [
            {
              postUrl: "https://www.linkedin.com/feed/update/urn:li:activity:7535597090026979328/",
              author: "Prof. Sara",
              headline: "",
              text: "We are hiring a Postdoctoral Fellow in Natural Language Processing at Khalifa University, Abu Dhabi. Apply at https://lnkd.in/abc12345 before Dec 30.",
              outboundLinks: [{ url: "https://lnkd.in/abc12345", text: "Apply" }],
            },
          ],
        };
      }
      return "Search | LinkedIn";
    },
  };
  const res = await extractLinkedInPostsFromPage(fakePage, 10);
  assert.equal(res.gated, false);
  assert.equal(res.posts.length, 1);
  assert.equal(
    res.posts[0].postUrl,
    "https://www.linkedin.com/feed/update/urn:li:activity:7535597090026979328/",
  );
  assert.equal(res.posts[0].outboundLinks[0].url, "https://lnkd.in/abc12345");
});

test("scrapePortal visits targets breadth-first across countries and prioritizes role-matched cards for paneClicks", async () => {
  const visited = [];
  const clickedJobIds = [];
  let currentPair = "";
  const fakePage = {
    url: () => visited.at(-1) || "https://www.linkedin.com/jobs/search-results/",
    title: async () => "Jobs | LinkedIn",
    setViewportSize: async () => {},
    goto: async (u) => {
      visited.push(u);
      currentPair = u.includes("100459316") ? "ksa" : "uae";
      return { status: () => 200 };
    },
    waitForSelector: async () => {},
    waitForFunction: async () => {},
    waitForTimeout: async () => {},
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes("querySelectorAll(sel).length")) return 2;
      if (src.includes("scroller.scrollTop")) return false;
      if (src.includes("cardEl.click")) {
        clickedJobIds.push(typeof arg === "string" ? arg : arg?.id);
        return { clicked: true, prevText: "" };
      }
      if (src.includes("jobs-apply-button--top-card")) {
        const jid = typeof arg === "string" ? arg : arg?.id;
        return {
          jobId: jid,
          description: `Full faculty description for ${jid}. PhD required in Computer Science and Software Engineering. `.repeat(3),
          institution: currentPair === "ksa" ? "KAUST" : "NYU Abu Dhabi",
          location: currentPair === "ksa" ? "Thuwal, Saudi Arabia" : "Abu Dhabi, UAE",
          applicationUrl: "",
        };
      }
      if (src.includes("job-card-component-ref-")) {
        if (currentPair === "uae") {
          return [
            {
              url: "https://www.linkedin.com/jobs/view/1000001/",
              title: "Senior Software Engineer",
              institution: "Tech Corp",
              location: "Dubai, United Arab Emirates",
              snippet: "Industry role",
            },
            {
              url: "https://www.linkedin.com/jobs/view/1000002/",
              title: "Assistant Professor in Computer Science",
              institution: "NYU Abu Dhabi",
              location: "Abu Dhabi, United Arab Emirates",
              snippet: "Faculty opening",
            },
          ];
        }
        return [
          {
            url: "https://www.linkedin.com/jobs/view/2000001/",
            title: "Lecturer in Software Engineering",
            institution: "KAUST",
            location: "Thuwal, Saudi Arabia",
            snippet: "Teaching faculty",
          },
        ];
      }
      if (fn.length === 0) return "Jobs | LinkedIn";
      return [];
    },
    content: async () => "<html></html>",
    close: async () => {},
  };

  const mcp = new PortalMcpServer({
    validateUrl: async () => {},
    browser: { launch: async () => ({ newPage: async () => fakePage }) },
  });
  const res = await mcp.scrapePortal(
    "linkedin",
    "computer science",
    "United Arab Emirates, Saudi Arabia",
    20,
    undefined,
    {
      roles: "Assistant Professor, Lecturer",
      pacing: false,
      plannedTargets: [
        { q: "computer science", loc: "United Arab Emirates" },
        { q: "computer science", loc: "Saudi Arabia" },
      ],
      maxPagesTotal: 2,
      maxPaneClicks: 5,
      maxDirectDetailGotos: 0,
      detailLimit: 5,
    },
  );

  // Page budget of 2 covered BOTH UAE (geoId 104305776) and Saudi Arabia (geoId 100459316)
  assert.equal(visited.length, 2);
  assert.ok(visited[0].includes("104305776"));
  assert.ok(visited[1].includes("100459316"));
  // Pane clicks skipped "Senior Software Engineer" (1000001) and inspected both role-matched faculty cards
  assert.deepEqual(clickedJobIds, ["1000002", "2000001"]);
  assert.equal(res.jobs.length, 3);
  assert.equal(res.jobs.find((j) => j.url.includes("1000002"))?.browserVerified, true);
  assert.equal(res.jobs.find((j) => j.url.includes("2000001"))?.browserVerified, true);
});
