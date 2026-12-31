// swyr://canvas/<id>: a freeform board (text, images, links, drawing) built on Excalidraw, autosaved as it changes.
import './assetPath'
import { createRoot } from 'react-dom/client'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CaptureUpdateAction, Excalidraw, MainMenu, convertToExcalidrawElements, exportToBlob, getSceneVersion, restoreElements, viewportCoordsToSceneCoords } from '@excalidraw/excalidraw'
import type { ExcalidrawImperativeAPI, BinaryFileData, BinaryFiles, AppState } from '@excalidraw/excalidraw/types'
import type { ExcalidrawElementSkeleton } from '@excalidraw/excalidraw/data/transform'
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import '@excalidraw/excalidraw/index.css'
import { ImagePlus, Link2, Shapes } from 'lucide-react'
import '../../common/base.css'
import './canvas.css'
import type { CanvasDocument } from '@shared/types'
import { isCommitEnter } from '@shared/keys'
import { linkCardAddress } from '@shared/url'
import { invoke, startViewSync, useView } from '../../common/store'
import { activeSpace, useSpaceTheme } from '../../common/theme'
import { MAX_SAVE_MS, PAGE, debounce, docIdFromLocation, markUnsaved, onDocUpdated, readAsDataUrl } from '../note/doc'

const DOC_ID = docIdFromLocation()
const UNTITLED = 'Untitled canvas'
const SAVE_MS = 400
const THUMB_PX = 320

type Raw = Record<string, unknown>

/** elements main stored as skeletons (swyrSkeleton) become full Excalidraw elements here */
function realize(raw: Raw[]): ExcalidrawElement[] {
  const out: ExcalidrawElement[] = []
  const skeletons: Raw[] = []
  for (const e of raw) {
    if (e.swyrSkeleton) {
      const { swyrSkeleton: _s, ...rest } = e
      skeletons.push(rest)
    } else out.push(e as unknown as ExcalidrawElement)
  }
  if (skeletons.length) out.push(...convertToExcalidrawElements(skeletons as unknown as ExcalidrawElementSkeleton[], { regenerateIds: false }))
  return out
}

/** a small PNG of the board for the Library (null when the board is empty or the export fails) */
async function thumbnailOf(elements: readonly ExcalidrawElement[], appState: AppState, files: BinaryFiles): Promise<string | null> {
  const live = elements.filter((e) => !e.isDeleted)
  if (!live.length) return null
  try {
    const blob = await exportToBlob({
      elements: live,
      appState: { ...appState, exportBackground: true, exportWithDarkMode: false, viewBackgroundColor: appState.viewBackgroundColor || '#ffffff' },
      files,
      mimeType: 'image/png',
      maxWidthOrHeight: THUMB_PX,
      exportPadding: 16
    })
    return await readAsDataUrl(blob)
  } catch {
    return null
  }
}

/** where the page looks at the board: kept for the next time it opens, and no change of the board */
const viewToSave = (a: AppState): Record<string, unknown> => ({ scrollX: a.scrollX, scrollY: a.scrollY, zoom: a.zoom })

/** the part of the board's view state a canvas keeps */
function appStateToSave(appState: AppState): Record<string, unknown> {
  return { viewBackgroundColor: appState.viewBackgroundColor, gridModeEnabled: appState.gridModeEnabled, ...viewToSave(appState) }
}

/** everything of the board but where the page looks at it: a change of it (the grid alone) is a change of the canvas */
const contentSig = (elements: readonly ExcalidrawElement[], a: AppState, files: BinaryFiles): string =>
  `${getSceneVersion(elements)}|${Object.keys(files).length}|${a.viewBackgroundColor}|${a.gridModeEnabled ? 1 : 0}`
const viewSig = (a: AppState): string => `${Math.round(a.scrollX)}|${Math.round(a.scrollY)}|${a.zoom.value}`

/** a stored board as another page or a command left it */
type Board = { elements: Raw[]; files?: Record<string, unknown>; appState?: Record<string, unknown>; rev?: number }

/** text is measured when it is converted, so wait (briefly) for the board's handwriting font first */
function fontsReady(): Promise<unknown> {
  const wait = new Promise((r) => setTimeout(r, 1500))
  try {
    return Promise.race([Promise.all([document.fonts.load('20px Excalifont'), document.fonts.load('18px Excalifont')]), wait]).catch(() => undefined)
  } catch {
    return wait
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

function linkCard(url: string, title: string, x: number, y: number): Raw {
  const host = hostOf(url)
  return {
    type: 'rectangle',
    x,
    y,
    width: Math.max(220, Math.min(420, 12 * Math.max(title.length, host.length) + 40)),
    height: 76,
    link: url,
    backgroundColor: '#dbe8ff',
    strokeColor: '#1d4ed8',
    fillStyle: 'solid',
    roundness: { type: 3 },
    label: { text: `${title}\n${host}`, fontSize: 18, strokeColor: '#0f172a' }
  }
}

function imageSize(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve({ width: img.naturalWidth || 320, height: img.naturalHeight || 240 })
    img.onerror = () => resolve({ width: 320, height: 240 })
    img.src = dataUrl
  })
}

function LinkPopover({ onAdd, onClose }: { onAdd: (url: string, title: string) => void; onClose: () => void }): ReactNode {
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [bad, setBad] = useState(false)
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const add = (): void => {
    if (!url.trim()) return
    // web and mail addresses only: a script or data address is refused, a mailto: one is kept as it is
    const full = linkCardAddress(url)
    setBad(!full)
    if (full) onAdd(full, title.trim() || hostOf(full) || full.replace(/^mailto:/i, ''))
  }
  const key = (e: React.KeyboardEvent): void => {
    if (isCommitEnter(e)) add()
    if (e.key === 'Escape') onClose()
  }
  return (
    <div className="canvas-pop absolute right-3 top-[52px] z-20 w-[320px] rounded-xl border border-[var(--card-border)] bg-[var(--card)] p-3" role="dialog" aria-label="Add link">
      <div className="mb-2 text-[13px] font-semibold">Add a link card</div>
      <input
        ref={ref}
        value={url}
        onChange={(e) => {
          setUrl(e.target.value)
          setBad(false)
        }}
        onKeyDown={key}
        placeholder="https://…"
        aria-label="Link address"
        aria-invalid={bad}
        className="canvas-field mb-2"
      />
      {bad && (
        <div className="mb-2 text-[12px] font-semibold" data-link-refused>
          Use a web address (https://…) or an email address (mailto:…).
        </div>
      )}
      <input value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={key} placeholder="Title (optional)" aria-label="Link title" className="canvas-field mb-3" />
      <div className="flex justify-end gap-2">
        <button className="h-8 rounded-lg px-3 text-[13px] font-semibold hover:bg-[var(--select)]" onClick={onClose}>
          Cancel
        </button>
        <button className="h-8 rounded-lg bg-[var(--fg)] px-3 text-[13px] font-semibold text-(color:--content) disabled:opacity-50" disabled={!url.trim()} onClick={add}>
          Add
        </button>
      </div>
    </div>
  )
}

function CanvasPage(): ReactNode {
  const vs = useView((s) => s.vs)
  const space = vs ? activeSpace(vs) : undefined
  const { dark } = useSpaceTheme(space, vs?.systemDark ?? false)
  const [doc, setDoc] = useState<CanvasDocument | null | undefined>(undefined)
  /** its file is there, and could not be read */
  const [unreadable, setUnreadable] = useState(false)
  const [title, setTitle] = useState('')
  const [linking, setLinking] = useState(false)
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle')
  // the canvas changed elsewhere while this page held changes not yet saved: the board here stays as it is, saves wait, and
  // the person picks Keep Mine or Use Other Version
  const [conflict, setConflict] = useState(false)
  const conflicted = useRef(false)
  /** the board could not be kept as a new canvas (the page was to go with the question open) */
  const [copyFailed, setCopyFailed] = useState(false)
  const copying = useRef(false)
  const titleRef = useRef('')
  /** the revision of the board this page last saw */
  const rev = useRef(0)
  /** changes of the board made in this page, and how many of them the last accepted save held */
  const edits = useRef(0)
  const savedEdits = useRef(0)
  /** how many edits the last save of the page as it goes held, until it is answered: asked again, it makes no second copy */
  const goingEdits = useRef(-1)
  const api = useRef<ExcalidrawImperativeAPI | null>(null)
  const lastContent = useRef('')
  const lastView = useRef('')
  const queued = useRef<Array<{ skeletons: Raw[]; mine: boolean }>>([])
  /** the board has loaded its stored scene (first onChange); elements added before that wait in `queued` */
  const sceneReady = useRef(false)
  /** the canvas changed elsewhere before the board had loaded: it is asked for again then */
  const outdated = useRef(false)
  const fileRef = useRef<HTMLInputElement>(null)

  /** each save's number, and the highest one sent: a save still waiting for its thumbnail never replaces a newer one */
  const saveNo = useRef(0)
  const sentNo = useRef(0)
  /** the stored board goes on this page's board (null: it is asked for); what was waiting to be saved here is let go */
  const adopt = useRef<(b: Board | null) => void>(() => undefined)

  const showConflict = useCallback((newRev: number | undefined): void => {
    rev.current = Math.max(rev.current, newRev ?? 0)
    conflicted.current = true
    markUnsaved(true)
    setCopyFailed(false)
    setConflict(true)
  }, [])

  /**
   * send the board, with the revision it was drawn on: main writes it only when that is still the latest one. sent: how many
   * edits the board holds (more can have been made since, while its thumbnail was). going: the
   * page goes and can show no question, so a board that is not taken is kept as a new canvas
   */
  const send = useCallback(
    (elements: readonly ExcalidrawElement[], appState: AppState, files: BinaryFiles, sent: number, more: Record<string, unknown> = {}): Promise<void> => {
      return invoke('canvas.save', { docId: DOC_ID, elements, appState: appStateToSave(appState), files, baseRev: rev.current, page: PAGE, ...more }).then((res) => {
        const r = res as (Partial<Board> & { ok?: boolean; copied?: string }) | null
        if (r?.ok === false) {
          setStatus('idle')
          if (!Array.isArray(r.elements) || conflicted.current) return
          // the canvas changed elsewhere first. Nothing drawn here is lost by taking it: the board was only made ready for
          // use and nothing was drawn since, or it is in a new canvas already
          if (edits.current <= savedEdits.current || (r.copied && edits.current === sent)) return adopt.current(r as Board)
          return showConflict(r.rev)
        }
        if (!r?.ok) return setStatus('idle')
        savedEdits.current = Math.max(savedEdits.current, sent)
        rev.current = Math.max(rev.current, r.rev ?? 0)
        setStatus('saved')
      })
    },
    [showConflict]
  )
  const saver = useMemo(
    () =>
      debounce((elements: readonly ExcalidrawElement[], appState: AppState, files: BinaryFiles, sent: number) => {
        if (conflicted.current) return
        setStatus('saving')
        const no = ++saveNo.current
        void thumbnailOf(elements, appState, files).then((thumbnail) => {
          if (no < sentNo.current || conflicted.current) return undefined
          sentNo.current = no
          return send(elements, appState, files, sent, thumbnail ? { thumbnail } : {})
        })
      }, SAVE_MS, MAX_SAVE_MS),
    [send]
  )
  const viewSaver = useMemo(() => debounce((appState: AppState) => void invoke('canvas.save', { docId: DOC_ID, view: viewToSave(appState) }), SAVE_MS, MAX_SAVE_MS), [])
  const titleSaver = useMemo(() => debounce((t: string) => void invoke('canvas.setTitle', { docId: DOC_ID, title: t, fromPage: true, page: PAGE }), 300, MAX_SAVE_MS), [])

  useEffect(() => {
    adopt.current = (b) => {
      // no save of the board as it was goes out any more
      saver.cancel()
      sentNo.current = ++saveNo.current
      if (!b) {
        void invoke('canvas.get', { docId: DOC_ID }).then((d) => {
          if (Array.isArray((d as Board | null)?.elements) && edits.current <= savedEdits.current) adopt.current(d as Board)
        })
        return
      }
      const a = api.current
      if (!a || !sceneReady.current) {
        outdated.current = true
        return
      }
      const st = { ...a.getAppState(), viewBackgroundColor: '#ffffff', gridModeEnabled: false, ...(b.appState as Partial<AppState>) }
      a.addFiles(Object.values(b.files ?? {}) as BinaryFileData[])
      a.updateScene({ elements: restoreElements(realize(b.elements), null), appState: { viewBackgroundColor: st.viewBackgroundColor, gridModeEnabled: st.gridModeEnabled }, captureUpdate: CaptureUpdateAction.NEVER })
      // Undo starts afresh: an older step of this page would go over what was changed elsewhere since
      a.history.clear()
      lastContent.current = contentSig(a.getSceneElementsIncludingDeleted(), st, a.getFiles())
      rev.current = Math.max(rev.current, b.rev ?? 0)
      savedEdits.current = edits.current
      setStatus(conflicted.current ? 'saved' : 'idle')
      conflicted.current = false
      markUnsaved(false)
      setConflict(false)
      setCopyFailed(false)
    }
  }, [saver])

  /**
   * the page goes with the question still open: the board here is kept as a new canvas, the canvas keeps the other version.
   * If the page stays (a quit called off), it then shows the canvas's own version; if the copy cannot be made the board
   * stays here with the question, and the page says so
   */
  const keepCopy = useCallback((): void => {
    const a = api.current
    if (!a || copying.current) return
    copying.current = true
    const sent = edits.current
    const board = { elements: a.getSceneElementsIncludingDeleted(), appState: appStateToSave(a.getAppState()), files: a.getFiles() }
    const done = (res: unknown): void => {
      copying.current = false
      if (!conflicted.current) return
      if (!(res as { ok?: boolean } | null)?.ok) return setCopyFailed(true)
      // drawn on while the copy was made: that is not in the copy, so the question stays
      if (edits.current === sent) takeOther.current()
    }
    void invoke('canvas.save', { docId: DOC_ID, copy: true, title: titleRef.current, ...board }).then(done, () => done(null))
  }, [])
  const takeOther = useRef((): void => {
    savedEdits.current = edits.current
    adopt.current(null)
  })
  const keepMine = (): void => {
    const a = api.current
    if (!a) return
    conflicted.current = false
    markUnsaved(false)
    setConflict(false)
    setCopyFailed(false)
    edits.current++
    saver.run(a.getSceneElementsIncludingDeleted(), a.getAppState(), a.getFiles(), edits.current)
    saver.flush()
  }

  /**
   * the page goes: the change not saved yet is sent at once, also one an unanswered save holds, without a new thumbnail
   * (making one takes a moment the page may not have); the save with the thumbnail follows if the page is still there.
   * stay: the page goes only when nothing is left unsaved, so the question stays, or comes up
   */
  const saveNow = useCallback(async (stay = false): Promise<void> => {
    titleSaver.flush()
    viewSaver.flush()
    if (conflicted.current) {
      if (!stay) keepCopy()
      return
    }
    const own = edits.current > savedEdits.current
    const going = own && !stay
    if (going && goingEdits.current === edits.current) return
    const waiting = saver.take()
    const a = api.current
    const board: typeof waiting = own && a ? [a.getSceneElementsIncludingDeleted(), a.getAppState(), a.getFiles(), edits.current] : waiting
    if (!board) return
    sentNo.current = ++saveNo.current
    if (going) goingEdits.current = edits.current
    const sent = send(...board, going ? { going: true, title: titleRef.current } : {})
    saver.run(...board)
    await sent.finally(() => {
      if (going) goingEdits.current = -1
    })
  }, [saver, send, titleSaver, viewSaver, keepCopy])

  /**
   * add elements (skeletons) to the running board and save; until the board has loaded its stored scene they wait
   * in a queue (an update before that would be replaced by the scene load, and never saved). mine: added by the person
   * in this page, not by main
   */
  const addSkeletons = useCallback(
    (skeletons: Raw[], mine = false) => {
      const a = api.current
      if (!a || !sceneReady.current) {
        queued.current.push({ skeletons, mine })
        return
      }
      void fontsReady().then(() => {
        const fresh = realize(skeletons.map((s) => ({ ...s, swyrSkeleton: true })))
        const have = new Set(a.getSceneElementsIncludingDeleted().map((e) => e.id))
        const add = fresh.filter((e) => !have.has(e.id))
        if (!add.length) return
        a.updateScene({ elements: [...a.getSceneElementsIncludingDeleted(), ...add], captureUpdate: CaptureUpdateAction.IMMEDIATELY })
        if (mine) edits.current++
        lastContent.current = contentSig(a.getSceneElementsIncludingDeleted(), a.getAppState(), a.getFiles())
        // an element main added is saved (with a new thumbnail) whether or not the board reports the change
        saver.run(a.getSceneElementsIncludingDeleted(), a.getAppState(), a.getFiles(), edits.current)
      })
    },
    [saver]
  )

  /** the stored scene is on the board: elements that arrived meanwhile go on it now */
  const markSceneReady = useCallback(() => {
    if (sceneReady.current) return
    sceneReady.current = true
    if (outdated.current) {
      outdated.current = false
      adopt.current(null)
    }
    for (const q of queued.current.splice(0)) addSkeletons(q.skeletons, q.mine)
  }, [addSkeletons])

  useEffect(() => {
    const off = onDocUpdated(DOC_ID, (u) => {
      // the page is about to go (its tab or window closes, swyr quits): the last change is sent now, then main is told
      if (u.flush) {
        const sent = saveNow(u.stay)
        const tell = (): void => void invoke('document.flushed', { docId: DOC_ID })
        if (u.stay) void sent.then(tell, tell)
        else tell()
        return
      }
      if (u.kind !== 'canvas') return
      if (Array.isArray(u.add)) addSkeletons(u.add.map((s) => Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'swyrSkeleton'))))
      if (Array.isArray(u.elements)) {
        // changes made here and not saved yet are never replaced: the person is asked instead
        if (conflicted.current || edits.current > savedEdits.current) {
          saver.cancel()
          showConflict(u.rev)
        } else adopt.current(u as Board)
      }
      // (a title typed here and not saved yet goes out in a moment, and is the later one)
      if (typeof u.title === 'string' && !titleSaver.waiting()) setTitle(u.title)
    })
    void Promise.all([invoke('canvas.get', { docId: DOC_ID }), fontsReady()]).then(([d]) => {
      const got = d as (CanvasDocument & { rev?: number }) | { unreadable: true } | null
      const cd = got && 'unreadable' in got ? null : got
      setUnreadable(got !== cd)
      if (cd) rev.current = cd.rev ?? 0
      setDoc(cd)
      if (cd) setTitle(cd.title)
    })
    const flush = (): void => void saveNow()
    window.addEventListener('beforeunload', flush)
    return () => {
      off()
      window.removeEventListener('beforeunload', flush)
      flush()
    }
  }, [addSkeletons, saveNow, saver, showConflict, titleSaver])

  useEffect(() => {
    titleRef.current = title
    document.title = title.trim() || UNTITLED
  }, [title])

  const initialData = useMemo(() => {
    if (!doc) return null
    const elements = realize(doc.elements as Raw[])
    const appState = { ...(doc.appState as Partial<AppState>) }
    return { elements, appState, files: doc.files as unknown as BinaryFiles, scrollToContent: !('scrollX' in appState) }
  }, [doc])

  const center = (): { x: number; y: number } => {
    const a = api.current
    if (!a) return { x: 100, y: 100 }
    const st = a.getAppState()
    const p = viewportCoordsToSceneCoords({ clientX: st.offsetLeft + st.width / 2, clientY: st.offsetTop + st.height / 2 }, st)
    return { x: Math.round(p.x - 140), y: Math.round(p.y - 40) }
  }

  const addImages = async (files: File[]): Promise<void> => {
    const a = api.current
    if (!a) return
    let { x, y } = center()
    for (const f of files.filter((x) => x.type.startsWith('image/'))) {
      const dataURL = await readAsDataUrl(f)
      const fileId = crypto.randomUUID().replace(/-/g, '')
      const size = await imageSize(dataURL)
      const scale = Math.min(1, 480 / Math.max(size.width, size.height))
      a.addFiles([{ id: fileId, dataURL, mimeType: f.type, created: Date.now() } as unknown as BinaryFileData])
      addSkeletons([{ type: 'image', fileId, x, y, width: Math.round(size.width * scale), height: Math.round(size.height * scale) }], true)
      x += 24
      y += 24
    }
  }

  if (unreadable) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-[var(--content)] px-6 text-center" data-unreadable="canvas">
        <Shapes size={30} strokeWidth={1.8} />
        <h1 className="text-[20px] font-bold">this canvas could not be read</h1>
        <p className="max-w-[380px] text-[14px] leading-6">its file is still there, and the library lists it.</p>
      </div>
    )
  }

  if (!DOC_ID || doc === null) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-[var(--content)] px-6 text-center" data-missing="canvas">
        <Shapes size={30} strokeWidth={1.8} />
        <h1 className="text-[20px] font-bold">This canvas no longer exists</h1>
        <p className="max-w-[380px] text-[14px] leading-6">It was deleted from the Library. Canvases you close or archive are kept; only Delete removes them.</p>
      </div>
    )
  }

  return (
    <div className="canvas-page flex h-screen flex-col">
      <header className="canvas-bar relative flex h-12 shrink-0 items-center gap-2 px-3">
        <Shapes size={16} strokeWidth={2} className="shrink-0" />
        <input
          className="min-w-0 flex-1 text-ellipsis bg-transparent text-[16px] font-semibold outline-none"
          value={title}
          placeholder={UNTITLED}
          aria-label="Title"
          onChange={(e) => {
            setTitle(e.target.value)
            titleSaver.run(e.target.value)
          }}
        />
        <span className="min-w-14 text-right text-[12px] font-semibold tabular-nums" aria-live="polite" data-canvas-status="">
          {conflict ? 'Not saved' : status === 'saving' ? 'Saving…' : status === 'saved' ? 'Saved' : ''}
        </span>
        <button className="canvas-btn" onClick={() => setLinking((v) => !v)} aria-expanded={linking}>
          <Link2 size={15} strokeWidth={2} /> Add link
        </button>
        <button className="canvas-btn" onClick={() => fileRef.current?.click()}>
          <ImagePlus size={15} strokeWidth={2} /> Add image
        </button>
        {linking && (
          <LinkPopover
            onClose={() => setLinking(false)}
            onAdd={(url, t) => {
              const { x, y } = center()
              addSkeletons([linkCard(url, t, x, y)], true)
              setLinking(false)
            }}
          />
        )}
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])]
            e.target.value = ''
            void addImages(files)
          }}
        />
      </header>
      {conflict && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--card-border)] bg-[var(--card)] px-3 py-2 text-[13px]" role="alert" data-canvas-conflict="">
          <span className="min-w-0 flex-1 font-semibold">This canvas changed somewhere else. Your board is still here and not saved.</span>
          {copyFailed && (
            <span className="order-last w-full font-semibold" data-canvas-copy-failed="">
              A copy of your board could not be made. It is still here; choose Keep Mine or Use Other Version.
            </span>
          )}
          <button className="h-8 rounded-lg bg-[var(--fg)] px-3 text-[13px] font-semibold text-(color:--content)" onClick={keepMine}>
            Keep Mine
          </button>
          <button className="h-8 rounded-lg px-3 text-[13px] font-semibold hover:bg-[var(--select)]" onClick={() => takeOther.current()}>
            Use Other Version
          </button>
        </div>
      )}
      <div className="canvas-board relative min-h-0 flex-1">
        {initialData && (
          <Excalidraw
            initialData={initialData}
            theme={dark ? 'dark' : 'light'}
            excalidrawAPI={(a) => {
              api.current = a
              // the first onChange marks the scene loaded; a board that never reports one is taken as loaded soon after
              setTimeout(markSceneReady, 1500)
            }}
            onChange={(elements, appState, files) => {
              if (!sceneReady.current) setTimeout(markSceneReady, 0)
              const content = contentSig(elements, appState, files)
              const view = viewSig(appState)
              const [was, wasView] = [lastContent.current, lastView.current]
              lastContent.current = content
              lastView.current = view
              if (!was) {
                // the first change after load saves only when it converted stored skeletons
                if ((doc?.elements ?? []).some((e) => (e as Raw).swyrSkeleton)) saver.run(elements, appState, files, edits.current)
              } else if (content !== was) {
                edits.current++
                saver.run(elements, appState, files, edits.current)
              } else if (view !== wasView) viewSaver.run(appState)
            }}
            onLinkOpen={(element, event) => {
              event.preventDefault()
              const link = element.link
              if (link && /^https?:\/\//i.test(link)) window.open(link, '_blank', 'noopener')
              // a mail link card goes to the mail app, as a mailto: link in a web page does
              else if (link && /^mailto:[^/]/i.test(link)) void invoke('link.openExternal', { url: link })
            }}
            UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, toggleTheme: null, export: { saveFileToDisk: true } } }}
          >
            <MainMenu>
              <MainMenu.DefaultItems.Export />
              <MainMenu.DefaultItems.SaveAsImage />
              <MainMenu.DefaultItems.SearchMenu />
              <MainMenu.DefaultItems.Help />
              <MainMenu.DefaultItems.ClearCanvas />
              <MainMenu.Separator />
              <MainMenu.DefaultItems.ChangeCanvasBackground />
            </MainMenu>
          </Excalidraw>
        )}
      </div>
    </div>
  )
}

// a link that names a window asks for one with no opener, also where it does not say so itself: main keeps no other (TabViews.ts)
for (const type of ['click', 'auxclick'])
  window.addEventListener(
    type,
    (e) => {
      const link = e.target instanceof Element ? e.target.closest('a[target]') : null
      if (link instanceof HTMLAnchorElement) link.relList.add('noopener')
    },
    true
  )
// so does a window the board's own code opens; one named _self, _parent or _top is this page, and no new one
const openWindow = window.open.bind(window)
window.open = (url, target, features) => openWindow(url, target, /^_(self|parent|top)$/i.test(target ?? '') ? features : [features, 'noopener'].filter(Boolean).join(','))

startViewSync()
createRoot(document.getElementById('root')!).render(<CanvasPage />)
