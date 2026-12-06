import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resetCache } from "../src/shared";
import { registerCampusTools } from "../src/tools/campus";
import { getDepartmentCalendars, parseIcs } from "../src/tools/campus/providers";
import { getCalendar, inferVenue, normalizeEvent } from "../src/tools/campus/extract";
import { registerOrgTools } from "../src/tools/orgs";
import { orgEvents } from "../src/tools/orgs/extract";
import { CAMPUS_NOW, fixture, stubFetch, toolCaller, toolResultCaller } from "./fixtures";

beforeEach(() => {
    resetCache();
    vi.useFakeTimers();
    vi.setSystemTime(CAMPUS_NOW);
    stubFetch();
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

type EventResult = {
    status: string;
    sources: { source: string; status: string; notes: string[] }[];
    events: { source: string }[];
    notes: string[];
};
type OrgResult = {
    status: string;
    notes: string[];
    orgs: {
        acceptingJoinRequests: boolean | null;
        detailStatus: string;
        eventsStatus: string;
        upcomingEvents: { url: string; buildingCode: string; latitude: number }[] | null;
    }[];
};
const events = (args: Record<string, unknown> = {}) =>
    toolCaller(registerCampusTools)<EventResult>("find_events", args);
const orgs = (args: Record<string, unknown> = {}) =>
    toolCaller(registerOrgTools)<OrgResult>("find_orgs", args);

describe("calendar failure coverage", () => {
    it("discloses missing CS descriptions even when month views succeed", async () => {
        stubFetch({ "calendar/events/rss": 503 });
        const result = await getDepartmentCalendars(CAMPUS_NOW, 8);
        const cs = result.sources.find((source) => source.source === "apps.cs.utexas.edu")!;
        expect(cs.status).toBe("partial");
        expect(cs.notes.join(" ")).toContain("keyword and free-food searches");
        expect(result.events.some((event) => event.source === cs.source)).toBe(true);
    });

    it("keeps successful CS months and identifies the failed month", async () => {
        stubFetch({ "calendar/events/month/2026-12": 503 });
        const result = await events({ when: "next 40 days", department: "Computer Science" });
        expect(result.status).toBe("partial");
        expect(result.events.length).toBeGreaterThan(0);
        const cs = result.sources.find((source) => source.source === "apps.cs.utexas.edu")!;
        expect(cs.status).toBe("partial");
        expect(cs.notes.join(" ")).toContain("2026-12");
    });

    it("answers a departmental query even if Localist is down", async () => {
        stubFetch({ "calendar.utexas.edu": 503 });
        const result = await events({ when: "this week", department: "Computer Science" });
        expect(result.status).toBe("partial");
        expect(result.events.length).toBeGreaterThan(0);
        expect(result.events.every((event) => event.source === "apps.cs.utexas.edu")).toBe(true);
        expect(result.sources[0]?.status).toBe("lookup_failed");
    });

    it("does not call a total outage an empty calendar", async () => {
        vi.stubGlobal("fetch", async () => {
            throw new Error("offline");
        });
        const result = await toolResultCaller(registerCampusTools)("find_events", {
            when: "today",
        });
        expect(result.isError).toBe(true);
        expect(result.content?.[0]?.text).toContain("All five calendars failed");
    });

    it("keeps successful Localist pages and retries a failed page after the short TTL", async () => {
        const log = stubFetch({ "pp=100&page=2": 503 });
        const partial = await getCalendar(8);
        expect(partial.failedPages).toEqual([2]);
        expect(partial.truncated).toBe(true);
        expect(partial.events.length).toBeGreaterThan(0);
        await getCalendar(8);
        expect(log.filter((request) => request.url.includes("calendar.utexas.edu"))).toHaveLength(
            2,
        );
        vi.setSystemTime(new Date(CAMPUS_NOW.getTime() + 31_000));
        stubFetch();
        expect((await getCalendar(8)).failedPages).toEqual([]);
    });

    it.each([
        ["law.utexas.edu/calendar/feed/ics", "<html>maintenance</html>", "law.utexas.edu"],
        ["mccombs.utexas.edu/live/json/events", "{}", "calendar.mccombs.utexas.edu"],
        ["cockrell.utexas.edu/wp-json/wp/v2/event", "{}", "cockrell.utexas.edu"],
        ["calendar/events/month/", "<html>maintenance</html>", "apps.cs.utexas.edu"],
    ])(
        "does not treat a malformed %s response as a complete empty source",
        async (route, body, source) => {
            stubFetch({ [route]: body });
            const result = await getDepartmentCalendars(CAMPUS_NOW, 8);
            expect(result.sources.find((item) => item.source === source)?.status).toBe(
                "lookup_failed",
            );
        },
    );

    it("keeps earlier McCombs pages when a later request fails", async () => {
        const payload = JSON.parse(fixture("mccombs-events.json"));
        payload.meta.total_pages = 2;
        stubFetch({
            "live/json/events?per_page=100&page=1": JSON.stringify(payload),
            "live/json/events?per_page=100&page=2": 503,
        });
        const result = await getDepartmentCalendars(CAMPUS_NOW, 8);
        expect(result.events.some((event) => event.source === "calendar.mccombs.utexas.edu")).toBe(
            true,
        );
        expect(
            result.sources.find((source) => source.source === "calendar.mccombs.utexas.edu")
                ?.status,
        ).toBe("partial");
    });

    it("bounds upstream requests with a ten-second abort signal", async () => {
        const timeout = vi
            .spyOn(AbortSignal, "timeout")
            .mockReturnValue(AbortSignal.abort(new DOMException("Timed out", "TimeoutError")));
        vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
            init?.signal?.throwIfAborted();
            throw new Error("Expected an aborted request");
        });
        const result = await toolResultCaller(registerCampusTools)("find_events");
        expect(timeout).toHaveBeenCalledWith(10_000);
        expect(result.isError).toBe(true);
    });
});

describe("venue and coordinate evidence", () => {
    it.each([
        ["Zoom", "", "virtual"],
        ["", "Online talk", "virtual"],
        ["", "Research talk", "unknown"],
        ["TBA", "Research talk", "unknown"],
        ["GDC 2.216", "Research talk", "inperson"],
        ["GDC 2.216 and Zoom", "Research talk", "hybrid"],
    ])("classifies %s / %s as %s", (room, title, expected) => {
        expect(inferVenue(room, title)).toBe(expected);
    });

    it("does not classify a Law Zoom event as in person", () => {
        const [event] = parseIcs(
            "BEGIN:VEVENT\nUID:zoom\nDTSTART:20261110T120000\nSUMMARY:Talk\nLOCATION:Zoom\nEND:VEVENT",
            "law.utexas.edu",
            "School of Law",
        );
        expect(event?.venue).toBe("virtual");
        expect(event?.latitude).toBeNull();
    });

    it("never mixes a partial feed coordinate with a building coordinate", () => {
        const [event] = normalizeEvent({
            event: {
                id: 1,
                title: "Talk",
                room_number: "GDC 2.216",
                geo: { latitude: "40", longitude: null },
                event_instances: [{ event_instance: { start: "2026-11-10T12:00:00-06:00" } }],
            },
        });
        expect(event?.coordinateSource).toBe("building");
        expect(event?.latitude).toBeLessThan(31);
    });
});

describe("organization uncertainty and source links", () => {
    it.each([true, false])(
        "budgets Cache API calls as well as fetches, acceptingMembers=%s",
        async (acceptingMembers) => {
            let cacheCalls = 0;
            vi.stubGlobal("caches", {
                default: {
                    match: async () => {
                        cacheCalls++;
                        return undefined;
                    },
                    put: async () => {
                        cacheCalls++;
                    },
                },
            });
            const log = stubFetch();
            await orgs({ limit: 15, withUpcomingEvents: true, acceptingMembers });
            expect(cacheCalls + log.length).toBeLessThanOrEqual(48);
        },
    );

    it("represents a failed join-status lookup as unknown in both text and data", async () => {
        stubFetch({ "organization/bykey/": 503 });
        const result = await toolResultCaller(registerOrgTools)("find_orgs", { query: "robotics" });
        const data = await orgs({ query: "robotics" });
        expect(data.status).toBe("partial");
        expect(data.orgs.length).toBeGreaterThan(0);
        expect(
            data.orgs.every(
                (org) => org.acceptingJoinRequests === null && org.detailStatus === "lookup_failed",
            ),
        ).toBe(true);
        expect(result.content?.[0]?.text).toContain("Join-request status unavailable");
        expect(result.content?.[0]?.text).not.toContain("Not accepting join requests");
    });

    it("does not infer a closed join status from an absent showJoin field", async () => {
        stubFetch({
            "organization/bykey/": '{"organizationType":{"name":"Student organization"}}',
        });
        const result = await orgs({ query: "robotics", limit: 1 });
        expect(result.orgs[0]?.acceptingJoinRequests).toBeNull();
    });

    it("distinguishes failed event lookups from a successfully empty event list", async () => {
        stubFetch({ "event/search": 503 });
        const result = await orgs({ query: "robotics", withUpcomingEvents: true, limit: 1 });
        expect(result.status).toBe("partial");
        expect(result.orgs[0]?.eventsStatus).toBe("lookup_failed");
        expect(result.orgs[0]?.upcomingEvents).toBeNull();
        resetCache();
        stubFetch({ "event/search": '{"value":[]}' });
        const empty = await orgs({ query: "robotics", withUpcomingEvents: true, limit: 1 });
        expect(empty.orgs[0]?.eventsStatus).toBe("available");
        expect(empty.orgs[0]?.upcomingEvents).toEqual([]);
    });

    it("includes event citations and reuses the building resolver for HornsLink locations", async () => {
        const result = await orgs({ query: "robotics", withUpcomingEvents: true, limit: 1 });
        const event = result.orgs[0]?.upcomingEvents?.[0];
        expect(event?.url).toMatch(/^https:\/\/utexas.campuslabs.com\/engage\/event\//);
        expect(event?.buildingCode).toBe("GEA");
        expect(event?.latitude).toBeGreaterThan(30);
    });

    it("filters newly ended events from a still-valid cache entry", async () => {
        const start = new Date(CAMPUS_NOW.getTime() - 60_000).toISOString();
        const end = new Date(CAMPUS_NOW.getTime() + 60_000).toISOString();
        const log = stubFetch({
            "event/search": JSON.stringify({
                value: [{ id: "1", name: "Meeting", startsOn: start, endsOn: end }],
            }),
        });
        expect(await orgEvents("1", CAMPUS_NOW.toISOString(), 2)).toHaveLength(1);
        expect(
            await orgEvents("1", new Date(CAMPUS_NOW.getTime() + 120_000).toISOString(), 2),
        ).toEqual([]);
        expect(log).toHaveLength(1);
    });

    it("reports a changed directory shape as an error, not no organizations", async () => {
        stubFetch({ "query=robotics": "{}" });
        const result = await toolResultCaller(registerOrgTools)("find_orgs", { query: "robotics" });
        expect(result.isError).toBe(true);
        expect(result.content?.[0]?.text).toContain("response changed shape");
    });

    it("reports directory truncation rather than claiming exact complete coverage", async () => {
        const payload = JSON.parse(fixture("hornslink-directory.json"));
        payload["@odata.count"] = 2000;
        stubFetch({ "top=1300": JSON.stringify(payload) });
        const result = await orgs({ limit: 1 });
        expect(result.status).toBe("partial");
        expect(result.notes.join(" ")).toContain("exceeded the read limit");
    });
});
