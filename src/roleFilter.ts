const normalizeRoleText = (value: string) =>
  String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export const DISCOVER_ROLE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "all", label: "All job titles" },
  { value: "Lecturer", label: "Lecturer" },
  { value: "Assistant Professor", label: "Assistant Professor" },
  { value: "Associate Professor", label: "Associate Professor" },
  { value: "Professor", label: "Professor" },
  { value: "Postdoctoral", label: "Postdoc / Research Fellow" },
  { value: "Research Scientist", label: "Research Scientist" },
  { value: "Research Associate", label: "Research Associate" },
  { value: "Senior Lecturer", label: "Senior Lecturer" },
  { value: "Teaching Fellow", label: "Teaching Fellow" },
  { value: "open_rank", label: "Open Rank / Faculty" },
];

export function discoverRoleOptions(
  searches: Array<{ roles?: string[] }> = [],
  extraRoles: string[] = [],
) {
  const seen = new Set(
    DISCOVER_ROLE_OPTIONS.map((o) => normalizeRoleText(o.value)),
  );
  const options = [...DISCOVER_ROLE_OPTIONS];
  for (const role of [
    ...searches.flatMap((s) => s.roles || []),
    ...extraRoles,
  ]) {
    const clean = String(role || "").trim();
    const key = normalizeRoleText(clean);
    if (!clean || !key || seen.has(key)) continue;
    seen.add(key);
    options.push({ value: clean, label: clean });
  }
  return options;
}

export function jobMatchesRoleFilter(title: string, roleFilter: string): boolean {
  if (!roleFilter || roleFilter === "all") return true;
  const text = normalizeRoleText(title);
  if (!text) return false;
  const r = normalizeRoleText(roleFilter);
  if (r === "postdoctoral") {
    return /postdoc|post doc|research fellow|research associate|research scientist/.test(
      text,
    );
  }
  if (r === "assistant professor") {
    return (
      /assistant professor|junior ?profess(?:or|ur)|tenure track|forsteamanuensis|universitair docent|maitre de conferences|bitradande lektor/.test(
        text,
      ) ||
      (/\b(?:open rank|all ranks?)\b/.test(text) &&
        /\b(?:faculty|professor)\b/.test(text))
    );
  }
  if (r === "associate professor") {
    return (
      /associate professor|\breader\b/.test(text) ||
      (/\b(?:open rank|all ranks?)\b/.test(text) &&
        /\b(?:faculty|professor)\b/.test(text))
    );
  }
  if (r === "lecturer") {
    return /lecturer|lectureship|teaching fellow|instructor|docent/.test(text);
  }
  if (r === "open rank") {
    return /\b(?:open rank|all ranks?)\b|\bfaculty\s+(?:position|positions|member|members|opening|openings)\b|\bacademic\s+(?:staff|position|positions)\b/.test(
      text,
    );
  }
  return ` ${text} `.includes(` ${r} `);
}
