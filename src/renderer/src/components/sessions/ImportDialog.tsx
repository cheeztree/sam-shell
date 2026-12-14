import { useEffect, useState } from 'react'
import type { ImportCandidate, SavedState } from '@shared/ipc'
import { cleanIpcError } from '../../state/library'

const SOURCE: Record<ImportCandidate['source'], { title: string; folder: string }> = {
  'ssh-config': { title: 'OpenSSH (~/.ssh/config)', folder: 'Importate/ssh config' },
  putty: { title: 'PuTTY', folder: 'Importate/PuTTY' },
  winscp: { title: 'WinSCP', folder: 'Importate/WinSCP' },
  mobaxterm: { title: 'MobaXterm', folder: 'Importate/MobaXterm' }
}

/** How to get the sessions out of a program on another PC (menu names are the programs' own). */
const EXPORT_HELP: { source: ImportCandidate['source']; program: string; steps: string[]; note: string }[] = [
  {
    source: 'mobaxterm',
    program: 'MobaXterm',
    steps: [
      'Apri la scheda "Sessions" nella barra a sinistra.',
      'Clic destro su "User sessions" → "Export all sessions to file".',
      'Salva il file .mxtsessions e caricalo qui sotto.'
    ],
    note: 'Puoi anche esportare una sola cartella, con il clic destro sulla cartella.'
  },
  {
    source: 'winscp',
    program: 'WinSCP',
    steps: [
      'Apri la finestra di accesso (Login).',
      'Premi "Tools" (Strumenti) → "Export/Backup configuration".',
      'Salva il file .ini e caricalo qui sotto.'
    ],
    note: 'Il file può contenere le password salvate: cancellalo dopo l\'importazione.'
  }
]

/** Sessions with the same user, host and port are imported once. */
const endpoint = (c: ImportCandidate): string => `${c.username}@${c.host.toLowerCase()}:${c.port}`

const authLabel = (c: ImportCandidate): string =>
  c.auth.type === 'key' ? `chiave ${c.auth.privateKeyPath.split(/[\\/]/).pop()}` : c.auth.type === 'agent' ? 'agent' : 'password'

export function ImportDialog({ onClose, onDone }: { onClose: () => void; onDone: (state: SavedState, count: number) => void }): React.JSX.Element {
  const [items, setItems] = useState<ImportCandidate[] | null>(null)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    window.workbench.invoke('import:scan').then(
      (found) => {
        setItems(found)
        // The same server saved in more than one program: only the first is ticked.
        const first = new Map<string, number>()
        found.forEach((c, i) => first.has(endpoint(c)) || first.set(endpoint(c), i))
        setPicked(new Set(found.map((c, i) => (c.exists || first.get(endpoint(c)) !== i ? -1 : i)).filter((i) => i >= 0)))
      },
      (err) => setError(cleanIpcError(err))
    )
  }, [])

  const loadFile = async (): Promise<void> => {
    if (!items) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const found = await window.workbench.invoke('import:file')
      if (found) {
        const same = (a: ImportCandidate, b: ImportCandidate): boolean => a.source === b.source && a.name === b.name && a.folder === b.folder && endpoint(a) === endpoint(b)
        const fresh = found.filter((c) => !items.some((o) => same(o, c)))
        const taken = new Set(items.map(endpoint))
        const next = new Set(picked)
        fresh.forEach((c, i) => {
          if (!c.exists && !taken.has(endpoint(c))) next.add(items.length + i)
          taken.add(endpoint(c))
        })
        setItems([...items, ...fresh])
        setPicked(next)
        setNotice(fresh.length ? `Dal file: ${fresh.length === 1 ? '1 sessione aggiunta' : `${fresh.length} sessioni aggiunte`} all'elenco.` : 'Nel file non ci sono sessioni SSH che non siano già in elenco.')
      }
    } catch (err) {
      setError(cleanIpcError(err))
    }
    setBusy(false)
  }

  const toggle = (i: number): void =>
    setPicked((s) => {
      const n = new Set(s)
      if (n.has(i)) n.delete(i)
      else n.add(i)
      return n
    })

  const apply = async (): Promise<void> => {
    if (!items) return
    setBusy(true)
    try {
      const chosen = items.filter((_, i) => picked.has(i))
      onDone(await window.workbench.invoke('import:apply', chosen), new Set(chosen.map(endpoint)).size)
    } catch (err) {
      setError(cleanIpcError(err))
      setBusy(false)
    }
  }

  const groups = (['ssh-config', 'putty', 'winscp', 'mobaxterm'] as const).map((src) => ({
    src,
    rows: (items ?? []).map((c, i) => ({ c, i })).filter((x) => x.c.source === src)
  }))

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div className="modal import-dialog">
        <h2>Importa sessioni</h2>
        {!items && !error && <p className="dim">Ricerca in ~/.ssh/config, PuTTY, WinSCP e MobaXterm…</p>}
        {items && items.length === 0 && <p>Non ho trovato sessioni da importare: né in ~/.ssh/config né tra le sessioni SSH di PuTTY, WinSCP e MobaXterm.</p>}
        {groups
          .filter((g) => g.rows.length)
          .map((g) => (
            <div key={g.src} className="import-group">
              <div className="import-group-head">
                <b>{SOURCE[g.src].title}</b>
                <span className="dim"> → cartella "{SOURCE[g.src].folder}"</span>
              </div>
              {g.rows.map(({ c, i }) => (
                <label key={i} className={`check import-row ${c.exists ? 'dim' : ''}`} title={c.exists ? 'Esiste già una sessione con questo utente, host e porta' : undefined}>
                  <input type="checkbox" checked={picked.has(i)} disabled={c.exists} onChange={() => toggle(i)} />
                  <span className="import-name">{c.folder ? `${c.folder}/${c.name}` : c.name}</span>
                  <span className="dim import-meta">
                    {c.username ? `${c.username}@` : ''}
                    {c.host}
                    {c.port !== 22 ? `:${c.port}` : ''} · {authLabel(c)}
                    {c.exists ? ' · già presente' : ''}
                  </span>
                </label>
              ))}
            </div>
          ))}
        {items && (
          <div className="import-help">
            <b>Sessioni su un altro PC, o non trovate?</b>
            <span className="dim small">Esportale in un file e caricalo qui: bastano pochi clic.</span>
            {EXPORT_HELP.map((h) => (
              <details key={h.source} open={!items.some((c) => c.source === h.source)}>
                <summary>Come esportare da {h.program}</summary>
                <ol>
                  {h.steps.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
                <span className="dim small">{h.note}</span>
              </details>
            ))}
            <button type="button" disabled={busy} onClick={() => void loadFile()}>
              Carica il file esportato…
            </button>
            {notice && <span className="small">{notice}</span>}
          </div>
        )}
        {error && <div className="error">{error}</div>}
        <p className="dim small">Le password non vengono importate: si inseriscono alla prima connessione o modificando la sessione.</p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            Annulla
          </button>
          <button type="button" className="primary" disabled={busy || picked.size === 0} onClick={() => void apply()}>
            Importa{picked.size ? ` (${picked.size})` : ''}
          </button>
        </div>
      </div>
    </div>
  )
}
