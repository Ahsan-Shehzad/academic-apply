import type { RecordData } from "./types";
import { jobMatchesRoleFilter } from "./roleFilter.ts";

export type DiscoverSortKey =
  | "match"
  | "deadline"
  | "newest"
  | "published"
  | "updated"
  | "rating"
  | "official"
  | "title"
  | "institution"
  | "country"
  | "source";

export type SortDirection = "asc" | "desc";

export interface DiscoverFilterCriteria {
  query?: string;
  country?: string;
  selectedCountries?: string[] | null;
  roleFilter?: string;
  status?: string;
  ratingFilter?: string;
  sourceFilter?: string;
  deadlineFilter?: string;
  qualityFilter?: string;
}

export const DISCOVER_SORT_OPTIONS: Array<{
  value: DiscoverSortKey;
  label: string;
  defaultDir: SortDirection;
}> = [
  { value: "match", label: "Best match", defaultDir: "desc" },
  { value: "deadline", label: "Closing first", defaultDir: "asc" },
  { value: "newest", label: "Newest discoveries", defaultDir: "desc" },
  { value: "published", label: "Posted date", defaultDir: "desc" },
  { value: "updated", label: "Recently checked", defaultDir: "desc" },
  { value: "rating", label: "My highest rating", defaultDir: "desc" },
  { value: "official", label: "Verified & official first", defaultDir: "desc" },
  { value: "title", label: "Job title A–Z", defaultDir: "asc" },
  { value: "institution", label: "Institution A–Z", defaultDir: "asc" },
  { value: "country", label: "Country A–Z", defaultDir: "asc" },
  { value: "source", label: "Source A–Z", defaultDir: "asc" },
];

export function defaultSortDirection(sort: string): SortDirection {
  return (
    DISCOVER_SORT_OPTIONS.find((o) => o.value === sort)?.defaultDir || "desc"
  );
}

export function deadlineDaysRemaining(
  job: RecordData,
  nowMs: number = Date.now(),
): number | null {
  if (!job?.deadline) return null;
  const raw = String(job.deadline).trim();
  if (!raw) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const ms = Date.parse(dateOnly ? `${raw}T23:59:59Z` : raw);
  if (!Number.isFinite(ms)) return null;
  return Math.ceil((ms - nowMs) / 86400000);
}

function parseTimestamp(value: unknown): number | null {
  if (!value) return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function verificationRank(job: RecordData): number {
  const v = String(job?.verification?.status || "").toLowerCase();
  let rank = job?.official ? 4 : 0;
  if (v === "source_verified" || v === "browser_verified") rank += 3;
  else if (v === "mcp_reported") rank += 2;
  else if (v === "ai_reported") rank += 1;
  return rank;
}

function compareNullableNumbers(
  aVal: number | null,
  bVal: number | null,
  dir: SortDirection,
): number {
  if (aVal === null && bVal === null) return 0;
  if (aVal === null) return 1;
  if (bVal === null) return -1;
  return dir === "asc" ? aVal - bVal : bVal - aVal;
}

export function discoverSourceOptions(
  jobs: RecordData[] = [],
): Array<{ value: string; label: string }> {
  const exactSources = new Set<string>();
  let hasLinkedIn = false;
  let hasLinkedInPosts = false;
  let hasWeb = false;

  for (const job of jobs) {
    const src = String(job?.source || "").trim();
    if (!src) continue;
    exactSources.add(src);
    if (/linkedin/i.test(src)) hasLinkedIn = true;
    if (/hiring posts/i.test(src)) hasLinkedInPosts = true;
    if (/^web search|provider web research/i.test(src)) hasWeb = true;
  }

  const options: Array<{ value: string; label: string }> = [
    { value: "all", label: "All sources" },
  ];
  if (hasLinkedIn) {
    options.push({ value: "__group_linkedin", label: "LinkedIn (all)" });
  }
  if (hasLinkedInPosts) {
    options.push({
      value: "__group_linkedin_posts",
      label: "LinkedIn Hiring Posts",
    });
  }
  if (hasWeb) {
    options.push({ value: "__group_web", label: "Web discovery (all)" });
  }
  for (const src of [...exactSources].sort((a, b) => a.localeCompare(b))) {
    options.push({ value: src, label: src });
  }
  return options;
}

export function discoverCountryOptions(
  countriesMap: Record<string, string[]> = {},
  jobs: RecordData[] = [],
): Array<{ value: string; label: string }> {
  const known = Object.values(countriesMap || {}).flat();
  const seen = new Set(known);
  const extras: string[] = [];
  let hasUnknown = false;
  for (const job of jobs) {
    const c = String(job?.country || "").trim();
    if (!c) continue;
    if (c === "Unknown") {
      hasUnknown = true;
      continue;
    }
    if (!seen.has(c)) {
      seen.add(c);
      extras.push(c);
    }
  }
  extras.sort((a, b) => a.localeCompare(b));
  const options: Array<{ value: string; label: string }> = [
    { value: "all", label: "All countries" },
    ...known.map((c) => ({ value: c, label: c })),
    ...extras.map((c) => ({ value: c, label: c })),
  ];
  if (hasUnknown) {
    options.push({ value: "Unknown", label: "Unknown country" });
  }
  return options;
}

export function filterDiscoverJobs(
  jobs: RecordData[] = [],
  criteria: DiscoverFilterCriteria = {},
  nowMs: number = Date.now(),
): RecordData[] {
  const query = String(criteria.query || "").trim().toLowerCase();
  const country = criteria.country || "all";
  const selectedCountries = criteria.selectedCountries ?? null;
  const roleFilter = criteria.roleFilter || "all";
  const status = criteria.status || "all";
  const ratingFilter = criteria.ratingFilter || "all";
  const sourceFilter = criteria.sourceFilter || "all";
  const deadlineFilter = criteria.deadlineFilter || "all";
  const qualityFilter = criteria.qualityFilter || "all";

  return jobs.filter((j) => {
    if (ratingFilter !== "all") {
      if (ratingFilter === "unrated") {
        if (j.personalRating) return false;
      } else if ((j.personalRating || 0) < Number(ratingFilter)) {
        return false;
      }
    }

    if (country !== "all" && j.country !== country) return false;

    if (roleFilter !== "all" && !jobMatchesRoleFilter(j.title || "", roleFilter)) {
      return false;
    }

    if (
      selectedCountries !== null &&
      !selectedCountries.includes(j.country)
    ) {
      return false;
    }

    if (status === "all") {
      if (j.status === "dismissed") return false;
    } else if (j.status !== status) {
      return false;
    }

    if (sourceFilter !== "all") {
      const src = String(j.source || "");
      if (sourceFilter === "__group_linkedin") {
        if (!/linkedin/i.test(src)) return false;
      } else if (sourceFilter === "__group_linkedin_posts") {
        if (!/hiring posts/i.test(src)) return false;
      } else if (sourceFilter === "__group_web") {
        if (!/^web search|provider web research/i.test(src)) return false;
      } else if (src !== sourceFilter) {
        return false;
      }
    }

    if (deadlineFilter !== "all") {
      const days = deadlineDaysRemaining(j, nowMs);
      if (deadlineFilter === "open") {
        if (days !== null && days < 0) return false;
      } else if (deadlineFilter === "closing_soon") {
        if (days === null || days < 0 || days > 7) return false;
      } else if (deadlineFilter === "urgent") {
        if (days === null || days < 0 || days > 3) return false;
      } else if (deadlineFilter === "has_deadline") {
        if (days === null) return false;
      } else if (deadlineFilter === "unknown") {
        if (days !== null) return false;
      } else if (deadlineFilter === "expired") {
        if (days === null || days >= 0) return false;
      }
    }

    if (qualityFilter !== "all") {
      const score = j.match?.score || 0;
      const ver = String(j.verification?.status || "");
      if (qualityFilter === "strong" && score < 70) return false;
      if (qualityFilter === "worth" && score < 40) return false;
      if (qualityFilter === "official" && !j.official) return false;
      if (
        qualityFilter === "verified" &&
        !j.official &&
        ver !== "source_verified" &&
        ver !== "browser_verified"
      ) {
        return false;
      }
      if (qualityFilter === "research" && j.match?.track !== "Research") {
        return false;
      }
      if (
        qualityFilter === "teaching" &&
        j.match?.track !== "Teaching / faculty"
      ) {
        return false;
      }
    }

    if (query) {
      const haystack = `${j.title || ""} ${j.institution || ""} ${j.country || ""} ${j.focus || ""} ${j.eligibility || ""} ${j.source || ""} ${j.personalNotes || ""} ${(j.description || "").slice(0, 1200)}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });
}

export function sortDiscoverJobs(
  jobs: RecordData[] = [],
  sort: string = "match",
  direction?: SortDirection,
  pinnedFirst: boolean = true,
  nowMs: number = Date.now(),
): RecordData[] {
  const dir = direction || defaultSortDirection(sort);
  const strCmp = (aStr: unknown, bStr: unknown) => {
    const cmp = String(aStr || "").localeCompare(String(bStr || ""));
    return dir === "asc" ? cmp : -cmp;
  };

  return [...jobs].sort((a, b) => {
    if (pinnedFirst) {
      const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
      if (pinDiff !== 0) return pinDiff;
    }

    let primary = 0;
    if (sort === "rating") {
      primary = compareNullableNumbers(
        a.personalRating || 0,
        b.personalRating || 0,
        dir,
      );
    } else if (sort === "institution") {
      primary = strCmp(a.institution, b.institution);
    } else if (sort === "country") {
      primary = strCmp(a.country, b.country);
    } else if (sort === "title") {
      primary = strCmp(a.title, b.title);
    } else if (sort === "source") {
      primary = strCmp(a.source, b.source);
    } else if (sort === "updated") {
      primary = compareNullableNumbers(
        parseTimestamp(a.lastSeen),
        parseTimestamp(b.lastSeen),
        dir,
      );
    } else if (sort === "newest") {
      primary = compareNullableNumbers(
        parseTimestamp(a.firstSeen),
        parseTimestamp(b.firstSeen),
        dir,
      );
    } else if (sort === "published") {
      primary = compareNullableNumbers(
        parseTimestamp(a.publishedAt),
        parseTimestamp(b.publishedAt),
        dir,
      );
    } else if (sort === "official") {
      primary = compareNullableNumbers(
        verificationRank(a),
        verificationRank(b),
        dir,
      );
    } else if (sort === "deadline") {
      const aDays = deadlineDaysRemaining(a, nowMs);
      const bDays = deadlineDaysRemaining(b, nowMs);
      // Always place missing deadlines at the end; place active upcoming deadlines before expired ones.
      const aBucket = aDays === null ? 2 : aDays < 0 ? 1 : 0;
      const bBucket = bDays === null ? 2 : bDays < 0 ? 1 : 0;
      if (aBucket !== bBucket) {
        primary = aBucket - bBucket;
      } else {
        primary = compareNullableNumbers(
          parseTimestamp(a.deadline),
          parseTimestamp(b.deadline),
          dir,
        );
      }
    } else {
      primary = compareNullableNumbers(
        a.match?.score ?? 0,
        b.match?.score ?? 0,
        dir,
      );
    }

    if (primary !== 0) return primary;

    const matchTie = (b.match?.score ?? 0) - (a.match?.score ?? 0);
    if (matchTie !== 0) return matchTie;

    const seenTie =
      (parseTimestamp(b.lastSeen || b.firstSeen) ?? 0) -
      (parseTimestamp(a.lastSeen || a.firstSeen) ?? 0);
    if (seenTie !== 0) return seenTie;

    return String(a.title || "").localeCompare(String(b.title || ""));
  });
}
