import { z } from "zod";
import { cached, getText, norm, UpstreamError } from "../../shared";
import { nameMatches } from "../rate-my-professor/extract";
import {
    academicYearSpan,
    courseResults,
    gradeDistribution,
    gradeRows,
    semesterOrder,
    type GradeRow,
} from "./extract";
import { GRADE_DISTRIBUTION_HOME, gradeSearchUrl, professorCourseSearchUrl } from "./urls";

const HISTORY_TTL = 3600;
const GRADES_TTL = 86400;
const REQUEST_TIMEOUT_MS = 10_000;
const YEAR_CONCURRENCY = 4;

const documentSchema = z.object({ semester: z.string(), url: z.string() }).nullable();

export const gradeLookupSchema = z.object({
    course: z.string(),
    instructor: z.string(),
    status: z.enum(["available", "partial", "not_found", "lookup_failed", "needs_disambiguation"]),
    sourceUrl: z.string(),
    historyUrl: z.string().nullable(),
    distribution: z
        .object({
            course: z.string(),
            title: z.string(),
            instructor: z.string(),
            sectionCount: z.number(),
            from: z.string().nullable(),
            to: z.string().nullable(),
            total: z.number(),
            grades: z.array(
                z.object({ letter: z.string(), count: z.number(), percent: z.number() }),
            ),
        })
        .nullable(),
    coverage: z.object({
        requestedYears: z.array(z.string()),
        loadedYears: z.array(z.string()),
        failedYears: z.array(z.string()),
        historyComplete: z.boolean(),
        matchedSections: z.number(),
        publishedSections: z.number(),
    }),
    latestDocuments: z.object({ syllabus: documentSchema, survey: documentSchema }),
    notes: z.array(z.string()),
    ask: z.string().nullable(),
});

export type GradeLookup = z.infer<typeof gradeLookupSchema>;

export function loadCourseResults(url: string) {
    return cached(`course:history:v1:${url}`, HISTORY_TTL, async () => {
        const html = await getText(url, HISTORY_TTL, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
        const found = courseResults(html);
        if (
            !found.errors.length &&
            !/courses?\s+found/i.test(html) &&
            found.sections.length === 0
        ) {
            throw new UpstreamError("Could not read UT course history.");
        }
        return found;
    });
}

/** Resolve each course/professor independently; one bad year must not erase the rest. */
export async function loadGradeDistribution(
    course: string,
    instructor: string,
): Promise<GradeLookup> {
    const historyUrl = professorCourseSearchUrl(course, instructor);
    const result: GradeLookup = {
        course,
        instructor,
        status: "lookup_failed",
        sourceUrl: GRADE_DISTRIBUTION_HOME,
        historyUrl,
        distribution: null,
        coverage: {
            requestedYears: [],
            loadedYears: [],
            failedYears: [],
            historyComplete: false,
            matchedSections: 0,
            publishedSections: 0,
        },
        latestDocuments: { syllabus: null, survey: null },
        notes: [],
        ask: null,
    };
    if (!historyUrl) {
        result.status = "needs_disambiguation";
        result.ask = "Provide the UT course code and the instructor's first and last name.";
        return result;
    }
    try {
        const history = await loadCourseResults(historyUrl);
        if (history.errors.length) throw new UpstreamError(history.errors.join(" "));
        let taught = history.sections.filter(
            (section) =>
                section.course === course &&
                section.instructors.some((name) => nameMatches(name, instructor)),
        );
        const names = [
            ...new Set(
                taught.flatMap((section) =>
                    section.instructors.filter((name) => nameMatches(name, instructor)),
                ),
            ),
        ];
        const exact = taught.filter((section) =>
            section.instructors.some((name) => norm(name) === norm(instructor)),
        );
        if (exact.length) taught = exact;
        else if (names.length > 1) {
            result.status = "needs_disambiguation";
            result.ask = `Choose the exact UT instructor name: ${names.join(", ")}.`;
            return result;
        }
        result.coverage.historyComplete = history.totalFound <= history.sections.length;
        result.coverage.matchedSections = taught.length;
        const newest = [...taught].sort(
            (a, b) => semesterOrder(b.semester) - semesterOrder(a.semester),
        );
        const syllabus = newest.find((section) => section.syllabusUrl);
        const survey = newest.find((section) => section.surveyUrl);
        result.latestDocuments = {
            syllabus: syllabus?.syllabusUrl
                ? { semester: syllabus.semester, url: syllabus.syllabusUrl }
                : null,
            survey: survey?.surveyUrl ? { semester: survey.semester, url: survey.surveyUrl } : null,
        };
        result.coverage.requestedYears = [
            ...new Set(
                taught.flatMap((section) => {
                    const year = academicYearSpan(section.semester);
                    if (!year) result.coverage.historyComplete = false;
                    return year ? [year] : [];
                }),
            ),
        ].sort();
        if (!result.coverage.historyComplete) {
            result.notes.push(
                "UT course history is incomplete; grades and latest document links cover only discovered sections.",
            );
        }

        const rows: GradeRow[] = [];
        const years = result.coverage.requestedYears;
        for (let offset = 0; offset < years.length; offset += YEAR_CONCURRENCY) {
            const batch = years.slice(offset, offset + YEAR_CONCURRENCY);
            const loaded = await Promise.allSettled(
                batch.map((year) =>
                    cached(
                        `course:grades:v1:${course}:${year}`,
                        GRADES_TTL,
                        async () => {
                            const url = gradeSearchUrl(course, year);
                            if (!url)
                                throw new UpstreamError("Could not build UT grade export URL.");
                            // The public CSV endpoint works without bootstrapping a Tableau session.
                            const csv = await getText(
                                url,
                                600,
                                AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                            );
                            return gradeRows(csv, course).filter(
                                (row) => academicYearSpan(row.semester) === year,
                            );
                        },
                        (value) => (value.length ? GRADES_TTL : 600),
                    ),
                ),
            );
            loaded.forEach((value, index) => {
                const year = batch[index]!;
                if (value.status === "fulfilled") {
                    rows.push(...value.value);
                    result.coverage.loadedYears.push(year);
                } else {
                    result.coverage.failedYears.push(year);
                    const error: unknown = value.reason;
                    result.notes.push(
                        `${year}: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
            });
        }
        result.distribution = gradeDistribution(rows, taught, instructor);
        result.coverage.publishedSections = result.distribution?.sectionCount ?? 0;
        const incomplete =
            !result.coverage.historyComplete || result.coverage.failedYears.length > 0;
        if (incomplete) result.status = result.distribution ? "partial" : "lookup_failed";
        else result.status = result.distribution ? "available" : "not_found";
        if (result.distribution && result.coverage.publishedSections < taught.length) {
            result.notes.push(
                `Counts cover ${result.coverage.publishedSections} of ${taught.length} discovered sections; other sections have no matching counts in the retrieved exports.`,
            );
        }
        if (result.status === "not_found") {
            result.notes.push(
                "No matching published grades were found in the discovered course history.",
            );
        }
        if (result.coverage.failedYears.length) {
            result.ask =
                "Retry later to retrieve the failed academic years; do not treat missing years as unpublished.";
        }
    } catch (error) {
        result.notes.push(
            `UT course history lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        result.ask = "Retry the lookup later; data availability could not be determined.";
    }
    return result;
}
