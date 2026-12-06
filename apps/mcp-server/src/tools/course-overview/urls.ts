const COURSE_DOCS_URL = "https://utdirect.utexas.edu/apps/student/coursedocs/courses/nlogon/";
const GRADE_DISTRIBUTION_URL =
    "https://iq-analytics.austin.utexas.edu/views/Gradedistributiondashboard/Externaldashboard-Crosstab.csv";
export const GRADE_DISTRIBUTION_HOME =
    "https://iq-analytics.austin.utexas.edu/views/Gradedistributiondashboard/Externaldashboard-Crosstab?:embed=y";

export function courseSearchUrl(fields: Record<string, string | null>): string {
    const url = new URL(COURSE_DOCS_URL);
    url.searchParams.set("search", "Search");
    url.searchParams.set("course_type", "In Residence");
    for (const [key, value] of Object.entries(fields)) if (value) url.searchParams.set(key, value);
    return url.toString();
}

export function semesterCode(timing: string): string | null {
    if (/\b(fall|autumn)\b|^9$/i.test(timing)) return "9";
    if (/\bspring\b|^2$/i.test(timing)) return "2";
    if (/\bsummer\b|^6$/i.test(timing)) return "6";
    return null;
}

export function professorCourseSearchUrl(course: string, name: string): string | null {
    const parts = courseParts(course);
    const words = name.trim().split(/\s+/);
    const first = words[0];
    const last = words[words.length - 1];
    if (!parts || !first || !last || words.length < 2) return null;
    return courseSearchUrl({
        department: parts.prefix,
        course_number: parts.number,
        instructor_first: first,
        instructor_last: last,
    });
}

export function gradeSearchUrl(course: string, academicYear: string): string | null {
    const parts = courseParts(course);
    if (!parts || !/^\d{4}-\d{4}$/.test(academicYear)) return null;
    const url = new URL(GRADE_DISTRIBUTION_URL);
    url.searchParams.set("Course Prefix", parts.prefix);
    // Tableau's numeric course numbers include a leading space.
    url.searchParams.set(
        "Course Number",
        /^\d/.test(parts.number) ? ` ${parts.number}` : parts.number,
    );
    url.searchParams.set("c.semester select", "Fall,Spring,Summer");
    url.searchParams.set("Academic Year Span", academicYear);
    return url.toString();
}

function courseParts(course: string): { prefix: string; number: string } | null {
    const parts = course.trim().split(/\s+/);
    const number = parts.pop();
    const prefix = parts.join(" ");
    return number && prefix ? { prefix, number } : null;
}
