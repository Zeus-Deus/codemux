import type { EditorInfo } from "@/tauri/types";

export type EditorGroupId = "vscode" | "modern" | "jetbrains" | "other";

export interface EditorGroup {
  id: EditorGroupId;
  label: string;
  editors: EditorInfo[];
}

const GROUP_LABEL: Record<EditorGroupId, string> = {
  vscode: "VS Code family",
  modern: "Modern editors",
  jetbrains: "JetBrains",
  other: "Other",
};

const GROUP_ORDER: EditorGroupId[] = ["vscode", "modern", "jetbrains", "other"];

const ID_TO_GROUP: Record<string, EditorGroupId> = {
  code: "vscode",
  cursor: "vscode",
  windsurf: "vscode",
  trae: "vscode",
  codium: "vscode",
  zed: "modern",
  lapce: "modern",
  fleet: "jetbrains",
  idea: "jetbrains",
  pycharm: "jetbrains",
  phpstorm: "jetbrains",
  webstorm: "jetbrains",
  goland: "jetbrains",
  rubymine: "jetbrains",
  clion: "jetbrains",
  rider: "jetbrains",
  datagrip: "jetbrains",
  studio: "jetbrains",
  sublime_text: "other",
};

export function groupForEditorId(id: string): EditorGroupId {
  return ID_TO_GROUP[id] ?? "other";
}

export function groupEditors(editors: EditorInfo[]): EditorGroup[] {
  const buckets: Record<EditorGroupId, EditorInfo[]> = {
    vscode: [],
    modern: [],
    jetbrains: [],
    other: [],
  };
  for (const editor of editors) {
    buckets[groupForEditorId(editor.id)].push(editor);
  }
  return GROUP_ORDER.filter((id) => buckets[id].length > 0).map((id) => ({
    id,
    label: GROUP_LABEL[id],
    editors: buckets[id],
  }));
}
