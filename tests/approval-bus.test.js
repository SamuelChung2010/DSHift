import test from 'node:test'
import assert from 'node:assert/strict'
import {
  answerApproval, cancelApprovalsForSession, isArtifactSession, openApproval, pendingApprovalByKey,
  pendingApprovalFor, pendingApprovalForConversation, registerArtifactSession,
} from '../lib/artifact/approval-bus.js'

test('a Documents approval waits for the Chat answer', async () => {
  registerArtifactSession('session-a', 'conversation-a')
  assert.equal(isArtifactSession('session-a'), true)
  const waiting = openApproval({ sessionId: 'session-a', toolName: 'bash', reason: 'run python' })
  const pending = pendingApprovalFor('session-a')
  assert.equal(pending.conversationId, 'conversation-a')
  assert.equal(pendingApprovalForConversation('conversation-a'), pending)
  assert.equal(pendingApprovalByKey(pending.key), pending)
  assert.equal(answerApproval(pending.key, 'allowed-once'), true)
  assert.equal(await waiting, 'allowed-once')
  assert.equal(pendingApprovalFor('session-a'), undefined)
  assert.equal(answerApproval(pending.key, 'rejected'), false)
})

test('non-Documents sessions and abandoned requests never answer', async () => {
  const foreign = openApproval({ sessionId: 'not-ours', toolName: 'bash' })
  assert.equal(foreign, null)
  const controller = new AbortController()
  registerArtifactSession('session-b', 'conversation-b')
  const waiting = openApproval({ sessionId: 'session-b', toolName: 'pwsh', signal: controller.signal })
  assert.equal(pendingApprovalFor('session-b')?.toolName, 'pwsh')
  controller.abort()
  assert.equal(await waiting, 'cancelled')
  assert.equal(pendingApprovalFor('session-b'), undefined)

  registerArtifactSession('session-c', 'conversation-c')
  const cancelled = openApproval({ sessionId: 'session-c', toolName: 'bash' })
  assert.equal(pendingApprovalFor('session-c')?.conversationId, 'conversation-c')
  cancelApprovalsForSession('session-c')
  assert.equal(await cancelled, 'cancelled')
})
