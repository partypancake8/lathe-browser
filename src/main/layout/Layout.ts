// Pure layout: bounds of the shell, tab panes and overlay for one window.
import type { Rect } from '@shared/types'

export const INSET = 8
/** the toolbar strip above the content area: URL field, site controls, extension buttons */
export const TOOLBAR = 40
export const PANE_GAP = 6
export const SIDEBAR_MIN = 200
export const SIDEBAR_MAX = 400
export const SIDEBAR_DEFAULT = 260

export const PANE_RADIUS = 10
export const RATIO_MIN = 0.2
export const MAX_PANES = 4
/** the least a pane gets of the whole split: 20 % with two panes, 10 % with three or four */
export const minShare = (n: number): number => (n <= 2 ? RATIO_MIN : 0.1)

/** 'content' covers just the content area (split drop zones) */
export type OverlayLayout = 'none' | 'full' | 'find' | 'findReplace' | 'sidebar' | 'toast' | 'toastWide' | 'content' | 'swipe'

export interface SplitLayout {
  layout: 'horizontal' | 'vertical'
  ratios: number[]
}

export interface LayoutInput {
  width: number
  height: number
  sidebarVisible: boolean
  sidebarWidth: number
  /** number of visible panes, 1 to 4 (0 when there is no active tab) */
  panes: number
  split?: SplitLayout
  overlay: OverlayLayout
  /** overlay 'swipe': the pane the arrow sits on and the edge it comes in from */
  swipe?: { pane: number; dir: 'back' | 'forward' }
  /** an extension side panel docked at the right of the content area, this wide (0 or unset: none) */
  sidePanel?: number
  /**
   * a page is in full screen (HTML full screen): the content area is the whole window ('window'), or all of it under the
   * toolbar ('underToolbar'), with no sidebar, side panel or inset
   */
  pageFull?: 'window' | 'underToolbar'
}

/** height of the side panel's header (extension name and close button), drawn by the shell above the panel page */
export const SIDE_PANEL_HEADER = 36

/**
 * the side panel's width: at least 260, leaving the page at least 320 of the content width. Where the content area has
 * no room for both, the panel lies over the right of the page (computeLayout)
 */
export const SIDE_PANEL_MIN = 260
export const SIDE_PANEL_DEFAULT = 380
export const PAGE_MIN_BESIDE_PANEL = 320
export function clampSidePanel(width: number, contentWidth: number): number {
  const max = Math.max(SIDE_PANEL_MIN, contentWidth - PAGE_MIN_BESIDE_PANEL - PANE_GAP)
  const w = Number.isFinite(width) && width > 0 ? width : SIDE_PANEL_DEFAULT
  return Math.round(Math.min(max, Math.max(SIDE_PANEL_MIN, w)))
}

export interface SidePanelRects {
  /** the whole panel card, header included; the whole content area when the panel lies over the page */
  frame: Rect
  /** where the extension's page sits (under the header) */
  view: Rect
  /** the gap between the page and the panel, where the shell draws the drag handle (no width when the panel lies over the page) */
  divider: Rect
}

export interface DividerRect {
  /** divider i sits between pane i and pane i + 1 */
  index: number
  rect: Rect
}

export interface LayoutOutput {
  shell: Rect
  content: Rect
  panes: Rect[]
  /** the gaps between panes, where the shell draws the draggable dividers */
  dividers: DividerRect[]
  overlay: Rect | null
  sidePanel: SidePanelRects | null
  /** the part of the content area the panes share (all of it unless a side panel is open) */
  paneArea: Rect
}

export const clampSidebar = (w: number): number => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)))

/**
 * normalize ratios to n entries summing to 1, each at least minShare(n): a pane with less gets that much, and the others
 * give it up in proportion to what they have
 */
export function normalizeRatios(n: number, ratios?: number[]): number[] {
  if (n <= 1) return [1]
  let r = ratios && ratios.length === n ? ratios.slice() : Array<number>(n).fill(1 / n)
  r = r.map((v) => (Number.isFinite(v) && v > 0 ? v : 1 / n))
  const min = minShare(n)
  // the panes held at the least share; what the others give up can bring another one under it
  const held = new Set<number>()
  for (;;) {
    const free = r.reduce((a, v, i) => (held.has(i) ? a : a + v), 0)
    const scale = (1 - min * held.size) / free
    const under = r.findIndex((v, i) => !held.has(i) && v * scale < min)
    if (under < 0) return r.map((v, i) => (held.has(i) ? min : v * scale))
    held.add(under)
  }
}

export function splitRect(area: Rect, n: number, split?: SplitLayout): Rect[] {
  const count = Math.max(1, Math.min(4, n))
  if (count === 1) return [area]
  const ratios = normalizeRatios(count, split?.ratios)
  const horizontal = (split?.layout ?? 'horizontal') === 'horizontal'
  const total = (horizontal ? area.width : area.height) - PANE_GAP * (count - 1)
  const rects: Rect[] = []
  let cursor = horizontal ? area.x : area.y
  ratios.forEach((ratio, i) => {
    const size = i === count - 1 ? (horizontal ? area.x + area.width : area.y + area.height) - cursor : Math.round(total * ratio)
    rects.push(
      horizontal
        ? { x: cursor, y: area.y, width: size, height: area.height }
        : { x: area.x, y: cursor, width: area.width, height: size }
    )
    cursor += size + PANE_GAP
  })
  return rects
}

/** the gaps between consecutive pane rects */
export function dividerRects(rects: Rect[], layout: 'horizontal' | 'vertical' = 'horizontal'): DividerRect[] {
  const out: DividerRect[] = []
  for (let i = 0; i < rects.length - 1; i++) {
    const a = rects[i]
    const b = rects[i + 1]
    out.push({
      index: i,
      rect:
        layout === 'horizontal'
          ? { x: a.x + a.width, y: a.y, width: Math.max(0, b.x - a.x - a.width), height: a.height }
          : { x: a.x, y: a.y + a.height, width: a.width, height: Math.max(0, b.y - a.y - a.height) }
    })
  }
  return out
}

/** ratios after dragging divider `index` to the window coordinate `pos` */
export function ratiosForDrag(content: Rect, n: number, split: SplitLayout, index: number, pos: number): number[] {
  const ratios = normalizeRatios(n, split.ratios)
  if (index < 0 || index >= n - 1) return ratios
  const horizontal = split.layout === 'horizontal'
  const total = (horizontal ? content.width : content.height) - PANE_GAP * (n - 1)
  if (total <= 0) return ratios
  const start = (horizontal ? content.x : content.y) + ratios.slice(0, index).reduce((a, b) => a + b, 0) * total + PANE_GAP * index
  const pair = ratios[index] + ratios[index + 1]
  const want = (pos - PANE_GAP / 2 - start) / total
  // neither of the two gets less than 20 % of their combined size, nor less than its least share of the whole
  const least = Math.max(pair * RATIO_MIN, minShare(n))
  const first = Math.min(pair - least, Math.max(least, want))
  const next = ratios.slice()
  next[index] = first
  next[index + 1] = pair - first
  return normalizeRatios(n, next)
}

/** the swipe arrow's view: a square on the left (back) or right (forward) edge of a pane, centred vertically */
export const SWIPE_SIZE = 72
export function swipeRect(pane: Rect, dir: 'back' | 'forward'): Rect {
  const size = Math.min(SWIPE_SIZE, pane.width, pane.height)
  return { x: dir === 'back' ? pane.x : pane.x + pane.width - size, y: pane.y + Math.round((pane.height - size) / 2), width: size, height: size }
}

export function computeLayout(input: LayoutInput): LayoutOutput {
  const width = Math.max(0, Math.round(input.width))
  const height = Math.max(0, Math.round(input.height))
  const shell = { x: 0, y: 0, width, height }
  const sidebar = input.sidebarVisible ? clampSidebar(input.sidebarWidth) : 0
  const left = input.sidebarVisible ? sidebar : INSET
  const top = input.pageFull === 'underToolbar' ? TOOLBAR : 0
  const content = input.pageFull
    ? { x: 0, y: top, width, height: Math.max(0, height - top) }
    : {
        x: left,
        y: TOOLBAR,
        width: Math.max(0, width - left - INSET),
        height: Math.max(0, height - TOOLBAR - INSET)
      }
  // a side panel takes the right of the content area; the panes share what is left
  let sidePanel: SidePanelRects | null = null
  let paneArea = content
  if (input.sidePanel && !input.pageFull && content.width > 0) {
    const beside = content.width >= PAGE_MIN_BESIDE_PANEL + PANE_GAP + SIDE_PANEL_MIN
    const pw = beside ? clampSidePanel(input.sidePanel, content.width) : Math.min(SIDE_PANEL_MIN, content.width)
    const x = content.x + content.width - pw
    const view = { x, y: content.y + SIDE_PANEL_HEADER, width: pw, height: Math.max(0, content.height - SIDE_PANEL_HEADER) }
    if (beside) {
      sidePanel = { frame: { ...content, x, width: pw }, view, divider: { ...content, x: x - PANE_GAP, width: PANE_GAP } }
      paneArea = { ...content, width: content.width - pw - PANE_GAP }
    } else {
      // no room for both: the panel lies over the page, which keeps the whole width. The shell draws the header, and it
      // is below every page, so the header goes across the content area and the panes start under it
      sidePanel = { frame: content, view, divider: { ...content, x, width: 0 } }
      paneArea = { ...content, y: view.y, height: view.height }
    }
  }
  const panes = input.panes > 0 ? splitRect(paneArea, input.panes, input.split) : []
  const dividers = panes.length > 1 ? dividerRects(panes, input.split?.layout ?? 'horizontal') : []
  let overlay: Rect | null
  switch (input.overlay) {
    case 'full':
      overlay = shell
      break
    case 'content':
      overlay = content
      break
    case 'find':
    case 'findReplace': {
      // at the top right of the panes, clear of a side panel's header
      const w = Math.min(360, paneArea.width)
      overlay = { x: Math.max(paneArea.x, paneArea.x + paneArea.width - w - 12), y: paneArea.y + 10, width: w, height: input.overlay === 'findReplace' ? 96 : 52 }
      break
    }
    case 'sidebar':
      overlay = { x: 0, y: 0, width: clampSidebar(input.sidebarWidth) + INSET, height }
      break
    case 'toast':
    case 'toastWide': {
      const w = Math.min(input.overlay === 'toastWide' ? 500 : 300, content.width)
      overlay = { x: content.x + Math.round((content.width - w) / 2), y: height - 72, width: w, height: 52 }
      break
    }
    case 'swipe': {
      const p = panes[input.swipe?.pane ?? 0]
      overlay = p ? swipeRect(p, input.swipe?.dir ?? 'back') : null
      break
    }
    default:
      overlay = null
  }
  return { shell, content, panes, dividers, overlay, sidePanel, paneArea }
}
