export type ThemeName = "corporate" | "minimal" | "legal";
export type CalloutTone = "info" | "warning" | "success" | "note";

export interface CalloutPalette {
  readonly border: string;
  readonly background: string;
  readonly titleColor: string;
}

export interface ThemeSpec {
  readonly name: ThemeName;
  readonly bodyFont: string;
  readonly headingFont: string;
  readonly monoFont: string;
  /** Font sizes in half-points (OOXML w:sz: 22 = 11pt). */
  readonly bodySize: number;
  readonly headingSizes: readonly [number, number, number, number];
  readonly codeSize: number;
  readonly headerFooterSize: number;
  readonly colors: {
    readonly primary: string;
    readonly accent: string;
    readonly text: string;
    readonly muted: string;
    readonly link: string;
    readonly tableHeaderBg: string;
    readonly tableHeaderText: string;
    readonly tableStripeBg: string;
    readonly tableBorder: string;
    readonly codeBg: string;
    readonly codeBorder: string;
    readonly quoteBorder: string;
    readonly ruleBorder: string;
  };
  readonly callouts: Readonly<Record<CalloutTone, CalloutPalette>>;
  /** Paragraph spacing in twips (1440 twips = 1 inch, 20 twips = 1 pt). */
  readonly spacing: {
    readonly paragraphAfter: number;
    readonly line: number;
    readonly headingBefore: readonly [number, number, number, number];
    readonly headingAfter: readonly [number, number, number, number];
  };
}

const DEFAULT_CALLOUTS: Readonly<Record<CalloutTone, CalloutPalette>> = {
  info: { border: "2563EB", background: "EFF6FF", titleColor: "1E40AF" },
  warning: { border: "D97706", background: "FFFBEB", titleColor: "92400E" },
  success: { border: "16A34A", background: "F0FDF4", titleColor: "166534" },
  note: { border: "64748B", background: "F8FAFC", titleColor: "334155" },
};

export const THEMES: Readonly<Record<ThemeName, ThemeSpec>> = {
  corporate: {
    name: "corporate",
    bodyFont: "Calibri",
    headingFont: "Calibri",
    monoFont: "Consolas",
    bodySize: 22,
    headingSizes: [36, 30, 26, 24],
    codeSize: 19,
    headerFooterSize: 18,
    colors: {
      primary: "1B365D",
      accent: "2B6CB0",
      text: "1F2937",
      muted: "6B7280",
      link: "1D4ED8",
      tableHeaderBg: "1B365D",
      tableHeaderText: "FFFFFF",
      tableStripeBg: "F3F6FA",
      tableBorder: "CBD5E1",
      codeBg: "F3F4F6",
      codeBorder: "D1D5DB",
      quoteBorder: "2B6CB0",
      ruleBorder: "CBD5E1",
    },
    callouts: DEFAULT_CALLOUTS,
    spacing: {
      paragraphAfter: 120,
      line: 276,
      headingBefore: [320, 260, 200, 160],
      headingAfter: [120, 100, 80, 60],
    },
  },
  minimal: {
    name: "minimal",
    bodyFont: "Arial",
    headingFont: "Arial",
    monoFont: "Courier New",
    bodySize: 21,
    headingSizes: [34, 28, 24, 22],
    codeSize: 18,
    headerFooterSize: 17,
    colors: {
      primary: "111827",
      accent: "374151",
      text: "1F2937",
      muted: "6B7280",
      link: "2563EB",
      tableHeaderBg: "F3F4F6",
      tableHeaderText: "111827",
      tableStripeBg: "FAFAFA",
      tableBorder: "E5E7EB",
      codeBg: "F9FAFB",
      codeBorder: "E5E7EB",
      quoteBorder: "9CA3AF",
      ruleBorder: "E5E7EB",
    },
    callouts: {
      info: { border: "3B82F6", background: "F8FAFC", titleColor: "1D4ED8" },
      warning: { border: "F59E0B", background: "FFFDF5", titleColor: "92400E" },
      success: { border: "22C55E", background: "F7FEF9", titleColor: "166534" },
      note: { border: "9CA3AF", background: "F9FAFB", titleColor: "374151" },
    },
    spacing: {
      paragraphAfter: 140,
      line: 276,
      headingBefore: [300, 240, 180, 140],
      headingAfter: [100, 80, 60, 40],
    },
  },
  legal: {
    name: "legal",
    bodyFont: "Times New Roman",
    headingFont: "Times New Roman",
    monoFont: "Courier New",
    bodySize: 24,
    headingSizes: [32, 28, 26, 24],
    codeSize: 20,
    headerFooterSize: 18,
    colors: {
      primary: "1E293B",
      accent: "334155",
      text: "111827",
      muted: "4B5563",
      link: "1E40AF",
      tableHeaderBg: "E2E8F0",
      tableHeaderText: "0F172A",
      tableStripeBg: "F8FAFC",
      tableBorder: "94A3B8",
      codeBg: "F8FAFC",
      codeBorder: "CBD5E1",
      quoteBorder: "475569",
      ruleBorder: "94A3B8",
    },
    callouts: {
      info: { border: "334155", background: "F8FAFC", titleColor: "0F172A" },
      warning: { border: "B45309", background: "FFFBEB", titleColor: "78350F" },
      success: { border: "15803D", background: "F0FDF4", titleColor: "14532D" },
      note: { border: "64748B", background: "F8FAFC", titleColor: "334155" },
    },
    spacing: {
      paragraphAfter: 120,
      line: 288,
      headingBefore: [280, 220, 180, 140],
      headingAfter: [100, 80, 60, 40],
    },
  },
};

export function getTheme(name: ThemeName): ThemeSpec {
  return THEMES[name];
}
