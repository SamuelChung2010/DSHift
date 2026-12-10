/**
 * Voice input: click-to-record microphone capture, browser-side resampling to
 * the canonical 16 kHz mono PCM16 WAV, and a Host-proxied transcript.
 *
 * The recording never leaves the browser as a file and is never persisted. The
 * API key stays on the Host; this half only sees `{ configured, maxSeconds }`.
 */

const VOICE_FALLBACK_SECONDS = 120
const VOICE_FALLBACK_BYTES = 8 * 1024 * 1024
const VOICE_DEVICE_STORAGE = 'deepseek-chat.voice-device'

function voiceReadStoredDevice() {
  try {
    return typeof window === 'undefined' ? '' : (window.localStorage.getItem(VOICE_DEVICE_STORAGE) ?? '')
  } catch {
    return ''
  }
}

let voiceDeviceId = voiceReadStoredDevice()

/** Persist one input device choice; the empty id means the system default. */
function voiceSetDevice(deviceId) {
  voiceDeviceId = typeof deviceId === 'string' ? deviceId : ''
  try {
    if (typeof window === 'undefined') return
    if (voiceDeviceId === '') window.localStorage.removeItem(VOICE_DEVICE_STORAGE)
    else window.localStorage.setItem(VOICE_DEVICE_STORAGE, voiceDeviceId)
  } catch {
    // Storage is optional; the in-memory choice still applies.
  }
}

/**
 * List recordable inputs. Labels are only exposed after permission, so the
 * settings button requests a short stream before enumerating.
 */
async function voiceListInputs({ requestPermission = false } = {}) {
  if (typeof navigator === 'undefined' || navigator.mediaDevices === undefined
    || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
    return []
  }
  if (requestPermission) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    stream.getTracks().forEach(track => track.stop())
  }
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices.filter(device => device.kind === 'audioinput'
    && device.deviceId !== '' && device.deviceId !== 'default')
}

function formatVoiceClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** Encode mono float samples as the canonical WAV the Host validates. */
function encodeVoiceWave(samples) {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const text = (at, value) => {
    for (let index = 0; index < value.length; index += 1) bytes[at + index] = value.charCodeAt(index)
  }
  text(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 16000, true)
  view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Number.isFinite(samples[index]) ? Math.max(-1, Math.min(1, samples[index])) : 0
    view.setInt16(44 + index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true)
  }
  return bytes
}

class VoiceRecordingError extends Error {
  constructor(kind, cause) {
    super(kind, cause === undefined ? undefined : { cause })
    this.name = 'VoiceRecordingError'
    this.kind = kind
  }
}

function voiceMediaErrorKind(error) {
  const name = error?.name
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'permission'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'missing'
  if (name === 'NotReadableError' || name === 'AbortError') return 'busy'
  return 'unsupported'
}

function voicePickMimeType() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return ''
  return candidates.find(type => MediaRecorder.isTypeSupported(type)) ?? ''
}

/**
 * One microphone acquisition. Cancellation is idempotent and releases the
 * tracks and AudioContext even when the permission prompt settles later.
 */
class VoiceCapture {
  constructor(onInterrupt) {
    this.onInterrupt = onInterrupt
    this.stream = undefined
    this.recorder = undefined
    this.context = undefined
    this.analyser = undefined
    this.source = undefined
    this.levelData = undefined
    this.label = ''
    this.chunks = []
    this.disposed = false
    this.stopping = false
    this.interrupted = false
    this.onTrackEnded = () => this.interrupt()
  }

  async start(deviceId) {
    if (typeof window !== 'undefined' && window.isSecureContext === false) throw new VoiceRecordingError('insecure')
    if (typeof navigator === 'undefined' || navigator.mediaDevices === undefined
      || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new VoiceRecordingError('unsupported')
    }
    if (typeof MediaRecorder === 'undefined') throw new VoiceRecordingError('unsupported')
    const constraints = { echoCancellation: true, noiseSuppression: true, channelCount: 1 }
    if (typeof deviceId === 'string' && deviceId !== '') constraints.deviceId = { exact: deviceId }
    let stream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: constraints,
        video: false,
      })
    } catch (error) {
      throw new VoiceRecordingError(voiceMediaErrorKind(error), error)
    }
    if (this.disposed) {
      stream.getTracks().forEach(track => track.stop())
      throw new VoiceRecordingError('cancelled')
    }
    this.stream = stream
    this.label = stream.getAudioTracks()[0]?.label ?? ''
    const AudioContextClass = (typeof window !== 'undefined' && (window.AudioContext ?? window.webkitAudioContext)) || undefined
    if (AudioContextClass === undefined) {
      this.cancel()
      throw new VoiceRecordingError('unsupported')
    }
    try {
      this.context = new AudioContextClass()
      try {
        this.analyser = this.context.createAnalyser()
        this.analyser.fftSize = 512
        this.analyser.smoothingTimeConstant = 0.35
        this.source = this.context.createMediaStreamSource(stream)
        this.source.connect(this.analyser)
        this.levelData = new Float32Array(this.analyser.fftSize)
        if (this.context.state === 'suspended') void this.context.resume().catch(() => {})
      } catch {
        // A meter is optional; recording continues without it.
        this.analyser = undefined
        this.source = undefined
        this.levelData = undefined
      }
      const mimeType = voicePickMimeType()
      try {
        this.recorder = mimeType === '' ? new MediaRecorder(stream) : new MediaRecorder(stream, { mimeType })
      } catch {
        this.recorder = new MediaRecorder(stream)
      }
      this.recorder.ondataavailable = (event) => {
        if (!this.disposed && event.data?.size > 0) this.chunks.push(event.data)
      }
      this.recorder.onerror = () => this.interrupt()
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', this.onTrackEnded, { once: true })
      }
      this.recorder.start(500)
    } catch (error) {
      this.cancel()
      throw new VoiceRecordingError('unsupported', error)
    }
  }

  /** Current input loudness, scaled for a compact meter (0..1). */
  level() {
    if (this.analyser === undefined || this.levelData === undefined) return 0
    if (typeof this.analyser.getFloatTimeDomainData !== 'function') return 0
    this.analyser.getFloatTimeDomainData(this.levelData)
    let sum = 0
    for (let index = 0; index < this.levelData.length; index += 1) {
      const value = this.levelData[index]
      sum += value * value
    }
    return Math.min(1, Math.sqrt(sum / this.levelData.length) * 6)
  }

  interrupt() {
    if (this.disposed || this.stopping || this.interrupted) return
    this.interrupted = true
    try {
      this.onInterrupt?.('interrupted')
    } catch (error) {
      console.error('deepseek-chat: voice interrupt handler failed', error)
    }
    this.cancel()
  }

  stopTracks() {
    for (const track of this.stream?.getTracks() ?? []) {
      track.removeEventListener('ended', this.onTrackEnded)
      track.stop()
    }
    this.stream = undefined
  }

  /** Finish capture, resample to 16 kHz mono, and return WAV bytes. */
  async stop(maxSeconds) {
    const recorder = this.recorder
    const context = this.context
    if (recorder === undefined || context === undefined) {
      this.cancel()
      throw new VoiceRecordingError('empty')
    }
    this.stopping = true
    try {
      if (recorder.state === 'recording') {
        await new Promise((resolve, reject) => {
          recorder.onstop = () => resolve()
          recorder.onerror = () => reject(new VoiceRecordingError('interrupted'))
          try {
            recorder.stop()
          } catch (error) {
            reject(new VoiceRecordingError('interrupted', error))
          }
        })
      }
      this.stopTracks()
      const blob = new Blob(this.chunks, { type: recorder.mimeType || 'audio/webm' })
      if (blob.size === 0) throw new VoiceRecordingError('empty')
      let decoded
      try {
        decoded = await context.decodeAudioData(await blob.arrayBuffer())
      } catch (error) {
        throw new VoiceRecordingError('decode', error)
      }
      if (this.disposed) throw new VoiceRecordingError('cancelled')
      if (Number.isFinite(decoded.duration) && decoded.duration < 0.3) throw new VoiceRecordingError('empty')
      const seconds = Math.max(0.05, Math.min(decoded.duration, maxSeconds))
      const frames = Math.max(1, Math.floor(seconds * 16000))
      const OfflineContext = (typeof window !== 'undefined' && (window.OfflineAudioContext ?? window.webkitOfflineAudioContext)) || undefined
      if (OfflineContext === undefined) throw new VoiceRecordingError('unsupported')
      const offline = new OfflineContext(1, frames, 16000)
      const source = offline.createBufferSource()
      source.buffer = decoded
      source.connect(offline.destination)
      source.start()
      const rendered = await offline.startRendering()
      if (this.disposed) throw new VoiceRecordingError('cancelled')
      const samples = rendered.getChannelData(0)
      let peak = 0
      for (let index = 0; index < samples.length; index += 1) {
        const value = Math.abs(samples[index])
        if (value > peak) peak = value
      }
      // A dead input (wrong device, muted jack, or a virtual microphone)
      // otherwise reaches the service as silence and returns "no speech".
      if (peak < 0.0005) throw new VoiceRecordingError('silent')
      return encodeVoiceWave(samples)
    } finally {
      await this.dispose()
    }
  }

  /** Discard this capture and release its resources without waiting. */
  cancel() {
    if (this.disposed) return
    this.disposed = true
    this.stopping = true
    this.chunks = []
    try {
      if (this.recorder?.state === 'recording') this.recorder.stop()
    } catch {
      // The recorder may already be inactive.
    }
    this.stopTracks()
    this.recorder = undefined
    try { this.source?.disconnect() } catch { /* already disconnected */ }
    this.source = undefined
    this.analyser = undefined
    this.levelData = undefined
    const context = this.context
    this.context = undefined
    if (context !== undefined && context.state !== 'closed') {
      void context.close().catch(() => {})
    }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.stopTracks()
    this.recorder = undefined
    try { this.source?.disconnect() } catch { /* already disconnected */ }
    this.source = undefined
    this.analyser = undefined
    this.levelData = undefined
    const context = this.context
    this.context = undefined
    if (context !== undefined && context.state !== 'closed') {
      try {
        await context.close()
      } catch {
        // Tracks are already released; a close failure must not hide the result.
      }
    }
  }
}

let voiceGeneration = 0
let voiceCapture = null
let voiceRequest = null
let voiceTimer = 0
let voiceStartedAt = 0
let voiceSession = ''
let voiceCursor = 0
let voiceTarget = null
let voiceMaxSeconds = VOICE_FALLBACK_SECONDS
let voiceMaxBytes = VOICE_FALLBACK_BYTES

function voiceSet(value) {
  chatStore.set({ voice: value })
}

function voiceReset() {
  voiceClearTimer()
  voiceCapture = null
  voiceRequest = null
  voiceSession = ''
  voiceTarget = null
  voiceSet(null)
}

function voiceClearTimer() {
  if (voiceTimer !== 0) {
    clearInterval(voiceTimer)
    voiceTimer = 0
  }
}

function voiceSessionKey() {
  const state = chatStore.state
  return `${state.open ? 'chat' : 'agent'}:${state.activeId ?? 'new'}:${state.documents === true ? 'documents' : 'chat'}`
}

function voiceErrorForRecording(error) {
  const kind = error instanceof VoiceRecordingError ? error.kind : 'unsupported'
  const codes = {
    permission: 'permission',
    missing: 'missing',
    busy: 'busy',
    unsupported: 'unsupported',
    insecure: 'insecure',
    empty: 'empty',
    silent: 'silent',
    interrupted: 'interrupted',
    decode: 'decode',
    cancelled: 'cancelled',
  }
  return {
    code: codes[kind] ?? 'generic',
    message: error instanceof Error ? error.message : String(error),
  }
}

const VOICE_HOST_CODES = {
  ASR_NOT_CONFIGURED: 'not-configured',
  ASR_AUTH: 'api-auth',
  ASR_BALANCE: 'api-balance',
  ASR_BUSY: 'api-busy',
  ASR_TIMEOUT: 'api-timeout',
  ASR_NETWORK: 'api-network',
  ASR_INVALID_AUDIO: 'api-invalid',
  ASR_UNAVAILABLE: 'api-unavailable',
  ASR_EMPTY: 'api-empty',
  ABORTED: 'cancelled',
}

function voiceErrorForHost(error) {
  const code = error?.payload?.code
  return {
    code: VOICE_HOST_CODES[code] ?? 'generic',
    message: error instanceof Error ? error.message : String(error),
  }
}

function voiceErrorKey(code) {
  return {
    'permission': 'voicePermissionDenied',
    'missing': 'voiceMicMissing',
    'busy': 'voiceMicBusy',
    'unsupported': 'voiceUnsupported',
    'insecure': 'voiceInsecure',
    'too-large': 'voiceTooLarge',
    'empty': 'voiceEmpty',
    'silent': 'voiceSilent',
    'interrupted': 'voiceInterrupted',
    'decode': 'voiceApiInvalid',
    'not-configured': 'voiceNotConfigured',
    'api-auth': 'voiceApiAuth',
    'api-balance': 'voiceApiBalance',
    'api-busy': 'voiceApiBusy',
    'api-timeout': 'voiceApiTimeout',
    'api-network': 'voiceApiNetwork',
    'api-invalid': 'voiceApiInvalid',
    'api-unavailable': 'voiceApiUnavailable',
    'api-empty': 'voiceApiEmpty',
  }[code]
}

function voiceCanOpenSettings(code) {
  return code === 'not-configured' || code === 'api-auth' || code === 'api-balance'
    || code === 'silent' || code === 'missing'
}

function voiceMessage(t, voice) {
  const key = voiceErrorKey(voice.code)
  if (key !== undefined) return t(key)
  return t('voiceFailed', { message: voice.message || t('voiceApiEmpty') })
}

/** Discard the current recording or transcription and release the microphone. */
function voiceCancel() {
  voiceGeneration += 1
  voiceClearTimer()
  if (voiceRequest !== null) {
    try { voiceRequest.abort() } catch { /* already settled */ }
  }
  const capture = voiceCapture
  voiceCapture = null
  if (capture !== null) capture.cancel()
  voiceReset()
}

/** Insert a transcript at the live caret without replacing any existing text. */
function voiceInsert(text) {
  const target = voiceTarget
  const node = target !== null && target.isConnected !== false ? target : null
  const focused = node !== null && typeof document !== 'undefined' && document.activeElement === node
  const base = chatStore.state.draft
  let start = focused && typeof node.selectionStart === 'number' ? node.selectionStart : voiceCursor
  start = Math.max(0, Math.min(Number.isFinite(start) ? start : base.length, base.length))
  chatStore.set({ draft: `${base.slice(0, start)}${text}${base.slice(start)}` })
  if (node !== null) {
    const caret = start + text.length
    try {
      node.setSelectionRange(caret, caret)
      if (focused) node.focus()
    } catch {
      // The editor may have left the document after a conversation switch.
    }
  }
}

async function voiceStart(textareaRef) {
  const state = chatStore.state
  if (state.voice !== null && state.voice.phase !== 'error') return
  if (state.asr !== null && state.asr.configured === false) {
    voiceSet({ phase: 'error', code: 'not-configured', message: '', elapsed: 0 })
    return
  }
  const node = textareaRef?.current ?? null
  const draft = state.draft
  voiceMaxSeconds = Number.isFinite(state.asr?.maxSeconds) && state.asr.maxSeconds > 0
    ? Math.min(120, Math.floor(state.asr.maxSeconds))
    : VOICE_FALLBACK_SECONDS
  voiceMaxBytes = Number.isFinite(state.asr?.maxBytes) && state.asr.maxBytes > 0
    ? state.asr.maxBytes
    : VOICE_FALLBACK_BYTES
  const generation = ++voiceGeneration
  voiceSession = voiceSessionKey()
  voiceTarget = node
  voiceCursor = node !== null && typeof node.selectionStart === 'number'
    ? Math.min(node.selectionStart, draft.length)
    : draft.length
  voiceSet({ phase: 'requesting', code: '', message: '', elapsed: 0, deviceLabel: '', level: 0 })
  const capture = new VoiceCapture((kind) => {
    if (generation !== voiceGeneration) return
    if (chatStore.state.voice?.phase !== 'recording') return
    voiceGeneration += 1
    voiceClearTimer()
    voiceCapture = null
    voiceSet({ phase: 'error', code: kind, message: '', elapsed: 0 })
  })
  voiceCapture = capture
  try {
    await capture.start(voiceDeviceId)
  } catch (error) {
    if (generation !== voiceGeneration) {
      capture.cancel()
      return
    }
    voiceCapture = null
    const failure = voiceErrorForRecording(error)
    if (failure.code === 'cancelled') {
      voiceReset()
      return
    }
    voiceSet({ phase: 'error', ...failure, elapsed: 0 })
    return
  }
  if (generation !== voiceGeneration) {
    capture.cancel()
    return
  }
  voiceStartedAt = Date.now()
  voiceSet({ phase: 'recording', code: '', message: '', elapsed: 0, deviceLabel: capture.label, level: 0 })
  voiceTimer = setInterval(() => {
    if (generation !== voiceGeneration) return
    const current = chatStore.state.voice
    if (current === null || current.phase !== 'recording') return
    const elapsed = Math.min(voiceMaxSeconds, Math.floor((Date.now() - voiceStartedAt) / 1000))
    const level = capture.level()
    if (current.elapsed !== elapsed || Math.abs((current.level ?? 0) - level) >= 0.01) {
      chatStore.set({ voice: { ...current, elapsed, level } })
    }
    if (elapsed >= voiceMaxSeconds) void voiceStop()
  }, 100)
}

async function voiceStop() {
  const current = chatStore.state.voice
  const capture = voiceCapture
  if (current === null || current.phase !== 'recording' || capture === null) return
  const generation = voiceGeneration
  voiceClearTimer()
  voiceSet({ ...current, phase: 'transcribing' })
  let audio
  try {
    audio = await capture.stop(voiceMaxSeconds)
  } catch (error) {
    if (generation !== voiceGeneration) return
    voiceCapture = null
    const failure = voiceErrorForRecording(error)
    if (failure.code === 'cancelled') {
      voiceReset()
      return
    }
    voiceSet({ phase: 'error', ...failure, elapsed: 0 })
    return
  }
  if (generation !== voiceGeneration) return
  voiceCapture = null
  if (audio.byteLength > voiceMaxBytes) {
    voiceSet({ phase: 'error', code: 'too-large', message: '', elapsed: 0 })
    return
  }
  const request = new AbortController()
  voiceRequest = request
  try {
    const response = await hostFetch('/api/deepseek-chat/asr', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Blob([audio], { type: 'audio/wav' }),
      signal: request.signal,
    })
    const text = await response.text()
    let value = null
    try {
      value = JSON.parse(text)
    } catch {
      value = null
    }
    if (!response.ok) {
      const error = new Error(value?.error?.message || `HTTP ${response.status}`)
      error.payload = value?.error
      error.status = response.status
      throw error
    }
    if (generation !== voiceGeneration) return
    if (voiceSessionKey() !== voiceSession) {
      voiceReset()
      return
    }
    if (typeof value?.text !== 'string' || value.text.trim() === '') {
      voiceSet({ phase: 'error', code: 'api-empty', message: '', elapsed: 0 })
      return
    }
    voiceInsert(value.text.trim())
    voiceReset()
  } catch (error) {
    if (generation !== voiceGeneration) return
    if (request.signal.aborted || error?.name === 'AbortError') return
    let failure = voiceErrorForHost(error)
    if (failure.code === 'cancelled') {
      voiceReset()
      return
    }
    if (failure.code === 'generic' && error instanceof TypeError) {
      failure = { code: 'api-network', message: error.message }
    }
    voiceSet({ phase: 'error', ...failure, elapsed: 0 })
  } finally {
    if (voiceRequest === request) voiceRequest = null
  }
}

/** Recording, transcription, or failure feedback above the composer. */
function VoiceBanner() {
  const t = useT()
  const voice = useChat(state => state.voice)
  const open = useChat(state => state.open)
  const activeId = useChat(state => state.activeId)
  const documents = useChat(state => state.documents)
  const session = `${open ? 'chat' : 'agent'}:${activeId ?? 'new'}:${documents === true ? 'documents' : 'chat'}`
  const previousSession = React.useRef(session)
  React.useLayoutEffect(() => {
    if (previousSession.current === session) return
    previousSession.current = session
    voiceCancel()
  }, [session])
  React.useEffect(() => () => { voiceCancel() }, [])
  if (voice === null) return null
  const recording = voice.phase === 'recording'
  const error = voice.phase === 'error'
  const message = error ? voiceMessage(t, voice) : t(voice.phase === 'requesting' ? 'voiceRequesting' : voice.phase === 'recording' ? 'voiceRecording' : 'voiceTranscribing')
  const actionLabel = recording ? t('voiceStop') : error ? t('voiceClose') : t('voiceCancel')
  const deviceLabel = typeof voice.deviceLabel === 'string' ? voice.deviceLabel : ''
  const level = Math.max(0, Math.min(1, Number(voice.level) || 0))
  const action = () => {
    if (recording) void voiceStop()
    else voiceCancel()
  }
  return h('div', {
    className: cx('dsc-voice-banner', error && 'is-error'),
    role: 'status',
    'aria-live': 'polite',
  },
    recording
      ? h('span', { className: 'dsc-voice-dot', 'aria-hidden': 'true' })
      : error
        ? h(Icon, { name: 'warning', size: 14 })
        : h(Spinner, { size: 12 }),
    h('span', { className: 'dsc-voice-message', title: message }, message),
    recording && deviceLabel !== ''
      ? h('span', { className: 'dsc-voice-device', title: deviceLabel }, deviceLabel)
      : null,
    recording
      ? h('span', {
          className: 'dsc-voice-meter',
          role: 'meter',
          'aria-label': t('voiceInputLevel'),
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': Math.round(level * 100),
        }, h('span', { className: 'dsc-voice-meter-fill', style: { width: `${Math.round(level * 100)}%` } }))
      : null,
    recording
      ? h('span', { className: 'dsc-voice-timer' }, `${formatVoiceClock(voice.elapsed)} / ${formatVoiceClock(voiceMaxSeconds)}`)
      : null,
    h('div', { className: 'dsc-voice-actions' },
      error && voiceCanOpenSettings(voice.code)
        ? h('button', {
            type: 'button',
            className: 'dsc-voice-action',
            onClick: () => {
              voiceCancel()
              chatStore.set({ settingsOpen: true })
            },
          }, t('voiceSettings'))
        : null,
      recording
        ? h('button', {
            type: 'button',
            className: 'dsc-voice-action',
            onClick: voiceCancel,
          }, t('voiceCancel'))
        : null,
      h('button', { type: 'button', className: 'dsc-voice-action', onClick: action }, actionLabel),
    ),
  )
}

/** The composer microphone seat; one click starts, the next stops. */
function VoiceButton({ textareaRef }) {
  const t = useT()
  const voice = useChat(state => state.voice)
  const asr = useChat(state => state.asr)
  if (asr !== null && asr.enabled === false) return null
  const phase = voice?.phase ?? 'idle'
  const recording = phase === 'recording'
  const busy = phase === 'requesting' || phase === 'transcribing'
  const label = recording ? t('voiceStop') : busy ? t('voiceCancel') : t('voiceStart')
  return h('button', {
    type: 'button',
    className: cx('dsc-voice-button', recording && 'is-recording', busy && 'is-busy'),
    title: label,
    'aria-label': label,
    'aria-pressed': recording,
    onMouseDown: event => event.preventDefault(),
    onClick: () => {
      if (recording) {
        void voiceStop()
        return
      }
      if (busy) {
        voiceCancel()
        return
      }
      if (asr !== null && asr.configured === false) {
        voiceSet({ phase: 'error', code: 'not-configured', message: '', elapsed: 0 })
        return
      }
      void voiceStart(textareaRef)
    },
  }, busy
    ? h(Spinner, { size: 14 })
    : h(Icon, { name: recording ? 'stop' : 'microphone', size: 18 }))
}
