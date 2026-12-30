// Settings > Advanced: import a sidebar from another browser, export swyr data, reset settings.
import { useState, type ReactNode } from 'react'
import { Download, RotateCcw, Upload } from 'lucide-react'
import type { ImportSummary } from '@shared/types'
import { IMPORT_DEFAULT_PATH_HINT, IMPORT_FROM_LABEL } from '@shared/importer'
import { invoke } from '../../common/store'
import { Button, Row, Section } from './ui'

type ImportResult = (ImportSummary & { dryRun?: boolean }) | { error: string } | null

function plural(n: number, one: string, many = one + 's'): string {
  return `${n} ${n === 1 ? one : many}`
}

export function AdvancedPane({ spaces }: { spaces: boolean }): ReactNode {
  const [result, setResult] = useState<ImportResult>(null)
  const [busy, setBusy] = useState(false)
  const [exported, setExported] = useState<string | null>(null)
  const [imported, setImported] = useState<string | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)

  const runImport = async (): Promise<void> => {
    setBusy(true)
    try {
      setResult((await invoke('import.arc')) as ImportResult)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Section title="Import">
        <Row
          setting="import"
          label={IMPORT_FROM_LABEL}
          detail={
            <>
              Brings in your {spaces ? 'spaces, ' : ''}pinned tabs, folders and open tabs. lathe reads the file on this Mac only and never uploads it. The usual location is{' '}
              <code className="font-semibold">{IMPORT_DEFAULT_PATH_HINT}</code>.
            </>
          }
        >
          <Button kind="primary" disabled={busy} onClick={() => void runImport()}>
            <span className="flex items-center gap-1.5">
              <Upload size={14} /> {busy ? 'Importing…' : 'Choose File…'}
            </span>
          </Button>
        </Row>
        {result && 'error' in result && <Row label="Import failed" detail={result.error} />}
        {result && !('error' in result) && (
          <Row
            label="Imported"
            detail={`${spaces ? `${plural(result.spaces, 'space')}, ` : ''}${plural(result.pinned, 'pinned tab')}, ${plural(result.folders, 'folder')}, ${plural(result.today, 'Today tab')}${result.favorites ? `, ${plural(result.favorites, 'favorite')}` : ''}.${result.skipped ? ` ${plural(result.skipped, 'link')} could not be imported.` : ''}`}
          />
        )}
      </Section>

      <Section title="Your data">
        <Row setting="export" label="Export lathe data" detail={`Saves your ${spaces ? 'spaces, ' : ''}tabs, archive and settings as one JSON file.`}>
          <Button
            onClick={() =>
              void invoke('data.export').then((r) => {
                // (when it failed the window says why)
                setExported(typeof r === 'string' ? r : null)
              })
            }
          >
            <span className="flex items-center gap-1.5">
              <Download size={14} /> Export…
            </span>
          </Button>
        </Row>
        {exported && <Row label="Exported" detail={exported} />}
        <Row setting="importData" label="Import lathe data" detail={`Restores everything from a file Export lathe data saved. Your current ${spaces ? 'spaces, ' : ''}tabs and settings are replaced.`}>
          <Button
            onClick={() =>
              void invoke('data.import').then((r) => {
                if (r && typeof r === 'object') setImported('error' in r ? String((r as { error: unknown }).error) : `Restored from the file: ${(r as { cameIn: string }).cameIn}. ${(r as { leftOut: string }).leftOut}`.trim())
              })
            }
          >
            <span className="flex items-center gap-1.5">
              <Upload size={14} /> Import…
            </span>
          </Button>
        </Row>
        {imported && <Row label="Import" detail={imported} />}
        <Row setting="reset" label="Reset settings" detail={`Puts every setting and shortcut back to its default. ${spaces ? 'Spaces, tabs, extensions, Link Rules' : 'Tabs, extensions'} and Let other apps read web pages stay.`}>
          {confirmReset ? (
            <>
              <Button onClick={() => setConfirmReset(false)}>Cancel</Button>
              <Button
                kind="danger"
                onClick={() => {
                  setConfirmReset(false)
                  void invoke('settings.reset')
                }}
              >
                Reset
              </Button>
            </>
          ) : (
            <Button kind="danger" onClick={() => setConfirmReset(true)}>
              <span className="flex items-center gap-1.5">
                <RotateCcw size={14} /> Reset…
              </span>
            </Button>
          )}
        </Row>
      </Section>
    </>
  )
}
