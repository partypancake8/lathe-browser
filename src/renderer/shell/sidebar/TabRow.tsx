// One tab row in the Pinned or Today list: favicon, title, back-to-pinned, close, loading bar, drop line.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { CornerUpLeft, Mic, MonitorUp, Video, Volume2, VolumeX, X } from "lucide-react";
import type { CaptureState, Item, MenuEntry, Space, ViewState } from "@shared/types";
import { awayFromPinned, itemTitle, rowLabel, windowSpaces } from "@shared/ops";
import { isCommitEnter } from "@shared/keys";
import { AddressText } from "../../common/AddressText";
import { Favicon } from "../../common/Favicon";
import { SEP, showMenu } from "../../common/menu";
import { invoke } from "../../common/store";
import {
  ITEM_MIME,
  itemDndId,
  useDndUi,
  type DragData,
  type Indicator,
} from "./dnd";
import { SplitIcons, splitTitle, splitTooltip } from "../SplitRow";
import { FOCUS_RING, rowKeyDown } from "./keys";

export const ROW_INDENT = 16;

/** what a capturing tab holds, in words: "camera and microphone", "screen" */
function captureWords(c: { camera: boolean; microphone: boolean; screen: boolean }): string {
  const parts = [c.camera && "camera", c.microphone && "microphone", c.screen && "screen"].filter(Boolean) as string[];
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : (parts[0] ?? "");
}

/** the capture mark's tooltip: in use or only allowed, which embedded sites got it, and what a click does */
function captureTitle(c: CaptureState): string {
  const words = captureWords(c);
  const head = c.live ? `Using your ${words}` : `Allowed to use your ${words} on this page`;
  const from = c.frames.length ? ` (from ${c.frames.join(", ")})` : "";
  return `${head}${from}. Click to stop and reload the page.`;
}

/** Chrome's tab group colours */
const GROUP_COLORS: Record<string, string> = {
  grey: "#5f6368",
  blue: "#1a73e8",
  red: "#d93025",
  yellow: "#f9ab00",
  green: "#188038",
  pink: "#d01884",
  purple: "#a142f4",
  cyan: "#007b83",
  orange: "#fa903e",
};
/** a row's inset before its icon (matches --sb-row-pad) */
export const ROW_PAD = 10;

/** draggable + droppable wiring shared by tab rows, folder rows and favorite tiles */
export function useItemDnd(item: Item): {
  ref: (el: HTMLElement | null) => void;
  attributes: Record<string, unknown>;
  listeners: Record<string, unknown> | undefined;
  isDragging: boolean;
  indicator: Indicator | null;
  nativeDrag: { draggable: true; onDragStart: (e: DragEvent) => void };
} {
  const id = itemDndId(item.id);
  const data: DragData = { kind: "item", itemId: item.id };
  const drag = useDraggable({ id, data });
  const drop = useDroppable({ id, data });
  const { setNodeRef: setDragRef } = drag;
  const { setNodeRef: setDropRef } = drop;
  const ref = useCallback(
    (el: HTMLElement | null) => {
      setDragRef(el);
      setDropRef(el);
    },
    [setDragRef, setDropRef],
  );
  const indicator = useDndUi((s) =>
    s.indicator?.overId === id ? s.indicator : null,
  );
  const url = item.url;
  const itemId = item.id;
  const onDragStart = useCallback(
    (e: DragEvent) => {
      // plain drags belong to dnd-kit; an Option-drag is a native drag other drop zones (split view, other apps) can read
      if (!e.altKey) {
        e.preventDefault();
        return;
      }
      e.dataTransfer.setData(ITEM_MIME, itemId);
      if (url && !url.startsWith("swyr:")) {
        e.dataTransfer.setData("text/uri-list", url);
        e.dataTransfer.setData("text/plain", url);
      }
      e.dataTransfer.effectAllowed = "copyMove";
    },
    [itemId, url],
  );
  return {
    ref,
    attributes: drag.attributes as unknown as Record<string, unknown>,
    listeners: drag.listeners as Record<string, unknown> | undefined,
    isDragging: drag.isDragging,
    indicator,
    nativeDrag: { draggable: true, onDragStart },
  };
}

export function DropLine({
  indicator,
  depth,
}: {
  indicator: Indicator | null;
  depth: number;
}): ReactNode {
  if (!indicator || indicator.position === "inside") return null;
  const left = ROW_PAD + (indicator.depth ?? depth) * ROW_INDENT;
  return (
    <span
      className="drop-line"
      style={
        indicator.position === "before"
          ? { top: -1, left }
          : { bottom: -1, left }
      }
    />
  );
}

/** the shared right-click menu for a tab (rows and favorite tiles) */
export function tabMenu(
  item: Item,
  vs: ViewState,
  space: Space | undefined,
): MenuEntry[] {
  const s = vs.state;
  const others = windowSpaces(s, vs.window.activeSpaceId).filter(
    (x) => x.id !== (item.spaceId ?? space?.id),
  );
  const folders = space
    ? s.items.filter(
        (i) =>
          i.kind === "folder" &&
          i.spaceId === space.id &&
          i.id !== item.parentId,
      )
    : [];
  const fav = item.section === "favorites";
  const entries: (MenuEntry | false)[] = [
    fav && { label: "Open", command: "tab.activate", payload: { id: item.id } },
    { label: "Rename…", command: "tab.rename", payload: { itemId: item.id } },
    awayFromPinned(item) && {
      label: "Go Back to Pinned URL",
      command: "tab.resetToPinnedUrl",
      payload: { itemId: item.id },
    },
    SEP,
    item.section === "today" && {
      label: "Pin",
      command: "tab.pin",
      payload: { itemId: item.id },
    },
    item.section === "pinned" && {
      label: "Unpin",
      command: "tab.unpin",
      payload: { itemId: item.id },
    },
    fav
      ? {
          label: "Remove from Favorites",
          command: "tab.unfavorite",
          payload: { itemId: item.id },
        }
      : {
          label: "Add to Favorites",
          command: "tab.favorite",
          payload: { itemId: item.id },
        },
    !fav && {
      label: "Move to Folder",
      submenu: [
        ...folders.map((f) => ({
          label: itemTitle(f),
          command: "tab.move",
          payload: { itemId: item.id, section: "pinned", parentId: f.id },
        })),
        ...(folders.length ? [SEP] : []),
        {
          label: "New Folder",
          command: "folder.new",
          payload: { name: "New Folder", itemIds: [item.id], rename: true },
        },
        ...(item.parentId
          ? [
              {
                label: "Out of Folder",
                command: "tab.move",
                payload: { itemId: item.id, section: "pinned", parentId: null },
              },
            ]
          : []),
      ],
    },
    !fav &&
      others.length > 0 && {
        label: "Move to Space",
        submenu: others.map((x) => ({
          label: x.name,
          command: "tab.move",
          payload: {
            itemId: item.id,
            section: item.section,
            parentId: null,
            spaceId: x.id,
          },
        })),
      },
    SEP,
    { label: "Duplicate", command: "tab.duplicate", payload: { id: item.id } },
    Boolean(vs.window.tabs[item.id]?.audible || vs.window.tabs[item.id]?.muted) && {
      label: vs.window.tabs[item.id]?.muted ? "Unmute Tab" : "Mute Tab",
      command: "tab.toggleMute",
      payload: { id: item.id },
    },
    {
      label: "Copy URL",
      command: "item.copyUrl",
      payload: { itemId: item.id },
    },
    SEP,
    item.section === "today"
      ? { label: "Archive Tab", command: "tab.close", payload: { id: item.id } }
      : {
          label: "Archive",
          command: "tab.close",
          payload: { id: item.id, remove: true },
        },
  ];
  return entries.filter((x): x is MenuEntry => Boolean(x));
}

export function TabRow({
  item,
  depth,
  vs,
  space,
}: {
  item: Item;
  depth: number;
  vs: ViewState;
  space: Space | undefined;
}): ReactNode {
  const win = vs.window;
  const active = item.id === win.activeItemId;
  const renaming = win.renamingItemId === item.id;
  const loaded = win.loaded.includes(item.id);
  const loading = Boolean(win.tabs[item.id]?.loading) && loaded;
  const group = win.tabs[item.id]?.group;
  const muted = Boolean(win.tabs[item.id]?.muted);
  const sound = muted || Boolean(win.tabs[item.id]?.audible);
  const capturing = win.tabs[item.id]?.capturing;
  const away = awayFromPinned(item);
  const dnd = useItemDnd(item);
  const split = item.kind === "split";
  // a Today or pinned row's close button archives it (a pinned tab leaves the pinned list); elsewhere it unloads
  const closes = item.section === "today" || item.section === "pinned";
  const showClose = closes || loaded || split;
  const title = split ? splitTitle(item, vs) : itemTitle(item);
  const label = split ? { name: title, sub: null } : rowLabel(item);
  // the active row is kept in view: a tab activated from elsewhere (command bar, a new tab, a shortcut) could sit
  // below the end of a long list, under the footer
  const rowEl = useRef<HTMLDivElement | null>(null);
  const dndRef = dnd.ref;
  const setRow = useCallback(
    (el: HTMLDivElement | null) => {
      rowEl.current = el;
      dndRef(el);
    },
    [dndRef],
  );
  useEffect(() => {
    if (active) rowEl.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  return (
    <div
      ref={setRow}
      {...dnd.attributes}
      {...dnd.listeners}
      {...(renaming ? {} : dnd.nativeDrag)}
      role="button"
      tabIndex={0}
      aria-current={active ? "page" : undefined}
      className={`sb-row group no-drag outline-none ${FOCUS_RING} ${
        active
          ? "bg-[var(--row-active)] shadow-sm"
          : "hover:bg-[var(--row-hover)]"
      } ${dnd.isDragging ? "opacity-40" : ""}`}
      style={{ paddingLeft: ROW_PAD + depth * ROW_INDENT }}
      onMouseDown={(e) => {
        if (e.button === 0 && !renaming)
          void invoke("tab.activate", { id: item.id });
        if (e.button === 1) void invoke("tab.close", { id: item.id });
      }}
      onContextMenu={(e) => showMenu(tabMenu(item, vs, space), e)}
      onKeyDown={(e) =>
        !renaming &&
        rowKeyDown(
          e,
          () => void invoke("tab.activate", { id: item.id }),
          () => tabMenu(item, vs, space),
        )
      }
      onDoubleClick={() =>
        !renaming && invoke("tab.rename", { itemId: item.id })
      }
      data-item={item.id}
      data-item-id={item.id}
      data-section={item.section}
      data-depth={depth}
      data-split={split ? (item.panes?.itemIds.length ?? 0) : undefined}
      title={renaming ? undefined : split ? splitTooltip(item, vs) : title}
    >
      {group && (
        // an extension's tab group: a bar in the group's colour at the row's left edge
        <span
          data-tab-group={group.id}
          className="pointer-events-none absolute left-[3px] top-1/4 h-1/2 w-[3px] rounded-full"
          style={{ background: GROUP_COLORS[group.color] ?? "var(--accent)" }}
        />
      )}
      {split ? (
        <SplitIcons item={item} vs={vs} />
      ) : (
        <span
          className="relative flex shrink-0"
          style={{ opacity: loaded || active ? 1 : 0.8 }}
        >
          <Favicon item={item} size={16} />
        </span>
      )}
      {!renaming && capturing && (
        // main handed the camera, microphone or screen to this page visit: a red mark (dimmer once the page says it let
        // go, never gone until the page is left); one click stops it all and reloads the page
        <button
          data-no-dnd
          data-capture={captureWords(capturing)}
          data-capture-state={capturing.live ? "live" : "allowed"}
          className="-mx-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--danger)] hover:bg-[var(--row-hover)]"
          style={capturing.live ? undefined : { opacity: 0.55 }}
          title={captureTitle(capturing)}
          aria-label={`${capturing.live ? "Using" : "Allowed"} ${captureWords(capturing)}${capturing.frames.length ? ` from ${capturing.frames.join(", ")}` : ""}, stop and reload`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            void invoke("tab.stopCapture", { id: item.id });
          }}
        >
          {capturing.screen ? (
            <MonitorUp size={14} strokeWidth={2.2} />
          ) : capturing.camera ? (
            <Video size={14} strokeWidth={2.2} />
          ) : (
            <Mic size={14} strokeWidth={2.2} />
          )}
        </button>
      )}
      {!renaming && sound && (
        // a tab that plays sound shows a speaker next to its icon (where hovering never moves it); one click mutes or unmutes it
        <button
          data-no-dnd
          data-mute={muted ? "muted" : "audible"}
          className="-mx-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-[var(--row-hover)]"
          title={muted ? "Unmute tab" : "Mute tab"}
          aria-label={muted ? "Unmute tab" : "Mute tab"}
          aria-pressed={muted}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            void invoke("tab.toggleMute", { id: item.id });
          }}
        >
          {muted ? (
            <VolumeX size={14} strokeWidth={2} />
          ) : (
            <Volume2 size={14} strokeWidth={2} />
          )}
        </button>
      )}
      {renaming ? (
        <RenameInput item={item} />
      ) : (
        <span className="flex min-w-0 flex-1 flex-col" data-row-label>
          <span
            className="sb-title truncate"
            style={{ fontWeight: active ? 600 : 500 }}
          >
            {label.name}
          </span>
          {label.sub && (
            // the host keeps its site in view however narrow the sidebar is: same rule as the toolbar address
            <AddressText
              url={item.url}
              path={false}
              className="sb-sub"
              style={
                active
                  ? { color: "color-mix(in srgb, var(--fg) 85%, transparent)" }
                  : undefined
              }
            />
          )}
        </span>
      )}
      {!renaming && away && (
        <button
          data-no-dnd
          className="hidden h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-[var(--row-hover)] group-hover:flex group-focus-within:flex"
          title="Back to pinned URL"
          aria-label="Back to pinned URL"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            void invoke("tab.resetToPinnedUrl", { itemId: item.id });
          }}
        >
          <CornerUpLeft size={14} strokeWidth={2} />
        </button>
      )}
      {!renaming && showClose && (
        <button
          data-no-dnd
          className="hidden h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-[var(--row-hover)] group-hover:flex group-focus-within:flex"
          title={
            split
              ? closes
                ? "Close split (⌘W closes the focused pane)"
                : "Unload split"
              : closes
                ? "Archive tab (⌘W)"
                : "Unload tab"
          }
          aria-label={closes ? "Archive tab" : "Unload tab"}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            void invoke("tab.close", { id: item.id });
          }}
        >
          <X size={14} strokeWidth={2} />
        </button>
      )}
      {loading && (
        <span className="pointer-events-none absolute inset-x-2 bottom-[2px] h-[2px] overflow-hidden rounded-full">
          <span className="loading-bar block h-full w-2/5 rounded-full bg-[var(--accent)]" />
        </span>
      )}
      <DropLine indicator={dnd.indicator} depth={depth} />
    </div>
  );
}

export function RenameInput({ item }: { item: Item }): ReactNode {
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(itemTitle(item));
  // what the field started with: leaving it as it was writes nothing (a tab keeps following its page title)
  const start = useRef(itemTitle(item));
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (title: string | null): void => {
    if (done.current) return;
    done.current = true;
    void invoke(
      "tab.rename",
      title === null || title.trim() === start.current.trim()
        ? { itemId: item.id, cancel: true }
        : { itemId: item.id, title },
    );
  };
  return (
    <input
      ref={ref}
      data-no-dnd
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (isCommitEnter(e)) finish(value);
        if (e.key === "Escape") finish(null);
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={() => finish(value)}
      aria-label="Name"
      className="sb-title min-w-0 flex-1 rounded-md bg-[var(--card)] px-1.5 py-0.5 outline-none ring-1 ring-[var(--accent)]"
    />
  );
}
