import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { ImportCandidate, SavedAuth } from '@shared/ipc'

export type Candidate = Omit<ImportCandidate, 'exists'>

// ---------------------------------------------------------------------------
// ~/.ssh/config
// ---------------------------------------------------------------------------

interface Block {
  patterns: string[]
  options: [string, string[]][]
}

/** Split a config line into keyword + arguments ("Key value", "Key=value", quoted args). */
function tokenize(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  let has = false
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted
      has = true
    } else if (!quoted && (ch === ' ' || ch === '\t' || (ch === '=' && out.length === 0))) {
      if (has) out.push(cur)
      cur = ''
      has = false
    } else if (!quoted && ch === '#' && !has) {
      break
    } else {
      cur += ch
      has = true
    }
  }
  if (has) out.push(cur)
  return out
}

function globToRegExp(glob: string): RegExp {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${re}$`, 'i')
}

/** OpenSSH Host matching: any positive pattern matches and no negated one does. */
function hostMatches(patterns: string[], alias: string): boolean {
  let ok = false
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (globToRegExp(p.slice(1)).test(alias)) return false
    } else if (globToRegExp(p).test(alias)) ok = true
  }
  return ok
}

export interface SshConfigEnv {
  home: string
  localUser: string
  /** Contents of an Include'd file (absolute path), or null if missing. */
  readFile: (path: string) => Promise<string | null>
  /** Files matching a glob in Include (only '*' / '?' in the last path segment). */
  glob: (pattern: string) => Promise<string[]>
  exists: (path: string) => boolean
}

async function parseBlocks(text: string, env: SshConfigEnv, depth: number, blocks: Block[]): Promise<void> {
  let current = blocks.at(-1)!
  for (const raw of text.split(/\r?\n/)) {
    const t = tokenize(raw.trim())
    if (!t.length) continue
    const key = t[0].toLowerCase()
    const args = t.slice(1)
    if (key === 'host') {
      current = { patterns: args, options: [] }
      blocks.push(current)
    } else if (key === 'match') {
      // Match conditions aren't evaluated: its options apply to nobody.
      current = { patterns: [], options: [] }
      blocks.push(current)
    } else if (key === 'include' && depth < 8) {
      for (const a of args) {
        const p = expandTilde(a, env.home)
        const abs = isAbsolute(p) ? p : join(env.home, '.ssh', p)
        const files = /[*?]/.test(basename(abs)) ? await env.glob(abs) : [abs]
        for (const f of files) {
          const inc = await env.readFile(f)
          if (inc !== null) await parseBlocks(inc, env, depth + 1, blocks)
        }
        current = blocks.at(-1)!
      }
    } else {
      current.options.push([key, args])
    }
  }
}

const expandTilde = (p: string, home: string): string => (p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? join(home, p.slice(2)) : p)

export async function parseSshConfig(text: string, env: SshConfigEnv): Promise<Candidate[]> {
  // Options before the first Host line apply to every host.
  const blocks: Block[] = [{ patterns: ['*'], options: [] }]
  await parseBlocks(text, env, 0, blocks)

  const aliases: string[] = []
  for (const b of blocks) for (const p of b.patterns) if (!/[*?!]/.test(p) && !aliases.includes(p)) aliases.push(p)

  const out: Candidate[] = []
  for (const alias of aliases) {
    // First obtained value wins (IdentityFile accumulates).
    const opts = new Map<string, string>()
    const identities: string[] = []
    for (const b of blocks) {
      if (!hostMatches(b.patterns, alias)) continue
      for (const [k, args] of b.options) {
        if (!args.length) continue
        if (k === 'identityfile') identities.push(args[0])
        else if (!opts.has(k)) opts.set(k, args[0])
      }
    }
    const hostName = (opts.get('hostname') ?? alias).replace(/%h/g, alias)
    const port = Number(opts.get('port') ?? 22) || 22
    const user = opts.get('user') ?? env.localUser
    const expand = (p: string): string =>
      expandTilde(p, env.home)
        .replace(/%d/g, env.home)
        .replace(/%u/g, env.localUser)
        .replace(/%r/g, user)
        .replace(/%h/g, hostName)
        .replace(/%%/g, '%')
    const ids = identities.map(expand).filter((p) => p.toLowerCase() !== 'none')
    let auth: SavedAuth
    const key = ids.find(env.exists) ?? ids[0] ?? defaultKeys(env).find(env.exists)
    if (key) auth = { type: 'key', privateKeyPath: key }
    else if (opts.get('identityagent') || opts.get('forwardagent') === 'yes') auth = { type: 'agent', agent: 'auto' }
    else auth = { type: 'password' }
    out.push({ source: 'ssh-config', name: alias, host: hostName, port, username: user, auth })
  }
  return out
}

const defaultKeys = (env: SshConfigEnv): string[] => ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((k) => join(env.home, '.ssh', k))

export function nodeSshConfigEnv(): SshConfigEnv {
  const home = homedir()
  return {
    home,
    localUser: userInfo().username,
    readFile: (p) => fs.readFile(p, 'utf8').catch(() => null),
    glob: async (pattern) => {
      const dir = dirname(pattern)
      const re = globToRegExp(basename(pattern))
      const names = await fs.readdir(dir).catch(() => [] as string[])
      return names.filter((n) => re.test(n)).sort().map((n) => join(dir, n))
    },
    exists: (p) => existsSync(p)
  }
}

export async function scanSshConfig(env = nodeSshConfigEnv()): Promise<Candidate[]> {
  const text = await env.readFile(join(env.home, '.ssh', 'config'))
  return text === null ? [] : parseSshConfig(text, env)
}

// ---------------------------------------------------------------------------
// PuTTY (HKCU\Software\SimonTatham\PuTTY\Sessions)
// ---------------------------------------------------------------------------

const PUTTY_KEY = 'HKCU\\Software\\SimonTatham\\PuTTY\\Sessions'

/** PuTTY and WinSCP store names (and WinSCP also values) %XX-encoded. */
function unescapeName(enc: string): string {
  try {
    // WinSCP marks UTF-8 text with an encoded BOM.
    return decodeURIComponent(enc).replace(/^\uFEFF/, '')
  } catch {
    return enc
  }
}

/** Sessions (name → lowercase value name → value) in the output of `reg query <key>\Sessions /s`. */
function parseRegSessions(output: string): Map<string, Map<string, string>> {
  const sessions = new Map<string, Map<string, string>>()
  let cur: Map<string, string> | null = null
  for (const line of output.split(/\r?\n/)) {
    if (/^HKEY_/i.test(line)) {
      const i = line.toLowerCase().indexOf('\\sessions\\')
      cur = i >= 0 ? new Map() : null
      if (cur) sessions.set(unescapeName(line.slice(i + '\\sessions\\'.length).trim()), cur)
      continue
    }
    const m = /^\s+(\S+)\s+(REG_\w+)\s*(.*)$/.exec(line)
    if (!m || !cur) continue
    const [, name, type, value] = m
    cur.set(name.toLowerCase(), type === 'REG_DWORD' ? String(parseInt(value, 16)) : value.trim())
  }
  return sessions
}

/** Output of `reg query`, or '' if the key doesn't exist (program never used) or not on Windows. */
function regQuery(args: string[]): Promise<string> {
  if (process.platform !== 'win32') return Promise.resolve('')
  return new Promise((resolve) => {
    execFile('reg', ['query', ...args], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : stdout))
  })
}

/** Parse the output of `reg query <PUTTY_KEY> /s`. */
export function parsePuttyReg(output: string): Candidate[] {
  const sessions = parseRegSessions(output)

  const out: Candidate[] = []
  for (const [name, v] of sessions) {
    if (name === 'Default Settings') continue
    const protocol = (v.get('protocol') ?? 'ssh').toLowerCase()
    if (protocol !== 'ssh') continue
    let host = v.get('hostname') ?? ''
    let user = v.get('username') ?? ''
    const at = host.lastIndexOf('@')
    if (at > 0) {
      user = user || host.slice(0, at)
      host = host.slice(at + 1)
    }
    if (!host) continue
    const port = Number(v.get('portnumber')) || 22
    const keyFile = v.get('publickeyfile') ?? ''
    const auth: SavedAuth = keyFile ? { type: 'key', privateKeyPath: keyFile } : { type: 'password' }
    out.push({ source: 'putty', name, host, port, username: user, auth })
  }
  return out
}

export async function scanPutty(): Promise<Candidate[]> {
  return parsePuttyReg(await regQuery([PUTTY_KEY, '/s']))
}

// ---------------------------------------------------------------------------
// WinSCP (registry, or WinSCP.ini for portable installations)
// ---------------------------------------------------------------------------

const WINSCP_KEY = 'HKCU\\Software\\Martin Prikryl\\WinSCP 2\\Sessions'

/** FSProtocol: 0 = SCP, 1 and 2 = SFTP; the rest (FTP, WebDAV, S3) isn't SSH. */
const WINSCP_SSH = ['0', '1', '2']

function winscpCandidates(sessions: Map<string, Map<string, string>>): Candidate[] {
  const out: Candidate[] = []
  for (const [fullName, v] of sessions) {
    if (fullName === 'Default Settings' || v.get('isworkspace') === '1') continue
    if (!WINSCP_SSH.includes(v.get('fsprotocol') || '1')) continue
    const host = unescapeName(v.get('hostname') ?? '')
    if (!host) continue
    // "Folder/Sub/Name"
    const parts = fullName.split('/')
    const name = parts.pop()!
    const keyFile = unescapeName(v.get('publickeyfile') ?? '')
    const auth: SavedAuth = keyFile ? { type: 'key', privateKeyPath: keyFile } : { type: 'password' }
    out.push({
      source: 'winscp',
      name,
      folder: parts.join('/'),
      host,
      port: Number(v.get('portnumber')) || 22,
      username: unescapeName(v.get('username') ?? ''),
      auth
    })
  }
  return out
}

export const parseWinScpReg = (output: string): Candidate[] => winscpCandidates(parseRegSessions(output))

function parseIni(text: string): [string, [string, string][]][] {
  const sections: [string, [string, string][]][] = []
  for (const line of text.split(/\r?\n/)) {
    const head = /^\[(.*)\]\s*$/.exec(line)
    if (head) sections.push([head[1], []])
    else {
      const eq = line.indexOf('=')
      if (eq > 0) sections.at(-1)?.[1].push([line.slice(0, eq), line.slice(eq + 1)])
    }
  }
  return sections
}

export function parseWinScpIni(text: string): Candidate[] {
  const sessions = new Map<string, Map<string, string>>()
  for (const [section, values] of parseIni(text)) {
    if (!section.startsWith('Sessions\\')) continue
    sessions.set(unescapeName(section.slice('Sessions\\'.length)), new Map(values.map(([k, v]) => [k.toLowerCase(), v])))
  }
  return winscpCandidates(sessions)
}

/** Ini files are UTF-8 or, in older programs such as MobaXterm, the Windows ANSI code page. */
async function readIni(path: string): Promise<string | null> {
  const data = await fs.readFile(path).catch(() => null)
  if (!data) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return new TextDecoder('windows-1252').decode(data)
  }
}

export async function scanWinScp(): Promise<Candidate[]> {
  const found = parseWinScpReg(await regQuery([WINSCP_KEY, '/s']))
  if (found.length) return found
  const dirs = [process.env.APPDATA, ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles].map((d) => d && join(d, 'WinSCP'))]
  for (const dir of dirs) {
    if (!dir) continue
    const text = await readIni(join(dir, 'WinSCP.ini'))
    if (text !== null) return parseWinScpIni(text)
  }
  return []
}

// ---------------------------------------------------------------------------
// MobaXterm (MobaXterm.ini)
// ---------------------------------------------------------------------------

const MOBA_KEY = 'HKCU\\Software\\Mobatek\\MobaXterm'

/** Session types (first field) that are SSH: 0 = SSH, 7 = SFTP. */
const MOBA_SSH = ['0', '7']

/** MobaXterm writes the characters that have a meaning in its ini as words. */
const mobaUnescape = (s: string): string =>
  s
    .replace(/__PIPE__/g, '|')
    .replace(/__PERCENT__/g, '%')
    .replace(/__DBLQUO__/g, '"')
    .replace(/__PTVIRG__/g, ';')
    .replace(/__DIEZE__/g, '#')

export interface MobaEnv {
  home: string
  /** Drive MobaXterm runs from, e.g. "C:". */
  drive: string
}

/**
 * [Bookmarks], [Bookmarks_1]… are one folder each (SubRep). A session is
 * "Name=#icon#type%host%port%user%…%privateKey(15th field)%…#terminal settings#…".
 */
export function parseMobaIni(text: string, env: MobaEnv): Candidate[] {
  const expand = (p: string): string =>
    p
      .replace(/_ProfileDir_/g, () => env.home)
      .replace(/_MyDocuments_/g, () => join(env.home, 'Documents'))
      .replace(/_DesktopDir_/g, () => join(env.home, 'Desktop'))
      .replace(/_CurrentDrive_:?/g, () => env.drive)

  const out: Candidate[] = []
  for (const [section, values] of parseIni(text)) {
    if (!/^Bookmarks(_\d+)?$/.test(section)) continue
    const folder = mobaUnescape(values.find(([k]) => k === 'SubRep')?.[1] ?? '').replace(/\\/g, '/')
    for (const [name, value] of values) {
      const m = /^\s*#\d+#([^#]*)/.exec(value)
      if (!m) continue
      const [type, host = '', port, user = '', ...rest] = m[1].split('%')
      if (!MOBA_SSH.includes(type) || !host) continue
      // SFTP sessions have a different layout after the user name: only SSH ones give the key.
      const keyFile = type === '0' ? expand(mobaUnescape(rest[10] ?? '')) : ''
      const auth: SavedAuth = keyFile ? { type: 'key', privateKeyPath: keyFile } : { type: 'password' }
      out.push({
        source: 'mobaxterm',
        name: mobaUnescape(name),
        folder,
        host: mobaUnescape(host),
        port: Number(port) || 22,
        // "<default>" = no user name in the session.
        username: user === '<default>' ? '' : mobaUnescape(user),
        auth
      })
    }
  }
  return out
}

/** A file exported by the user: MobaXterm's .mxtsessions (or MobaXterm.ini), or a WinSCP.ini. */
export function parseExportedSessions(text: string, env: MobaEnv): Candidate[] {
  if (/^\[Bookmarks(_\d+)?\]/m.test(text)) return parseMobaIni(text, env)
  if (/^\[(Sessions\\|Configuration)/m.test(text)) return parseWinScpIni(text)
  throw new Error('Il file non è un\'esportazione di MobaXterm (.mxtsessions) né di WinSCP (.ini)')
}

export async function readExportedSessions(path: string): Promise<Candidate[]> {
  if ((await fs.stat(path)).size > 20 * 1024 * 1024) throw new Error('File troppo grande per essere un file di sessioni')
  const text = await readIni(path)
  if (text === null) throw new Error('Non riesco a leggere il file')
  return parseExportedSessions(text, { home: homedir(), drive: /^[a-z]:/i.exec(path)?.[0] ?? 'C:' })
}

export async function scanMobaXterm(): Promise<Candidate[]> {
  // The registry remembers the ini in use, also for the portable edition.
  const last = /LastIniPath\s+REG_SZ\s+(.+)/.exec(await regQuery([MOBA_KEY, '/v', 'LastIniPath']))?.[1].trim()
  const home = homedir()
  const paths = [last, process.env.APPDATA && join(process.env.APPDATA, 'MobaXterm', 'MobaXterm.ini'), join(home, 'Documents', 'MobaXterm', 'MobaXterm.ini')]
  for (const path of paths) {
    if (!path) continue
    const text = await readIni(path)
    if (text !== null) return parseMobaIni(text, { home, drive: /^[a-z]:/i.exec(path)?.[0] ?? 'C:' })
  }
  return []
}
