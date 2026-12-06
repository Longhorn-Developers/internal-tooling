import { text, UpstreamError } from "../../shared";

const COURSE_ORIGIN = "https://utdirect.utexas.edu";

export type CourseSection = {
    semester: string;
    course: string;
    unique: string;
    title: string;
    instructors: string[];
    syllabusUrl: string | null;
    surveyUrl: string | null;
};

export function courseResults(html: string): {
    totalFound: number;
    sections: CourseSection[];
    errors: string[];
} {
    const alert = html.match(/alert-danger[\s\S]*?<\/div>/i)?.[0] ?? "";
    const errors = [...alert.matchAll(/<li>([\s\S]*?)<\/li>/gi)].map((item) => text(item[1] ?? ""));
    const body =
        html.match(/<table[^>]*id="results_table"[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i)?.[1] ?? "";
    const sections = [...body.matchAll(/<tr[\s\S]*?<\/tr>/gi)].flatMap((row) => {
        const cells = [...row[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(
            (cell) => cell[1] ?? "",
        );
        if (cells.length < 4) return [];
        return [
            {
                semester: text(cells[0] ?? ""),
                course: text(cells[1] ?? ""),
                unique: text(cells[2] ?? ""),
                title: text(cells[3] ?? ""),
                instructors: text(cells[4] ?? "", "\n")
                    .split("\n")
                    .filter(Boolean),
                syllabusUrl: absolute(href(row[0], /download syllabus/i)),
                surveyUrl: absolute(href(row[0], /course instructor survey/i)),
            },
        ];
    });
    const count = html.match(/(\d+)\s+courses found/i)?.[1];
    return { totalFound: count ? Number(count) : sections.length, sections, errors };
}

function href(html: string, marker: RegExp): string | null {
    for (const anchor of html.matchAll(/<a\s+([^>]+)>/gi)) {
        const attributes = anchor[1] ?? "";
        if (!marker.test(attributes)) continue;
        return attributes.match(/href="([^"]+)"/i)?.[1]?.replace(/&amp;/g, "&") ?? null;
    }
    return null;
}

function absolute(value: string | null): string | null {
    return value ? new URL(value, COURSE_ORIGIN).toString() : null;
}

const GRADE_ORDER = ["A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D+", "D", "D-", "F", "Other"];

export type GradeDistribution = {
    course: string;
    title: string;
    instructor: string;
    sectionCount: number;
    from: string | null;
    to: string | null;
    total: number;
    grades: { letter: string; count: number; percent: number }[];
};

export type GradeRow = {
    course: string;
    title: string;
    semester: string;
    unique: string;
    letter: string;
    count: number;
};

/** Cache the parsed rows once per course/year, not a raw CSV per professor. */
export function gradeRows(csv: string, course: string): GradeRow[] {
    const rows = parseCsv(csv);
    const header = rows.shift()?.map((cell) => cell.trim());
    // Tableau returns an empty body for years with no published data.
    if (!header) return [];
    const column = (name: string) => header.indexOf(name);
    const letterColumn = column("Letter Grade");
    const countColumn = column("Count of letter grade");
    const sectionColumn = column("Section Number");
    const semesterColumn = column("Semester");
    const prefixColumn = column("Course Prefix");
    const numberColumn = column("Course Number");
    const titleColumn = column("Course Title");
    if (
        [
            letterColumn,
            countColumn,
            sectionColumn,
            semesterColumn,
            prefixColumn,
            numberColumn,
            titleColumn,
        ].some((index) => index < 0)
    ) {
        throw new UpstreamError("UT grade export changed shape; could not read its columns.");
    }
    return rows.flatMap((row) => {
        const rowCourse = [row[prefixColumn]?.trim(), row[numberColumn]?.trim()].join(" ");
        if (rowCourse !== course) return [];
        const semester = row[semesterColumn]?.trim() ?? "";
        const unique = row[sectionColumn]?.trim() ?? "";
        const letter = row[letterColumn]?.trim() ?? "";
        const rawCount = row[countColumn]?.trim() ?? "";
        const count = Number(rawCount.replace(/,/g, ""));
        if (
            !termKey(semester) ||
            !unique ||
            !letter ||
            !rawCount ||
            !Number.isSafeInteger(count) ||
            count < 0
        ) {
            throw new UpstreamError(
                "UT grade export contains an unreadable grade count or section.",
            );
        }
        return [{ course, title: row[titleColumn]?.trim() ?? "", semester, unique, letter, count }];
    });
}

/** Published counts for this professor's sections, retaining the PR's aggregation. */
export function gradeDistribution(
    rows: GradeRow[],
    sections: Pick<CourseSection, "unique" | "semester">[],
    instructor: string,
): GradeDistribution | null {
    const wanted = new Set(
        sections.flatMap((section) => {
            const key = termKey(section.semester);
            return key ? [`${key}|${section.unique.trim()}`] : [];
        }),
    );
    const counts = new Map<string, number>();
    const matched = new Set<string>();
    const semesters = new Set<string>();
    const seen = new Set<string>();
    let course = "";
    let title = "";
    for (const row of rows) {
        const key = `${termKey(row.semester)}|${row.unique}`;
        const gradeKey = `${row.course}|${key}|${row.letter}`;
        if (!wanted.has(key) || seen.has(gradeKey)) continue;
        seen.add(gradeKey);
        counts.set(row.letter, (counts.get(row.letter) ?? 0) + row.count);
        matched.add(key);
        semesters.add(row.semester);
        if (!course) {
            course = row.course;
            title = row.title;
        }
    }
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    if (total === 0) return null;
    const ordered = [...semesters].sort(
        (left, right) => semesterOrder(left) - semesterOrder(right),
    );
    return {
        course,
        title,
        instructor,
        sectionCount: matched.size,
        from: ordered[0] ?? null,
        to: ordered[ordered.length - 1] ?? null,
        total,
        grades: [...counts.entries()]
            .sort((left, right) => rank(left[0]) - rank(right[0]))
            .map(([letter, count]) => ({
                letter,
                count,
                percent: Math.round((count / total) * 1000) / 10,
            })),
    };
}

function termKey(semester: string): string | null {
    const year = semester.match(/\b(20\d{2})\b/)?.[1];
    const season = semester.match(/\b(fall|spring|summer)\b/i)?.[1]?.toLowerCase();
    return year && season ? `${season}-${year}` : null;
}

export function academicYearSpan(semester: string): string | null {
    const key = termKey(semester);
    if (!key) return null;
    const year = Number(key.split("-")[1]);
    const start = key.startsWith("fall-") ? year : year - 1;
    return `${start}-${start + 1}`;
}

export function semesterOrder(semester: string): number {
    const year = Number(semester.match(/\b(20\d{2})\b/)?.[1] ?? 0);
    const season = semester.match(/\b(spring|summer|fall)\b/i)?.[1]?.toLowerCase();
    const order = season === "spring" ? 0 : season === "summer" ? 1 : 2;
    return year * 10 + order;
}

function rank(letter: string): number {
    const index = GRADE_ORDER.indexOf(letter);
    return index === -1 ? GRADE_ORDER.length : index;
}

// Kept from the PR: quoted commas, escaped quotes, CRLF, and embedded newlines.
function parseCsv(csv: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let quoted = false;
    for (let index = 0; index < csv.length; index++) {
        const char = csv[index];
        if (quoted) {
            if (char === '"' && csv[index + 1] === '"') {
                cell += '"';
                index++;
            } else if (char === '"') quoted = false;
            else cell += char;
            continue;
        }
        if (char === '"') quoted = true;
        else if (char === ",") {
            row.push(cell);
            cell = "";
        } else if (char === "\n") {
            row.push(cell);
            rows.push(row);
            row = [];
            cell = "";
        } else if (char !== "\r") cell += char;
    }
    if (quoted) throw new UpstreamError("UT grade export contains an unterminated CSV field.");
    if (cell || row.length > 0) {
        row.push(cell);
        rows.push(row);
    }
    return rows.filter((record) => record.some((value) => value.trim()));
}
