// Site Settings popover: ad blocking, styles, zoom, permissions, site data and extensions
// for the active site. Opened from the URL row (siteSettings.open), anchored under it.
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { AppWindow, Bell, ExternalLink, Blocks, Bug, Camera, ClipboardList, Clock, Keyboard, MapPin, Mic, Monitor, MousePointer2, Network, Paintbrush, Piano, ScreenShare, ShieldAlert, ShieldCheck, ShieldOff, Trash2, Type, ZoomIn } from 'lucide-react'
import type { SiteInfo, SitePermission, ViewState } from '@shared/types'
import { invoke } from '../common/store'
import { Favicon } from '../common/Favicon'
import '../pages/settings/settings.css'
import { Button, Toggle } from '../pages/settings/ui'

export const PERMISSION_LABELS: Record<SitePermission, { label: string; icon: typeof Camera; ask: string }> = {
  camera: { label: 'Camera', icon: Camera, ask: 'use your camera' },
  microphone: { label: 'Microphone', icon: Mic, ask: 'use your microphone' },
  notifications: { label: 'Notifications', icon: Bell, ask: 'show notifications' },
  location: { label: 'Location', icon: MapPin, ask: 'know your location' },
  clipboard: { label: 'Clipboard', icon: ClipboardList, ask: 'see text and images you copy' },
  midi: { label: 'MIDI devices', icon: Piano, ask: 'use your MIDI devices' },
  pointerLock: { label: 'Pointer lock', icon: MousePointer2, ask: 'hide and lock your pointer' },
  keyboardLock: { label: 'Keyboard lock', icon: Keyboard, ask: 'capture your keyboard' },
  idleDetection: { label: 'Idle detection', icon: Clock, ask: 'know when you are away' },
  windowManagement: { label: 'Window management', icon: Monitor, ask: 'manage windows on your displays' },
  localFonts: { label: 'Local fonts', icon: Type, ask: 'use the fonts on this Mac' },
  localNetwork: { label: 'Local network', icon: Network, ask: 'connect to devices on your network' },
  popups: { label: 'Pop-ups', icon: AppWindow, ask: 'open pop-ups' },
  screen: { label: 'Screen sharing', icon: ScreenShare, ask: 'share your screen' },
  debugger: { label: 'Debugger', icon: Bug, ask: 'control and read this tab with the debugger' },
  apps: { label: 'Open apps', icon: ExternalLink, ask: 'open apps on this Mac' }
}

/** the card frame shared by the toolbar popovers, under the site controls at the right end of the toolbar */
export function Popover({ width = 340, children, label }: { vs: ViewState; width?: number; children: ReactNode; label: string }): ReactNode {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') void invoke('overlay.close')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return (
    <div className="fixed inset-0" onMouseDown={(e) => e.target === e.currentTarget && invoke('overlay.close')}>
      <div
        role="dialog"
        aria-label={label}
        className="absolute flex max-h-[calc(100vh-60px)] flex-col overflow-hidden rounded-2xl border border-[var(--card-border)] bg-[var(--card)]"
        style={{ right: 10, top: 46, width, boxShadow: '0 18px 44px rgba(0,0,0,0.22), 0 0 0 1px rgba(0,0,0,0.03)' }}
      >
        {children}
      </div>
    </div>
  )
}

export function SiteHeader({ info, sub }: { info: Pick<SiteInfo, 'favicon' | 'host' | 'title' | 'url'>; sub?: ReactNode }): ReactNode {
  return (
    <div className="flex items-center gap-3 border-b border-[var(--card-border)] px-4 py-3.5">
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--select)]">
        <Favicon item={{ url: info.url, favicon: info.favicon }} size={20} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[15px] font-bold">{info.host || 'This page'}</div>
        <div className="truncate text-[12.5px] font-medium">{sub ?? info.title}</div>
      </div>
    </div>
  )
}

function Group({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }): ReactNode {
  return (
    <div className="border-b border-[var(--card-border)] px-4 py-3 last:border-b-0">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[11px] font-bold uppercase tracking-wide">{title}</span>
        {action}
      </div>
      {children}
    </div>
  )
}

function Line({ icon, label, detail, children }: { icon: ReactNode; label: ReactNode; detail?: ReactNode; children?: ReactNode }): ReactNode {
  return (
    <div className="flex min-h-[36px] items-center gap-2.5 py-1">
      <span className="flex w-5 shrink-0 justify-center">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-semibold">{label}</div>
        {detail && <div className="truncate text-[12px] font-medium">{detail}</div>}
      </div>
      {children}
    </div>
  )
}

/** bytes as people read them: 0 B, 12 KB, 3.4 MB, 120 GB */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return `${Math.max(0, Math.round(n || 0))} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n
  let i = -1
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000
    i++
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`
}

interface SiteStorage {
  cookies: number
  cookieBytes: number
  localStorageBytes: number
  usage: number
  quota: number
}

export function SiteSettings({ vs }: { vs: ViewState }): ReactNode {
  const [info, setInfo] = useState<SiteInfo | null>(null)
  const [storage, setStorage] = useState<SiteStorage | null>(null)
  const [showBlocked, setShowBlocked] = useState(false)
  const refresh = useCallback(() => {
    void invoke('siteSettings.info').then((r) => {
      if (r && typeof r === 'object') setInfo(r as SiteInfo)
    })
    void invoke('siteSettings.storage').then((r) => setStorage(r && typeof r === 'object' ? (r as SiteStorage) : null))
  }, [])
  // refetch after every state broadcast (toggles, zoom, recorded permissions)
  useEffect(() => refresh(), [vs, refresh])
  // a blocker starting again answers within a few seconds; nothing else in the window changes meanwhile
  const retrying = info?.requestBlocking === 'retrying'
  useEffect(() => {
    if (!retrying) return
    const t = window.setInterval(refresh, 700)
    return () => window.clearInterval(t)
  }, [retrying, refresh])
  const run = (command: string, payload?: unknown): void => void invoke(command, payload).then(refresh)

  if (!info) return <Popover vs={vs} label="Site Settings"><div className="px-4 py-6 text-[13px]">Loading…</div></Popover>
  if (!info.web) {
    return (
      <Popover vs={vs} label="Site Settings">
        <SiteHeader info={info} sub="lathe page" />
        <div className="px-4 py-4 text-[13px]">Site settings are available on web pages.</div>
      </Popover>
    )
  }
  const isFile = info.url.startsWith('file:')
  const zoomPct = Math.round(Math.pow(1.2, info.zoom) * 100)
  const perms = (Object.keys(info.permissions) as SitePermission[]).filter((p) => PERMISSION_LABELS[p] && p !== 'apps')
  const appLinks = info.appLinks ?? []
  const frames = (info.frames ?? []).filter((f) => f.scheme || (f.permission && PERMISSION_LABELS[f.permission]))
  const answers = perms.length + appLinks.length + frames.length
  const blocking = info.adblockEnabled && !info.adblockAllowed
  return (
    <Popover vs={vs} label="Site Settings">
      <SiteHeader info={info} sub={isFile ? info.title || 'Local file' : info.certificateException ? 'Not secure: certificate not valid' : info.url.startsWith('https:') ? 'Secure connection' : 'Not secure'} />
      <div className="min-h-0 overflow-y-auto">
        {info.certificateException && (
          <Group title="Security">
            <Line icon={<ShieldAlert size={16} strokeWidth={1.9} />} label="Certificate warnings are off for this site" detail="You chose to proceed despite an invalid certificate. Until lathe quits.">
              <Button onClick={() => run('cert.revoke', { url: info.url })} data-testid="site-cert-revoke">
                Turn back on
              </Button>
            </Line>
          </Group>
        )}
        {!isFile && (
          <Group title="Ad blocking">
            {info.adblockEnabled && info.requestBlocking ? (
              <Line
                icon={<ShieldOff size={16} strokeWidth={1.9} />}
                label={info.requestBlocking === 'failed' ? 'Off: failed to start' : 'Starting the blocker…'}
                detail="Ads and trackers are not blocked in this profile"
              >
                {info.requestBlocking === 'failed' && (
                  <Button onClick={() => run('adblock.retry')} data-testid="site-blocker-retry">
                    Retry
                  </Button>
                )}
              </Line>
            ) : (
              <Line
                icon={<ShieldCheck size={16} strokeWidth={1.9} />}
                label="Block ads and trackers"
                detail={!info.adblockEnabled ? 'The ad blocker is off in Settings' : `${info.blockedCount} blocked on this page`}
              >
                <Toggle
                  label={blocking ? 'Allow ads on this site' : 'Block ads on this site'}
                  on={blocking}
                  onChange={(v) => (info.adblockEnabled ? run('siteSettings.setAdblock', { allow: !v }) : run('adblock.toggle', { enabled: true }))}
                />
              </Line>
            )}
            {(info.blocked?.length ?? 0) > 0 && (
              <>
                <button className="mt-0.5 text-[12px] font-semibold text-[var(--accent)]" data-testid="site-blocked-toggle" onClick={() => setShowBlocked(!showBlocked)}>
                  {showBlocked ? 'Hide what was blocked' : 'Show what was blocked'}
                </button>
                {showBlocked && (
                  <ul className="mt-1 max-h-[180px] overflow-y-auto text-[12px]" data-testid="site-blocked-list" aria-label="Blocked on this page">
                    {info.blocked!.map((b) => (
                      <li key={b.host} className="flex justify-between gap-2 py-0.5" title={b.urls.slice(0, 20).join('\n')} data-blocked-host={b.host}>
                        <span className="truncate font-medium">{b.host}</span>
                        <span className="shrink-0">{b.count}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </Group>
        )}
        <Group
          title="Styles"
          action={
            <button className="rounded-md px-1.5 py-0.5 text-[12px] font-semibold text-[var(--accent)] hover:bg-[var(--select)]" onClick={() => run('style.panel', { show: true })}>
              {info.styles.length ? 'Edit' : 'New style'}
            </button>
          }
        >
          {info.styles.length === 0 ? (
            <Line icon={<Paintbrush size={16} strokeWidth={1.9} />} label="No styles for this site" detail="Change colors, fonts or hide elements" />
          ) : (
            info.styles.map((s) => (
              <Line key={s.id} icon={<Paintbrush size={16} strokeWidth={1.9} />} label={s.hostPattern} detail={describeStyle(s)}>
                <Toggle label={s.enabled ? 'Turn style off' : 'Turn style on'} on={s.enabled} onChange={(v) => run('style.toggle', { id: s.id, enabled: v })} />
              </Line>
            ))
          )}
        </Group>
        <Group title="Zoom">
          <Line icon={<ZoomIn size={16} strokeWidth={1.9} />} label={`${zoomPct}%`} detail={zoomPct === 100 ? 'Actual size' : isFile ? 'Zoomed for this file' : 'Zoomed for this site'}>
            <Button onClick={() => run('zoom.out')} title="Zoom out" aria-label="Zoom out">−</Button>
            <Button onClick={() => run('zoom.in')} title="Zoom in" aria-label="Zoom in">+</Button>
            <Button disabled={info.zoom === 0} onClick={() => run('zoom.reset')} aria-label="Reset zoom">Reset</Button>
          </Line>
        </Group>
        <Group
          title="Permissions"
          action={
            answers > 0 && (
              <button className="rounded-md px-1.5 py-0.5 text-[12px] font-semibold text-[var(--accent)] hover:bg-[var(--select)]" onClick={() => run('siteSettings.resetPermissions', { origin: info.origin })}>
                Reset all
              </button>
            )
          }
        >
          {answers === 0 ? (
            <div className="py-1.5 text-[13px] font-medium">This site has not asked for any permissions. lathe asks you the first time it does.</div>
          ) : (
            perms.map((p) => {
              const meta = PERMISSION_LABELS[p]
              const Icon = meta.icon
              const allowed = info.permissions[p] === 'allow'
              const set = (value: 'allow' | 'deny' | null): void => run('siteSettings.setPermission', { origin: info.origin, permission: p, value })
              return (
                <Line key={p} icon={<Icon size={16} strokeWidth={1.9} />} label={meta.label} detail={allowed ? 'Allowed' : 'Blocked'}>
                  <Toggle label={allowed ? `Block ${meta.label.toLowerCase()}` : `Allow ${meta.label.toLowerCase()}`} on={allowed} onChange={(v) => set(v ? 'allow' : 'deny')} />
                  <Button onClick={() => set(null)} title="Forget this decision; the site asks again next time" aria-label={`Reset ${meta.label.toLowerCase()} permission`}>
                    Reset
                  </Button>
                </Line>
              )
            })
          )}
          {appLinks.map(({ scheme, decision }) => {
            const allowed = decision === 'allow'
            const set = (value: 'allow' | 'deny' | null): void => run('siteSettings.setAppLink', { origin: info.origin, scheme, value })
            return (
              <Line key={`app:${scheme}`} icon={<ExternalLink size={16} strokeWidth={1.9} />} label={`Open ${scheme}: links`} detail={allowed ? 'Allowed after a click' : 'Blocked'}>
                <Toggle label={allowed ? `Block ${scheme} links` : `Allow ${scheme} links`} on={allowed} onChange={(v) => set(v ? 'allow' : 'deny')} />
                <Button onClick={() => set(null)} title="Forget this decision; the site asks again next time" aria-label={`Reset ${scheme} links`}>
                  Reset
                </Button>
              </Line>
            )
          })}
          {frames.map((f) => {
            const Icon = f.permission ? PERMISSION_LABELS[f.permission].icon : ExternalLink
            const what = f.permission ? PERMISSION_LABELS[f.permission].label : `Open ${f.scheme}: links`
            return (
              // both names in full: they are what tells one row from another
              <div key={`${f.page} ${f.site} ${f.permission ?? f.scheme}`} className="flex min-h-[36px] items-center gap-2.5 py-1" data-testid="site-frame">
                <span className="flex w-5 shrink-0 justify-center">
                  <Icon size={16} strokeWidth={1.9} />
                </span>
                <div className="min-w-0 flex-1 break-words">
                  <div className="text-[13px] font-semibold">
                    {what} for {f.siteName}
                  </div>
                  <div className="text-[12px] font-medium">
                    {f.decision === 'allow' ? 'Allowed' : 'Blocked'} when shown inside {f.pageName}
                  </div>
                </div>
                <Button
                  onClick={() => run('siteSettings.removeFrame', { site: f.site, page: f.page, permission: f.permission, scheme: f.scheme })}
                  title="Forget this decision; the site asks again there next time"
                  aria-label={`Remove ${what.toLowerCase()} for ${f.siteName} when shown inside ${f.pageName}`}
                >
                  Remove
                </Button>
              </div>
            )
          })}
        </Group>
        {!isFile && (
          <Group title="This site">
            <Line
              icon={<Trash2 size={16} strokeWidth={1.9} />}
              label="Clear cookies and site data for this site"
              detail={
                storage ? (
                  <span data-testid="site-storage">
                    {`Uses ${formatBytes(storage.usage + storage.localStorageBytes + storage.cookieBytes)} · ${storage.cookies} ${storage.cookies === 1 ? 'cookie' : 'cookies'}`}
                    {storage.quota > 0 ? ` · limit ${formatBytes(storage.quota)}` : ''}
                  </span>
                ) : undefined
              }
            >
              <Button kind="danger" onClick={() => run('siteSettings.clearData')} aria-label="Clear cookies and site data">
                Clear
              </Button>
            </Line>
          </Group>
        )}
        <Group title="Extensions with access">
          {info.extensions.length === 0 ? (
            <div className="py-1.5 text-[13px] font-medium">No extensions in this profile.</div>
          ) : (
            info.extensions.map((e) => (
              <Line
                key={e.id}
                icon={e.iconDataUrl ? <img src={e.iconDataUrl} alt="" width={16} height={16} className="h-4 w-4 rounded-[3px]" /> : <Blocks size={16} strokeWidth={1.9} />}
                label={e.name}
                detail="Can read and change this site"
              />
            ))
          )}
        </Group>
      </div>
    </Popover>
  )
}

export function describeStyle(s: { colors: { bg?: string; fg?: string; accent?: string }; font?: string; fontScale?: number; css: string; js: string; hiddenSelectors: string[] }): string {
  const parts: string[] = []
  if (s.colors.bg || s.colors.fg || s.colors.accent) parts.push('colors')
  if (s.font) parts.push(s.font)
  if (s.fontScale && s.fontScale !== 1) parts.push(`${Math.round(s.fontScale * 100)}% text`)
  if (s.hiddenSelectors.length) parts.push(`${s.hiddenSelectors.length} hidden`)
  if (s.css.trim()) parts.push('CSS')
  if (s.js.trim()) parts.push('JS')
  return parts.join(' · ') || 'Empty style'
}
