/**
 * Document tasks executed by the official Agent Runtime.
 *
 * The Chat Host owns only the wiring: it creates (or resumes) one Agent Session
 * inside the shared `Documents` workspace, sends one prompt confined to the
 * conversation's subfolder, follows the durable session events for progress, and
 * reports the files that landed there. Document creation, editing, conversion and
 * rendering stay in the official Office skills, Office tools and Office Kit.
 */

import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { buildArtifactPrompt } from './prompt.js'
import {
  documentsRoot, ensureConversationRoot, ensureWorkspace, findConversationRoot, listDocuments,
  listUploads, readMeta, writeMeta,
} from './workspace.js'

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
/** How long an unanswered approval may hold the task before Chat gives up. */
const APPROVAL_WAIT_MS = 60 * 1000
const PRESET_ID = 'artifacts'
/** The single Harness workspace every document Session is grouped under. */
const WORKSPACE_TITLE = 'Documents'

class ArtifactError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Map one Agent tool name to the progress row it advances. */
function stepForTool(name) {
  if (name === 'skill') return 'skills'
  if (name === 'present') return 'deliver'
  if (name === 'office_convert' || name === 'office_recalculate') return 'convert'
  if (name === 'office_render') return 'check'
  if (name === 'write' || name === 'edit' || name === 'apply_patch' || name === 'bash'
    || name === 'pwsh' || name === 'run_code') return 'write'
  return null
}

function textOfMessage(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
    .trim()
}

function addUsage(total, usage) {
  if (usage === null || typeof usage !== 'object') return total
  total.inputTokens += Number(usage.inputTokens) || 0
  total.outputTokens += Number(usage.outputTokens) || 0
  return total
}

function presentedRelPath(sessionRoot, taskRoot, value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(sessionRoot, value)
    const relative = path.relative(taskRoot, absolute)
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null
    return relative.split(path.sep).join('/')
  } catch {
    return null
  }
}

export class ArtifactService {
  constructor({ ctx, logger, baseDir, timeoutMs }) {
    this.ctx = ctx
    this.logger = logger
    this.baseDir = baseDir
    this.timeoutMs = timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  hostService(name) {
    try {
      return this.ctx.get?.(name) ?? this.ctx[name]
    } catch {
      return undefined
    }
  }

  /** Whether this Host can run a document task at all. */
  capability() {
    return {
      enabled: this.hostService('sessionController') !== undefined,
      preview: this.hostService('officeKit') !== undefined,
    }
  }

  /** The shared Documents workspace root (the Agent Session cwd). */
  sessionRoot() {
    return documentsRoot(this.baseDir)
  }

  /** The conversation's existing subfolder, for read-only routes. */
  async existingTaskRoot(conversationId) {
    return findConversationRoot(this.sessionRoot(), conversationId)
  }

  /** Ensure and return this conversation's subfolder inside Documents. */
  async taskRootFor(conversationId, title) {
    const { root } = await ensureConversationRoot(this.sessionRoot(), conversationId, title)
    return root
  }

  /**
   * Register the shared `Documents` Harness workspace on first use. A Host
   * without a workspace registry still gets the shared directory, just without
   * the Agent-side grouping.
   */
  async ensureDocumentsWorkspace() {
    const root = this.sessionRoot()
    await mkdir(root, { recursive: true })
    const registry = this.hostService('workspaceRegistry')
    if (registry === undefined || typeof registry.create !== 'function') return { root }
    try {
      const workspace = await registry.create(root, WORKSPACE_TITLE)
      return { root: typeof workspace?.path === 'string' ? workspace.path : root, workspace }
    } catch (error) {
      this.logger.warn?.(
        'deepseek-chat: could not register the Documents workspace',
        error instanceof Error ? error.message : error,
      )
      return { root }
    }
  }

  /** Resolve the dedicated preset, falling back to the ordinary Agent preset. */
  async presetId() {
    const presets = this.hostService('agentPresets')
    if (presets === undefined || typeof presets.resolve !== 'function') return undefined
    for (const id of [PRESET_ID, 'standard']) {
      try {
        const preset = await presets.resolve(id)
        if (preset?.broken === undefined || preset.broken === null) return id
      } catch {
        // Try the next identity.
      }
    }
    return undefined
  }

  /** Reuse the conversation's Session, or create one inside Documents. */
  async ensureSession({ root, taskRoot, title, locale, workspace }) {
    const controller = this.hostService('sessionController')
    if (controller === undefined) throw new ArtifactError('UNAVAILABLE', 'Host 没有可用的 Agent 会话服务。')
    const meta = await readMeta(taskRoot)
    if (typeof meta.sessionId === 'string' && meta.sessionId !== '') {
      try {
        await controller.state({ sessionId: meta.sessionId })
        return { sessionId: meta.sessionId, reused: true }
      } catch {
        // The Session is gone; create a fresh one below.
      }
    }
    const preset = await this.presetId()
    let created
    try {
      created = await controller.create({
        ...(workspace === undefined ? { cwd: root } : { workspaceId: workspace.id }),
        ...(preset === undefined ? {} : { agentPreset: preset }),
      })
    } catch (error) {
      throw new ArtifactError(
        'CREATE_FAILED',
        `无法创建文档 Agent 会话：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new ArtifactError('CREATE_FAILED', 'Agent 会话服务没有返回会话 id。')
    }
    await writeMeta(taskRoot, {
      ...meta,
      sessionId,
      preset: created.agentPreset ?? null,
      workspace: workspace?.id ?? null,
      updatedAt: Date.now(),
    })
    if (typeof title === 'string' && title.trim() !== '') {
      const label = (locale === 'en' ? 'Documents · ' : '文档 · ') + title.trim()
      try {
        await controller.rename({ sessionId, title: label.slice(0, 80) })
      } catch (error) {
        this.logger.warn?.(
          'deepseek-chat: could not rename the document session',
          error instanceof Error ? error.message : error,
        )
      }
    }
    return { sessionId, reused: false }
  }

  /**
   * Run one document task to completion.
   *
   * @param request - conversation, user text, locale, optional title and signal.
   * @param onUpdate - progress callback receiving the current artifact state.
   * @returns status, final text, workspace files and token usage.
   */
  async run({ conversationId, text, locale = 'zh', title, signal, onUpdate = () => {} }) {
    const controller = this.hostService('sessionController')
    if (controller === undefined) throw new ArtifactError('UNAVAILABLE', 'Host 没有可用的 Agent 会话服务。')
    const sessionRoot = this.sessionRoot()
    const taskRoot = await this.taskRootFor(conversationId, title)
    await ensureWorkspace(taskRoot)
    const uploads = await listUploads(taskRoot)
    const files = await listDocuments(taskRoot)
    const documents = await this.ensureDocumentsWorkspace()
    const { sessionId, reused } = await this.ensureSession({
      root: documents.root,
      taskRoot,
      title,
      locale,
      workspace: documents.workspace,
    })
    const prompt = buildArtifactPrompt({
      text,
      taskDir: path.basename(taskRoot),
      uploads,
      files,
      locale,
    })
    const task = {
      status: 'running',
      steps: [{ id: 'prepare', state: 'done' }, { id: 'write', state: 'active' }],
      files: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      text: '',
      sessionId,
    }
    if (!reused) task.steps = [{ id: 'prepare', state: 'active' }]
    const emit = () => onUpdate({
      status: task.status,
      steps: task.steps.map(step => ({ ...step })),
      files: task.files.map(file => ({ ...file })),
      usage: { ...task.usage },
      text: task.text,
    })
    const complete = async (status, options = {}) => {
      task.text = options.text ?? task.text
      const produced = await listDocuments(taskRoot)
      const presented = options.presented ?? []
      task.files = produced.map((file) => ({
        ...file,
        presented: presented.some(value => presentedRelPath(sessionRoot, taskRoot, value) === file.relPath),
      }))
      return this.finish(task, status, { locale, ...options })
    }

    const followAbort = new AbortController()
    let externalAbort = false
    let timedOut = false
    let approvalBlocked = false
    let endReason = null
    let lastText = ''
    const presented = []
    const callSteps = new Map()
    let approvalTimer = null

    const cancelTurn = () => {
      Promise.resolve(controller.cancel({ sessionId })).catch(() => {})
    }
    const onAbort = () => {
      externalAbort = true
      followAbort.abort()
      cancelTurn()
    }
    if (signal.aborted) externalAbort = true
    else signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      followAbort.abort()
      cancelTurn()
    }, this.timeoutMs)

    const nextStep = (id, state) => {
      if (id === null) return
      for (const step of task.steps) {
        if (step.state === 'active') step.state = 'done'
      }
      const existing = task.steps.find(step => step.id === id)
      if (existing) existing.state = state
      else task.steps.push({ id, state })
    }

    try {
      const iterator = controller.follow(
        { address: { kind: 'session', sessionId }, activate: true },
        followAbort.signal,
      )[Symbol.asyncIterator]()
      const opening = await iterator.next()
      if (opening.done || opening.value?.type !== 'snapshot') {
        throw new ArtifactError('FOLLOW_FAILED', '无法订阅文档 Agent 会话。')
      }
      if (externalAbort) {
        await iterator.return?.()
        return await complete('cancelled')
      }
      await controller.prompt({
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, AbortSignal.timeout(60_000))
      nextStep('write', 'active')
      emit()
      for (;;) {
        const next = await iterator.next()
        if (next.done) break
        const frame = next.value
        if (frame?.type !== 'event') continue
        const event = frame.event
        const data = event?.data ?? {}
        if (event.type === 'turn/start') {
          nextStep('write', 'active')
          emit()
        } else if (event.type === 'tool/call') {
          const step = stepForTool(data.name)
          if (step !== null) {
            nextStep(step, 'active')
            callSteps.set(data.callId, step)
            emit()
          }
        } else if (event.type === 'tool/result') {
          const step = callSteps.get(data.message?.toolCallId)
          if (step !== undefined && data.message?.isError === true) {
            const existing = task.steps.find(item => item.id === step)
            if (existing) existing.state = 'error'
            emit()
          }
        } else if (event.type === 'assistant/message') {
          const messageText = textOfMessage(data.message)
          if (messageText !== '') lastText = messageText
          addUsage(task.usage, data.usage)
          task.text = lastText
          emit()
        } else if (event.type === 'deliverables/presented') {
          for (const file of Array.isArray(data.files) ? data.files : []) presented.push(file?.path)
        } else if (event.type === 'approval/asked') {
          nextStep('approve', 'active')
          emit()
          if (approvalTimer === null) {
            approvalTimer = setTimeout(() => {
              approvalBlocked = true
              followAbort.abort()
              cancelTurn()
            }, APPROVAL_WAIT_MS)
          }
        } else if (event.type === 'approval/decided') {
          if (approvalTimer !== null) {
            clearTimeout(approvalTimer)
            approvalTimer = null
          }
          const approveStep = task.steps.find(step => step.id === 'approve')
          if (approveStep !== undefined && approveStep.state === 'active') approveStep.state = 'done'
        } else if (event.type === 'turn/end') {
          endReason = data.reason ?? null
          break
        }
      }
      await iterator.return?.()
    } catch (error) {
      if (timedOut) {
        return await complete('error', { error: locale === 'en' ? 'The task timed out.' : '文档任务超时。' })
      }
      if (externalAbort) return await complete('cancelled')
      return await complete('error', {
        error: error instanceof ArtifactError ? error.message : (error instanceof Error ? error.message : String(error)),
      })
    } finally {
      clearTimeout(timer)
      if (approvalTimer !== null) clearTimeout(approvalTimer)
      signal.removeEventListener('abort', onAbort)
      followAbort.abort()
    }

    if (approvalBlocked) return await complete('needs-approval')
    if (externalAbort) return await complete('cancelled')
    if (timedOut) {
      return await complete('error', { error: locale === 'en' ? 'The task timed out.' : '文档任务超时。' })
    }
    const kind = endReason?.kind ?? 'interrupted'
    if (kind !== 'completed') {
      const reason = kind === 'error'
        ? (endReason?.error?.message ?? (locale === 'en' ? 'The document agent failed.' : '文档 Agent 执行失败。'))
        : kind === 'max-tokens'
          ? (locale === 'en' ? 'The task hit the output limit.' : '文档任务达到输出上限。')
          : (locale === 'en' ? 'The document agent stopped before finishing.' : '文档 Agent 提前结束。')
      return await complete(kind === 'aborted' ? 'cancelled' : 'error', { error: reason, presented })
    }
    for (const step of task.steps) step.state = 'done'
    task.text = lastText
    return await complete('done', { presented })
  }

  finish(task, status, { locale = 'zh', error = '' }) {
    task.status = status
    if (error !== '') task.error = error
    // No progress row may keep spinning after the task has settled.
    for (const step of task.steps) {
      if (step.state !== 'active') continue
      step.state = status === 'error' || status === 'needs-approval'
        ? 'error'
        : status === 'cancelled' ? 'pending' : 'done'
    }
    if (status === 'done' && task.files.length === 0) {
      task.notice = locale === 'en' ? 'The task finished without a file.' : '任务结束，但没有生成文件。'
    }
    if (status === 'needs-approval') {
      task.error = locale === 'en'
        ? 'This task needs your approval, and Chat cannot answer approval requests. Open Agent mode to approve it.'
        : '该任务需要授权，Chat 无法代为批准。请切换到 Agent 模式处理。'
    }
    return {
      status,
      steps: task.steps.map(step => ({ ...step })),
      files: task.files.map(file => ({ ...file })),
      usage: task.usage,
      text: task.text,
      notice: task.notice ?? '',
      error: task.error ?? '',
      sessionId: task.sessionId,
    }
  }
}
