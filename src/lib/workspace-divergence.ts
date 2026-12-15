import type { WorkspaceSyncView } from "@/tauri/commands";

export interface DivergenceInfo {
  forks: number;
  otherHostServerIds: (string | null)[];
}

export function detectDivergedRows(
  rows: readonly WorkspaceSyncView[],
): Map<number, DivergenceInfo> {
  const byKey = new Map<string, WorkspaceSyncView[]>();
  for (const row of rows) {
    if (!row.project_remote || !row.git_branch || !row.git_head_sha) continue;
    const key = `${row.project_remote}::${row.git_branch}`;
    const list = byKey.get(key) ?? [];
    list.push(row);
    byKey.set(key, list);
  }
  const result = new Map<number, DivergenceInfo>();
  for (const list of byKey.values()) {
    if (list.length < 2) continue;
    const shas = new Set(list.map((r) => r.git_head_sha as string));
    if (shas.size < 2) continue;
    for (const row of list) {
      result.set(row.id, {
        forks: shas.size,
        otherHostServerIds: list
          .filter((r) => r.id !== row.id)
          .map((r) => r.host_server_id),
      });
    }
  }
  return result;
}
