// The types of the upload routes: what the screen learns about a dropped file, and what a dry run would make
// of it.
import type { QualityReportView } from "./common.ts";

export type UploadView = {
  id: string;
  name: string;
  bytes: number;
  sha256: string;
  type: string | null; // by content: epub, pdf, docx, html, markdown, srt, vtt
  pdf: { pages: number; pagesWithText: number } | null;
  refused: string | null; // the sentence of the intake rule that stops this file
  duplicates: { slug: string; by: "file" | "text" }[];
  suggested: { slug: string; title: string };
  converters: {
    id: string;
    label: string;
    external: boolean;
    isDefault: boolean;
    available: boolean;
    reason: string | null;
  }[];
};

export type StructureView = {
  headings: Record<string, number>; // "1" to "6": how many headings of that level
  headingsTotal: number;
  words: number;
  longestRunWords: number; // the most words between two headings, or before the first one
};

export type RemovedView = { zeroWidth: number; bidi: number; control: number; remoteImages: number; htmlComments: number };

export type ContentFlagView = { kind: "instruction" | "base64" | "secret"; count: number; lines: number[] };

export type DryRunRunView = {
  converter: string;
  converterVersion: string | null;
  structure: StructureView;
  removed: RemovedView;
  flags: ContentFlagView[];
  report: QualityReportView;
};

export type DryRunView = {
  slug: string;
  type: string;
  runs: DryRunRunView[];
  duplicates: { slug: string; by: "file" | "text" }[];
};
