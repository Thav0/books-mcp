// The types of the operation routes. The screen imports them, so this file holds types only.

export type ActivityEntry = {
  at: string;
  kind: "import" | "eval" | "backup";
  title: string;
  detail: string | null;
  ref: { type: "job" | "run" | "backup"; id: string };
};

export type BackupView = { name: string; kind: "automatic" | "migrate"; bytes: number; at: string | null };

export type BackupMade = { name: string; reused: boolean };

export type RestoreResult = { restored: string; lines: string[] };

export type SettingsView = {
  settings: { wrapPassages: boolean; callLog: boolean; proposeQuestions: boolean };
  facts: {
    libraryPath: string;
    port: number;
    backupsKept: number;
    intake: { maxFileBytes: number; maxEntries: number; maxUnpackedBytes: number; maxRatio: number };
    model: { model: string; dtype: string; dims: number } | null;
  };
};
