import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckSquareIcon,
  ChevronIcon,
  ClockIcon,
  ColumnsIcon,
  ImageIcon,
  ImageOffIcon,
  SquareIcon,
  TrashIcon,
} from "./icons";
import { ThumbnailError, makeThumbnail } from "./image";
import { installRail, type FramePatch } from "./frame";
import { loadPrefs, loadThumbnails, markRuntime, markScopeDiag, savePrefs, saveThumbnails } from "./storage";
import { Monogram, TextTile } from "./monogram";
import { ThumbnailPicker } from "./picker";
import {
  ancestorsOf,
  buildWorkspaceTree,
  computeIndentStep,
  hiddenFlatSessionIds,
  maxTreeDepth,
  sessionOwners,
} from "./tree";
import { readGroupBy, watchGroupBy, type WorkspaceGroupBy } from "./view-mode";
import { currentSessionId as currentSessionIdOf, workspaceOfSession } from "./session";
import { runStateLabel, workspaceRunState } from "./status";
import type {
  SessionListState,
  SessionUiStatus,
  ThumbnailMap,
  WorkspaceListState,
} from "./types";

/**
 * The thumbnail rail: one vertical cell per workspace, drawn in the column the
 * plugin carves out of the host frame.
 *
 * State comes from the framework's standard props (`useWorkspaces` /
 * `useSessions`, runtime/src/client/index.ts:146-150) and from the register
 * `inject` face, so the rail never owns a subscription or reaches for a
 * global — the host re-renders it exactly when the workspace baseline or the
 * current session changes, and the navigation actions arrive as props.
 */

/** Actions the plugin body injects into the rail component. */
export interface RailActions {
  /** Open one existing session (a workspace's conversation), not a new blank. */
  openSession: (sessionId: string) => void;
  /** Connect a workspace's blank session and navigate to it. */
  startWorkspace: (workspaceId: string) => void;
  /** Unregister a workspace (directory, files and session logs stay). */
  removeWorkspace: (workspaceId: string) => Promise<void>;
}

/** Props the framework injects into every global (root-scoped) slot component. */
export interface RailProps extends RailActions {
  useWorkspaces: <T,>(selector: (state: WorkspaceListState) => T) => T;
  useSessions: <T,>(selector: (state: SessionListState) => T) => T;
  /**
   * The slot-standard live session-status store: Session id → its UI status.
   * Present on every slot the current runner mounts; the run-state ring reads
   * it (with the session list's own `running` as the fallback).
   */
  useSessionStatus: <T,>(selector: (state: ReadonlyMap<string, SessionUiStatus>) => T) => T;
}

/** Build stamp injected by esbuild (`define`); see storage.markRuntime. */
declare const __WSR_VERSION__: string;

/** Rail column geometry bounds, matching the storage clamp. */
const MIN_RAIL_WIDTH = 48;
const MAX_RAIL_WIDTH = 160;

/** Milliseconds a transient message stays on screen. */
const TOAST_MS = 2600;

/** The rail root. */
export function Rail({
  useWorkspaces,
  useSessions,
  useSessionStatus,
  openSession,
  startWorkspace,
  removeWorkspace,
}: RailProps) {
  const workspaces = useWorkspaces((state) => state.items);
  const archivedSessionIds = useWorkspaces((state) => state.archivedSessionIds);
  /**
   * The open conversation, derived from the main view's retention.
   *
   * The Session snapshot carries no `current` member, so reading one yields
   * undefined forever — which silently disabled every decision keyed on "where
   * the user is" (the single-list scope and the active-workspace highlight).
   * session.ts owns the derivation, and its tests pin it.
   */
  const sessionsById = useSessions((state) => state.byId);
  const currentSessionId = useMemo(() => currentSessionIdOf(sessionsById), [sessionsById]);
  const statusById = useSessionStatus((state) => state);

  const [thumbnails, setThumbnails] = useState<ThumbnailMap>(() => loadThumbnails());
  const [prefs, setPrefs] = useState(() => loadPrefs());
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pickerId, setPickerId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [showAllFlat, setShowAllFlat] = useState(false);
  const [groupBy, setGroupBy] = useState<WorkspaceGroupBy>(() => readGroupBy());

  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingPickRef = useRef<string | null>(null);
  const patchRef = useRef<FramePatch | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Cross-page sync. The storage event fires in every page EXCEPT the writer,
  // so there is nothing to de-duplicate here.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === "dsh.wsr.thumbnails.v1") {
        setThumbnails(loadThumbnails());
      }
      if (event.key === null || event.key === "dsh.wsr.prefs.v1") {
        setPrefs(loadPrefs());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Carve the column out of the host frame, and hand it back on unmount.
  const railWidth = prefs.enabled ? prefs.width : 0;
  useEffect(() => {
    const element = rootRef.current;
    if (element === null) return;
    patchRef.current?.restore();
    patchRef.current = installRail(element, railWidth);
    return () => {
      patchRef.current?.restore();
      patchRef.current = null;
    };
  }, [railWidth]);

  /** The Workspace that owns the open conversation, or undefined on the home screen. */
  const activeId = useMemo(
    () => workspaceOfSession(workspaces, currentSessionId),
    [workspaces, currentSessionId],
  );

  /**
   * The last Workspace that was positively resolved as the user's.
   *
   * The open conversation does not always land in a Workspace's `sessionIds`
   * right away: a brand-new blank session, a forked one still being filed, and
   * a session held by a panel instead of the main view all resolve to nothing.
   * That gap used to be filled by the Host's `recentWorkspaceId`, which the
   * client dropped (node_modules/@deepseek-ai/dsh-client-ui-workspace: it is no
   * longer emitted anywhere). Without a fallback the selection goes undefined
   * and the flat scope silently opens up to every conversation again — the
   * other two grouping modes are untouched because they fold official sections
   * rather than hiding rows.
   */
  const [knownWorkspaceId, setKnownWorkspaceId] = useState<string | undefined>();
  useEffect(() => {
    if (activeId !== undefined) setKnownWorkspaceId(activeId);
  }, [activeId]);

  /**
   * The Workspace the rail treats as SELECTED.
   *
   * An explicit pick in the rail wins; otherwise the Workspace holding the open
   * conversation is the selection, falling back to the last known one while the
   * open conversation is unfiled. This one value drives the tile highlight, the
   * lit tree path, and the "In one list" filter, so all three always agree on
   * which Workspace the user is looking at.
   */
  const selectionId = groupBy === "flat" && showAllFlat
    ? undefined
    : (focusId ?? activeId ?? knownWorkspaceId);

  /** Publish the live build so a stale page is diagnosable from outside. */
  useEffect(() => {
    markRuntime(__WSR_VERSION__);
  }, []);

  /** Follow the official list's grouping mode; reset the flat-only show-all choice on mode switches. */
  useEffect(() => watchGroupBy((mode) => {
    setGroupBy(mode);
    setShowAllFlat(false);
  }), []);

  /** Workspace hierarchy, shared by the rail tree and the focus ancestor walk. */
  const tree = useMemo(() => buildWorkspaceTree(workspaces), [workspaces]);

  /**
   * The workspace ids on the SELECTED path: the selection and every ancestor
   * above it. The tree renderer uses this twice — the selected tile gets the
   * active highlight, and its ancestors get a lit guide line, so the route from
   * root to selection is readable at a glance.
   */
  const activePath = useMemo(() => {
    if (selectionId === undefined) return null;
    return new Set([...ancestorsOf(selectionId, tree.parentOf), selectionId]);
  }, [selectionId, tree.parentOf]);

  /** Id lookup for the recursive renderer, so depth never rescans the list. */
  const workspaceById = useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.workspaceId, workspace])),
    [workspaces],
  );

  /**
   * The indent one tree level gets, in px, for the CURRENT rail width and
   * tree depth — see `computeIndentStep` (tree.ts), which owns the geometry.
   */
  const indentStep = useMemo(
    () => computeIndentStep(prefs.width, Math.max(0, maxTreeDepth(tree) - 1)),
    [tree, prefs.width],
  );

  /** Session → owning Workspace, for scoping the official flat list. */
  const owners = useMemo(() => sessionOwners(workspaces), [workspaces]);

  /** Show a transient message, replacing any in flight. */
  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current !== undefined) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
  }, []);

  useEffect(() => () => {
    if (toastTimer.current !== undefined) clearTimeout(toastTimer.current);
  }, []);

  /**
   * Open a workspace's most recent real conversation.
   *
   * A rail click must NOT create a blank session (that is `openWorkspace`'s
   * behaviour). It should show what the workspace already contains, so this
   * picks the newest non-blank session and opens it; a workspace with only
   * blanks has nothing to show and reports that instead of starting a new one.
   */
  const openWorkspaceConversation = useCallback((workspaceId: string) => {
    const workspace = workspaces.find((item) => item.workspaceId === workspaceId);
    if (workspace === undefined) return;
    const candidates = workspace.sessionIds
      .map((id) => sessionsById[id])
      .filter((session): session is { id: string; updatedAt: number; blank?: boolean } =>
        session !== undefined
        && session.blank !== true
        && !archivedSessionIds.includes(session.id),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (candidates.length === 0) {
      notify("该工作区还没有对话");
      return;
    }
    openSession(candidates[0].id);
  }, [workspaces, sessionsById, archivedSessionIds, openSession, notify]);

  /**
   * Focus one workspace in the official browser: show ONLY that workspace's
   * group — its header and its own conversations — and hide everything else,
   * including the ancestors' headers and the target's sub-groups.
   *
   * The official group container is `div[class*="groupSection"]`; the target is
   * the section whose header carries `data-row-key="workspace:<workspaceId>"`.
   * Hiding uses data attributes rather than a class or inline style because
   * React re-renders `className`/`style` and would drop those, while an
   * unmanaged attribute survives until the node is replaced (the observer in
   * the effect below re-applies it when that happens).
   *
   * In "Workspace Tree" the sections NEST: a parent's section wraps its
   * children, so the target's ancestors must stay rendered or the target would
   * disappear with them. Those ancestor sections are kept as bare CONTAINERS —
   * their own header row and their direct session rows get a row-level hide
   * attribute, which is what makes the list read as "only this workspace" even
   * when the DOM still carries the whole ancestor chain. The target's own
   * sub-groups are descendants of its section and are hidden whole.
   */
  const applyFocus = useCallback((workspaceId: string | null) => {
    const sections = Array.from(document.querySelectorAll<HTMLElement>('[class*="groupSection"]'));
    const clearRows = () => {
      for (const row of document.querySelectorAll<HTMLElement>("[data-wsr-row-hidden]")) {
        row.removeAttribute("data-wsr-row-hidden");
      }
    };
    if (workspaceId === null) {
      for (const section of sections) section.removeAttribute("data-wsr-hidden");
      clearRows();
      return;
    }
    const targetKey = `workspace:${workspaceId}`;
    const target = sections.find((section) => {
      const header = section.querySelector<HTMLElement>('[data-row-key^="workspace:"]');
      return header?.getAttribute("data-row-key") === targetKey;
    });
    // Always re-mark from scratch: switching from one focused workspace to
    // another (or into the flat list, which has no sections) must not leave the
    // previous ancestors' rows hidden.
    clearRows();
    if (target === undefined) {
      for (const section of sections) section.removeAttribute("data-wsr-hidden");
      return;
    }
    for (const section of sections) {
      if (section === target) {
        section.removeAttribute("data-wsr-hidden");
        continue;
      }
      if (!section.contains(target)) {
        section.setAttribute("data-wsr-hidden", "1");
        continue;
      }
      // An ancestor: keep the container, strip its own header and its direct
      // session rows (rows nested deeper belong to other sections).
      section.removeAttribute("data-wsr-hidden");
      const header = section.querySelector<HTMLElement>('[data-row-key^="workspace:"]');
      if (header !== null) header.setAttribute("data-wsr-row-hidden", "1");
      for (const row of section.querySelectorAll<HTMLElement>('[data-row-key^="session:"]')) {
        if (row.closest<HTMLElement>('[class*="groupSection"]') === section) {
          row.setAttribute("data-wsr-row-hidden", "1");
        }
      }
    }
  }, []);

  useEffect(() => {
    applyFocus(focusId);
    if (focusId === null) return undefined;
    let scheduled = false;
    const observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(() => {
        scheduled = false;
        applyFocus(focusId);
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [focusId, applyFocus]);

  /**
   * Expand the target group (and, in the tree, every ancestor above it) before
   * hiding the rest.
   *
   * A nested Workspace row only exists once its parents are open, so the walk
   * repeats: opening a parent mounts the next level, which the following pass
   * then opens. It stops as soon as a pass changes nothing.
   */
  const focusWorkspace = useCallback(async (workspaceId: string) => {
    const nextTick = () => new Promise<void>((resolve) => { setTimeout(resolve, 30); });
    const chain = [...ancestorsOf(workspaceId, tree.parentOf), workspaceId];

    for (let pass = 0; pass < 6; pass += 1) {
      let opened = false;
      for (const id of chain) {
        const row = document.querySelector<HTMLElement>(`[data-row-key="workspace:${id}"]`);
        if (row === null || row.getAttribute("aria-expanded") === "true") continue;
        row.click();
        opened = true;
        await nextTick();
      }
      if (!opened) break;
    }

    setFocusId(workspaceId);
    document.querySelector<HTMLElement>(`[data-row-key="workspace:${workspaceId}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [tree]);

  /**
   * Narrow the official "In one list" view to the SELECTED Workspace.
   *
   * That grouping mode is account-wide by design, so the rail hides every row
   * whose Session belongs to another Workspace. Rows are marked with a data
   * attribute (React owns their class/style) and re-marked on each mutation,
   * because the list rebuilds rows as the user scrolls.
   *
   * The mode is read from the official store INSIDE the mutation callback, not
   * from component state: state updates ride a poll, and a missed poll would
   * leave the freshly-switched list unfiltered for as long as the poll lags.
   *
   * Without a selected Workspace the list is left unchanged. An explicitly
   * selected empty Workspace may leave no conversation rows; showing another
   * Workspace's conversations in that case would violate the selection.
   * The last decision is published to storage (markScopeDiag).
   */
  useEffect(() => {
    const clear = (rows: NodeListOf<HTMLElement>) => {
      for (const row of rows) row.removeAttribute("data-wsr-scope-hidden");
    };
    // The diag write rides every mutation batch; only a CHANGED decision is
    // persisted, so a busy list does not spam storage.
    let lastDiag = "";
    const apply = () => {
      const mode = readGroupBy();
      const scoped = mode === "flat" && selectionId !== undefined;
      const rows = document.querySelectorAll<HTMLElement>('[data-row-key^="session:"]');
      const diag = {
        mode,
        scoped,
        scopeId: selectionId,
        selectedByUser: focusId,
        currentWorkspaceId: activeId,
        workspaces: workspaces.length,
        owners: owners.size,
        rows: rows.length,
        hidden: 0,
      };
      if (!scoped) {
        clear(rows);
        const key = JSON.stringify(diag);
        if (key !== lastDiag) {
          lastDiag = key;
          markScopeDiag(diag);
        }
        return;
      }
      const ids = Array.from(rows, (row) => (row.dataset.rowKey ?? "").slice("session:".length));
      const hidden = hiddenFlatSessionIds(owners, selectionId, ids, currentSessionId);
      const after = { ...diag, rows: ids.length, hidden: hidden.size };
      for (const row of rows) {
        const id = (row.dataset.rowKey ?? "").slice("session:".length);
        if (hidden.has(id)) row.setAttribute("data-wsr-scope-hidden", "1");
        else row.removeAttribute("data-wsr-scope-hidden");
      }
      const key = JSON.stringify(after);
      if (key !== lastDiag) {
        lastDiag = key;
        markScopeDiag(after);
      }
    };
    apply();
    let scheduled = false;
    const observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(() => {
        scheduled = false;
        apply();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [groupBy, selectionId, focusId, owners, activeId, currentSessionId, workspaces.length]);

  /** Show every workspace group again (including the account-wide flat list). */
  const showAllWorkspaces = useCallback(() => {
    setFocusId(null);
    setShowAllFlat(true);
  }, []);

  /**
   * Light the CURRENT workspace's group header in the official list.
   *
   * The rail highlights its own tile, but the official list next to it gave
   * the workspace the user is in no indication — this marks that group's
   * header row with a data attribute (React owns class/style, the attribute
   * survives re-renders) and re-marks it on mutations, like the focus and
   * scope effects. Flat mode renders no workspace headers, so the mark
   * simply lands nowhere there.
   *
   * The mark follows the OPEN conversation (`activeId`), not the filter
   * selection: it answers "where the user is", which stays true while the
   * single-list view is being browsed through another Workspace's rows.
   */
  useEffect(() => {
    const apply = () => {
      for (const row of document.querySelectorAll<HTMLElement>("[data-wsr-current]")) {
        row.removeAttribute("data-wsr-current");
      }
      if (activeId === undefined) return;
      const row = document.querySelector<HTMLElement>(`[data-row-key="workspace:${activeId}"]`);
      if (row !== null) row.setAttribute("data-wsr-current", "1");
    };
    apply();
    let scheduled = false;
    const observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(() => {
        scheduled = false;
        apply();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [activeId]);

  /** Fold or unfold one parent's children in the rail tree. */
  const toggleCollapsed = useCallback((workspaceId: string) => {
    setPrefs((current) => {
      const folded = current.collapsed.includes(workspaceId);
      const next = {
        ...current,
        collapsed: folded
          ? current.collapsed.filter((id) => id !== workspaceId)
          : [...current.collapsed, workspaceId],
      };
      savePrefs(next);
      return next;
    });
  }, []);

  /** Open the OS file picker for one workspace. */
  const pickFor = useCallback((workspaceId: string) => {
    pendingPickRef.current = workspaceId;
    fileInputRef.current?.click();
  }, []);

  /** Compress the chosen image and persist it. */
  const onFileChosen = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    const file = input.files?.[0];
    // Read the pending id into a const: the narrowing must survive the await
    // below, which a property access on a ref does not.
    const workspaceId: string | undefined = pendingPickRef.current ?? undefined;
    pendingPickRef.current = null;
    input.value = "";
    if (file === undefined || workspaceId === undefined) return;

    try {
      const record = await makeThumbnail(file);
      const next = { ...loadThumbnails(), [workspaceId]: record };
      if (saveThumbnails(next)) {
        setThumbnails(next);
      } else {
        notify("缩略图保存失败：本地存储空间不足");
      }
    } catch (error) {
      notify(error instanceof ThumbnailError ? error.message : "设置缩略图失败");
    }
  }, [notify]);

  /** Drop one workspace's thumbnail. */
  const clearFor = useCallback((workspaceId: string) => {
    const next = { ...loadThumbnails() };
    delete next[workspaceId];
    saveThumbnails(next);
    setThumbnails(next);
  }, []);

  /** Toggle the rail on or off, persisting the preference. */
  const toggleRail = useCallback(() => {
    setPrefs((current) => {
      const next = { ...current, enabled: !current.enabled };
      savePrefs(next);
      return next;
    });
  }, []);

  /** Toggle title rows on or off, persisting the preference. */
  const toggleIconsOnly = useCallback(() => {
    setPrefs((current) => {
      const next = { ...current, iconsOnly: !current.iconsOnly };
      savePrefs(next);
      return next;
    });
  }, []);

  /** Persist a text tile the picker saved for one workspace. */
  const saveTextThumbnail = useCallback((workspaceId: string, text: string, color: string) => {
    const next: ThumbnailMap = {
      ...loadThumbnails(),
      [workspaceId]: { kind: "text", text, color, updatedAt: Date.now() },
    };
    if (saveThumbnails(next)) {
      setThumbnails(next);
    } else {
      notify("缩略图保存失败：本地存储空间不足");
    }
  }, [notify]);

  /**
   * Put a show/hide toggle into the official workspace header, beside the
   * search / view-options / add actions.
   *
   * The header is rendered by ui-workspace, so the button is a plain DOM node
   * this effect owns: it is re-created when the rail's visibility changes and
   * removed on unmount. A MutationObserver keeps it mounted if the official
   * header re-renders.
   */
  useEffect(() => {
    const HEADER_ACTIONS = '[class*="headerActions"]';
    const ICON_OPEN = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m14 9 3 3-3 3"/></svg>';
    const ICON_CLOSE = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m16 15-3-3 3-3"/></svg>';

    let container: HTMLElement | null = null;
    let button: HTMLButtonElement | null = null;

    const mount = () => {
      const next = document.querySelector<HTMLElement>(HEADER_ACTIONS);
      if (next === null) return;
      if (next === container && button !== null && next.contains(button)) return;
      if (button !== null) button.remove();
      container = next;
      button = document.createElement("button");
      button.type = "button";
      button.className = "dsh-wsr-header-toggle";
      button.title = prefs.enabled ? "收起缩略图栏" : "展开缩略图栏";
      button.setAttribute("aria-label", button.title);
      button.setAttribute("aria-pressed", String(prefs.enabled));
      button.innerHTML = prefs.enabled ? ICON_CLOSE : ICON_OPEN;
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleRail();
      });
      next.appendChild(button);
    };

    mount();
    let scheduled = false;
    const observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(() => {
        scheduled = false;
        mount();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (button !== null) button.remove();
    };
  }, [prefs.enabled, toggleRail]);

  /** Drag the rail's inner edge to resize the column. */
  const onResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = loadPrefs().width;
    const move = (e: PointerEvent) => {
      const width = Math.min(
        MAX_RAIL_WIDTH,
        Math.max(MIN_RAIL_WIDTH, startWidth + (e.clientX - startX)),
      );
      setPrefs((current) => (current.width === width ? current : { ...current, width }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      savePrefs(loadPrefs());
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }, []);

  /** Close the context menu on the next outside click or Escape. */
  useEffect(() => {
    if (menu === null) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    // Defer binding by a tick so the click that opened the menu does not
    // immediately close it.
    const timer = window.setTimeout(() => {
      window.addEventListener("pointerdown", close);
      window.addEventListener("keydown", onKey);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const onDeleteWorkspace = useCallback(async (workspaceId: string) => {
    clearFor(workspaceId);
    try {
      await removeWorkspace(workspaceId);
    } catch {
      notify("移除工作区失败");
    }
  }, [clearFor, notify]);

  /**
   * Render one rail cell, plus its children while the tree mode is on.
   *
   * Depth is carried explicitly so every level can paint it. Parent/child is
   * drawn with real tree connector lines, not just a caret: each node's
   * children sit in a `.dsh-wsr-branch__children` container whose vertical
   * rail drops from the parent down past every sibling, and each child
   * connects to that rail with a horizontal stub on the tile's midline. The
   * connector positions follow the `--wsr-depth` custom property, so nested
   * levels shift left instead of overlapping. The rail is at most 160px wide,
   * so the geometry clamps at the left edge on the narrowest rails.
   *
   * The CURRENT path lights up: the selected tile gets the active highlight,
   * every connector on the route from the root to it turns accent-colored,
   * and ancestors get a slightly lifted title. A parent gains a caret that
   * folds its subtree (moved onto the tile's corner in icons-only mode), and
   * the fold state is persisted, so the shape survives a reload.
   *
   * @param workspaceId - the Workspace to draw.
   * @param depth - 0 for a root Workspace, 1+ for each level below it.
   * @returns the cell (with its subtree), or null if the Workspace disappeared.
   */
  const renderNode = (workspaceId: string, depth: number): React.ReactNode => {
    const workspace = workspaceById.get(workspaceId);
    if (workspace === undefined) return null;
    const children = tree.children.get(workspace.workspaceId) ?? [];
    const folded = prefs.collapsed.includes(workspace.workspaceId);
    const thumb = thumbnails[workspace.workspaceId];
    // The selection follows `selectionId` in EVERY grouping mode: the user's
    // explicit pick when there is one, otherwise the Workspace holding the open
    // conversation. The rule already behaves this way in the two grouped modes
    // (a click focuses a section); in "In one list" it is what narrows the
    // account-wide list down to the picked Workspace.
    const isActive = workspace.workspaceId === selectionId;
    const onPath = activePath?.has(workspace.workspaceId) ?? false;
    // One ring color per workspace: its sessions' live status folded by the
    // official precedence (pending interaction > running > unread completion).
    const runState = workspaceRunState(workspace.sessionIds, statusById, sessionsById);
    const cellTitle = runState === undefined
      ? workspace.title
      : `${workspace.title} · ${runStateLabel(runState)}`;
    // This node's children container lights up only when the node is a REAL
    // ancestor of the selection — the selection's own subtree is not part of
    // the route from the root to the selection.
    const childrenOnPath = onPath && !isActive;
    const caretLabel = folded
      ? `展开 ${workspace.title} 的子工作区`
      : `收起 ${workspace.title} 的子工作区`;

    const branchClass = [
      "dsh-wsr-branch",
      depth > 0 ? "dsh-wsr-branch--child" : "",
      depth > 0 && onPath ? "dsh-wsr-branch--path" : "",
    ].filter(Boolean).join(" ");
    const wrapClass = [
      "dsh-wsr-cell-wrap",
      depth > 0 ? "dsh-wsr-cell-wrap--child" : "",
      isActive ? "dsh-wsr-cell-wrap--active" : "",
      onPath && !isActive ? "dsh-wsr-cell-wrap--path" : "",
    ].filter(Boolean).join(" ");
    // The fold caret always rides the tile's top-right corner: in the label row
    // it was a 9px glyph squeezed beside the title, which real users did not
    // notice at all. On the corner it reads as "this tile has children" in both
    // the labelled and the icons-only layout.
    const caret = children.length > 0 && (
      <button
        type="button"
        className="dsh-wsr-caret dsh-wsr-caret--overlay"
        aria-expanded={!folded}
        aria-label={caretLabel}
        title={caretLabel}
        onClick={(event) => {
          event.stopPropagation();
          toggleCollapsed(workspace.workspaceId);
        }}
      >
        <ChevronIcon size={12} open={!folded} />
      </button>
    );

    return (
      <div className={branchClass} key={workspace.workspaceId}>
        <div className={wrapClass}>
          <button
            type="button"
            className={[
              "dsh-wsr-cell",
              isActive ? "dsh-wsr-cell--active" : "",
              runState !== undefined ? `dsh-wsr-cell--status-${runState}` : "",
            ].filter(Boolean).join(" ")}
            title={cellTitle}
            aria-label={cellTitle}
            aria-current={isActive || undefined}
            onClick={() => {
              // Every grouping mode narrows the list to the picked Workspace.
              // "In one list" has no group sections to focus, so the pick is the
              // filter itself (the scope effect hides the other rows); the two
              // grouped modes keep their section focus. Clicking the selection
              // again shows everything; a new pick restores the filter.
              if (groupBy === "flat") {
                if (!showAllFlat && selectionId === workspace.workspaceId) {
                  setFocusId(null);
                  setShowAllFlat(true);
                } else {
                  setFocusId(workspace.workspaceId);
                  setShowAllFlat(false);
                }
                return;
              }
              if (focusId === workspace.workspaceId) {
                setFocusId(null);
                return;
              }
              void focusWorkspace(workspace.workspaceId);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              const rect = e.currentTarget.getBoundingClientRect();
              setMenu({ workspaceId: workspace.workspaceId, x: rect.right + 4, y: rect.top });
            }}
          >
            {thumb === undefined
              ? <Monogram title={workspace.title} seed={workspace.workspaceId} />
              : thumb.kind === "text"
                ? <TextTile text={thumb.text} color={thumb.color} />
                : <img className="dsh-wsr-cell__img" src={thumb.src} alt="" draggable={false} />}
          </button>
          {caret}
          {prefs.iconsOnly
            ? null
            : (
              <div className="dsh-wsr-cell__meta">
                <span className="dsh-wsr-cell__label">{workspace.title}</span>
              </div>
            )}
        </div>
        {children.length > 0 && !folded
          ? (
              <div
                className={`dsh-wsr-branch__children${childrenOnPath ? " dsh-wsr-branch__children--path" : ""}`}
                style={{ "--wsr-depth": depth + 1, "--wsr-indent": `${indentStep}px` } as React.CSSProperties}
              >
                {children.map((child) => renderNode(child.workspaceId, depth + 1))}
              </div>
            )
          : null}
      </div>
    );
  };

  return (
    <div ref={rootRef} className="dsh-wsr-rail" data-plugin="dsh-workspace-thumbnail-rail">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        style={{ display: "none" }}
        onChange={onFileChosen}
      />

      {/* The rail always draws the hierarchy: the parent/child shape and its
          fold carets are the rail's own affordance, independent of which
          grouping mode the official list is in. Rendering the FLAT list from
          `workspaces` here would also re-render every child twice (once under
          its parent, once as a top-level row), so the tree projection is the
          only source of cells.

          The tree column is its own box: it owns the centred gutter and the
          left-aligned indent ladder, while the rail keeps its padding for the
          resize handle. */}
      <div className="dsh-wsr-tree">
        {tree.roots.map((root) => renderNode(root.workspaceId, 0))}
      </div>

      {prefs.enabled && workspaces.length > 0 && (
        <div
          className="dsh-wsr-resize"
          onPointerDown={onResize}
          role="separator"
          aria-label="调整缩略图栏宽度"
        />
      )}

      {menu !== null && (
        <Menu
          menu={menu}
          hasThumbnail={thumbnails[menu.workspaceId] !== undefined}
          railVisible={prefs.enabled}
          iconsOnly={prefs.iconsOnly}
          onClose={() => setMenu(null)}
          onSet={() => { setMenu(null); setPickerId(menu.workspaceId); }}
          onClear={() => { clearFor(menu.workspaceId); setMenu(null); }}
          onOpenRecent={() => { const id = menu.workspaceId; setMenu(null); openWorkspaceConversation(id); }}
          onShowAll={() => { setMenu(null); void showAllWorkspaces(); }}
          onDelete={() => { setMenu(null); void onDeleteWorkspace(menu.workspaceId); }}
          onToggleRail={() => { setMenu(null); toggleRail(); }}
          onToggleIconsOnly={() => { setMenu(null); toggleIconsOnly(); }}
        />
      )}

      {pickerId !== null && (() => {
        const workspace = workspaceById.get(pickerId);
        if (workspace === undefined) return null;
        return (
          <ThumbnailPicker
            title={workspace.title}
            current={thumbnails[pickerId]}
            onClose={() => setPickerId(null)}
            onPickImage={() => { setPickerId(null); pickFor(pickerId); }}
            onSaveText={(text, color) => {
              saveTextThumbnail(pickerId, text, color);
              setPickerId(null);
            }}
            onRemove={() => { clearFor(pickerId); setPickerId(null); }}
          />
        );
      })()}

      {toast !== null && <div className="dsh-wsr-toast">{toast}</div>}
    </div>
  );
}

/** An open context menu, anchored in viewport coordinates. */
interface MenuState {
  workspaceId: string;
  x: number;
  y: number;
}

/** Props the context menu needs. */
interface MenuProps {
  menu: MenuState;
  hasThumbnail: boolean;
  railVisible: boolean;
  /** Whether title rows are currently hidden (the "icons only" mode). */
  iconsOnly: boolean;
  onClose(): void;
  onSet(): void;
  onClear(): void;
  onOpenRecent(): void;
  onShowAll(): void;
  onDelete(): void;
  onToggleRail(): void;
  onToggleIconsOnly(): void;
}

/** The right-click menu for one workspace cell. */
function Menu(props: MenuProps) {
  // Keep the menu inside the viewport.
  const x = Math.max(4, Math.min(props.menu.x, window.innerWidth - 166));
  const y = Math.max(4, Math.min(props.menu.y, window.innerHeight - 285));
  return (
    <div
      className="dsh-wsr-menu"
      style={{ left: x, top: y }}
      onPointerDown={(e) => e.stopPropagation()}
      role="menu"
    >
      <button type="button" className="dsh-wsr-menu__item" role="menuitem" onClick={props.onSet}>
        <ImageIcon size={14} /> 设置缩略图
      </button>
      {props.hasThumbnail && (
        <button type="button" className="dsh-wsr-menu__item" role="menuitem" onClick={props.onClear}>
          <ImageOffIcon size={14} /> 移除缩略图
        </button>
      )}
      <button
        type="button"
        className="dsh-wsr-menu__item"
        role="menuitem"
        onClick={props.onToggleIconsOnly}
      >
        {props.iconsOnly ? <CheckSquareIcon size={14} /> : <SquareIcon size={14} />}
        {props.iconsOnly ? "显示标题" : "只展示图标"}
      </button>
      <div className="dsh-wsr-menu__sep" />
      <button type="button" className="dsh-wsr-menu__item" role="menuitem" onClick={props.onOpenRecent}>
        <ClockIcon size={14} /> 打开最近对话
      </button>
      <button type="button" className="dsh-wsr-menu__item" role="menuitem" onClick={props.onShowAll}>
        <ColumnsIcon size={14} /> 显示全部工作区
      </button>
      <div className="dsh-wsr-menu__sep" />
      <button type="button" className="dsh-wsr-menu__item" role="menuitem" onClick={props.onToggleRail}>
        <ColumnsIcon size={14} /> {props.railVisible ? "隐藏缩略图栏" : "显示缩略图栏"}
      </button>
      <button
        type="button"
        className="dsh-wsr-menu__item dsh-wsr-menu__item--danger"
        role="menuitem"
        onClick={props.onDelete}
      >
        <TrashIcon size={14} /> 移除此工作区
      </button>
    </div>
  );
}
