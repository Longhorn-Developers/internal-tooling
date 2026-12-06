import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { cached, jsonResponse, trimmed } from "../../shared.ts";
import { nameMatches } from "../rate-my-professor/extract.ts";
import { lookupProfessor } from "../rate-my-professor";
import { gradeLookupSchema, loadCourseResults, loadGradeDistribution } from "./load.ts";
import { courseSearchUrl, semesterCode } from "./urls.ts";

const MAX_SECTIONS = 50;
const MAX_PROFESSORS = 3;
const MAX_GRADE_PAIRS = 6;

const LIMITATIONS = [
    "Course Docs provides semesters, not classroom locations or meeting times.",
    "Syllabus and Course Instructor Survey links may require a UT EID login.",
    "Grades pool historical sections; they are not predictions of a current section's grades.",
    "Latest document links mean the latest available in discovered course history, not necessarily the requested semester.",
];

export function registerCourseOverview(server: McpServer) {
    server.registerTool(
        "get_course_overview",
        {
            title: "Get Course Overview",
            description:
                "Look up or compare UT courses and instructors. Start with subject and courseNumber, a unique number, or a professor name; do not ask for every filter. Returns sections, syllabus/Course Instructor Survey links, RMP ratings, and historical grade distributions keyed by course and instructor. Check each grade status and coverage: not_found means no matching published counts were found, lookup_failed is an upstream failure, and partial is incomplete data. Follow ask when needsInput is true. Cite profileUrl and grade sourceUrl. Grades are pooled history, not predictions. Latest document links cover discovered history. Classroom locations and meeting times are unavailable from this source.",
            inputSchema: z.object({
                unique: z.string().optional().describe("Five-digit UT unique number."),
                name: z.string().optional().describe("Professor name."),
                timing: z.string().optional().describe("Semester: Fall, Spring, or Summer."),
                year: z.string().optional().describe("Four-digit year, such as 2026."),
                subject: z
                    .string()
                    .optional()
                    .describe("Department code as UT writes it, such as C S or M."),
                courseNumber: z.string().optional().describe("Course number, such as 314."),
            }),
            outputSchema: z
                .object({
                    complete: z.boolean(),
                    needsInput: z.boolean(),
                    ask: z.string().nullable(),
                    missing: z.array(z.string()),
                    notes: z.array(z.string()),
                    totalFound: z.number(),
                    returned: z.number(),
                    gradeDistributions: z.array(gradeLookupSchema),
                    totalGradePairs: z.number(),
                    limitations: z.array(z.string()),
                })
                .passthrough(),
        },
        async (input) => {
            const query = {
                unique: trimmed(input.unique),
                name: trimmed(input.name),
                timing: trimmed(input.timing),
                year: trimmed(input.year),
                subject: trimmed(input.subject),
                courseNumber: trimmed(input.courseNumber),
            };
            const semester = query.timing && semesterCode(query.timing);
            const year = (query.year ?? query.timing)?.match(/\b\d{4}\b/)?.[0] ?? null;
            const missing =
                query.unique || query.name
                    ? []
                    : Object.entries({
                          subject: query.subject,
                          courseNumber: query.courseNumber,
                      })
                          .filter(([, value]) => !value)
                          .map(([key]) => key);

            if (!query.unique && !query.name && !query.subject && !query.courseNumber) {
                return jsonResponse({
                    query,
                    searchUrl: null,
                    complete: false,
                    needsInput: true,
                    ask: "Provide subject and courseNumber, a unique number, or a professor name.",
                    missing,
                    notes: [],
                    totalFound: 0,
                    returned: 0,
                    sections: [],
                    professors: [],
                    gradeDistributions: [],
                    totalGradePairs: 0,
                    limitations: LIMITATIONS,
                });
            }

            const searchUrl = courseSearchUrl({
                unique: query.unique,
                department: query.subject,
                course_number: query.courseNumber,
                semester,
                year,
                instructor_last: query.name?.split(/\s+/).pop() ?? null,
            });
            const found = await loadCourseResults(searchUrl);
            const exact = found.sections.filter((section) => section.unique === query.unique);
            const candidates = (query.unique ? exact : found.sections).filter(
                (section) =>
                    !query.name ||
                    section.instructors.some((name) => nameMatches(name, query.name!)),
            );
            const totalFound =
                query.unique || found.totalFound <= found.sections.length
                    ? candidates.length
                    : found.totalFound;
            const sections = candidates.slice(0, MAX_SECTIONS);
            const instructors = [
                ...new Set(sections.flatMap((section) => section.instructors)),
            ].filter((instructor) => !query.name || nameMatches(instructor, query.name));
            const names = instructors.slice(0, MAX_PROFESSORS);
            const allPairs = [
                ...new Map(
                    sections.flatMap((section) =>
                        section.instructors
                            .filter((instructor) => instructors.includes(instructor))
                            .map(
                                (instructor) =>
                                    [
                                        `${section.course}|${instructor}`,
                                        { course: section.course, instructor },
                                    ] as const,
                            ),
                    ),
                ).values(),
            ];
            const pairs = allPairs
                .filter((pair) => names.includes(pair.instructor))
                .slice(0, MAX_GRADE_PAIRS);
            // Start grades alongside RMP, rather than making one wait for the other.
            const [professors, gradeDistributions] = await Promise.all([
                Promise.all(
                    names.map(async (instructor) => ({
                        instructor,
                        ...(await cached(
                            `course:rmp:v1:${instructor}:${query.courseNumber ?? ""}`,
                            3600,
                            () => lookupProfessor(instructor, query.courseNumber),
                        ).catch(() => ({
                            searchUrl: null,
                            matches: null,
                            reviews: null,
                        }))),
                    })),
                ),
                Promise.all(
                    pairs.map(({ course, instructor }) =>
                        loadGradeDistribution(course, instructor),
                    ),
                ),
            ]);

            const notes = [
                ...found.errors,
                sections.length === 0 && found.errors.length === 0
                    ? "No sections matched; try different or fewer filters."
                    : "",
                missing.length > 0
                    ? `Results may be broad or empty without ${missing.join(", ")}.`
                    : "",
                query.timing && !semester ? `Ignored unrecognized timing "${query.timing}".` : "",
                query.year && !year ? `Ignored unrecognized year "${query.year}".` : "",
                totalFound > sections.length
                    ? `Showing ${sections.length} of ${totalFound} sections; add filters to narrow.`
                    : "",
                instructors.length > names.length
                    ? `Ratings shown for ${names.length} of ${instructors.length} instructors.`
                    : "",
                professors.some((professor) => professor.matches === null)
                    ? "Rate My Professors lookup failed for some instructors."
                    : "",
                professors.some((professor) => (professor.matches?.length ?? 0) > 1)
                    ? "Several Rate My Professors profiles matched; call get_rate_my_professor with the exact name."
                    : "",
                pairs.length < allPairs.length
                    ? `Grades shown for ${pairs.length} of ${allPairs.length} course/instructor pairs; add course or instructor filters.`
                    : "",
                gradeDistributions.some(
                    (grade) => grade.status === "partial" || grade.status === "lookup_failed",
                )
                    ? "Some grade lookups are incomplete or failed; see each pair's status, coverage, and notes."
                    : "",
                gradeDistributions.some((grade) => grade.status === "needs_disambiguation")
                    ? "Some grade lookups need an exact instructor name; see each pair's ask."
                    : "",
            ].filter(Boolean);

            const needsInput =
                missing.length > 0 ||
                sections.length === 0 ||
                totalFound > sections.length ||
                instructors.length > names.length ||
                pairs.length < allPairs.length ||
                gradeDistributions.some((grade) => grade.status === "needs_disambiguation");
            const ask = needsInput
                ? "Narrow or correct the search with a subject and course number, an exact instructor name, a semester/year, or a unique number."
                : null;
            return jsonResponse({
                query,
                searchUrl,
                complete: !needsInput && notes.length === 0,
                needsInput,
                ask,
                missing,
                notes,
                totalFound,
                returned: sections.length,
                sections,
                professors,
                gradeDistributions,
                totalGradePairs: allPairs.length,
                limitations: LIMITATIONS,
            });
        },
    );
}
