/**
 * Build the single prompt that starts (or continues) one document task.
 *
 * The Agent owns all document work: this prompt only states the user's request,
 * what already exists in its task folder, and the hard rules that keep the
 * user's originals read-only. It deliberately carries no Chat history and no
 * long-term memory, so a document turn costs one Agent task and nothing more.
 * The session cwd is the shared Documents workspace; `{dir}` confines the Agent
 * to this conversation's subfolder so parallel chats never share files.
 */

const ZH = {
  header: '文档任务',
  workspace: '当前会话的工作目录是共享的 Documents 文档工作区。',
  scope: '本任务只操作 `{dir}` 子目录，不要读取或修改 Documents 下其他子目录。',
  request: '用户请求',
  empty: '（用户没有输入文字，请根据附带的文件或文件名自行判断最合理的文档任务。）',
  uploads: '用户上传的文件（只读副本）',
  uploadRule: '编辑这些文件时，先复制一份到 `{dir}files/`，只修改那里的副本；绝不修改、覆盖或删除 `{dir}uploads/` 中的原文件。',
  existing: '本任务文件夹已有的文件',
  rules: '工作要求',
  ruleSkill: '先调用 skill 工具加载 office 技能（按目标格式加载 office-docx / office-xlsx / office-pptx），再用官方 Office 工具与技能自带的 Python 库完成工作。',
  ruleOutput: '所有最终文件都保存到 `{dir}files/`，文件名清晰、可直接打开。不要输出到本任务文件夹之外。',
  ruleEdit: '修改已有文档时保留原有结构、样式与语言；无法保留时在总结中说明。PDF 不能直接编辑，需要改变 PDF 时先编辑源文档再另存为 PDF。',
  rulePresent: '完成并自检后，对每个交付文件调用 present 工具（使用相对于会话工作目录的路径，`{dir}files/...`），然后再给出总结。',
  ruleAsk: '不要调用 ask_user_question；信息不足时按最合理的假设完成，并在总结中列出假设。',
  ruleSummary: '最后用用户使用的语言写 2-5 句简短总结：创建或修改了什么、文件在哪里、有哪些假设或限制。不要粘贴代码或大段文件内容。',
  deliver: '交付要求',
  kindHint: '可创建 Word（.docx）、Excel（.xlsx）、PowerPoint（.pptx）与 PDF；需要 PDF 时可由源文档转换生成。',
}

const EN = {
  header: 'Document task',
  workspace: 'The session working directory is the shared Documents workspace.',
  scope: 'Work only inside the `{dir}` subfolder; do not read or modify other subfolders of Documents.',
  request: 'User request',
  empty: '(The user wrote no text. Infer the most reasonable document task from the attached files or their names.)',
  uploads: 'Files the user uploaded (read-only copies)',
  uploadRule: 'To edit one, copy it into `{dir}files/` first and modify only that copy; never modify, overwrite or delete the originals under `{dir}uploads/`.',
  existing: 'Files already in this task folder',
  rules: 'Working rules',
  ruleSkill: 'Call the skill tool first to load an office skill (office-docx / office-xlsx / office-pptx for the target format), then use the official Office tools and the Python libraries those skills describe.',
  ruleOutput: 'Save every final file under `{dir}files/` with a clear, openable name. Never write outside this task folder.',
  ruleEdit: 'Preserve the structure, styling and language of an existing document; mention anything you could not preserve. PDFs cannot be edited directly: edit the source document and export a PDF instead.',
  rulePresent: 'When done and checked, call the present tool for every delivered file (using a path relative to the session working directory, `{dir}files/...`), then write the summary.',
  ruleAsk: 'Do not call ask_user_question. If information is missing, make the most reasonable assumption and list it in the summary.',
  ruleSummary: 'Finish with a 2-5 sentence summary in the user\'s language: what was created or changed, where the files are, and any assumptions or limitations. Do not paste code or large file contents.',
  deliver: 'Delivery',
  kindHint: 'You can create Word (.docx), Excel (.xlsx), PowerPoint (.pptx) and PDF; a PDF can be produced by converting a source document.',
}

function fileLine(file, dir) {
  const size = typeof file.bytes === 'number' ? ` (${formatBytes(file.bytes)})` : ''
  return `- ${dir}${file.relPath}${size}`
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * One prompt for a document turn.
 * @param request - the user's text, the task folder name, uploads, files, locale.
 * @returns the prompt text sent as the only message of this Agent turn.
 */
export function buildArtifactPrompt({ text, taskDir, uploads = [], files = [], locale = 'zh' }) {
  const dict = locale === 'en' ? EN : ZH
  const dir = typeof taskDir === 'string' && taskDir !== '' ? `${taskDir}/` : ''
  const fill = value => value.replaceAll('{dir}', dir)
  const lines = [
    dict.header,
    fill(dict.workspace),
    fill(dict.scope),
    '',
    `${dict.request}:`,
    text.trim() === '' ? dict.empty : text.trim(),
    '',
  ]
  if (uploads.length > 0) {
    lines.push(`${dict.uploads}:`, ...uploads.map(file => fileLine(file, dir)), fill(dict.uploadRule), '')
  }
  if (files.length > 0) {
    lines.push(`${dict.existing}:`, ...files.map(file => fileLine(file, dir)), '')
  }
  lines.push(
    `${dict.rules}:`,
    `1. ${fill(dict.ruleSkill)}`,
    `2. ${fill(dict.ruleOutput)}`,
    `3. ${dict.ruleEdit}`,
    `4. ${fill(dict.rulePresent)}`,
    `5. ${dict.ruleAsk}`,
    `6. ${dict.ruleSummary}`,
    '',
    `${dict.deliver}: ${dict.kindHint}`,
  )
  return lines.join('\n')
}
