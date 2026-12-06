# MCP server

## Course overview

Call `get_course_overview` with `subject` and `courseNumber` for a comparison,
or use a UT unique number or instructor name. Semester/year and other filters
are optional, not a checklist of required information.

The existing `sections` and `professors` fields remain. `gradeDistributions`
contains explicit course/instructor pairs, each with:

- A status: `available`, `partial`, `not_found`, `lookup_failed`, or
  `needs_disambiguation`. `not_found` only describes the searched history;
  it is not proof that UT has never published grades.
- Counts and percentages aggregated by semester plus UT unique number.
- Academic-year coverage, failed years, and discovered versus published
  section counts. `available` means the discovered years loaded successfully,
  not that every section or all historical years have published data.
- UT source and history links, notes, and actionable clarification/retry guidance.
- The latest available syllabus and survey links in discovered history, each
  labeled with its semester. These can differ from the semester originally queried.

At most 50 sections, three instructors, and six grade pairs are enriched.
Truncation is explicit and asks the caller to narrow the search. Historical
grades are not predictions of a current instructor's grading.

Course Docs does not provide classroom locations or meeting times. The tool
reports that limitation rather than inventing values. Syllabus and survey
links may require UT EID authentication; the server does not bypass SSO.

### Implementation

- `src/tools/course-overview/urls.ts`: existing Course Docs URL builder plus
  grade export and instructor-history URLs.
- `extract.ts`: existing HTML parser plus the grade CSV parser and aggregation
  from PR #25. No network calls.
- `load.ts`: typed grade results and loaders, using the shared `cached`,
  `getText`, and `UpstreamError` infrastructure.
- `index.ts`: MCP registration, bounded enrichment, response schema, and guidance.

Only years found in an instructor's course history are requested. Parsed annual
exports are shared between professors; no Tableau session bootstrap is needed
for the public CSV endpoint. Annual exports load in batches of four per pair.
Each UT request has a ten-second timeout. History and RMP results are cached
for one hour, nonempty grade exports for one day, and empty exports for ten
minutes. The shared cache also deduplicates in-flight work and briefly remembers
failures. A failed year never erases successful years.

### Tests

Run from the repository root:

```sh
pnpm exec vp test apps/mcp-server/test
pnpm --filter @longhorn-developers/mcp-server type-check
```

`test/fixtures/course-grades.csv` contains synthetic counts in the real Tableau
export format, not actual student grade data. Other course HTML fixtures retain
their original captured responses.
