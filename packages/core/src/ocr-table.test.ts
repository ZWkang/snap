import { describe, expect, test } from "bun:test";
import {
  detectOcrTable,
  formatOcrTableMarkdown,
  formatOcrTableTsv,
  type OcrTableInputLine,
} from "./ocr-table";

function cell(
  text: string,
  x: number,
  y: number,
  width: number,
  height = 0.04,
  confidence = 0.96,
): OcrTableInputLine {
  return {
    text,
    box: { x, y, width, height },
    confidence,
  };
}

describe("ocr-table", () => {
  describe("formatting and escaping", () => {
    test("formats Markdown tables with pipe and newline escaping and pads ragged rows", () => {
      const md = formatOcrTableMarkdown([
        ["Key", "Value | Note", "Status"],
        ["a|b", "line1\nline2"],
      ]);
      expect(md).toBe(
        [
          "| Key | Value \\| Note | Status |",
          "| --- | --- | --- |",
          "| a\\|b | line1 line2 |  |",
        ].join("\n"),
      );
      expect(formatOcrTableMarkdown([])).toBe("");
    });

    test("formats TSV sanitizing embedded tabs and newlines", () => {
      const tsv = formatOcrTableTsv([
        ["Col1", "Col2"],
        ["foo\tbar", "baz\r\nqux"],
      ]);
      expect(tsv).toBe("Col1\tCol2\nfoo bar\tbaz qux");
      expect(formatOcrTableTsv([])).toBe("");
    });
  });

  describe("detectOcrTable positive cases", () => {
    test("detects an aligned 4x3 table and produces exact Markdown and TSV", () => {
      const lines: OcrTableInputLine[] = [
        // Row 0 (header)
        cell("Name", 0.05, 0.1, 0.12),
        cell("Role", 0.35, 0.102, 0.1),
        cell("Score", 0.72, 0.098, 0.1),
        // Row 1
        cell("Alice", 0.052, 0.2, 0.11),
        cell("Engineer", 0.351, 0.201, 0.16),
        cell("98.5", 0.74, 0.199, 0.08),
        // Row 2
        cell("Bob", 0.05, 0.3, 0.08),
        cell("Designer", 0.349, 0.303, 0.16),
        cell("92.0", 0.74, 0.3, 0.08),
        // Row 3
        cell("Carol", 0.051, 0.4, 0.11),
        cell("PM", 0.35, 0.402, 0.07),
        cell("95.0", 0.74, 0.401, 0.08),
      ];

      const table = detectOcrTable(lines);
      expect(table).not.toBeNull();
      expect(table?.rowCount).toBe(4);
      expect(table?.columnCount).toBe(3);
      expect(table?.confidence).toBeGreaterThan(0.85);
      expect(table?.rows).toEqual([
        ["Name", "Role", "Score"],
        ["Alice", "Engineer", "98.5"],
        ["Bob", "Designer", "92.0"],
        ["Carol", "PM", "95.0"],
      ]);
      expect(table?.markdown).toBe(
        [
          "| Name | Role | Score |",
          "| --- | --- | --- |",
          "| Alice | Engineer | 98.5 |",
          "| Bob | Designer | 92.0 |",
          "| Carol | PM | 95.0 |",
        ].join("\n"),
      );
      expect(table?.tsv).toBe(
        [
          "Name\tRole\tScore",
          "Alice\tEngineer\t98.5",
          "Bob\tDesigner\t92.0",
          "Carol\tPM\t95.0",
        ].join("\n"),
      );
    });

    test("handles sparse cells and joins multi-token fragments inside the same column band", () => {
      const lines: OcrTableInputLine[] = [
        cell("Service", 0.04, 0.1, 0.14),
        cell("Description", 0.3, 0.1, 0.28),
        cell("Status", 0.75, 0.1, 0.12),

        // Multi-token middle cell overlapping "Description" column band
        cell("API", 0.04, 0.22, 0.08),
        cell("Primary", 0.3, 0.22, 0.12),
        cell("gateway", 0.435, 0.221, 0.13),
        cell("OK", 0.75, 0.22, 0.06),

        // Sparse row: empty middle cell
        cell("Worker", 0.04, 0.34, 0.13),
        cell("Idle", 0.75, 0.34, 0.08),

        // Sparse row: empty status cell + pipe in text
        cell("Auth", 0.04, 0.46, 0.1),
        cell("OAuth | SAML", 0.3, 0.46, 0.24),
      ];

      const table = detectOcrTable(lines);
      expect(table).not.toBeNull();
      expect(table?.rowCount).toBe(4);
      expect(table?.columnCount).toBe(3);
      expect(table?.rows).toEqual([
        ["Service", "Description", "Status"],
        ["API", "Primary gateway", "OK"],
        ["Worker", "", "Idle"],
        ["Auth", "OAuth | SAML", ""],
      ]);
      expect(table?.markdown).toContain("| Auth | OAuth \\| SAML |  |");
    });

    test("accepts right-aligned numeric columns and 3-column numbered tables", () => {
      const lines: OcrTableInputLine[] = [
        cell("1", 0.05, 0.1, 0.03),
        cell("macOS", 0.18, 0.1, 0.14),
        cell("12,400", 0.72, 0.1, 0.16),

        cell("2", 0.05, 0.2, 0.03),
        cell("Windows", 0.18, 0.2, 0.17),
        cell("850", 0.8, 0.2, 0.08),

        cell("3", 0.05, 0.3, 0.03),
        cell("Linux", 0.18, 0.3, 0.12),
        cell("42", 0.83, 0.3, 0.05),
      ];

      const table = detectOcrTable(lines);
      expect(table).not.toBeNull();
      expect(table?.rowCount).toBe(3);
      expect(table?.columnCount).toBe(3);
      expect(table?.rows[1]).toEqual(["2", "Windows", "850"]);
    });

    test("accepts a 2-column table with a text header above sequential row IDs", () => {
      const lines: OcrTableInputLine[] = [
        cell("ID", 0.05, 0.1, 0.05),
        cell("Item", 0.3, 0.1, 0.12),
        cell("1", 0.05, 0.2, 0.03),
        cell("Keyboard", 0.3, 0.2, 0.18),
        cell("2", 0.05, 0.3, 0.03),
        cell("Mouse", 0.3, 0.3, 0.14),
      ];

      const table = detectOcrTable(lines);
      expect(table).not.toBeNull();
      expect(table?.rowCount).toBe(3);
      expect(table?.columnCount).toBe(2);
    });
  });

  describe("detectOcrTable false-positive guards", () => {
    test("rejects plain prose paragraphs even with occasional mid-line gaps", () => {
      const lines: OcrTableInputLine[] = [
        cell("Snap captures screenshots quickly", 0.05, 0.1, 0.42),
        cell("without slowing down your desktop.", 0.49, 0.1, 0.44),
        cell("All OCR runs locally using native", 0.05, 0.2, 0.54),
        cell("operating system engines.", 0.61, 0.2, 0.32),
        cell(
          "Your images never leave the machine unless you explicitly share them.",
          0.05,
          0.3,
          0.88,
        ),
        cell("Press Command+K at any time to open the command palette.", 0.05, 0.4, 0.78),
      ];
      expect(detectOcrTable(lines)).toBeNull();
    });

    test("rejects 2-column code snippets with sequential line numbers", () => {
      const lines: OcrTableInputLine[] = [
        cell("1", 0.02, 0.1, 0.02),
        cell("export function add(a: number, b: number) {", 0.09, 0.1, 0.55),
        cell("2", 0.02, 0.2, 0.02),
        cell("  return a + b;", 0.09, 0.2, 0.26),
        cell("3", 0.02, 0.3, 0.02),
        cell("}", 0.09, 0.3, 0.03),
        cell("4", 0.02, 0.4, 0.02),
        cell("console.log(add(1, 2));", 0.09, 0.4, 0.36),
      ];
      expect(detectOcrTable(lines)).toBeNull();
    });

    test("rejects single-column lists and sparse scattered labels", () => {
      const singleCol: OcrTableInputLine[] = [
        cell("First item", 0.1, 0.1, 0.3),
        cell("Second item", 0.1, 0.2, 0.32),
        cell("Third item", 0.1, 0.3, 0.28),
      ];
      expect(detectOcrTable(singleCol)).toBeNull();

      const scattered: OcrTableInputLine[] = [
        cell("TopLeft", 0.05, 0.05, 0.12),
        cell("MidRight", 0.62, 0.05, 0.15),
        cell("ShiftedA", 0.19, 0.2, 0.14),
        cell("ShiftedB", 0.48, 0.2, 0.16),
        cell("WayLeft", 0.02, 0.35, 0.12),
        cell("FarRight", 0.79, 0.35, 0.15),
      ];
      expect(detectOcrTable(scattered)).toBeNull();
    });

    test("rejects empty, single-row, or invalid bounding-box input safely", () => {
      expect(detectOcrTable([])).toBeNull();
      expect(detectOcrTable([cell("A", 0.1, 0.1, 0.1), cell("B", 0.5, 0.1, 0.1)])).toBeNull();
      expect(
        detectOcrTable([
          { text: "Bad", box: { x: Number.NaN, y: 0.1, width: 0.2, height: 0.05 } },
          { text: "Zero", box: { x: 0.4, y: 0.1, width: 0, height: 0.05 } },
        ]),
      ).toBeNull();
    });
  });
});
