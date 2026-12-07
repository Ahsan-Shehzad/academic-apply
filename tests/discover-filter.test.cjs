const test = require("node:test");
const assert = require("node:assert/strict");
const {
  DISCOVER_SORT_OPTIONS,
  defaultSortDirection,
  discoverCountryOptions,
  discoverSourceOptions,
  filterDiscoverJobs,
  sortDiscoverJobs,
} = require("../src/discoverFilter.ts");

const NOW = Date.parse("2026-12-07T00:00:00Z");

const SAMPLE_JOBS = [
  {
    id: "j1",
    title: "Assistant Professor in Speech AI",
    institution: "Khalifa University",
    country: "United Arab Emirates",
    status: "discovered",
    source: "LinkedIn workflow (LinkedIn Jobs)",
    official: false,
    pinned: false,
    personalRating: 4,
    firstSeen: "2026-12-07T08:00:00Z",
    lastSeen: "2026-12-07T09:00:00Z",
    publishedAt: "2026-12-05T00:00:00Z",
    deadline: "2026-12-12",
    match: { score: 88, track: "Teaching / faculty" },
    verification: { status: "browser_verified" },
    focus: "Speech processing and NLP",
    description: "Department of Computer Science in Abu Dhabi.",
  },
  {
    id: "j2",
    title: "Postdoctoral Research Fellow in Multimodal Learning",
    institution: "ETH Zurich",
    country: "Switzerland",
    status: "shortlisted",
    source: "Web search · official",
    official: true,
    pinned: true,
    personalRating: 5,
    firstSeen: "2026-12-03T08:00:00Z",
    lastSeen: "2026-12-06T09:00:00Z",
    publishedAt: "2026-12-06T00:00:00Z",
    deadline: "2026-12-09",
    match: { score: 94, track: "Research" },
    verification: { status: "source_verified" },
    focus: "Multimodal ML",
    description: "Research fellowship in Zurich.",
  },
  {
    id: "j3",
    title: "Lecturer in Software Engineering",
    institution: "Barzan University College",
    country: "Qatar",
    status: "discovered",
    source: "LinkedIn workflow (LinkedIn Hiring Posts)",
    official: false,
    pinned: false,
    personalRating: 0,
    firstSeen: "2026-12-06T08:00:00Z",
    lastSeen: "2026-12-07T10:00:00Z",
    publishedAt: null,
    deadline: "2026-11-20", // expired
    match: { score: 62, track: "Teaching / faculty" },
    verification: { status: "mcp_reported" },
    focus: "Software engineering teaching",
    description: "Undergraduate software engineering courses in Doha.",
  },
  {
    id: "j4",
    title: "Assistant Professor of Computer Science",
    institution: "American University of Sharjah",
    country: "Unknown",
    status: "preparing",
    source: "Inside Higher Ed Careers",
    official: false,
    pinned: false,
    personalRating: 3,
    firstSeen: "2026-12-01T08:00:00Z",
    lastSeen: "2026-12-02T09:00:00Z",
    publishedAt: "2026-11-30T00:00:00Z",
    deadline: null,
    match: { score: 35, track: "Teaching / faculty" },
    verification: { status: "ai_reported" },
    focus: "Distributed systems",
    description: "Faculty opening.",
  },
];

test("DISCOVER_SORT_OPTIONS covers all database ordering modes and defaults", () => {
  const keys = DISCOVER_SORT_OPTIONS.map((o) => o.value);
  for (const expected of [
    "match",
    "deadline",
    "newest",
    "published",
    "updated",
    "rating",
    "official",
    "title",
    "institution",
    "country",
    "source",
  ]) {
    assert.ok(keys.includes(expected), `Missing sort option: ${expected}`);
  }
  assert.equal(defaultSortDirection("match"), "desc");
  assert.equal(defaultSortDirection("deadline"), "asc");
  assert.equal(defaultSortDirection("title"), "asc");
});

test("sortDiscoverJobs orders by deadline, published date, official/verified, title, source, and toggles pinnedFirst & direction", () => {
  // Closing first (pinnedFirst=false): active soonest (j2: Dec 9, j1: Dec 12), then expired (j3: Nov 20), then null (j4)
  const byDeadline = sortDiscoverJobs(SAMPLE_JOBS, "deadline", "asc", false, NOW);
  assert.deepEqual(
    byDeadline.map((j) => j.id),
    ["j2", "j1", "j3", "j4"],
  );

  // Deadline descending: furthest active (j1: Dec 12, j2: Dec 9), then expired (j3), then null (j4)
  const byDeadlineDesc = sortDiscoverJobs(SAMPLE_JOBS, "deadline", "desc", false, NOW);
  assert.deepEqual(
    byDeadlineDesc.map((j) => j.id),
    ["j1", "j2", "j3", "j4"],
  );

  // Published date desc: j2 (Dec 6), j1 (Dec 5), j4 (Nov 30), then null (j3)
  const byPublished = sortDiscoverJobs(SAMPLE_JOBS, "published", "desc", false, NOW);
  assert.deepEqual(
    byPublished.map((j) => j.id),
    ["j2", "j1", "j4", "j3"],
  );

  // Official & verified first: j2 (official+source_verified=7), j1 (browser_verified=3), j3 (mcp_reported=2), j4 (ai_reported=1)
  const byOfficial = sortDiscoverJobs(SAMPLE_JOBS, "official", "desc", false, NOW);
  assert.deepEqual(
    byOfficial.map((j) => j.id),
    ["j2", "j1", "j3", "j4"],
  );

  // Match score ascending with pinnedFirst=false puts lowest score first (j4=35)
  const byMatchAsc = sortDiscoverJobs(SAMPLE_JOBS, "match", "asc", false, NOW);
  assert.deepEqual(
    byMatchAsc.map((j) => j.id),
    ["j4", "j3", "j1", "j2"],
  );

  // With pinnedFirst=true, j2 stays first even when sorting match ascending
  const byMatchAscPinned = sortDiscoverJobs(SAMPLE_JOBS, "match", "asc", true, NOW);
  assert.equal(byMatchAscPinned[0].id, "j2");

  // Title A-Z
  const byTitle = sortDiscoverJobs(SAMPLE_JOBS, "title", "asc", false, NOW);
  assert.deepEqual(
    byTitle.map((j) => j.id),
    ["j1", "j4", "j3", "j2"],
  );

  // Source A-Z
  const bySource = sortDiscoverJobs(SAMPLE_JOBS, "source", "asc", false, NOW);
  assert.deepEqual(
    bySource.map((j) => j.id),
    ["j4", "j3", "j1", "j2"],
  );
});

test("filterDiscoverJobs and dynamic options filter by source, deadline, track/quality, rating, unknown country, and search query", () => {
  const sourceOpts = discoverSourceOptions(SAMPLE_JOBS);
  assert.ok(sourceOpts.some((o) => o.value === "__group_linkedin"));
  assert.ok(sourceOpts.some((o) => o.value === "__group_linkedin_posts"));
  assert.ok(sourceOpts.some((o) => o.value === "Inside Higher Ed Careers"));

  const countryOpts = discoverCountryOptions(
    { Gulf: ["United Arab Emirates", "Qatar"] },
    SAMPLE_JOBS,
  );
  assert.ok(countryOpts.some((o) => o.value === "Switzerland"));
  assert.ok(countryOpts.some((o) => o.value === "Unknown"));

  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { sourceFilter: "__group_linkedin" }, NOW).map((j) => j.id),
    ["j1", "j3"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { sourceFilter: "__group_linkedin_posts" }, NOW).map((j) => j.id),
    ["j3"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { deadlineFilter: "urgent" }, NOW).map((j) => j.id),
    ["j2"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { deadlineFilter: "closing_soon" }, NOW).map((j) => j.id),
    ["j1", "j2"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { deadlineFilter: "open" }, NOW).map((j) => j.id),
    ["j1", "j2", "j4"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { deadlineFilter: "expired" }, NOW).map((j) => j.id),
    ["j3"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { qualityFilter: "official" }, NOW).map((j) => j.id),
    ["j2"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { qualityFilter: "verified" }, NOW).map((j) => j.id),
    ["j1", "j2"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { qualityFilter: "strong" }, NOW).map((j) => j.id),
    ["j1", "j2"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { qualityFilter: "research" }, NOW).map((j) => j.id),
    ["j2"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { country: "Unknown" }, NOW).map((j) => j.id),
    ["j4"],
  );
  assert.deepEqual(
    filterDiscoverJobs(SAMPLE_JOBS, { query: "abu dhabi" }, NOW).map((j) => j.id),
    ["j1"],
  );
});
