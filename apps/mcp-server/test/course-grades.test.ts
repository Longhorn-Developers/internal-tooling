import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resetCache } from "../src/shared";
import {
    academicYearSpan,
    gradeDistribution,
    gradeRows,
    semesterOrder,
} from "../src/tools/course-overview/extract";
import { gradeLookupSchema, loadGradeDistribution } from "../src/tools/course-overview/load";
import { gradeSearchUrl, professorCourseSearchUrl } from "../src/tools/course-overview/urls";
import { fixture, stubFetch } from "./fixtures";

const HEADER =
    "Course Prefix,Course Number,Course Title,Letter Grade,Section Number,Semester,Count of letter grade";
const csv = (rows: string[]) => [HEADER, ...rows].join("\r\n");
const row = (year: number, unique: string, letter = "A", count = "10") =>
    `C S,439,Systems,${letter},${unique},Fall ${year},${count}`;
const history = (
    rows: {
        semester: string;
        unique: string;
        name?: string;
        course?: string;
        syllabus?: string;
        survey?: string;
    }[],
    total = rows.length,
) =>
    `<strong>${total} courses found.</strong><table id="results_table"><tbody>${rows
        .map(
            (section) =>
                `<tr><td>${section.semester}</td><td>${section.course ?? "C S 439"}</td><td>${section.unique}</td><td>Systems</td><td>${section.name ?? "Alison Norman"}</td>
        <td>${section.syllabus ? `<a title="download syllabus" href="${section.syllabus}">Syllabus</a>` : ""}</td>
        <td>${section.survey ? `<a title="course instructor survey" href="${section.survey}">Survey</a>` : ""}</td></tr>`,
        )
        .join("")}</tbody></table>`;

beforeEach(() => resetCache());
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("grade URLs and academic years", () => {
    it("reuses Course Docs filters and preserves multi-word departments and honors suffixes", () => {
        const search = new URL(professorCourseSearchUrl("C S 439H", "Ahmed Gheith")!);
        expect(search.searchParams.get("course_type")).toBe("In Residence");
        expect(search.searchParams.get("department")).toBe("C S");
        expect(search.searchParams.get("course_number")).toBe("439H");
        expect(search.searchParams.get("instructor_first")).toBe("Ahmed");
        expect(search.searchParams.get("instructor_last")).toBe("Gheith");
        const grades = new URL(gradeSearchUrl("C S 439H", "2024-2025")!);
        expect(grades.searchParams.get("Course Number")).toBe(" 439H");
        expect(grades.searchParams.get("Academic Year Span")).toBe("2024-2025");
        expect(professorCourseSearchUrl("C S 439", "Gheith")).toBeNull();
        expect(gradeSearchUrl("439", "2024-2025")).toBeNull();
        expect(gradeSearchUrl("C S 439", "bad")).toBeNull();
    });

    it.each([
        ["Fall 2025", "2025-2026"],
        ["2025 Spring", "2024-2025"],
        ["Summer 2025", "2024-2025"],
        ["Winter 2025", null],
    ])("maps %s to %s", (semester, expected) => {
        expect(academicYearSpan(semester)).toBe(expected);
    });

    it("orders spring, summer, fall, then the following year", () => {
        const terms = ["2025 Fall", "Spring 2026", "Summer 2025", "2025 Spring"];
        expect(terms.sort((a, b) => semesterOrder(a) - semesterOrder(b))).toEqual([
            "2025 Spring",
            "Summer 2025",
            "2025 Fall",
            "Spring 2026",
        ]);
    });
});

describe("grade CSV extraction and aggregation", () => {
    it("reads the Tableau-shaped fixture without mixing honors and regular sections", () => {
        const rows = gradeRows(fixture("course-grades.csv"), "C S 439");
        expect(rows).toHaveLength(4);
        const result = gradeDistribution(
            rows,
            [{ semester: "2025 Fall", unique: "54935" }],
            "Alison Norman",
        );
        expect(result).toMatchObject({
            course: "C S 439",
            instructor: "Alison Norman",
            total: 30,
            sectionCount: 1,
            from: "Fall 2025",
            to: "Fall 2025",
            grades: [
                { letter: "A", count: 20, percent: 66.7 },
                { letter: "B", count: 10, percent: 33.3 },
            ],
        });
    });

    it("retains quoted commas, escaped quotes, embedded newlines, CRLF, BOM, and thousands separators", () => {
        const rows = gradeRows(
            `\uFEFF${HEADER}\r\nC S,439,"Systems, ""honors""\nlecture",A,54935,Fall 2025,"1,000"`,
            "C S 439",
        );
        expect(rows[0]).toMatchObject({ title: 'Systems, "honors"\nlecture', count: 1000 });
    });

    it("matches by semester and unique, orders grades, and avoids double counting repeated exports", () => {
        const rows = gradeRows(
            csv([
                row(2024, "54935", "B", "5"),
                row(2025, "54935", "A", "10"),
                row(2025, "54940", "F", "7"),
            ]),
            "C S 439",
        );
        const result = gradeDistribution(
            [...rows, ...rows],
            [
                { semester: "2024 Fall", unique: "54935" },
                { semester: "2025 Fall", unique: "54935" },
            ],
            "Alison Norman",
        );
        expect(result?.total).toBe(15);
        expect(result?.sectionCount).toBe(2);
        expect(result?.grades.map((grade) => grade.letter)).toEqual(["A", "B"]);
        expect(result?.from).toBe("Fall 2024");
        expect(result?.to).toBe("Fall 2025");
    });

    it("returns no distribution for empty or zero-count data", () => {
        expect(gradeRows("", "C S 439")).toEqual([]);
        expect(gradeRows(HEADER, "C S 439")).toEqual([]);
        expect(gradeDistribution([], [], "Alison Norman")).toBeNull();
        expect(
            gradeDistribution(
                gradeRows(csv([row(2025, "54935", "A", "0")]), "C S 439"),
                [{ semester: "2025 Fall", unique: "54935" }],
                "Alison Norman",
            ),
        ).toBeNull();
    });

    it.each(["", "suppressed", "-1", "1.5", "NaN"])(
        "rejects unreadable count %j rather than claiming grades are absent",
        (count) => {
            expect(() => gradeRows(csv([row(2025, "54935", "A", count)]), "C S 439")).toThrow(
                "unreadable",
            );
        },
    );

    it("rejects HTML, changed headers, and unterminated CSV", () => {
        expect(() => gradeRows("<html>upstream error</html>", "C S 439")).toThrow("changed shape");
        expect(() => gradeRows("Letter Grade,Count\nA,10", "C S 439")).toThrow("changed shape");
        expect(() => gradeRows(`${HEADER}\n"unterminated`, "C S 439")).toThrow("unterminated");
    });
});

describe("grade loading and coverage", () => {
    it("requests only taught years and reuses history and parsed annual data on repeat calls", async () => {
        const log = stubFetch({
            "coursedocs/courses/nlogon/": history([
                { semester: "2025 Fall", unique: "54935" },
                { semester: "2025 Spring", unique: "51005" },
                { semester: "2024 Fall", unique: "50435" },
            ]),
            "Academic+Year+Span=2024-2025": csv([row(2024, "50435")]),
            "Academic+Year+Span=2025-2026": csv([row(2025, "54935")]),
        });
        const first = await loadGradeDistribution("C S 439", "Alison Norman");
        const second = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(first).toEqual(second);
        expect(gradeLookupSchema.safeParse(first).success).toBe(true);
        expect(first.coverage.requestedYears).toEqual(["2024-2025", "2025-2026"]);
        expect(first.coverage).toMatchObject({
            historyComplete: true,
            matchedSections: 3,
            publishedSections: 2,
        });
        expect(first.distribution?.total).toBe(20);
        expect(log).toHaveLength(3);
    });

    it("shares a course/year CSV between concurrent different professors", async () => {
        const log = stubFetch();
        const [norman, elnozahy] = await Promise.all([
            loadGradeDistribution("C S 439", "Alison Norman"),
            loadGradeDistribution("C S 439", "E Elnozahy"),
        ]);
        expect(norman.distribution?.total).toBe(30);
        expect(elnozahy.distribution?.total).toBe(20);
        expect(log.filter((request) => request.url.includes(".csv"))).toHaveLength(1);
    });

    it("bounds concurrent annual exports instead of fetching every year at once", async () => {
        const sections = Array.from({ length: 10 }, (_, index) => ({
            semester: `${2016 + index} Fall`,
            unique: String(54000 + index),
        }));
        let active = 0;
        let peak = 0;
        let exports = 0;
        vi.stubGlobal("fetch", async (input: string | URL) => {
            const url = new URL(String(input));
            if (url.host === "utdirect.utexas.edu") return new Response(history(sections));
            active++;
            exports++;
            peak = Math.max(peak, active);
            await Promise.resolve();
            active--;
            const year = Number(url.searchParams.get("Academic Year Span")!.slice(0, 4));
            return new Response(csv([row(year, String(54000 + year - 2016))]));
        });
        const result = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(result.status).toBe("available");
        expect(result.distribution?.total).toBe(100);
        expect(exports).toBe(10);
        expect(peak).toBeLessThanOrEqual(4);
    });

    it("keeps successful years when one historical export fails", async () => {
        stubFetch({
            "coursedocs/courses/nlogon/": history([
                { semester: "2024 Fall", unique: "50435" },
                { semester: "2025 Fall", unique: "54935" },
            ]),
            "Academic+Year+Span=2024-2025": 503,
        });
        const result = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(result.status).toBe("partial");
        expect(result.distribution?.total).toBe(30);
        expect(result.coverage.failedYears).toEqual(["2024-2025"]);
        expect(result.coverage.loadedYears).toEqual(["2025-2026"]);
        expect(result.ask).toContain("Retry");
    });

    it("distinguishes missing counts from failed lookups and malformed responses", async () => {
        stubFetch({ "Externaldashboard-Crosstab.csv": "" });
        const absent = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(absent.status).toBe("not_found");
        expect(absent.coverage.loadedYears).toEqual(["2025-2026"]);
        resetCache();
        stubFetch({ "Externaldashboard-Crosstab.csv": "<html>maintenance</html>" });
        const failed = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(failed.status).toBe("lookup_failed");
        expect(failed.notes.join(" ")).toContain("changed shape");
        expect(failed.distribution).toBeNull();
    });

    it("does not call missing or unreadable course history unpublished data", async () => {
        stubFetch({ "coursedocs/courses/nlogon/": 500 });
        expect((await loadGradeDistribution("C S 439", "Alison Norman")).status).toBe(
            "lookup_failed",
        );
        resetCache();
        stubFetch({ "coursedocs/courses/nlogon/": "<html>maintenance</html>" });
        expect((await loadGradeDistribution("C S 439", "Alison Norman")).status).toBe(
            "lookup_failed",
        );
    });

    it("propagates request timeouts as lookup failures, not missing publications", async () => {
        stubFetch();
        const server = globalThis.fetch;
        vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
            init?.signal?.throwIfAborted();
            return server(input, init);
        });
        const timeout = vi
            .spyOn(AbortSignal, "timeout")
            .mockReturnValueOnce(new AbortController().signal)
            .mockReturnValue(
                AbortSignal.abort(new DOMException("Request timed out", "TimeoutError")),
            );
        const result = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(timeout).toHaveBeenCalledWith(10_000);
        expect(result.status).toBe("lookup_failed");
        expect(result.coverage.failedYears).toEqual(["2025-2026"]);
        expect(result.notes.join(" ")).toContain("timed out");
    });

    it("reports a truncated history as partial even if every requested export loads", async () => {
        stubFetch({
            "coursedocs/courses/nlogon/": history(
                [{ semester: "2025 Fall", unique: "54935" }],
                100,
            ),
        });
        const result = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(result.status).toBe("partial");
        expect(result.coverage.historyComplete).toBe(false);
    });

    it("chooses the latest available documents independently of the grade publication date", async () => {
        stubFetch({
            "coursedocs/courses/nlogon/": history([
                {
                    semester: "2024 Fall",
                    unique: "50435",
                    syllabus: "/old.pdf",
                    survey: "/old-survey",
                },
                { semester: "2026 Fall", unique: "50000", syllabus: "/latest.pdf" },
                { semester: "2025 Fall", unique: "54935", survey: "/latest-survey" },
            ]),
            "Academic+Year+Span=2026-2027": "",
        });
        const result = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(result.latestDocuments).toEqual({
            syllabus: { semester: "2026 Fall", url: "https://utdirect.utexas.edu/latest.pdf" },
            survey: { semester: "2025 Fall", url: "https://utdirect.utexas.edu/latest-survey" },
        });
        expect(result.distribution?.to).toBe("Fall 2025");
    });

    it("does not use grades returned for the wrong academic year", async () => {
        stubFetch({
            "coursedocs/courses/nlogon/": history([{ semester: "2024 Fall", unique: "54935" }]),
        });
        const result = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(result.distribution).toBeNull();
        expect(result.status).toBe("not_found");
    });

    it("does not attribute another instructor's sections to the requested professor", async () => {
        stubFetch();
        const result = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(result.coverage.matchedSections).toBe(6);
        expect(result.distribution?.total).toBe(30);
    });

    it("requires disambiguation when a name prefix matches two people, but accepts an exact name", async () => {
        stubFetch({
            "coursedocs/courses/nlogon/": history([
                { semester: "2025 Fall", unique: "54935", name: "Alison Norman" },
                { semester: "2025 Fall", unique: "54905", name: "Alice Norman" },
            ]),
        });
        const ambiguous = await loadGradeDistribution("C S 439", "Ali Norman");
        expect(ambiguous.status).toBe("needs_disambiguation");
        expect(ambiguous.ask).toContain("Alison Norman, Alice Norman");
        expect(ambiguous.coverage.requestedYears).toEqual([]);
        const exact = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(exact.status).toBe("available");
        expect(exact.distribution?.total).toBe(30);
    });

    it("returns actionable input guidance for a single-word name without a network request", async () => {
        const log = stubFetch();
        const result = await loadGradeDistribution("C S 439", "Norman");
        expect(result.status).toBe("needs_disambiguation");
        expect(result.ask).toContain("first and last name");
        expect(log).toHaveLength(0);
    });

    it("recovers from a failed annual export after the existing failure cache expires", async () => {
        vi.useFakeTimers();
        const log = stubFetch({ "Externaldashboard-Crosstab.csv": 503 });
        expect((await loadGradeDistribution("C S 439", "Alison Norman")).status).toBe(
            "lookup_failed",
        );
        await loadGradeDistribution("C S 439", "Alison Norman");
        expect(log.filter((request) => request.url.includes(".csv"))).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(31_000);
        stubFetch();
        expect((await loadGradeDistribution("C S 439", "Alison Norman")).status).toBe("available");
    });

    it("restores parsed rows and history from the existing edge cache after an isolate restart", async () => {
        const store = new Map<string, string>();
        vi.stubGlobal("caches", {
            default: {
                match: async (request: Request) => {
                    const body = store.get(request.url);
                    return body ? new Response(body) : undefined;
                },
                put: async (request: Request, response: Response) => {
                    store.set(request.url, await response.text());
                },
            },
        });
        const log = stubFetch();
        const first = await loadGradeDistribution("C S 439", "Alison Norman");
        resetCache();
        const second = await loadGradeDistribution("C S 439", "Alison Norman");
        expect(second).toEqual(first);
        expect(log).toHaveLength(2);
    });
});
