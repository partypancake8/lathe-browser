// Static declarativeNetRequest rulesets (the manifest's declarative_net_request.rule_resources). Electron loads an
// extension without enabling the rulesets its manifest marks "enabled", so getEnabledRulesets answered [] and the
// rules were never in force. swyr keeps the set each extension should have, per profile, in the profile's own folder:
// the manifest's defaults when the extension is new or at a new version (as Chrome resets them on an update), else
// what the extension last chose with updateEnabledRulesets. The extension's preload (extensionApiWorld.ts) asks for
// that set once per run ('declarativeNetRequest.swyrStaticRulesets') and applies it through Chromium's own
// updateEnabledRulesets before the extension reads or changes its rulesets, and reports each change it makes
// ('declarativeNetRequest.swyrStaticRulesetsChanged').
import type { Session } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { apiHandler, hasPermission, type LibraryContext } from './common'

const FILE = 'swyr-static-rulesets.json'

interface Saved {
  version: string
  enabled: string[]
}

/** the ruleset ids a manifest declares, and those it enables by default */
export function manifestRulesets(manifest: unknown): { all: string[]; enabled: string[] } {
  const res = (manifest as { declarative_net_request?: { rule_resources?: unknown } } | undefined)?.declarative_net_request?.rule_resources
  const list = Array.isArray(res) ? res.filter((r): r is { id: string; enabled?: unknown } => typeof r === 'object' && r !== null && typeof (r as { id?: unknown }).id === 'string') : []
  return { all: list.map((r) => r.id), enabled: list.filter((r) => r.enabled === true).map((r) => r.id) }
}

export class StaticRulesets {
  private readonly saved = new Map<Session, Record<string, Saved>>()

  private file(ses: Session): string | null {
    const dir = ses.getStoragePath()
    return dir ? path.join(dir, FILE) : null
  }

  private load(ses: Session): Record<string, Saved> {
    let all = this.saved.get(ses)
    if (all) return all
    all = {}
    const f = this.file(ses)
    try {
      if (f) {
        const raw = JSON.parse(fs.readFileSync(f, 'utf8')) as unknown
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) all = raw as Record<string, Saved>
      }
    } catch {
      /* none saved yet */
    }
    this.saved.set(ses, all)
    return all
  }

  private save(ses: Session): void {
    const f = this.file(ses)
    if (!f) return
    try {
      fs.writeFileSync(f, JSON.stringify(this.saved.get(ses) ?? {}))
    } catch {
      /* the set is kept for this run */
    }
  }

  install(ctx: LibraryContext): void {
    const ses = ctx.session
    const mayUse = (ext: Electron.Extension): boolean => hasPermission(ext, 'declarativeNetRequest') || hasPermission(ext, 'declarativeNetRequestWithHostAccess')
    apiHandler(ctx.router, 'declarativeNetRequest.swyrStaticRulesets', (e) => {
      if (!mayUse(e.extension)) throw new Error('The declarativeNetRequest permission is required.')
      const { all, enabled } = manifestRulesets(e.extension.manifest)
      const saved = this.load(ses)[e.extension.id]
      const want = saved && saved.version === e.extension.version ? saved.enabled.filter((id) => all.includes(id)) : enabled
      return { enable: want, disable: all.filter((id) => !want.includes(id)) }
    })
    apiHandler(ctx.router, 'declarativeNetRequest.swyrStaticRulesetsChanged', (e, ids) => {
      if (!mayUse(e.extension)) throw new Error('The declarativeNetRequest permission is required.')
      const { all } = manifestRulesets(e.extension.manifest)
      const enabled = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && all.includes(id)) : []
      this.load(ses)[e.extension.id] = { version: e.extension.version, enabled }
      this.save(ses)
      return undefined
    })
  }
}
