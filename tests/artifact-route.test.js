import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatService } from '../lib/service.js'

async function withService(run) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chat-artifact-route-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  let previewRequest = null
  const ctx = {
    logger: { warn() {} },
    get(name) {
      if (name === 'officeKit') {
        return {
          async renderImages(request) {
            previewRequest = request
            return {
              images: [{ png: new Uint8Array([137, 80, 78, 71]), width: 10, height: 10, page: 1 }],
              pageCount: 3,
              dpi: 144,
              missingFonts: ['Courier'],
            }
          },
        }
      }
      return undefined
    },
    connection: { fetch: { register() { return async () => {} } } },
    effect(callback) { callback(); return () => {} },
  }
  const service = new ChatService(ctx, {})
  await service.ready()
  try {
    await run({ service, home, preview: () => previewRequest })
  } finally {
    await service.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
}

function uploadUrl(conversationId) {
  return `http://localhost/api/deepseek-chat/artifact/upload?conversationId=${conversationId}`
}

test('document routes copy, serve and preview within the conversation workspace', async () => {
  await withService(async ({ service, preview }) => {
    const conversation = await service.store.createConversation()
    const uploaded = await service.artifactUpload(new Request(uploadUrl(conversation.id), {
      method: 'POST',
      headers: { 'x-file-name': encodeURIComponent('预算.xlsx') },
      body: new Uint8Array([1, 2, 3, 4]),
    }))
    assert.equal(uploaded.file.name, '预算.xlsx')
    assert.equal(uploaded.file.relPath, 'uploads/预算.xlsx')
    assert.equal(uploaded.file.kind, 'excel')
    const taskRoot = await service.artifacts.taskRootFor(conversation.id, conversation.title)
    assert.equal(path.basename(path.dirname(taskRoot)), 'Documents')
    assert.ok(path.basename(taskRoot).startsWith('documents-'))
    assert.deepEqual(
      [...await fs.readFile(path.join(taskRoot, 'uploads', '预算.xlsx'))],
      [1, 2, 3, 4],
    )

    // A document in files/ can be downloaded and previewed as page 2.
    const files = path.join(taskRoot, 'files')
    await fs.mkdir(files, { recursive: true })
    await fs.writeFile(path.join(files, '报告.docx'), Buffer.from('docx-bytes'))
    const download = await service.artifactFile(new Request(
      `http://localhost/api/deepseek-chat/artifact/file?conversationId=${conversation.id}&file=${encodeURIComponent('files/报告.docx')}`,
    ))
    assert.equal(download.status, 200)
    assert.match(download.headers.get('content-type'), /wordprocessingml/)
    assert.equal(Buffer.from(await download.arrayBuffer()).toString(), 'docx-bytes')

    const image = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}&file=${encodeURIComponent('files/报告.docx')}&page=2`,
    ))
    assert.equal(image.status, 200)
    assert.equal(image.headers.get('content-type'), 'image/png')
    assert.equal(image.headers.get('x-page-count'), '3')
    assert.equal(decodeURIComponent(image.headers.get('x-missing-fonts')), 'Courier')
    assert.deepEqual([...new Uint8Array(await image.arrayBuffer())], [137, 80, 78, 71])
    assert.equal(preview().extension, 'docx')
    assert.deepEqual(preview().pages, [2])
    assert.equal(preview().source.version.includes(':'), true)

    // Escaping paths and unsupported types never reach Office Kit.
    const escaped = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}&file=${encodeURIComponent('../secret.docx')}`,
    ))
    assert.equal(escaped.status, 422)
    const unsupported = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}&file=${encodeURIComponent('files/报告.png')}`,
    ))
    assert.equal(unsupported.status, 415)

    // xlsx preview asks the engine for the workbook, not a page list.
    await fs.writeFile(path.join(files, '预算.xlsx'), Buffer.from('xlsx-bytes'))
    const sheet = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}&file=${encodeURIComponent('files/预算.xlsx')}`,
    ))
    assert.equal(sheet.status, 200)
    assert.equal(preview().extension, 'xlsx')
    assert.equal(preview().pages, undefined)
  })
})
