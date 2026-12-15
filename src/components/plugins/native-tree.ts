import type { PluginTreeNode } from "./contract";

export interface PluginTreeRow<TItem> {
  readonly item: TItem;
  readonly key: string;
  readonly children: ReadonlyArray<PluginTreeRow<TItem>>;
}

export type PluginTreeHeading<TProject> =
  | { readonly kind: "group"; readonly title: string }
  | { readonly kind: "project"; readonly project: TProject }
  | { readonly kind: "other" };

export interface PluginTreeSection<TProject, TItem> {
  readonly key: string;
  readonly heading: PluginTreeHeading<TProject> | null;
  readonly depth: number;
  readonly rowDepth: number;
  readonly folded: boolean;
  readonly collapsedByDefault: boolean;
  readonly count: number;
  readonly rows: ReadonlyArray<PluginTreeRow<TItem>>;
  readonly items: ReadonlyArray<TItem>;
}

export const PLUGIN_TREE_OTHER_SECTION_KEY = "\0plugin-tree-other";

const expandedFoldKey = (sectionKey: string) => `+${sectionKey}`;

function isSectionFolded(sectionKey: string, collapsedByDefault: boolean, folds: ReadonlySet<string>): boolean {
  if (folds.has(sectionKey)) return true;
  if (folds.has(expandedFoldKey(sectionKey))) return false;
  return collapsedByDefault;
}

export function togglePluginTreeFold(
  folds: ReadonlyArray<string>,
  sectionKey: string,
  collapsedByDefault: boolean,
): ReadonlyArray<string> {
  const folded = isSectionFolded(sectionKey, collapsedByDefault, new Set(folds));
  const expandedKey = expandedFoldKey(sectionKey);
  const rest = folds.filter((key) => key !== sectionKey && key !== expandedKey);
  if (folded === !collapsedByDefault) return rest;
  return [...rest, folded ? expandedKey : sectionKey];
}

const collapsedByDefault = (node: PluginTreeNode) => node.collapsedByDefault === true;

interface HeadingNode<TProject, TItem> {
  readonly kind: "heading";
  readonly key: string;
  readonly heading: PluginTreeHeading<TProject>;
  readonly collapsedByDefault: boolean;
  readonly children: Array<TreeEntry<TProject, TItem>>;
}

interface RowNode<TProject, TItem> {
  readonly kind: "row";
  readonly item: TItem;
  readonly key: string;
  readonly heading: HeadingNode<TProject, TItem> | null;
  readonly children: Array<RowNode<TProject, TItem>>;
}

type TreeEntry<TProject, TItem> = HeadingNode<TProject, TItem> | RowNode<TProject, TItem>;

export function buildPluginTreeLayout<TProject, TItem>(input: {
  readonly nodes: ReadonlyArray<PluginTreeNode>;
  readonly items: ReadonlyArray<TItem>;
  readonly keyOf: (item: TItem) => string;
  readonly parentKeyOf: (item: TItem) => string | null;
  readonly rowForThread: (threadId: string) => string | null;
  readonly liveKeys: ReadonlySet<string>;
  readonly project: (projectId: string) => { readonly key: string; readonly project: TProject } | null;
  readonly showsEmptyProject: (project: TProject) => boolean;
  readonly folds: ReadonlySet<string>;
  readonly routeKey: string | null;
}): {
  readonly sections: ReadonlyArray<PluginTreeSection<TProject, TItem>>;
  readonly placedKeys: ReadonlySet<string>;
} {
  type Heading = HeadingNode<TProject, TItem>;
  type Row = RowNode<TProject, TItem>;
  const { keyOf } = input;
  const itemsByKey = new Map(input.items.map((item) => [keyOf(item), item]));
  const placedKeys = new Set<string>();
  const roots: Array<TreeEntry<TProject, TItem>> = [];
  const rootProjects = new Map<string, Heading>();

  const nodesById = new Map(input.nodes.map((node) => [node.id, node]));
  interface Resolved {
    readonly entry: TreeEntry<TProject, TItem> | null;
    readonly attachTo: Heading | Row | null;
    readonly container: Heading | Row | null;
  }
  const resolved = new Map<string, Resolved>();
  const resolving = new Set<string>();
  const resolve = (node: PluginTreeNode): Resolved => {
    const known = resolved.get(node.id);
    if (known !== undefined) return known;
    resolving.add(node.id);
    const parentNode =
      node.parentId === undefined || resolving.has(node.parentId) ? undefined : nodesById.get(node.parentId);
    const parent = parentNode === undefined ? null : resolve(parentNode).container;
    const headingParent = parent?.kind === "row" ? parent.heading : parent;
    const result = ((): Resolved => {
      if (node.kind === "thread") {
        const key = input.rowForThread(node.threadId);
        const item = key === null ? undefined : itemsByKey.get(key);
        if (key === null || item === undefined || placedKeys.has(key)) {
          return { entry: null, attachTo: null, container: parent };
        }
        placedKeys.add(key);
        const entry: Row = { kind: "row", item, key, heading: headingParent, children: [] };
        return { entry, attachTo: parent, container: entry };
      }
      if (node.kind === "group") {
        const entry: Heading = {
          kind: "heading",
          key: `tree:${node.id}`,
          heading: { kind: "group", title: node.title },
          collapsedByDefault: collapsedByDefault(node),
          children: [],
        };
        return { entry, attachTo: headingParent, container: entry };
      }
      const project = input.project(node.projectId);
      if (project === null) return { entry: null, attachTo: null, container: headingParent };
      const merged = headingParent === null ? rootProjects.get(project.key) : undefined;
      if (merged !== undefined) return { entry: null, attachTo: null, container: merged };
      const entry: Heading = {
        kind: "heading",
        key: headingParent === null ? `project:${project.key}` : `tree:${node.id}`,
        heading: { kind: "project", project: project.project },
        collapsedByDefault: collapsedByDefault(node),
        children: [],
      };
      if (headingParent === null) rootProjects.set(project.key, entry);
      return { entry, attachTo: headingParent, container: entry };
    })();
    resolving.delete(node.id);
    resolved.set(node.id, result);
    return result;
  };
  for (const node of input.nodes) {
    const { entry, attachTo } = resolve(node);
    if (entry === null) continue;
    if (attachTo === null) roots.push(entry);
    else if (attachTo.kind === "heading") attachTo.children.push(entry);
    else if (entry.kind === "row") attachTo.children.push(entry);
  }

  const parentKey = (item: TItem) => input.parentKeyOf(item);
  const treePlaced = new Set(placedKeys);
  const anchorOf = (item: TItem): string | null => {
    const seen = new Set<string>();
    let cursor = parentKey(item);
    while (cursor !== null && !seen.has(cursor)) {
      if (treePlaced.has(cursor)) return cursor;
      const next = itemsByKey.get(cursor);
      if (next === undefined) return null;
      seen.add(cursor);
      cursor = parentKey(next);
    }
    return null;
  };
  const followers = new Map<string, TItem[]>();
  const others: TItem[] = [];
  for (const item of input.items) {
    const key = keyOf(item);
    if (treePlaced.has(key)) continue;
    if (anchorOf(item) === null) {
      if (input.liveKeys.has(key)) others.push(item);
      continue;
    }
    placedKeys.add(key);
  }
  const otherKeys = new Set(others.map(keyOf));
  for (const item of input.items) {
    const key = keyOf(item);
    const parent = parentKey(item);
    if (treePlaced.has(key) || parent === null) continue;
    const follows = placedKeys.has(key) && (placedKeys.has(parent) || treePlaced.has(parent));
    if (!follows && !(otherKeys.has(key) && otherKeys.has(parent))) continue;
    const list = followers.get(parent);
    if (list) list.push(item);
    else followers.set(parent, [item]);
  }

  const followerRow = (item: TItem, seen: Set<string>): PluginTreeRow<TItem> => {
    const key = keyOf(item);
    seen.add(key);
    return {
      item,
      key,
      children: (followers.get(key) ?? [])
        .filter((child) => !seen.has(keyOf(child)))
        .map((child) => followerRow(child, seen)),
    };
  };
  const placedRow = (entry: Row): PluginTreeRow<TItem> => {
    const own = followerRow(entry.item, new Set([entry.key]));
    return { ...own, children: [...entry.children.map(placedRow), ...own.children] };
  };
  const flatten = (rows: ReadonlyArray<PluginTreeRow<TItem>>): TItem[] =>
    rows.flatMap((row) => [row.item, ...flatten(row.children)]);
  const findRoute = (rows: ReadonlyArray<PluginTreeRow<TItem>>): PluginTreeRow<TItem>[] => {
    for (const row of rows) {
      if (row.key === input.routeKey) return [{ ...row, children: [] }];
      const nested = findRoute(row.children);
      if (nested.length > 0) return nested;
    }
    return [];
  };
  const section = (
    key: string,
    heading: PluginTreeHeading<TProject> | null,
    depth: number,
    rowDepth: number,
    rows: ReadonlyArray<PluginTreeRow<TItem>>,
    count = flatten(rows).length,
    folded = false,
    defaultFolded = false,
  ): PluginTreeSection<TProject, TItem> => ({
    key,
    heading,
    depth,
    rowDepth,
    folded,
    collapsedByDefault: defaultFolded,
    count,
    rows,
    items: flatten(rows),
  });

  interface Laid {
    readonly rows: PluginTreeRow<TItem>[];
    count: number;
    readonly allRows: PluginTreeRow<TItem>[];
    readonly sections: PluginTreeSection<TProject, TItem>[];
  }
  const lay = (entries: ReadonlyArray<TreeEntry<TProject, TItem>>, depth: number, key: string): Laid => {
    const laid: Laid = { rows: [], count: 0, allRows: [], sections: [] };
    let loose: PluginTreeRow<TItem>[] = [];
    let continuation = 0;
    const flush = () => {
      if (loose.length === 0) return;
      laid.sections.push(section(`${key}:${continuation++}`, null, depth, depth, loose));
      loose = [];
    };
    for (const entry of entries) {
      if (entry.kind === "row") {
        const row = placedRow(entry);
        laid.count += flatten([row]).length;
        laid.allRows.push(row);
        if (laid.sections.length === 0) laid.rows.push(row);
        else loose.push(row);
        continue;
      }
      flush();
      const inner = lay(entry.children, depth + 1, entry.key);
      laid.count += inner.count;
      laid.allRows.push(...inner.allRows);
      if (inner.count === 0 && !(entry.heading.kind === "project" && input.showsEmptyProject(entry.heading.project))) {
        continue;
      }
      const folded = inner.count > 0 && isSectionFolded(entry.key, entry.collapsedByDefault, input.folds);
      laid.sections.push(
        section(
          entry.key,
          entry.heading,
          depth,
          depth + 1,
          folded ? findRoute(inner.allRows) : inner.rows,
          inner.count,
          folded,
          entry.collapsedByDefault,
        ),
      );
      if (!folded) laid.sections.push(...inner.sections);
    }
    flush();
    return laid;
  };

  const top = lay(roots, 0, "tree-root");
  const sections: PluginTreeSection<TProject, TItem>[] = [];
  if (top.rows.length > 0) sections.push(section("tree-root", null, 0, 0, top.rows));
  sections.push(...top.sections);

  if (others.length > 0) {
    const seen = new Set<string>();
    const rows = others
      .filter((item) => {
        const parent = parentKey(item);
        return parent === null || !otherKeys.has(parent);
      })
      .map((item) => followerRow(item, seen));
    for (const item of others) if (!seen.has(keyOf(item))) rows.push(followerRow(item, seen));
    const folded = isSectionFolded(PLUGIN_TREE_OTHER_SECTION_KEY, false, input.folds);
    sections.push(
      section(
        PLUGIN_TREE_OTHER_SECTION_KEY,
        { kind: "other" },
        0,
        1,
        folded ? findRoute(rows) : rows,
        flatten(rows).length,
        folded,
      ),
    );
  }
  return { sections, placedKeys };
}

export const pluginTreeRowKeys = <TItem>(
  sections: ReadonlyArray<{ readonly rows: ReadonlyArray<PluginTreeRow<TItem>> }>,
): string[] => {
  const walk = (rows: ReadonlyArray<PluginTreeRow<TItem>>): string[] =>
    rows.flatMap((row) => [row.key, ...walk(row.children)]);
  return sections.flatMap((section) => walk(section.rows));
};

export function pluginTreeNotice(title: string, read: { failed: boolean; hasNodes: boolean } | null): string | null {
  if (read === null || !read.failed) return null;
  return read.hasNodes ? `${title} may be out of date.` : `Couldn't load ${title}. Showing Projects.`;
}
