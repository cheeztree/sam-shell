import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PromptRequest } from '@shared/ipc'
import { SessionManager } from '../src/main/SessionManager'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { startTestServer, type TestServer } from './helpers/testServer'

let dir: string
let server: TestServer

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sshwb-save-'))
  server = await startTestServer()
})
afterAll(async () => {
  await server.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Connects typing `password` at the prompt; returns what was saved and whether the box was offered. */
async function login(password: string, save: boolean) {
  const saved: string[] = []
  let offered: boolean | undefined
  const manager = new SessionManager(() => {}, new KnownHostsStore(join(dir, 'known_hosts.json')), async (req) => {
    const r = req as Omit<Extract<PromptRequest, { kind: 'password' }>, 'id'>
    if (r.kind !== 'password') return { kind: 'confirm', accept: true }
    offered = r.canSave
    return { kind: 'text', value: password, save }
  })
  const opts = { host: '127.0.0.1', port: server.port, username: 'tester', auth: { type: 'password' as const } }
  const ok = await manager.connect(opts, async (p) => void saved.push(p)).then(
    () => true,
    () => false
  )
  manager.disconnectAll()
  return { ok, saved, offered }
}

describe('"Salva la password" at the prompt', () => {
  it('saves only when asked and only after a successful login', async () => {
    expect(await login('secret', true)).toEqual({ ok: true, saved: ['secret'], offered: true })
    expect(await login('secret', false)).toEqual({ ok: true, saved: [], offered: true })
    expect(await login('wrong', true)).toEqual({ ok: false, saved: [], offered: true })
  })
})
