// swyr://note/<id>: a focused editor for one note. Title on top, rich text below, saved as Markdown once
// typing pauses for 500 ms, and every 2 s while it does not.
import { createRoot } from 'react-dom/client'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Link from '@tiptap/extension-link'
import Image from '@tiptap/extension-image'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { Placeholder } from '@tiptap/extensions'
import { Markdown } from '@tiptap/markdown'
import type { Node } from '@tiptap/pm/model'
import { EditorState, NodeSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { Bold, Code, Heading1, Heading2, ImagePlus, Italic, Link2, List, ListChecks, ListOrdered, StickyNote } from 'lucide-react'
import '../../common/base.css'
import '../page.css'
import './note.css'
import { NOTE_MAX_CHARS, type NoteDocument } from '@shared/types'
import { isCommitEnter, isComposingKey } from '@shared/keys'
import { invoke, startViewSync, useView } from '../../common/store'
import { activeSpace, useSpaceTheme } from '../../common/theme'
import { MAX_SAVE_MS, PAGE, debounce, docIdFromLocation, markUnsaved, onDocUpdated, readAsDataUrl } from './doc'
import { noteLinkAddress } from '../../common/links'

const DOC_ID = docIdFromLocation()
const UNTITLED = 'Untitled note'
const SAVE_MS = 500

/**
 * what the page is: 'shown' once a text of the note came from main, with the answer to note.get or as a change made
 * elsewhere, and from then on. Before that the page takes no edits. unreadable: its file is there and could not be read.
 * failed: an error came and no answer
 */
type Shown = 'loading' | 'shown' | 'missing' | 'unreadable' | 'failed'

/**
 * a text of the note that was not typed here goes into the editor. Undo starts afresh from it: it is no undo step itself, and
 * the steps before it belong to the text it replaced, so they would take away what was written elsewhere. false: the editor
 * cannot display this text, and what it holds is not the note
 */
function putText(editor: Editor, markdown: string): boolean {
  try {
    // (the document is made here, so that one that cannot be made is caught too)
    const read = editor.schema.nodeFromJSON(editor.storage.markdown.manager.parse(markdown))
    editor.commands.setContent(read, { emitUpdate: false })
    const { doc, selection, plugins } = editor.state
    editor.view.updateState(EditorState.create({ doc, selection, plugins }))
    return true
  } catch (err) {
    console.error('[swyr] note not displayed', err instanceof Error ? err.name : 'error')
    return false
  }
}

/** an image that was not added: the note could not be saved with it, or its file could not be read */
interface LeftOut {
  name: string
  why: 'large' | 'unread'
}

/**
 * paste or drop image files: they go into the note as data URLs, one after the other. room: how many more characters the
 * note can be saved with. An image that would need more, or whose file cannot be read, is not added, and leftOut gets its
 * name; the ones after it are added
 */
function insertImages(view: EditorView, files: File[], room: () => number, leftOut: (image: LeftOut) => void): boolean {
  const images = files.filter((f) => f.type.startsWith('image/'))
  if (!images.length) return false
  void (async () => {
    let last: Node | undefined
    for (const f of images) {
      const alt = f.name || 'image'
      // three bytes of the file are four characters of the note, and the rest is its address, its name and a new line
      if (Math.ceil(f.size / 3) * 4 + alt.length + 100 > room()) {
        leftOut({ name: alt, why: 'large' })
        continue
      }
      const src = await readAsDataUrl(f).catch(() => null)
      if (src === null) {
        leftOut({ name: alt, why: 'unread' })
        continue
      }
      const node = view.state.schema.nodes.image?.create({ src, alt })
      if (!node) continue
      const { selection, tr } = view.state
      // an image with nothing after it is left selected: the next one goes behind it, not in its place
      if (last && selection instanceof NodeSelection && selection.node.eq(last)) tr.insert(selection.to, node).setSelection(NodeSelection.create(tr.doc, selection.to))
      else tr.replaceSelectionWith(node)
      last = node
      view.dispatch(tr.scrollIntoView())
    }
  })().catch(() => undefined)
  return true
}

function ToolButton({ on, title, onClick, children }: { on?: boolean; title: string; onClick: () => void; children: ReactNode }): ReactNode {
  return (
    <button
      type="button"
      className={`flex h-8 w-8 items-center justify-center rounded-lg ${on ? 'bg-[var(--select)] text-[var(--accent)]' : 'hover:bg-[var(--select)]'}`}
      title={title}
      aria-label={title}
      aria-pressed={on}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

function Toolbar({ editor, onLink, onImage }: { editor: Editor; onLink: () => void; onImage: () => void }): ReactNode {
  const st = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      h1: e.isActive('heading', { level: 1 }),
      h2: e.isActive('heading', { level: 2 }),
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      code: e.isActive('code'),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      task: e.isActive('taskList'),
      link: e.isActive('link')
    })
  })
  const c = (): ReturnType<Editor['chain']> => editor.chain().focus()
  return (
    <div className="note-toolbar flex flex-wrap items-center gap-0.5" role="toolbar" aria-label="Formatting">
      <ToolButton on={st.h1} title="Heading 1" onClick={() => c().toggleHeading({ level: 1 }).run()}>
        <Heading1 size={17} strokeWidth={2} />
      </ToolButton>
      <ToolButton on={st.h2} title="Heading 2" onClick={() => c().toggleHeading({ level: 2 }).run()}>
        <Heading2 size={17} strokeWidth={2} />
      </ToolButton>
      <span className="mx-1 h-5 w-px bg-[var(--card-border)]" />
      <ToolButton on={st.bold} title="Bold (⌘B)" onClick={() => c().toggleBold().run()}>
        <Bold size={16} strokeWidth={2.2} />
      </ToolButton>
      <ToolButton on={st.italic} title="Italic (⌘I)" onClick={() => c().toggleItalic().run()}>
        <Italic size={16} strokeWidth={2.2} />
      </ToolButton>
      <ToolButton on={st.code} title="Code (⌘E)" onClick={() => c().toggleCode().run()}>
        <Code size={16} strokeWidth={2.2} />
      </ToolButton>
      <span className="mx-1 h-5 w-px bg-[var(--card-border)]" />
      <ToolButton on={st.bullet} title="Bulleted list" onClick={() => c().toggleBulletList().run()}>
        <List size={17} strokeWidth={2} />
      </ToolButton>
      <ToolButton on={st.ordered} title="Numbered list" onClick={() => c().toggleOrderedList().run()}>
        <ListOrdered size={17} strokeWidth={2} />
      </ToolButton>
      <ToolButton on={st.task} title="Checklist" onClick={() => c().toggleTaskList().run()}>
        <ListChecks size={17} strokeWidth={2} />
      </ToolButton>
      <span className="mx-1 h-5 w-px bg-[var(--card-border)]" />
      <ToolButton on={st.link} title="Link" onClick={onLink}>
        <Link2 size={17} strokeWidth={2} />
      </ToolButton>
      <ToolButton title="Insert image" onClick={onImage}>
        <ImagePlus size={17} strokeWidth={2} />
      </ToolButton>
    </div>
  )
}

function LinkField({ editor, onDone }: { editor: Editor; onDone: () => void }): ReactNode {
  const [href, setHref] = useState(() => String(editor.getAttributes('link').href ?? ''))
  const [bad, setBad] = useState(false)
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const apply = (): void => {
    const v = href.trim()
    // web and mail addresses only (localhost:3000 opens over http); a script, data or app address is refused
    const url = v ? noteLinkAddress(v) : null
    if (v && !url) {
      setBad(true)
      return
    }
    const chain = editor.chain().focus().extendMarkRange('link')
    if (!url) chain.unsetLink().run()
    else {
      if (editor.state.selection.empty && !editor.isActive('link')) editor.chain().focus().insertContent({ type: 'text', text: v, marks: [{ type: 'link', attrs: { href: url } }] }).run()
      else chain.setLink({ href: url }).run()
    }
    onDone()
  }
  return (
    <div className="mt-2">
      <div className="flex items-center gap-2">
        <input
          ref={ref}
          value={href}
          onChange={(e) => {
            setHref(e.target.value)
            setBad(false)
          }}
          onKeyDown={(e) => {
            if (isCommitEnter(e)) apply()
            if (e.key === 'Escape') onDone()
          }}
          placeholder="Paste or type a link"
          aria-label="Link address"
          className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--card-border)] bg-[var(--card)] px-2.5 text-[14px] outline-none focus:border-[var(--accent)]"
        />
        <button className="h-8 rounded-lg bg-[var(--fg)] px-3 text-[13px] font-semibold text-(color:--content)" onClick={apply}>
          Apply
        </button>
        <button className="h-8 rounded-lg px-3 text-[13px] font-semibold hover:bg-[var(--select)]" onClick={onDone}>
          Cancel
        </button>
      </div>
      {bad && (
        <p className="mt-1.5 text-[12px] font-semibold" data-link-refused="">
          Use a web address (https://…) or an email address (mailto:…).
        </p>
      )}
    </div>
  )
}

/**
 * a click on a link in the text opens it, with no opener: a window that has one is not kept (TabViews.ts), and the link
 * extension's own click handler asks for one
 */
function openLink(view: EditorView, event: MouseEvent): boolean {
  const link = event.button === 0 && event.target instanceof Element ? event.target.closest('a') : null
  if (!link?.href || !view.dom.contains(link)) return false
  window.open(link.href, link.target || '_blank', 'noopener')
  return true
}

/** a note's text as it is stored, in parts: one line of millions of characters (an image) in one part is not wrapped to the page */
const StoredText = memo(function StoredText({ text }: { text: string }): ReactNode {
  return (
    <pre className="note-stored" data-note-stored="">
      {text.match(/[^]{1,100000}/gu)}
    </pre>
  )
})

function NotePage(): ReactNode {
  const vs = useView((s) => s.vs)
  const space = vs ? activeSpace(vs) : undefined
  useSpaceTheme(space, vs?.systemDark ?? false)
  const [page, setPage] = useState<Shown>('loading')
  const [title, setTitle] = useState('')
  const [status, setStatus] = useState<'saved' | 'saving' | 'idle'>('idle')
  // the note changed elsewhere (in another window, or a command set its text) while this page held text not yet saved: the editor keeps
  // that text, autosave waits, and the person picks Keep Mine or Use Other Version
  const [conflict, setConflict] = useState(false)
  /** the text could not be kept as a new note (the page was to go with the question open) */
  const [copyFailed, setCopyFailed] = useState(false)
  const copying = useRef(false)
  /** the text is longer than a note is saved with: it stays here, and the note keeps what was saved last */
  const [tooLarge, setTooLarge] = useState(false)
  /** the images of the last paste, drop or pick that were not added, each with the reason */
  const [leftOut, setLeftOut] = useState<LeftOut[]>([])
  const [linking, setLinking] = useState(false)
  /** the note's text when the editor cannot display it: the page shows it as it is stored (null: the editor has it) */
  const [stored, setStored] = useState<string | null>(null)
  /** the editor does not hold the note, as its text is not loaded yet or cannot be displayed: it takes no edits, and the page sends no text */
  const notShown = useRef(true)
  /** a text of the note was on the page */
  const loaded = useRef(false)
  /** the name of the note came from main: with a text from elsewhere, or as a change of it, it is not older than the one in the answer */
  const named = useRef(false)
  const rev = useRef(0)
  /** edits made in the page, and how many of them the last accepted save held */
  const edits = useRef(0)
  const savedEdits = useRef(0)
  /** how many edits the last save of the page as it goes held, until it is answered: asked again, it makes no second copy */
  const goingEdits = useRef(-1)
  /** the other version while a conflict is shown */
  const other = useRef<string | null>(null)
  /** showOther, for a save that ends after the page was made anew */
  const leaveMine = useRef<() => void>(() => undefined)
  const titleRef = useRef('')
  const fileRef = useRef<HTMLInputElement>(null)

  const addImages = useRef<(view: EditorView, files: FileList | null | undefined) => boolean>(() => false)
  const editor = useEditor({
    // (until the text of the note is in it: show)
    editable: false,
    extensions: [
      StarterKit.configure({ link: false, heading: { levels: [1, 2, 3] } }),
      Link.configure({ autolink: true, linkOnPaste: true, openOnClick: false, defaultProtocol: 'https', HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer' } }),
      Image.configure({ allowBase64: true }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Placeholder.configure({ placeholder: 'Write something, paste a link or an image…' }),
      Markdown
    ],
    editorProps: {
      attributes: { class: 'note-prose', 'aria-label': 'Note' },
      handleClick: (view, _pos, event) => openLink(view, event),
      handlePaste: (view, event) => addImages.current(view, event.clipboardData?.files),
      handleDrop: (view, event) => addImages.current(view, (event as DragEvent).dataTransfer?.files)
    }
  })

  useEffect(() => {
    addImages.current = (view, files) => {
      if (!editor || notShown.current) return false
      setLeftOut([])
      return insertImages(view, [...(files ?? [])], () => NOTE_MAX_CHARS - editor.getMarkdown().length, (image) => setLeftOut((l) => [...l, image]))
    }
  }, [editor])

  const showConflict = useCallback((markdown: string, newRev: number | undefined): void => {
    other.current = markdown
    rev.current = newRev ?? rev.current
    markUnsaved(true)
    setTooLarge(false)
    setCopyFailed(false)
    setConflict(true)
  }, [])
  /**
   * send the text, with the revision it was typed on: main writes it only when that is still the latest one. going: the
   * page goes and can show no question, so a text that is not taken is kept as a new note
   */
  const save = useCallback(
    async (markdown: string, going = false): Promise<void> => {
      if (notShown.current || other.current !== null || (going && goingEdits.current === edits.current)) return
      setStatus('saving')
      const sent = edits.current
      if (going) goingEdits.current = sent
      await invoke('note.setContent', { docId: DOC_ID, markdown, baseRev: rev.current, page: PAGE, ...(going ? { going, title: titleRef.current } : {}) }).then((res) => {
        // the page went on to a text the editor cannot display: there is nothing here to ask about
        if (notShown.current) return
        const r = res as { ok?: boolean; rev?: number; markdown?: string; copied?: string; tooLarge?: boolean } | null
        if (r?.ok === false) {
          setStatus('idle')
          if (r.tooLarge && !r.copied) {
            if (other.current !== null) return
            markUnsaved(true)
            return setTooLarge(true)
          }
          // the note changed elsewhere first: the text here is kept, and the other version is offered beside it
          if (typeof r.markdown !== 'string' || (other.current !== null && (r.rev ?? 0) < rev.current)) return
          showConflict(r.markdown, r.rev)
          // the text is in a new note already, and nothing was typed since: the page shows the note as it is
          if (r.copied && edits.current === sent) leaveMine.current()
          return
        }
        if (r?.ok) {
          savedEdits.current = Math.max(savedEdits.current, sent)
          rev.current = Math.max(rev.current, r.rev ?? 0)
          if (other.current === null) {
            markUnsaved(false)
            setTooLarge(false)
          }
        }
        setStatus(r?.ok ? 'saved' : 'idle')
      }).finally(() => {
        if (going) goingEdits.current = -1
      })
    },
    [showConflict]
  )
  const saver = useMemo(() => debounce((markdown: string) => void save(markdown), SAVE_MS, MAX_SAVE_MS), [save])
  const titleSaver = useMemo(() => debounce((t: string) => void invoke('note.setTitle', { docId: DOC_ID, title: t, fromPage: true, page: PAGE }), 300, MAX_SAVE_MS), [])

  /** the note's text goes on the page: into the editor, or as it is stored when the editor cannot display it */
  const show = useCallback(
    (markdown: string): void => {
      if (!editor) return
      loaded.current = true
      setPage('shown')
      notShown.current = !putText(editor, markdown)
      editor.setEditable(!notShown.current, false)
      setStored(notShown.current ? markdown : null)
      if (!notShown.current) return
      // main refuses a save of this text from this page too
      void invoke('note.notShown', { docId: DOC_ID, rev: rev.current })
      // nothing typed here before is left to save, or to ask about
      saver.cancel()
      other.current = null
      savedEdits.current = edits.current
      markUnsaved(false)
      setConflict(false)
      setCopyFailed(false)
      setTooLarge(false)
      setLinking(false)
      setStatus('idle')
    },
    [editor, saver]
  )
  /** the note's own version is loaded into the editor: the page is a plain editor of the note again */
  const showOther = useCallback((): void => {
    if (!editor || other.current === null) return
    // a save still waiting holds the text being let go: it never goes out
    saver.cancel()
    show(other.current)
    other.current = null
    savedEdits.current = edits.current
    markUnsaved(false)
    setConflict(false)
    setCopyFailed(false)
    if (!notShown.current) setStatus('saved')
  }, [editor, saver, show])
  useEffect(() => {
    leaveMine.current = showOther
  }, [showOther])
  /**
   * the page goes with a conflict still open: the text here is kept as a new note, the note keeps the other version.
   * If the page stays (a quit called off), it then shows the note's own version, ready to edit; if the copy cannot be
   * made the text stays here with the question, and the page says so
   */
  const keepCopy = useCallback((): void => {
    if (other.current === null || copying.current || !editor) return
    copying.current = true
    const sent = edits.current
    const failed = (): void => {
      copying.current = false
      if (other.current !== null) setCopyFailed(true)
    }
    void invoke('note.new', { title: `${titleRef.current.trim() || UNTITLED} (your copy)`, markdown: editor.getMarkdown(), activate: false }).then((res) => {
      if (typeof res !== 'string' || !res) return failed()
      copying.current = false
      // typed on while the copy was made: that text is not in the copy, so the question stays
      if (edits.current === sent) showOther()
    }, failed)
  }, [editor, showOther])
  const keepMine = (): void => {
    if (!editor) return
    other.current = null
    markUnsaved(false)
    setConflict(false)
    setCopyFailed(false)
    saver.run(editor.getMarkdown())
    saver.flush()
  }
  const takeOther = (): void => showOther()

  // load the note, then follow changes made outside the page (in another window, or note.setContent from a command)
  useEffect(() => {
    if (!editor) return
    /**
     * the page is about to go: what is not saved yet is sent now, also what an unanswered save holds (it may be refused).
     * stay: it goes only when nothing is left unsaved, so the question stays, or comes up
     */
    const flush = async (stay = false): Promise<void> => {
      saver.cancel()
      titleSaver.flush()
      if (other.current !== null) {
        if (!stay) keepCopy()
      } else if (edits.current > savedEdits.current) await save(editor.getMarkdown(), !stay)
    }
    /** a text from elsewhere. One typed here and not saved yet is never replaced: the change is offered next to it instead */
    const take = (markdown: string, newRev: number | undefined): void => {
      saver.cancel()
      if (other.current !== null || edits.current > savedEdits.current) return showConflict(markdown, newRev)
      rev.current = newRev ?? rev.current
      show(markdown)
    }
    const off = onDocUpdated(DOC_ID, (u) => {
      // its tab or window closes, or swyr quits: the last edit is sent, then main is told
      if (u.flush) {
        const sent = flush(u.stay)
        const tell = (): void => void invoke('document.flushed', { docId: DOC_ID })
        if (u.stay) void sent.then(tell, tell)
        else tell()
        return
      }
      const name = u.title ?? (named.current ? undefined : u.storedTitle)
      if (typeof u.markdown === 'string') take(u.markdown, u.rev)
      // (a title typed here and not saved yet goes out in a moment, and is the later one)
      if (typeof name === 'string') {
        named.current = true
        if (!titleSaver.waiting()) setTitle(name)
      }
    })
    void invoke('note.get', { docId: DOC_ID }).then((d) => {
      // (undefined: an error, and no answer)
      const nd = d as (NoteDocument & { rev?: number }) | { unreadable: true } | null | undefined
      if (!nd || 'unreadable' in nd) {
        // a text that came from elsewhere before stays on the page
        if (!loaded.current) setPage(nd ? 'unreadable' : nd === null ? 'missing' : 'failed')
        return
      }
      if (!named.current) setTitle(nd.title)
      named.current = true
      // this text or a later one is on the page already
      if (loaded.current && (nd.rev ?? 0) <= rev.current) return
      take(nd.markdown, nd.rev ?? 0)
      if (!nd.markdown) editor.commands.focus('end')
    })
    const onUpdate = (): void => {
      if (notShown.current) return
      edits.current++
      saver.run(editor.getMarkdown())
    }
    editor.on('update', onUpdate)
    const leave = (): void => void flush()
    window.addEventListener('beforeunload', leave)
    return () => {
      off()
      editor.off('update', onUpdate)
      window.removeEventListener('beforeunload', leave)
      leave()
    }
  }, [editor, save, saver, titleSaver, keepCopy, showConflict, show])

  useEffect(() => {
    titleRef.current = title
    document.title = title.trim() || UNTITLED
  }, [title])

  if (page === 'unreadable' || page === 'failed') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center" data-unreadable="note">
        <StickyNote size={30} strokeWidth={1.8} />
        <h1 className="text-[20px] font-bold">this note could not be read</h1>
        <p className="max-w-[380px] text-[14px] leading-6">
          {page === 'failed' ? 'nothing in it was changed. reload this page to try once more.' : 'its file is still there, and the library lists it.'}
        </p>
      </div>
    )
  }

  if (!DOC_ID || page === 'missing') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center" data-missing="note">
        <StickyNote size={30} strokeWidth={1.8} />
        <h1 className="text-[20px] font-bold">This note no longer exists</h1>
        <p className="max-w-[380px] text-[14px] leading-6">It was deleted from the Library. Notes you close or archive are kept; only Delete removes them.</p>
      </div>
    )
  }

  return (
    <div className="note-page min-h-screen">
      <header className="note-head sticky top-0 z-10">
        <div className="mx-auto max-w-[760px] px-10 pt-10 pb-2">
          <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold">
            <StickyNote size={14} strokeWidth={2} />
            <span>Note</span>
            <span className="ml-auto tabular-nums" aria-live="polite" data-note-status="">
              {conflict || tooLarge ? 'Not saved' : status === 'saving' ? 'Saving…' : status === 'saved' ? 'Saved' : ''}
            </span>
          </div>
          {stored !== null && (
            <div className="mb-3 rounded-lg border border-[var(--card-border)] bg-[var(--card)] px-3 py-2 text-[13px] font-semibold" role="alert" data-note-not-shown="">
              this note could not be displayed as formatted text. it is shown as stored, unchanged, and cannot be edited here.
            </div>
          )}
          {tooLarge && (
            <div className="mb-3 rounded-lg border border-[var(--card-border)] bg-[var(--card)] px-3 py-2 text-[13px] font-semibold" role="alert" data-note-too-large="">
              This note is too large to save. Everything is still here, and the note keeps what was saved last. Take out what you added last, for example an image, and it
              saves again.
            </div>
          )}
          {leftOut.length > 0 && (
            <div className="mb-3 flex items-center gap-2 rounded-lg border border-[var(--card-border)] bg-[var(--card)] px-3 py-2 text-[13px]" role="alert" data-note-image-refused="">
              <span className="min-w-0 flex-1 font-semibold break-words">
                {leftOut.map((image, i) => (
                  <span key={i} className="block">
                    {image.name} was not added:{' '}
                    {image.why === 'large' ? 'the note would be too large to save. A note holds about 15 MB of images.' : 'the file could not be read.'}
                  </span>
                ))}
              </span>
              <button className="h-8 rounded-lg px-3 text-[13px] font-semibold hover:bg-[var(--select)]" onClick={() => setLeftOut([])}>
                OK
              </button>
            </div>
          )}
          {conflict && (
            <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--card-border)] bg-[var(--card)] px-3 py-2 text-[13px]" role="alert" data-note-conflict="">
              <span className="min-w-0 flex-1 font-semibold">This note changed somewhere else. Your text is still here and not saved.</span>
              {copyFailed && (
                <span className="w-full order-last font-semibold" data-note-copy-failed="">
                  A copy of your text could not be made. It is still here; choose Keep Mine or Use Other Version.
                </span>
              )}
              <button className="h-8 rounded-lg bg-[var(--fg)] px-3 text-[13px] font-semibold text-(color:--content)" onClick={keepMine}>
                Keep Mine
              </button>
              <button className="h-8 rounded-lg px-3 text-[13px] font-semibold hover:bg-[var(--select)]" onClick={takeOther}>
                Use Other Version
              </button>
            </div>
          )}
          <input
            className="note-title w-full bg-transparent text-[32px] font-bold leading-tight outline-none"
            value={title}
            readOnly={page !== 'shown'}
            placeholder={page === 'shown' ? UNTITLED : ''}
            aria-label="Title"
            onChange={(e) => {
              setTitle(e.target.value)
              titleSaver.run(e.target.value)
            }}
            onKeyDown={(e) => {
              if (isComposingKey(e)) return
              if (e.key === 'Enter' || e.key === 'ArrowDown') {
                e.preventDefault()
                editor?.commands.focus('start')
              }
            }}
          />
          {editor && stored === null && (
            <div className="mt-3" inert={page !== 'shown'}>
              <Toolbar editor={editor} onLink={() => setLinking((v) => !v)} onImage={() => fileRef.current?.click()} />
              {linking && <LinkField editor={editor} onDone={() => setLinking(false)} />}
            </div>
          )}
        </div>
      </header>
      <main className="mx-auto max-w-[760px] px-10 pt-4 pb-24">
        {stored !== null && <StoredText text={stored} />}
        <EditorContent editor={editor} hidden={stored !== null} />
      </main>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          // (the list is live: it empties with the field, so it is read first)
          if (editor) addImages.current(editor.view, e.target.files)
          e.target.value = ''
        }}
      />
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

startViewSync()
createRoot(document.getElementById('root')!).render(<NotePage />)
