/**
 * Process-local bridge between an artifact Session's approval waterfall and the
 * Chat surface.
 *
 * The artifacts Agent preset installs `agent-approval`, which prepends one
 * `approval/request` listener. For sessions this Host created for Documents it
 * parks the request in this map and waits for the Chat card to answer; every
 * other session delegates unchanged to the native answerers. Nothing here
 * grants an approval on its own, and an unanswered request still settles through
 * the Agent turn's cancellation or the task timeout.
 */

const sessions = new Map()
const pending = new Map()
let sequence = 0

/** Remember which Chat conversation owns one Agent Session. */
export function registerArtifactSession(sessionId, conversationId) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  sessions.set(sessionId, conversationId)
}

export function isArtifactSession(sessionId) {
  return typeof sessionId === 'string' && sessions.has(sessionId)
}

/** Open one pending approval for a Documents session. */
export function openApproval({ sessionId, toolName, reason, displayReason, signal }) {
  const conversationId = sessions.get(sessionId)
  if (conversationId === undefined) return null
  const key = `doc-approval-${++sequence}`
  return new Promise((resolve) => {
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      pending.delete(key)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const onAbort = () => finish('cancelled')
    if (signal !== undefined) {
      if (signal.aborted) {
        finish('cancelled')
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    pending.set(key, {
      key,
      sessionId,
      conversationId,
      toolName,
      reason: typeof reason === 'string' ? reason : '',
      displayReason: displayReason ?? null,
      finish,
    })
  })
}

/** The pending request for a session, or undefined. */
export function pendingApprovalFor(sessionId) {
  for (const entry of pending.values()) {
    if (entry.sessionId === sessionId) return entry
  }
  return undefined
}

/** The pending request for a Chat conversation, or undefined. */
export function pendingApprovalForConversation(conversationId) {
  for (const entry of pending.values()) {
    if (entry.conversationId === conversationId) return entry
  }
  return undefined
}

export function pendingApprovalByKey(key) {
  return pending.get(key)
}

/** Resolve one pending request from the Chat surface. */
export function answerApproval(key, outcome) {
  const entry = pending.get(key)
  if (entry === undefined) return false
  entry.finish(outcome)
  return true
}

/** Cancel every request still waiting for one session's turn. */
export function cancelApprovalsForSession(sessionId) {
  for (const entry of [...pending.values()]) {
    if (entry.sessionId === sessionId) entry.finish('cancelled')
  }
}
