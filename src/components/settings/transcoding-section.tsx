import { useEffect, useState } from 'react'
import { api, isLocalClient } from '@/lib/api'
import { Cpu, RefreshCw, Loader2 } from 'lucide-react'
import { Button } from '../ui/button'
import { toast } from '../ui/toast'
import type { ConvertSettings } from '@/lib/types'

// Encoder choice + quality for the background convert queue. Encoder probing
// runs server-side on first load; a refresh re-runs it (new hardware, driver
// update). Saving is host-only — LAN clients get the server's error on save.
export function ConvertSection() {
  const [settings, setSettings] = useState<ConvertSettings | null>(null)
  const [encoder, setEncoder] = useState('auto')
  const [quality, setQuality] = useState(19)
  const [softwareRungs, setSoftwareRungs] = useState(1)
  const [busy, setBusy] = useState<'loading' | 'probing' | 'saving' | null>('loading')

  const load = async (refresh = false) => {
    setBusy(refresh ? 'probing' : 'loading')
    try {
      const next = await api.getConvertSettings(refresh)
      setSettings(next)
      setEncoder(next.encoder)
      setQuality(next.quality)
      setSoftwareRungs(next.softwareRungs ?? 1)
    } catch (err) {
      toast(`Could not load convert settings: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  useEffect(() => { void load() }, [])

  const save = async () => {
    setBusy('saving')
    try {
      const result = await api.updateConvertSettings({ encoder, quality, softwareRungs })
      toast(`Convert settings saved — new jobs use ${result.encoder === 'libx264' ? 'software encoding' : result.encoder}`, 'success')
      await load()
    } catch (err) {
      toast(`Save failed: ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  const dirty = !!settings && (settings.encoder !== encoder
    || settings.quality !== quality
    || (settings.softwareRungs ?? 1) !== softwareRungs)

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <Cpu className="h-5 w-5 text-primary" />
        <h3 className="text-sm font-semibold text-foreground">Transcoding</h3>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">
        Encoder and quality for the convert-to-web-copy queue. Auto probes the host for NVENC / QSV / AMF / Media Foundation and uses the first that works; explicit picks fall back to software when the hardware is unavailable.
      </p>
      {busy === 'loading' ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Probing encoders…</div>
      ) : settings ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={encoder}
              onChange={e => setEncoder(e.target.value)}
              aria-label="Encoder"
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
            >
              {settings.encoders.map(option => (
                <option key={option.id} value={option.id} disabled={option.available === false}>
                  {option.label}{option.available === false ? ' — unavailable' : ''}
                </option>
              ))}
            </select>
            {/* Re-probing spends a GPU/CPU pass and is host-only; a LAN device
                would only get a 403 from it. */}
            {isLocalClient && (
              <button
                onClick={() => void load(true)}
                disabled={busy !== null}
                title="Re-probe available hardware encoders"
                className="flex items-center gap-1 rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground transition-smooth hover:border-primary hover:text-primary disabled:opacity-40"
              >
                <RefreshCw className={busy === 'probing' ? 'h-3 w-3 animate-spin' : 'h-3 w-3'} />
                Re-probe
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Quality
              <input
                type="range" min={14} max={32} step={1} value={quality}
                onChange={e => setQuality(Number(e.target.value))}
                className="w-40 accent-[var(--primary)]"
              />
              <span className="w-16 tabular-nums text-foreground">{quality} ({quality <= 18 ? 'high' : quality <= 23 ? 'balanced' : 'fast files'})</span>
            </label>
          </div>
          {/* The live-transcode ladder is the CPU bill of a software encoder:
              every tier is another realtime encode. One tier keeps a low-power
              NAS on top of real time, at the price of adaptive bitrate. */}
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Software quality tiers
              <select
                value={softwareRungs}
                onChange={e => setSoftwareRungs(Number(e.target.value))}
                aria-label="Software quality tiers"
                title="How many quality tiers a live transcode encodes on software (libx264)"
                className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:border-primary focus-visible:outline-none"
              >
                <option value={1}>1 — lowest CPU cost</option>
                <option value={2}>2 — balanced</option>
                <option value={3}>3 — full adaptive ladder</option>
              </select>
            </label>
            <span className="text-[11px] text-muted-foreground">
              Only applies to software encoding; hardware encoders always use the full ladder.
            </span>
          </div>
          <div>
            <Button size="sm" disabled={!dirty || busy !== null} onClick={() => void save()}>Save</Button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">Convert settings unavailable.</p>
      )}
    </section>
  )
}
