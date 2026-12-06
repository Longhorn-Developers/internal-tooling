# MCP server

## Campus events and organizations

Saif's calendar parsers, building data/resolver, search matching, series
aggregation, and HornsLink implementation are retained. They use the shared
`cached`, `getText`, `getJson`, `parseUpstream`, `guard`, and `textWith` helpers.
No authentication or SSO bypass is attempted.

### `find_events`

Use `when` for a relative day, ISO date/range, or a bounded open-ended window.
Filter by department, query, category, audience, venue, free admission, or
food mentions. A `near` building changes ranking to nearest-first; distances
and walking times are estimates, not routed directions.

Coverage is UT's Localist calendar plus CS, Law, McCombs, and Cockrell.
This is not a comprehensive student-club or Longhorn Loop feed. The tool
description names calendars it does not read. Category/audience filters
cannot reach departmental events that do not publish those fields.

- `status`: `available`, `partial`, or `not_found`; total source failure is
  an MCP error, never an empty result.
- `sources`: completeness and retry guidance for each of the five calendars.
  Successful pages/months survive other pages/months failing. CS description
  failures are disclosed because they affect text and food searches.
- `matched`: matching series before the display limit, not every occurrence.
- `queryMatch`: explicitly identifies short-query prefix fallback.
- Each event includes its source URL, venue evidence, and coordinate source.
  Missing venue evidence is `unknown`, not assumed in-person.

Only the next 60 days are supported. Read limits are 12 Localist pages and
three pages per paginated departmental feed; reaching a limit is disclosed.
An empty or partial result does not prove nothing is happening.
Food detection is a text heuristic, not a guarantee of free food.
`onCampus` is the original Austin-area/road-game heuristic, not a campus
property-boundary check.

### `find_orgs`

Search the public HornsLink directory with a query, category, or both.
Keyword results use HornsLink's broad any-word ranking. Per-row
`matchesWholeQuery` and notes distinguish near misses from visible matches.
The tool returns public organization contact information, not the named
student primary contact.

- Join-request status is nullable: `null` means unknown, not closed.
  This is HornsLink's join button, not a statement about general recruitment.
- `detailStatus` distinguishes failed detail requests from absent contacts.
- `eventsStatus` distinguishes not requested, successfully loaded, and failed.
  `upcomingEvents: []` means nothing posted in the retrieved feed; `null`
  must not be read as no events or an inactive organization.
- Events include citations and building-level coordinates when resolvable.
- Directory/category read truncation is explicit in `status`, notes, and
  `matchedMeaning`. An unknown category returns `needs_input`.

Results cap at 15 organizations, or seven with events. Join-status filtering
checks at most 15 candidates, or seven with events. These bounds account for
Cache API reads/writes as well as origin fetches under the 50-subrequest
Workers Free limit. Narrowing guidance accompanies capped searches.

### Reliability and tests

All new UT/HornsLink requests use a ten-second abort signal, including body
reads. Existing parsed-value caches and in-flight deduplication are reused:
Localist/CS and org events cache for 30 minutes, org search for one hour,
and departmental feeds/org details/directory for six hours. Partial
paginated responses use a 30-second parsed-cache TTL. Ended organization
events are filtered again on cache hits.

Run from the repository root:

```sh
pnpm exec vp test
pnpm exec tsc --noEmit -p apps/mcp-server/tsconfig.json
```

Tests cover schema validation, source failures, partial pagination,
ambiguity/filter guidance, caching, timeouts, venue evidence, join-status
uncertainty, event citations, building resolution, and cold Cache API budgets.
