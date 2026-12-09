import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatService } from '../lib/service.js'
import {
  ASR_MAX_SECONDS, asrKeyConfigured, resolveAsrKey, transcribeAsr, validateAsrWave,
} from '../lib/asr.js'

function wav(seconds = 1) {
  const samples = Math.round(16000 * seconds) * 2
  const bytes = Buffer.alloc(44 + samples)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(36 + samples, 4)
  bytes.write('WAVE', 8, 'ascii')
  bytes.write('fmt ', 12, 'ascii')
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 'ascii')
  bytes.writeUInt32LE(samples, 40)
  return new Uint8Array(bytes)
}

function credentialContext(key = 'sk-test') {
  return {
    logger: { warn() {}, info() {} },
    get(name) {
      if (name !== 'credentials') return undefined
      return {
        async resolve(ref) {
          if (key === undefined) return undefined
          return ref === 'DEEPSEEK_CHAT_API_KEY' ? { value: key } : undefined
        },
        async describe() { return { configured: key !== undefined } },
      }
    },
  }
}

test('WAV validation accepts only the canonical 16 kHz mono recording', () => {
  const seconds = validateAsrWave(wav(1))
  assert.equal(seconds, 1)
  assert.throws(() => validateAsrWave(wav(ASR_MAX_SECONDS + 1)), /120/)
  const broken = wav(1)
  broken[24] = 0
  assert.throws(() => validateAsrWave(broken), /WAV/)
})

test('API key resolution prefers the Chat key and reports configuration', async () => {
  const ctx = credentialContext()
  assert.equal(await asrKeyConfigured(ctx), true)
  assert.equal(await resolveAsrKey(ctx), 'sk-test')
  const saved = {
    chat: process.env.DEEPSEEK_CHAT_API_KEY,
    dsh: process.env.DEEPSEEK_API_KEY,
  }
  delete process.env.DEEPSEEK_CHAT_API_KEY
  delete process.env.DEEPSEEK_API_KEY
  try {
    const missing = credentialContext(null)
    assert.equal(await asrKeyConfigured(missing), false)
    await assert.rejects(resolveAsrKey(missing), error => error.code === 'ASR_NOT_CONFIGURED')
  } finally {
    if (saved.chat === undefined) delete process.env.DEEPSEEK_CHAT_API_KEY
    else process.env.DEEPSEEK_CHAT_API_KEY = saved.chat
    if (saved.dsh === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = saved.dsh
  }
})

test('one recording becomes one Bearer multipart request and one transcript', async () => {
  let seen
  const result = await transcribeAsr({
    audio: wav(1),
    key: 'sk-test',
    fetchImpl: async (url, init) => {
      seen = { url, init }
      return new Response(JSON.stringify({ text: ' 你好 ', duration_ms: 1000 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  assert.equal(seen.url, 'https://api.deepseek.com/v1/tools/asr')
  assert.equal(seen.init.headers.authorization, 'Bearer sk-test')
  assert.match(seen.init.headers['content-type'], /^multipart\/form-data; boundary=/)
  assert.match(Buffer.from(seen.init.body).toString('utf8'), /name="file"; filename="recording.wav"/)
  assert.equal(result.text, '你好')
  assert.equal(result.durationMs, 1000)
})

test('documented failure statuses become localised voice errors', async () => {
  const cases = [
    [401, 'ASR_AUTH'],
    [402, 'ASR_BALANCE'],
    [400, 'ASR_INVALID_AUDIO'],
    [429, 'ASR_BUSY'],
    [503, 'ASR_BUSY'],
    [504, 'ASR_TIMEOUT'],
  ]
  for (const [status, code] of cases) {
    await assert.rejects(transcribeAsr({
      audio: wav(1),
      key: 'sk-test',
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'no' } }), { status }),
    }), error => error.code === code, `HTTP ${status}`)
  }
})

test('the Host route validates one WAV and forwards it with the stored key', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chat-asr-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const routes = new Map()
  const ctx = {
    ...credentialContext('sk-host'),
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
  }
  const service = new ChatService(ctx, {})
  service.registerRoutes()
  await service.ready()
  const originalFetch = globalThis.fetch
  let seen
  globalThis.fetch = async (url, init) => {
    seen = { url, init }
    return new Response(JSON.stringify({ text: '语音', duration_ms: 500 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const response = await routes.get('/api/deepseek-chat/asr').fetch(new Request('http://127.0.0.1/api/deepseek-chat/asr', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: wav(0.5),
    }))
    const value = await response.json()
    assert.equal(response.status, 200)
    assert.equal(value.text, '语音')
    assert.equal(seen.url, 'https://api.deepseek.com/v1/tools/asr')
    assert.equal(seen.init.headers.authorization, 'Bearer sk-host')

    const invalid = await routes.get('/api/deepseek-chat/asr').fetch(new Request('http://127.0.0.1/api/deepseek-chat/asr', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Uint8Array([1, 2, 3]),
    }))
    const failure = await invalid.json()
    assert.equal(invalid.status, 400)
    assert.equal(failure.error.code, 'ASR_INVALID_AUDIO')
  } finally {
    globalThis.fetch = originalFetch
    await service.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await fs.rm(dir, { recursive: true, force: true })
  }
})
