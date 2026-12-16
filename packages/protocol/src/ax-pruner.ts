/**
 * 9-step Accessibility Tree structural pruner + depth-first incremental diff,
 * faithfully ported from Skydive's `ComputerUseCore.UIElementTreeTransformation`:
 *  1. associateTitleUIElements
 *  2. flattenIntoSelectableAncestor
 *  3. pruneNonDescriptiveSubtrees
 *  4. pruneEmptyDisabledElements
 *  5. mergeSingleItemGroups
 *  6. flattenRedundantHierarchy
 *  7. flattenRepetitiveStaticText
 *  8. flattenLinksIntoMarkdownText (with URL shortener)
 *  9. mergeTextOnlySiblings
 */

export interface RawAXNode {
  nodeId: string;
  role: string;
  name?: string;
  value?: string;
  url?: string;
  disabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  labelledByNodeId?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  children: RawAXNode[];
}

export interface PrunedAXNode {
  id: string;
  role: string;
  label: string;
  value?: string;
  focused?: boolean;
  selected?: boolean;
  center?: { x: number; y: number };
  children: PrunedAXNode[];
}

const SELECTABLE_ROLES = new Set([
  "button",
  "link",
  "tab",
  "menuitem",
  "option",
  "checkbox",
  "radio",
  "switch",
]);

const GENERIC_CONTAINER_ROLES = new Set([
  "generic",
  "none",
  "presentation",
  "group",
  "div",
  "section",
  "LayoutTableCell",
  "LayoutTableRow",
  "paragraph",
]);

export function shortenUrl(rawUrl: string, maxLen = 48): string {
  try {
    const u = new URL(rawUrl);
    const compact = `${u.origin}${u.pathname}`;
    if (compact.length <= maxLen) return compact;
    return `${compact.slice(0, maxLen - 3)}...`;
  } catch {
    return rawUrl.length <= maxLen ? rawUrl : `${rawUrl.slice(0, maxLen - 3)}...`;
  }
}

function cloneRaw(node: RawAXNode): RawAXNode {
  return {
    ...node,
    bounds: node.bounds ? { ...node.bounds } : undefined,
    children: node.children.map(cloneRaw),
  };
}

function indexTitles(node: RawAXNode, map: Map<string, string>): void {
  if (node.name?.trim()) {
    map.set(node.nodeId, node.name.trim());
  }
  for (const child of node.children) indexTitles(child, map);
}

// Step 1: associateTitleUIElements
function step1AssociateTitles(node: RawAXNode, titleMap: Map<string, string>): void {
  if (!node.name?.trim() && node.labelledByNodeId) {
    const linked = titleMap.get(node.labelledByNodeId);
    if (linked) node.name = linked;
  }
  for (const c of node.children) step1AssociateTitles(c, titleMap);
}

function collectSubtreeText(node: RawAXNode): string {
  const parts: string[] = [];
  const pushUnique = (txt?: string) => {
    const t = txt?.trim();
    if (t && parts[parts.length - 1] !== t) parts.push(t);
  };
  pushUnique(node.name);
  for (const c of node.children) {
    pushUnique(collectSubtreeText(c));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

// Step 2: flattenIntoSelectableAncestor
function step2FlattenSelectable(node: RawAXNode): RawAXNode {
  node.children = node.children.map(step2FlattenSelectable);
  if (SELECTABLE_ROLES.has(node.role.toLowerCase())) {
    const hasInteractiveChild = node.children.some((c) =>
      SELECTABLE_ROLES.has(c.role.toLowerCase()) ||
      c.role.toLowerCase() === "textbox" ||
      c.role.toLowerCase() === "searchbox"
    );
    if (!hasInteractiveChild && node.children.length > 0) {
      const merged = collectSubtreeText(node);
      if (merged) node.name = merged;
      node.children = [];
    }
  }
  return node;
}

function hasDescriptiveContent(node: RawAXNode): boolean {
  if (node.name?.trim() || node.value?.trim() || node.focused) return true;
  const r = node.role.toLowerCase();
  if (r === "textbox" || r === "searchbox" || r === "combobox") return true;
  return node.children.some(hasDescriptiveContent);
}

// Step 3: pruneNonDescriptiveSubtrees & Step 4: pruneEmptyDisabledElements
function step3And4PruneNoise(node: RawAXNode): RawAXNode | null {
  if (node.disabled && !node.name?.trim() && !node.value?.trim()) {
    return null;
  }
  node.children = node.children
    .map(step3And4PruneNoise)
    .filter((c): c is RawAXNode => c !== null);

  if (!hasDescriptiveContent(node)) return null;
  return node;
}

// Step 5: mergeSingleItemGroups & Step 6: flattenRedundantHierarchy
function step5And6CollapseContainers(node: RawAXNode): RawAXNode {
  node.children = node.children.map(step5And6CollapseContainers);
  const nextChildren: RawAXNode[] = [];
  for (const child of node.children) {
    const isGeneric = GENERIC_CONTAINER_ROLES.has(child.role) || GENERIC_CONTAINER_ROLES.has(child.role.toLowerCase());
    if (isGeneric && !child.name?.trim() && !child.focused) {
      nextChildren.push(...child.children);
    } else if (child.role.toLowerCase() === "group" && child.children.length === 1 && !child.name?.trim()) {
      nextChildren.push(child.children[0]);
    } else {
      nextChildren.push(child);
    }
  }
  node.children = nextChildren;
  return node;
}

// Step 7: flattenRepetitiveStaticText & Step 8: flattenLinksIntoMarkdownText & Step 9: mergeTextOnlySiblings
function step7To9NormalizeLeaves(node: RawAXNode): RawAXNode {
  node.children = node.children.map(step7To9NormalizeLeaves);

  // Deduplicate child staticText identical to parent's own name (Step 7)
  if (node.name?.trim()) {
    node.children = node.children.filter(
      (c) =>
        !(
          (c.role === "StaticText" || c.role === "staticText" || c.role === "InlineTextBox") &&
          c.name?.trim() === node.name?.trim() &&
          c.children.length === 0
        )
    );
  }

  // Format link as Markdown with shortened URL (Step 8)
  if (node.role.toLowerCase() === "link" && node.url) {
    const title = node.name?.trim() || "link";
    node.name = `[${title}](${shortenUrl(node.url)})`;
  }

  // Merge adjacent pure StaticText siblings (Step 9)
  const mergedChildren: RawAXNode[] = [];
  for (const child of node.children) {
    const isPureText =
      (child.role === "StaticText" || child.role === "staticText") &&
      child.children.length === 0 &&
      !child.focused;
    const prev = mergedChildren[mergedChildren.length - 1];
    const prevIsPureText =
      prev &&
      (prev.role === "StaticText" || prev.role === "staticText") &&
      prev.children.length === 0 &&
      !prev.focused;

    if (isPureText && prevIsPureText) {
      const a = prev.name?.trim() ?? "";
      const b = child.name?.trim() ?? "";
      if (b && b !== a) {
        prev.name = a ? `${a} ${b}` : b;
      }
    } else {
      mergedChildren.push(child);
    }
  }
  node.children = mergedChildren;
  return node;
}

function toPruned(node: RawAXNode): PrunedAXNode {
  const center =
    node.bounds && node.bounds.width > 0 && node.bounds.height > 0
      ? {
          x: Math.round(node.bounds.x + node.bounds.width / 2),
          y: Math.round(node.bounds.y + node.bounds.height / 2),
        }
      : undefined;
  return {
    id: node.nodeId,
    role: node.role,
    label: node.name?.trim() ?? "",
    value: node.value?.trim() || undefined,
    focused: node.focused || undefined,
    selected: node.selected || undefined,
    center,
    children: node.children.map(toPruned),
  };
}

export function pruneAXTree9Steps(root: RawAXNode): PrunedAXNode | null {
  const copy = cloneRaw(root);
  const titleMap = new Map<string, string>();
  indexTitles(copy, titleMap);
  step1AssociateTitles(copy, titleMap);
  step2FlattenSelectable(copy);
  const cleaned = step3And4PruneNoise(copy);
  if (!cleaned) return null;
  step5And6CollapseContainers(cleaned);
  step7To9NormalizeLeaves(cleaned);
  return toPruned(cleaned);
}

function flattenSignatures(
  node: PrunedAXNode,
  depth = 0,
  out: Array<{ key: string; line: string }> = []
): Array<{ key: string; line: string }> {
  const indent = "  ".repeat(depth);
  const coord = node.center ? ` @(${node.center.x},${node.center.y})` : "";
  const val = node.value ? ` val="${node.value}"` : "";
  const flags = [
    node.focused ? "[FOCUSED]" : "",
    node.selected ? "[SELECTED]" : "",
  ]
    .filter(Boolean)
    .join("");
  const line = `${indent}- [${node.role}] ${node.label}${val}${coord} ${flags}`.trimEnd();
  out.push({ key: `${node.id}:${line}`, line });
  for (const c of node.children) flattenSignatures(c, depth + 1, out);
  return out;
}

/**
 * Computes a compact depth-first incremental diff between two pruned AX snapshots,
 * mirroring `ComputerUseCore.UIElementRenderDifference`.
 */
export function diffPrunedAXTree(
  previous: PrunedAXNode | null,
  current: PrunedAXNode | null,
  selectedText?: string
): { markdown: string; nodeCount: number } {
  if (!current) {
    return { markdown: "(Empty accessibility tree)", nodeCount: 0 };
  }
  const currLines = flattenSignatures(current);
  let body: string;

  if (!previous) {
    body = currLines.map((x) => x.line).join("\n");
  } else {
    const prevSet = new Set(flattenSignatures(previous).map((x) => x.key));
    const changed = currLines.filter((x) => !prevSet.has(x.key));
    if (changed.length === 0) {
      body = "(No accessibility tree changes since last inspect)";
    } else {
      body = `Incremental AX Diff (${changed.length}/${currLines.length} nodes updated):\n` +
        changed.map((x) => `+ ${x.line}`).join("\n");
    }
  }

  if (selectedText?.trim()) {
    body += `\nNote: Pay special attention to the content selected by the user: "${selectedText.trim()}"`;
  }

  return { markdown: body, nodeCount: currLines.length };
}
