import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { vi } from "vite-plus/test";

import { registerCourseOverview } from "../src/tools/course-overview";
import { resetCache } from "../src/shared";
import { type GradeLookup } from "../src/tools/course-overview/load";
import { courseResults } from "../src/tools/course-overview/extract";
import { courseSearchUrl, semesterCode } from "../src/tools/course-overview/urls";
import { fixture, stubFetch, toolCaller } from "./fixtures";

type Overview = {
    complete: boolean;
    needsInput: boolean;
    ask: string | null;
    missing: string[];
    notes: string[];
    totalFound: number;
    returned: number;
    sections: {
        semester: string;
        course: string;
        unique: string;
        instructors: string[];
        syllabusUrl: string | null;
    }[];
    professors: {
        instructor: string;
        matches: { name: string; profileUrl: string }[] | null;
        reviews: { sampleRatings: unknown[] } | null;
    }[];
    gradeDistributions: GradeLookup[];
    totalGradePairs: number;
    limitations: string[];
};

const call = toolCaller(registerCourseOverview);
const overview = (args: Record<string, unknown>) => call<Overview>("get_course_overview", args);

const CS439 = { subject: "C S", courseNumber: "439", timing: "Fall 2025" };

beforeEach(() => resetCache());
afterEach(() => vi.unstubAllGlobals());

describe("get_course_overview", () => {
    it("accepts a course-level comparison without demanding a unique or professor", async () => {
        stubFetch();
        const result = await overview(CS439);

        expect(result.totalFound).toBe(14);
        expect(result.returned).toBe(14);
        expect(new Set(result.sections.map((s) => s.course))).toEqual(
            new Set(["C S 439", "C S 439H"]),
        );
        expect(result.sections.every((s) => s.semester === "2025 Fall")).toBe(true);
        expect(result.complete).toBe(true);
        expect(result.needsInput).toBe(false);
        expect(result.ask).toBeNull();
        expect(result.missing).toEqual([]);
        expect(result.notes).toEqual([]);
    });

    it("reads the year out of the timing and sends every filter to UT", async () => {
        const log = stubFetch();
        await overview(CS439);

        const search = new URL(log[0]!.url);
        expect(search.searchParams.get("department")).toBe("C S");
        expect(search.searchParams.get("course_number")).toBe("439");
        expect(search.searchParams.get("semester")).toBe("9");
        expect(search.searchParams.get("year")).toBe("2025");
    });

    it("parses instructors and makes syllabus links absolute", async () => {
        stubFetch();
        const { sections } = await overview(CS439);

        expect(sections.flatMap((s) => s.instructors)).not.toContain("");
        expect(sections.flatMap((s) => s.instructors).some((name) => name.includes("<"))).toBe(
            false,
        );
        expect(
            sections.every((s) => s.syllabusUrl?.startsWith("https://utdirect.utexas.edu/")),
        ).toBe(true);
    });

    it("rates each instructor and links their Rate My Professors profile", async () => {
        stubFetch();
        const { professors } = await overview(CS439);

        expect(professors.map((p) => p.instructor)).toEqual([
            "Ahmed Gheith",
            "Alison Norman",
            "E Elnozahy",
        ]);
        for (const professor of professors) {
            expect(professor.matches).toHaveLength(1);
            expect(professor.matches![0]!.profileUrl).toMatch(
                /^https:\/\/www\.ratemyprofessors\.com\/professor\/\d+$/,
            );
            expect(professor.reviews!.sampleRatings.length).toBeGreaterThan(0);
        }
        expect(professors[2]!.matches![0]!.name).toBe("Mootaz Elnozahy");
    });

    it("keeps only the exact unique when UT returns its neighbours too", async () => {
        const log = stubFetch();
        const result = await overview({
            unique: "54945",
            name: "Ahmed Gheith",
            timing: "Fall",
            year: "2025",
        });

        expect(new URL(log[0]!.url).searchParams.get("instructor_last")).toBe("Gheith");
        expect(result.sections.map((s) => s.unique)).toEqual(["54945"]);
        expect(result.totalFound).toBe(1);
        expect(result.complete).toBe(true);
        expect(result.notes).toEqual([]);
        expect(result.professors.map((p) => p.instructor)).toEqual(["Ahmed Gheith"]);
    });

    it("asks for a useful search anchor without making an empty upstream request", async () => {
        const log = stubFetch();
        const result = await overview({});

        expect(result.sections).toEqual([]);
        expect(result.professors).toEqual([]);
        expect(result.missing).toEqual(["subject", "courseNumber"]);
        expect(result.needsInput).toBe(true);
        expect(result.ask).toContain("subject and courseNumber");
        expect(log).toHaveLength(0);
    });

    it("says when it could not read the timing or the year", async () => {
        const log = stubFetch();
        const result = await overview({ subject: "C S", timing: "Winter", year: "next year" });

        expect(new URL(log[0]!.url).searchParams.has("semester")).toBe(false);
        expect(new URL(log[0]!.url).searchParams.has("year")).toBe(false);
        expect(result.notes).toContain('Ignored unrecognized timing "Winter".');
        expect(result.notes).toContain('Ignored unrecognized year "next year".');
    });

    it("still returns sections when Rate My Professors is down", async () => {
        stubFetch({ "ratemyprofessors.com": 500 });
        const result = await overview(CS439);

        expect(result.returned).toBe(14);
        expect(result.professors.every((p) => p.matches === null)).toBe(true);
        expect(result.notes).toContain("Rate My Professors lookup failed for some instructors.");
    });

    it("caps the sections and the instructors it rates, and says so", async () => {
        const names = ["Ahmed Gheith", "Alison Norman", "E Elnozahy", "Zzyzx Qwerty"];
        const rows = Array.from(
            { length: 60 },
            (_, i) =>
                `<tr><td>2025 Fall</td><td>C S 439</td><td>${50000 + i}</td><td>Systems</td><td>${names[i % 4]}<br/></td></tr>`,
        ).join("");
        stubFetch({
            "course_number=439": `<strong>60 courses found.</strong><table id="results_table"><tbody>${rows}</tbody></table>`,
        });
        const result = await overview(CS439);

        expect(result.totalFound).toBe(60);
        expect(result.returned).toBe(50);
        expect(result.professors).toHaveLength(3);
        expect(result.notes).toContain("Showing 50 of 60 sections; add filters to narrow.");
        expect(result.notes).toContain("Ratings shown for 3 of 4 instructors.");
    });

    it("compares grades for each actual course/instructor pair and shares the CSV", async () => {
        const log = stubFetch();
        const result = await overview(CS439);
        expect(
            result.gradeDistributions.map((grade) => [
                grade.course,
                grade.instructor,
                grade.distribution?.total,
                grade.status,
            ]),
        ).toEqual([
            ["C S 439H", "Ahmed Gheith", 15, "available"],
            ["C S 439", "Alison Norman", 30, "available"],
            ["C S 439", "E Elnozahy", 20, "available"],
        ]);
        expect(log.filter((call) => call.url.includes(".csv"))).toHaveLength(2);
        expect(result.gradeDistributions[0]?.sourceUrl).toContain("iq-analytics");
        expect(result.limitations.join(" ")).toContain("not predictions");
    });

    it("does not turn upstream grade failures into claims that UT has not published data", async () => {
        stubFetch({ "iq-analytics.austin.utexas.edu": 503 });
        const result = await overview(CS439);
        expect(result.returned).toBe(14);
        expect(result.gradeDistributions.every((grade) => grade.status === "lookup_failed")).toBe(
            true,
        );
        expect(JSON.stringify(result)).not.toContain("UT has not published");
        expect(result.complete).toBe(false);
        expect(result.needsInput).toBe(false);
    });

    it("uses existing caches for the complete repeated tool call", async () => {
        const log = stubFetch();
        const first = await overview(CS439);
        const count = log.length;
        const second = await overview(CS439);
        expect(second).toEqual(first);
        expect(log).toHaveLength(count);
    });

    it("does not substitute neighbouring sections when the unique does not match", async () => {
        stubFetch();
        const result = await overview({ ...CS439, unique: "00000" });
        expect(result.sections).toEqual([]);
        expect(result.professors).toEqual([]);
        expect(result.gradeDistributions).toEqual([]);
        expect(result.needsInput).toBe(true);
        expect(result.complete).toBe(false);
    });

    it("does not arbitrarily select the first course for a single professor", async () => {
        const html = `<strong>2 courses found.</strong><table id="results_table"><tbody>
            <tr><td>2025 Fall</td><td>C S 439</td><td>54935</td><td>Systems</td><td>Alison Norman</td></tr>
            <tr><td>2025 Fall</td><td>C S 439H</td><td>54945</td><td>Honors</td><td>Alison Norman</td></tr>
        </tbody></table>`;
        stubFetch({ "coursedocs/courses/nlogon/": html });
        const result = await overview({ name: "Alison Norman" });
        expect(result.gradeDistributions.map((grade) => grade.course)).toEqual([
            "C S 439",
            "C S 439H",
        ]);
        expect(
            result.gradeDistributions.every((grade) => grade.instructor === "Alison Norman"),
        ).toBe(true);
    });

    it("honors an explicit instructor even when they are last in a co-taught section", async () => {
        stubFetch({
            "coursedocs/courses/nlogon/": `<strong>1 courses found.</strong><table id="results_table"><tbody>
                <tr><td>2025 Fall</td><td>C S 439</td><td>54935</td><td>Systems</td>
                <td>Ahmed Gheith<br/>E Elnozahy<br/>Zzyzx Qwerty<br/>Alison Norman</td></tr>
            </tbody></table>`,
        });
        const result = await overview({ ...CS439, name: "Alison Norman" });
        expect(result.professors.map((professor) => professor.instructor)).toEqual([
            "Alison Norman",
        ]);
        expect(result.gradeDistributions.map((grade) => grade.instructor)).toEqual([
            "Alison Norman",
        ]);
        expect(result.totalGradePairs).toBe(1);
    });

    it("caps course/instructor pairs and provides a narrowing instruction", async () => {
        const rows = Array.from(
            { length: 8 },
            (_, index) =>
                `<tr><td>2025 Fall</td><td>C S ${310 + index}</td><td>${54000 + index}</td><td>Course</td><td>Ahmed Gheith</td></tr>`,
        ).join("");
        stubFetch({
            "coursedocs/courses/nlogon/": `<strong>8 courses found.</strong><table id="results_table"><tbody>${rows}</tbody></table>`,
        });
        const result = await overview({ name: "Ahmed Gheith" });
        expect(result.totalGradePairs).toBe(8);
        expect(result.gradeDistributions).toHaveLength(6);
        expect(result.notes).toContain(
            "Grades shown for 6 of 8 course/instructor pairs; add course or instructor filters.",
        );
        expect(result.needsInput).toBe(true);
        expect(result.ask).toContain("Narrow");
    });
});

describe("course search parsing", () => {
    it("reads UT's validation message as an error, not as zero results", () => {
        expect(courseResults(fixture("coursedocs-no-search.html"))).toEqual({
            totalFound: 0,
            sections: [],
            errors: ["Must enter some search term to begin search."],
        });
    });

    it("leaves out filters that were not given", () => {
        const url = new URL(courseSearchUrl({ unique: "54945", department: null, year: "" }));
        expect([...url.searchParams.keys()]).toEqual(["search", "course_type", "unique"]);
    });

    it.each([
        ["Fall", "9"],
        ["autumn 2025", "9"],
        ["Spring '26", "2"],
        ["SUMMER", "6"],
        ["2", "2"],
        ["Winter", null],
    ])("reads %s as semester %s", (timing, code) => {
        expect(semesterCode(timing)).toBe(code);
    });
});
