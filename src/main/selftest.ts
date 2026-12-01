// Self-test harness for headless verification.
// Only runs when INKMARK_SELFTEST=1 is set; results are logged to stderr.

import { app, BrowserWindow, clipboard, dialog, Menu, nativeImage, shell } from 'electron'
import { once } from 'node:events'
import { appendFileSync, existsSync, promises as fs, writeFileSync, writeSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { IPC, REPOSITORY_URL } from '../shared/ipc'
import { grantDirectoryAccess } from './ipc'
import { t } from './i18n'

const TEST_DIR = '/tmp/inkmark-selftest'
const results: string[] = []

function check(name: string, ok: boolean, extra = ''): void {
  const line = `${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + String(extra).slice(0, 300) : ''}`
  results.push(line)
  try {
    appendFileSync(join(TEST_DIR, 'progress.log'), `[SELFTEST] ${line}\n`, 'utf8')
  } catch {
    // The test directory is created at the beginning of the run.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function runSelfTest(win: BrowserWindow): Promise<void> {
  let keepAliveWindow: BrowserWindow | null = null
  const js = (code: string): Promise<unknown> => win.webContents.executeJavaScript(code, true)
  const realShowMessageBox = dialog.showMessageBox.bind(dialog)
  // Most feature tests intentionally move between documents. Default those
  // incidental unsaved-change prompts to "Don't Save"; dedicated tests below
  // override this stub to exercise Save / Cancel explicitly.
  dialog.showMessageBox = (async () => ({
    response: 1,
    checkboxChecked: false
  })) as unknown as typeof dialog.showMessageBox
  win.webContents.on('console-message', (details) => {
    const text = details.message
    if (text) console.log('[renderer]', String(text).slice(0, 400))
  })
  try {
    // Detect a startup "open with" file argument BEFORE TEST_DIR is wiped
    // (the file must exist at app launch; the wipe happens right after).
    const startupPath = process.argv
      .slice(1)
      .find(
        (arg) =>
          !arg.startsWith('-') &&
          existsSync(arg) &&
          /\.(md|markdown|mdown|mkd|mdwn|txt)$/i.test(arg)
      )
    await fs.rm(TEST_DIR, { recursive: true, force: true })
    await fs.mkdir(join(TEST_DIR, 'docs'), { recursive: true })
    grantDirectoryAccess(TEST_DIR)
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    )
    await fs.writeFile(join(TEST_DIR, 'source.png'), png)
    await fs.writeFile(join(TEST_DIR, 'source # 中文.png'), png)
    const specialDocDir = join(TEST_DIR, 'docs # 中文')
    const specialDocPath = join(specialDocDir, 'special.md')
    await fs.mkdir(join(specialDocDir, 'assets'), { recursive: true })
    await fs.writeFile(join(specialDocDir, 'assets', 'pic.png'), png)
    await fs.writeFile(specialDocPath, '# Special Path\n\n![pic](assets/pic.png)\n')
    await fs.writeFile(join(TEST_DIR, 'docs', 'drop-test.md'), '# Dropped Document\n\nHello from drop test.')
    await fs.writeFile(join(TEST_DIR, 'docs', 'conflict.md'), '# Original\n')

    // Wait for the editor to mount (also a rough startup-time metric).
    const startedAt = Date.now()
    let mounted = false
    let mountMs = -1
    for (let i = 0; i < 40; i++) {
      mounted = (await js(`!!document.querySelector('.ProseMirror h1')`)) === true
      if (mounted) {
        mountMs = Date.now() - startedAt
        break
      }
      await sleep(250)
    }
    check('editor mounted', mounted)
    console.log('[SELFTEST] INFO editor mounted in ~' + mountMs + 'ms')
    const csp = (await js(
      `document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? ''`
    )) as string
    check(
      'remote document images blocked by CSP',
      csp.includes("img-src 'self' data: inkmark-asset:") &&
        !/img-src[^;]*(?:https?:|file:)/.test(csp),
      csp
    )

    // Storage usage is calculated in the main process from fixed app-owned
    // paths; the renderer receives categories, never filesystem targets.
    const storageBackupPath = join(app.getPath('userData'), 'backups', 'storage-selftest.tmp')
    await fs.mkdir(join(app.getPath('userData'), 'backups'), { recursive: true })
    await fs.writeFile(storageBackupPath, Buffer.alloc(4096, 1))
    win.webContents.send(IPC.menuAction, 'storage')
    let storageReady = false
    for (let i = 0; i < 80; i++) {
      storageReady = (await js(
        `document.querySelectorAll('.storage-row').length === 7 && !document.querySelector('.storage-loading')`
      )) === true
      if (storageReady) break
      await sleep(250)
    }
    check('storage manager opens with categorized usage', storageReady)
    const protectedCleanupRejected = (await js(
      `window.api.cleanStorage(['preferences']).then(() => false, () => true)`
    )) as boolean
    check('storage cleanup rejects protected categories', protectedCleanupRejected)
    const storageMessageBox = dialog.showMessageBox
    dialog.showMessageBox = (async () => ({
      response: 0,
      checkboxChecked: false
    })) as unknown as typeof dialog.showMessageBox
    try {
      const cleanup = (await js(`window.api.cleanStorage(['backups'])`)) as {
        canceled: boolean
        freedBytes: number
        failed: string[]
      }
      check(
        'storage cleanup removes a selected category after confirmation',
        !cleanup.canceled && cleanup.freedBytes >= 4096 && cleanup.failed.length === 0 &&
          !existsSync(storageBackupPath),
        JSON.stringify(cleanup)
      )
    } finally {
      dialog.showMessageBox = storageMessageBox
    }
    await js(`document.querySelector('.storage-close')?.click(); true`)

    // 0d. Menu accelerators follow the Typora layout: zoom uses the Shift
    // variants (freeing Ctrl+0/=/- for paragraph / heading level), panel keys
    // are Ctrl+Shift+1/2/3/L, Ctrl+H opens replace, and Ctrl+Shift+I is free
    // for "insert image" (DevTools moved to F12).
    const primaryModifier = process.platform === 'darwin' ? 'Command' : 'Ctrl'
    const accelerators: Record<string, string> = {}
    const collect = (items: Electron.MenuItem[]): void => {
      for (const item of items) {
        if (item.accelerator) accelerators[item.accelerator] = item.label
        if (item.submenu) collect(item.submenu.items)
      }
    }
    collect(Menu.getApplicationMenu()?.items ?? [])
    check(
      'menu zoom keys shifted (Typora layout)',
      accelerators[`${primaryModifier}+Shift+0`] !== undefined &&
        accelerators[`${primaryModifier}+Shift+=`] !== undefined &&
        accelerators[`${primaryModifier}+Shift+-`] !== undefined &&
        accelerators[`${primaryModifier}+0`] === undefined &&
        accelerators[`${primaryModifier}+=`] === undefined,
      JSON.stringify(Object.keys(accelerators).sort())
    )
    check(
      'menu panel keys Ctrl+Shift+1/2/3/L',
      accelerators[`${primaryModifier}+Shift+1`] !== undefined &&
        accelerators[`${primaryModifier}+Shift+2`] !== undefined &&
        accelerators[`${primaryModifier}+Shift+3`] !== undefined &&
        accelerators[`${primaryModifier}+Shift+L`] !== undefined
    )
    check('menu replace Ctrl+H', accelerators[`${primaryModifier}+H`] !== undefined)
    check(
      'devtools freed Ctrl+Shift+I',
      accelerators[`${primaryModifier}+Shift+I`] === undefined && accelerators['F12'] !== undefined
    )

    // 0c. Startup "open with": a markdown file passed on the command line must
    // be displayed (not the welcome doc) and must not be marked dirty.
    if (startupPath) {
      await sleep(600)
      const startup = (await js(`(async () => ({
        h1: document.querySelector('.ProseMirror h1')?.textContent,
        title: document.title,
        dirtyIndicator: document.querySelector('.statusbar-left .dirty-indicator')?.textContent?.trim(),
        markdown: window.__inkmarkGetMarkdown()
      }))()`)) as { h1?: string | null; title?: string; dirtyIndicator?: string | null; markdown?: string | null }
      check(
        'startup file content displayed',
        startup?.h1 === 'Startup File',
        JSON.stringify(startup)
      )
      check(
        'startup file opens clean (not dirty)',
        startup?.dirtyIndicator === '○' && !(startup?.title ?? '').startsWith('●'),
        JSON.stringify(startup)
      )
    }

    // 1. Locale roundtrip.
    const locale = (await js(`window.api.getLocale()`)) as string
    check('getLocale', locale === 'en' || locale === 'zh', locale)
    await js(`window.api.setLocale('zh')`)
    const localeZh = (await js(`window.api.getLocale()`)) as string
    check('setLocale zh', localeZh === 'zh', localeZh)
    await js(`window.api.setLocale(${JSON.stringify(locale)})`)
    // The checks below intentionally locate visible menu labels. Keep both the
    // renderer and main-process menus in one deterministic locale even when a
    // fresh Electron profile defaults to English.
    win.webContents.send(IPC.menuAction, 'lang-zh')
    await sleep(500)

    // 1b. Versioned writes must reject an external modification instead of
    // overwriting it, and recovery snapshots must round-trip and clear.
    const conflictPath = join(TEST_DIR, 'docs', 'conflict.md')
    const beforeExternal = (await js(
      `window.api.readFile(${JSON.stringify(conflictPath)})`
    )) as { version?: { mtimeMs: number; size: number; sha256: string } }
    await sleep(20)
    await fs.writeFile(conflictPath, '# External Change\n')
    const conflictResult = (await js(
      `window.api.writeFile(${JSON.stringify(conflictPath)}, '# InkMark Change\\n', ${JSON.stringify(beforeExternal.version)})`
    )) as { conflict?: boolean }
    const afterConflict = await fs.readFile(conflictPath, 'utf8')
    check(
      'external modification is not overwritten',
      conflictResult?.conflict === true && afterConflict === '# External Change\n',
      JSON.stringify(conflictResult)
    )

    const saveAsConflictPath = join(TEST_DIR, 'docs', 'save-as-conflict.md')
    await fs.writeFile(saveAsConflictPath, '# Save As Original\n')
    const saveAsBefore = (await js(
      `window.api.readFile(${JSON.stringify(saveAsConflictPath)})`
    )) as { version: { mtimeMs: number; size: number; sha256: string } }
    await fs.writeFile(saveAsConflictPath, '# Save As External\n')
    const originalEarlySaveDialog = dialog.showSaveDialog.bind(dialog)
    dialog.showSaveDialog = (async () => ({
      canceled: false,
      filePath: saveAsConflictPath
    })) as typeof dialog.showSaveDialog
    let saveAsConflict: { conflict?: boolean } | null = null
    try {
      saveAsConflict = (await js(
        `window.api.saveFileDialog(${JSON.stringify(saveAsConflictPath)}, ${JSON.stringify('# Overwrite\n')}, ${JSON.stringify(saveAsBefore.version)})`
      )) as { conflict?: boolean }
    } finally {
      dialog.showSaveDialog = originalEarlySaveDialog
    }
    check(
      'save as detects external modification',
      saveAsConflict?.conflict === true &&
        (await fs.readFile(saveAsConflictPath, 'utf8')) === '# Save As External\n',
      JSON.stringify(saveAsConflict)
    )

    const deniedPath = join('/tmp', `inkmark-not-authorized-${process.pid}.md`)
    await fs.writeFile(deniedPath, '# denied\n')
    const denied = (await js(
      `window.api.readFile(${JSON.stringify(deniedPath)}).then(() => false, () => true)`
    )) as boolean
    await fs.unlink(deniedPath)
    check('filesystem capability rejects unapproved path', denied === true)

    const releasablePath = join('/tmp', `inkmark-release-${process.pid}.png`)
    await fs.writeFile(releasablePath, png)
    const released = (await js(`(async () => {
      window.api.queueSelfTestDroppedPath(${JSON.stringify(releasablePath)})
      const file = new File([], 'release.png', { type: 'image/png' })
      const granted = await window.api.authorizeDroppedFile(file)
      await window.api.releaseDocumentAccess(granted.path)
      return window.api.pathExists(granted.path)
    })()`)) as boolean
    await fs.unlink(releasablePath)
    check('closing a loose capability revokes file access', released === false)

    const unsafeRegex = (await js(
      `window.api.searchFiles(${JSON.stringify(TEST_DIR)}, '(a+)+$', { regex: true })`
    )) as unknown[]
    check('unsafe search regex rejected', Array.isArray(unsafeRegex) && unsafeRegex.length === 0)

    const catastrophicRegex = (await js(`(async () => {
      const started = Date.now()
      const rejected = await window.api.findRegexMatches(
        [{ text: 'a'.repeat(40) + '!', offset: 0 }],
        '(a|aa)+$',
        { regex: true }
      ).then(() => false, () => true)
      return { rejected, elapsed: Date.now() - started }
    })()`)) as { rejected: boolean; elapsed: number }
    check(
      'catastrophic regex is terminated off the UI thread',
      catastrophicRegex.rejected && catastrophicRegex.elapsed < 2500,
      JSON.stringify(catastrophicRegex)
    )

    const bomPath = join(TEST_DIR, 'docs', 'bom.md')
    await fs.writeFile(bomPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# BOM\n')]))
    const bomRead = (await js(`window.api.readFile(${JSON.stringify(bomPath)})`)) as {
      content: string
      version: { utf8Bom?: boolean }
    }
    await js(
      `window.api.writeFile(${JSON.stringify(bomPath)}, '# BOM saved\\n', ${JSON.stringify(bomRead.version)})`
    )
    const bomSaved = await fs.readFile(bomPath)
    check(
      'UTF-8 BOM is preserved across save',
      bomRead.content === '# BOM\n' &&
        bomRead.version.utf8Bom === true &&
        bomSaved.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
    )

    const invalidUtf8Path = join(TEST_DIR, 'docs', 'invalid-utf8.md')
    await fs.writeFile(invalidUtf8Path, Buffer.from([0x23, 0x20, 0xff, 0x0a]))
    const invalidUtf8Rejected = (await js(
      `window.api.readFile(${JSON.stringify(invalidUtf8Path)}).then(() => false, () => true)`
    )) as boolean
    check('invalid UTF-8 is rejected instead of replaced', invalidUtf8Rejected)

    const draft = {
      filePath: null,
      content: '# Recovered',
      cleanContent: '',
      fileVersion: null,
      sourceMode: true,
      updatedAt: Date.now()
    }
    await js(`window.api.saveRecoveryDraft(${JSON.stringify(draft)})`)
    const loadedDraft = (await js(`window.api.loadRecoveryDraft()`)) as typeof draft | null
    check('recovery draft round-trip', loadedDraft?.content === draft.content && loadedDraft?.sourceMode === true)
    await js(`window.api.clearRecoveryDraft()`)
    const clearedDraft = await js(`window.api.loadRecoveryDraft()`)
    check('recovery draft clears', clearedDraft === null)

    const recoveryEscalationRejected = (await js(`window.api.saveRecoveryDraft({
      filePath: ${JSON.stringify(join('/tmp', `inkmark-recovery-denied-${process.pid}.md`))},
      content: '# denied',
      cleanContent: '',
      fileVersion: null,
      sourceMode: true,
      updatedAt: Date.now()
    }).then(() => false, () => true)`)) as boolean
    check('recovery draft cannot grant an unauthorized path', recoveryEscalationRejected)

    // 2. OS-backed files yield only a capability-backed path. They are copied
    // into assets later, after a document path is available.
    const specialImagePath = join(TEST_DIR, 'source # 中文.png')
    const authorizedImage = (await js(`(async () => {
      window.api.queueSelfTestDroppedPath(${JSON.stringify(specialImagePath)})
      return window.api.authorizeDroppedFile(new File([], 'source # 中文.png', { type: 'image/png' }))
    })()`)) as { path?: string; url?: string } | null
    check(
      'local image authorization does not expose file URL',
      authorizedImage?.path === specialImagePath && authorizedImage.url === undefined,
      JSON.stringify(authorizedImage)
    )

    // 3. Clipboard/raw image data also goes beside the saved document.
    const saved2 = (await js(
      `window.api.saveImage({ data: Uint8Array.from([137,80,78,71,13,10,26,10]).buffer, name: 'p.png', docPath: '/tmp/inkmark-selftest/docs/doc.md' })`
    )) as { src: string } | null
    check('saveImage(data)', saved2?.src === 'assets/p.png', JSON.stringify(saved2))

    const oversizedImage = join(TEST_DIR, 'docs', 'too-large.png')
    await fs.writeFile(oversizedImage, Buffer.alloc(0))
    await fs.truncate(oversizedImage, 32 * 1024 * 1024 + 1)
    const oversizedRejected = (await js(
      `window.api.saveImage({ sourcePath: ${JSON.stringify(oversizedImage)}, docPath: '/tmp/inkmark-selftest/docs/doc.md' }).then(() => false, () => true)`
    )) as boolean
    check('same-directory image is validated before direct linking', oversizedRejected)

    // 4. Context menu opens on right click; clicking 分割线 (hr) inserts an hr.
    const menuInfo = (await js(`(async () => {
      const pm = document.querySelector('.ProseMirror')
      pm.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 260 }))
      await new Promise(r => setTimeout(r, 500))
      const menu = document.querySelector('.ctx-menu')
      if (!menu) return { ok: false }
      const labels = Array.from(menu.querySelectorAll('.ctx-item .ctx-label')).map(e => e.textContent)
      const hrBtn = Array.from(menu.querySelectorAll('.ctx-item')).find(b => b.textContent.includes('分割线'))
      const before = !!document.querySelector('.ProseMirror hr')
      if (hrBtn) hrBtn.click()
      await new Promise(r => setTimeout(r, 400))
      return {
        ok: true,
        labels: labels.slice(0, 6),
        before,
        after: !!document.querySelector('.ProseMirror hr'),
        menuClosed: !document.querySelector('.ctx-menu')
      }
    })()`)) as { ok?: boolean; labels?: string[]; before?: boolean; after?: boolean; menuClosed?: boolean }
    check('context menu opens', menuInfo?.ok === true, JSON.stringify(menuInfo?.labels))
    check('context menu hr command', menuInfo?.before === false && menuInfo?.after === true)
    check('context menu closes after click', menuInfo?.menuClosed === true)

    // 4b. Context-menu clipboard: Copy / Cut / Paste.
    await js(`(window.__inkmarkSelectAll(), true)`)
    await sleep(300)
    const copyMenu = (await js(`(async () => {
      const pm = document.querySelector('.ProseMirror')
      pm.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 260 }))
      await new Promise(r => setTimeout(r, 400))
      const labels = Array.from(document.querySelectorAll('.ctx-menu .ctx-item .ctx-label')).map(e => e.textContent)
      const copyBtn = Array.from(document.querySelectorAll('.ctx-item')).find(b => (b.textContent || '').startsWith('复制'))
      const disabled = copyBtn?.disabled
      if (copyBtn) copyBtn.click()
      await new Promise(r => setTimeout(r, 300))
      return { labels: labels.slice(0, 3), disabled }
    })()`)) as { labels?: string[]; disabled?: boolean }
    check(
      'context menu shows clipboard items',
      JSON.stringify(copyMenu?.labels) === JSON.stringify(['复制', '剪切', '粘贴']),
      JSON.stringify(copyMenu?.labels)
    )
    check('copy enabled with selection', copyMenu?.disabled === false)
    const copiedText = clipboard.readText()
    check('context menu copy writes selection', copiedText.includes('InkMark'), JSON.stringify(copiedText))
    const cutMenu = (await js(`(async () => {
      window.__inkmarkSelectAll()
      await new Promise(r => setTimeout(r, 200))
      const pm = document.querySelector('.ProseMirror')
      pm.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 260 }))
      await new Promise(r => setTimeout(r, 400))
      const cutBtn = Array.from(document.querySelectorAll('.ctx-item')).find(b => (b.textContent || '').startsWith('剪切'))
      if (!cutBtn) return { ok: false }
      cutBtn.click()
      await new Promise(r => setTimeout(r, 400))
      return { ok: true, md: window.__inkmarkGetMarkdown() }
    })()`)) as { ok?: boolean; md?: string | null }
    check(
      'context menu cut removes selection',
      cutMenu?.ok === true && (cutMenu?.md ?? '').trim() === '',
      JSON.stringify(cutMenu?.md)
    )
    check('context menu cut copies selection', clipboard.readText().includes('InkMark'))
    const copyDisabled = (await js(`(async () => {
      const pm = document.querySelector('.ProseMirror')
      pm.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 260 }))
      await new Promise(r => setTimeout(r, 400))
      const copyBtn = Array.from(document.querySelectorAll('.ctx-item')).find(b => (b.textContent || '').startsWith('复制'))
      const disabled = copyBtn?.disabled ?? null
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await new Promise(r => setTimeout(r, 200))
      return { disabled }
    })()`)) as { disabled?: boolean | null }
    check('copy disabled without selection', copyDisabled?.disabled === true)
    clipboard.writeText('# Pasted Heading')
    const pasteMenu = (await js(`(async () => {
      const pm = document.querySelector('.ProseMirror')
      pm.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 260 }))
      await new Promise(r => setTimeout(r, 400))
      const pasteBtn = Array.from(document.querySelectorAll('.ctx-item')).find(b => (b.textContent || '').startsWith('粘贴'))
      if (!pasteBtn) return { ok: false }
      pasteBtn.click()
      await new Promise(r => setTimeout(r, 500))
      return { ok: true, md: window.__inkmarkGetMarkdown() }
    })()`)) as { ok?: boolean; md?: string | null }
    check(
      'context menu paste inserts clipboard text',
      pasteMenu?.ok === true && (pasteMenu?.md ?? '').includes('# Pasted Heading'),
      JSON.stringify(pasteMenu?.md)
    )

    // 5. Paste an image file into the editor.
    const originalPasteSaveDialog = dialog.showSaveDialog.bind(dialog)
    dialog.showSaveDialog = (async () => ({
      canceled: false,
      filePath: join(TEST_DIR, 'docs', 'paste-doc.md')
    })) as typeof dialog.showSaveDialog
    let paste: { imgSrc?: string | null; dirty?: string | null; path?: string; rendered?: boolean } | null = null
    try {
      paste = (await js(`(async () => {
        const bytes = Uint8Array.from(${JSON.stringify(Array.from(png))})
        const file = new File([bytes], 'pasted.png', { type: 'image/png' })
        const dt = new DataTransfer()
        dt.items.add(file)
        const pm = document.querySelector('.ProseMirror')
        pm.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
        await new Promise(r => setTimeout(r, 1500))
        const img = document.querySelector('.ProseMirror img')
        const dirty = document.querySelector('.statusbar-left .dirty-indicator')?.textContent
        const path = document.querySelector('.status-path-btn')?.textContent || ''
        return { imgSrc: img ? img.getAttribute('src') : null, dirty, path, rendered: !!img && img.complete && img.naturalWidth > 0 }
      })()`)) as { imgSrc?: string | null; dirty?: string | null; path?: string; rendered?: boolean }
    } finally {
      dialog.showSaveDialog = originalPasteSaveDialog
    }
    check(
      'clipboard image saves document and uses relative asset',
      paste?.imgSrc === 'assets/pasted.png' &&
        paste?.path === join(TEST_DIR, 'docs', 'paste-doc.md') &&
        paste?.rendered === true,
      String(paste?.imgSrc)
    )
    check('listener fires (dirty dot)', paste?.dirty?.trim() === '●', String(paste?.dirty))

    // 6. Drop a .md document onto the editor → it opens.
    const drop = (await js(`(async () => {
      window.api.queueSelfTestDroppedPath('/tmp/inkmark-selftest/docs/drop-test.md')
      const file = new File(['# Dropped Document'], 'drop-test.md', { type: 'text/markdown' })
      const dt = new DataTransfer()
      dt.items.add(file)
      const pm = document.querySelector('.ProseMirror')
      const r = pm.getBoundingClientRect()
      const cx = r.left + Math.min(200, r.width / 2)
      const cy = r.top + 10
      const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'clientX', { value: cx })
      Object.defineProperty(ev, 'clientY', { value: cy })
      pm.dispatchEvent(ev)
      await new Promise(r => setTimeout(r, 1500))
      return {
        heading: document.querySelector('.ProseMirror h1')?.textContent,
        dirty: document.querySelector('.dirty-indicator')?.textContent?.trim()
      }
    })()`)) as { heading?: string | null; dirty?: string | null }
    check('drop md opens document', drop?.heading === 'Dropped Document', String(drop?.heading))
    check('opened file is not dirty', drop?.dirty === '○', String(drop?.dirty))

    // 7. Dropped local images are imported and Markdown stays portable.
    const dropImg = (await js(`(async () => {
      window.api.queueSelfTestDroppedPath('/tmp/inkmark-selftest/source # 中文.png')
      const file = new File([], 'source # 中文.png', { type: 'image/png' })
      const dt = new DataTransfer()
      dt.items.add(file)
      const pm = document.querySelector('.ProseMirror')
      const r = pm.getBoundingClientRect()
      const cx = r.left + Math.min(200, r.width / 2)
      const cy = r.top + 10
      const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'clientX', { value: cx })
      Object.defineProperty(ev, 'clientY', { value: cy })
      pm.dispatchEvent(ev)
      await new Promise(r => setTimeout(r, 1500))
      const srcs = Array.from(document.querySelectorAll('.ProseMirror img:not(.ProseMirror-separator)'))
        .map(i => i.getAttribute('src'))
      return { srcs, markdown: window.__inkmarkGetMarkdown() }
    })()`)) as { srcs?: Array<string | null>; markdown?: string }
    check(
      'drop image imported with relative asset path',
      Array.isArray(dropImg?.srcs) &&
        dropImg.srcs.some((s) => s === 'assets/source %23 中文.png') &&
        dropImg.markdown?.includes('assets/source # 中文.png') === true &&
        existsSync(join(TEST_DIR, 'docs', 'assets', 'source # 中文.png')),
      JSON.stringify(dropImg)
    )

    // 8. The imported relative URL actually renders through the custom protocol.
    const rendered = (await js(`(async () => {
      const img = Array.from(document.querySelectorAll('.ProseMirror img:not(.ProseMirror-separator)'))
        .find(i => (i.getAttribute('src') || '').includes('source'))
      if (!img) return false
      await new Promise(r => setTimeout(r, 1000))
      return img.complete && img.naturalWidth > 0
    })()`)) as boolean
    check('custom-protocol image renders', rendered === true)

    const imageSelected = await js(`(async () => {
      const img = document.querySelector('.inkmark-image-view img:not([hidden])')
      img.click()
      await new Promise(requestAnimationFrame)
      return !!img.closest('.inkmark-image-view.ProseMirror-selectednode') && !document.querySelector('.image-preview')
    })()`)
    check('clicking an image selects its node without opening preview', imageSelected === true)

    const zoomedImage = await js(`(async () => {
      const markdown = window.__inkmarkGetMarkdown()
      document.querySelector('.inkmark-image-zoom:not([hidden])')?.click()
      await new Promise(requestAnimationFrame)
      const modal = document.querySelector('dialog.image-preview[open]')
      if (!modal) return false
      const preview = modal.querySelector('img')
      const initial = preview.getBoundingClientRect().width
      for (const [key, compare] of [['+', w => w > initial], ['-', w => w === initial]]) {
        modal.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
        await new Promise(requestAnimationFrame)
        if (!compare(preview.getBoundingClientRect().width)) return false
      }
      modal.querySelector('button:last-child').click()
      await new Promise(requestAnimationFrame)
      return !document.querySelector('.image-preview') && window.__inkmarkGetMarkdown() === markdown
    })()`)
    check('image preview zooms in and out without changing Markdown', zoomedImage === true)

    const mousePreviewDoc = join(TEST_DIR, 'docs', 'mouse-preview.md')
    await fs.writeFile(join(TEST_DIR, 'docs', 'mouse-preview.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200"><rect width="1600" height="1200" fill="navy"/></svg>')
    await fs.writeFile(mousePreviewDoc, '![Large preview](mouse-preview.svg)\n')
    win.webContents.send(IPC.openPath, mousePreviewDoc)
    const mouseZoom = (await js(`(async () => {
      let image
      for (let i = 0; i < 40; i++) {
        image = document.querySelector('.inkmark-image-view img[alt="Large preview"]')
        if (image?.naturalWidth) break
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      if (!image?.naturalWidth) return null
      image.parentElement.querySelector('.inkmark-image-zoom')?.click()
      await new Promise(requestAnimationFrame)
      const area = document.querySelector('.image-preview-viewport')
      const preview = area.querySelector('img')
      const before = preview.getBoundingClientRect()
      const x = Math.round(before.left + before.width * 0.55)
      const y = Math.round(before.top + before.height * 0.55)
      const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: x, clientY: y, deltaY: -250 })
      preview.dispatchEvent(wheel)
      await new Promise(requestAnimationFrame)
      const after = preview.getBoundingClientRect()
      const anchored = Math.abs(after.left + (x - before.left) * after.width / before.width - x) <= 2 &&
        Math.abs(after.top + (y - before.top) * after.height / before.height - y) <= 2
      return { x, y, left: area.scrollLeft, top: area.scrollTop, width: after.width,
        zoomed: after.width > before.width, anchored, prevented: wheel.defaultPrevented }
    })()`)) as { x: number; y: number; left: number; top: number; width: number; zoomed: boolean; anchored: boolean; prevented: boolean } | null
    check('image preview wheel zoom keeps the point under the mouse',
      mouseZoom?.zoomed === true && mouseZoom.anchored && mouseZoom.prevented, JSON.stringify(mouseZoom))

    if (mouseZoom) {
      const { x, y, left, top, width } = mouseZoom
      const mouse = { x, y, button: 'left', clickCount: 1 } as const
      await js(`window.focus()`)
      win.webContents.sendInputEvent({ type: 'mouseDown', ...mouse })
      win.webContents.sendInputEvent({ type: 'mouseMove', ...mouse, x: x - 70, y: y - 55 })
      await sleep(100)
      const dragActive = await js(`document.querySelector('.image-preview-viewport').hasAttribute('data-panning')`)
      win.webContents.sendInputEvent({ type: 'mouseUp', ...mouse, x: x - 70, y: y - 55 })
      await sleep(100)
      const mousePan = await js(`(() => {
        const area = document.querySelector('.image-preview-viewport')
        const preview = area.querySelector('img')
        const moved = area.scrollLeft >= ${left + 65} && area.scrollTop >= ${top + 50}
        return moved && preview.getBoundingClientRect().width === ${width} && !area.hasAttribute('data-panning')
      })()`)
      check('image preview pans with the mouse and releases on mouseup', dragActive === true && mousePan === true)
    } else {
      check('image preview pans with the mouse and releases on mouseup', false)
    }
    await js(`document.querySelector('.image-preview-controls button:last-child')?.click()`)

    win.webContents.send(IPC.openPath, specialDocPath)
    await sleep(1400)
    const specialPathRender = (await js(`(async () => {
      const img = document.querySelector('.ProseMirror img:not(.ProseMirror-separator)')
      await new Promise(r => setTimeout(r, 700))
      return {
        base: document.querySelector('base')?.href || '',
        rendered: !!img && img.complete && img.naturalWidth > 0
      }
    })()`)) as { base?: string; rendered?: boolean }
    check(
      'relative image renders from special-character document path',
      specialPathRender?.base ===
        pathToFileURL(specialDocDir + '/').href.replace(/^file:\/\//, 'inkmark-asset://local') &&
        specialPathRender?.rendered === true,
      JSON.stringify(specialPathRender)
    )

    // Legacy file:// references render through the node view, but serialize
    // back to their original Markdown instead of leaking the custom scheme.
    const legacyUrl = pathToFileURL(specialImagePath).href
    const legacyDocPath = join(TEST_DIR, 'docs', 'legacy-image.md')
    await fs.writeFile(legacyDocPath, `# Legacy\n\n![legacy](${legacyUrl})\n`)
    win.webContents.send(IPC.openPath, legacyDocPath)
    await sleep(1200)
    const legacyRender = (await js(`(async () => {
      const img = document.querySelector('.ProseMirror img:not(.ProseMirror-separator)')
      await new Promise(r => setTimeout(r, 500))
      return {
        src: img?.getAttribute('src') || '',
        rendered: !!img && img.complete && img.naturalWidth > 0,
        markdown: window.__inkmarkGetMarkdown()
      }
    })()`)) as { src?: string; rendered?: boolean; markdown?: string }
    check(
      'legacy file URL renders without changing Markdown',
      legacyRender?.src?.startsWith('inkmark-asset://local/') === true &&
        legacyRender.rendered === true &&
        legacyRender.markdown?.includes(legacyUrl) === true,
      JSON.stringify(legacyRender)
    )

    // 9. Window-level drop of a .md file outside the editor.
    const dropWindow = (await js(`(async () => {
      window.api.queueSelfTestDroppedPath('/tmp/inkmark-selftest/docs/drop-test.md')
      const file = new File(['# Window Drop'], 'win-drop.md', { type: 'text/markdown' })
      const dt = new DataTransfer()
      dt.items.add(file)
      document.querySelector('.statusbar').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 1500))
      return { heading: document.querySelector('.ProseMirror h1')?.textContent }
    })()`)) as { heading?: string | null }
    check('window-level drop opens md', dropWindow?.heading === 'Dropped Document', String(dropWindow?.heading))

    const unicodePath = join(TEST_DIR, 'docs', 'unicode-counts.md')
    await fs.writeFile(unicodePath, 'Hi 中 👨‍👩‍👧‍👦 e\u0301\r\n🇨🇳')
    win.webContents.send(IPC.openPath, unicodePath)
    await sleep(1000)
    const characterCount = await js(`document.querySelector('.status-counts span[title] b')?.textContent`)
    check('character count handles composite emoji, combining marks and CRLF', characterCount === '9', String(characterCount))

    // 9b. Code block copy-to-clipboard button.
    await fs.writeFile(
      join(TEST_DIR, 'docs', 'code-test.md'),
      '# Code Test\n\n```js\nconsole.log("hi")\n```\n'
    )
    win.webContents.send(IPC.openPath, `${TEST_DIR}/docs/code-test.md`)
    await sleep(1000)
    const codeCopy = (await js(`(async () => {
      const wrap = document.querySelector('.code-block-wrap')
      const btn = document.querySelector('.code-copy-btn')
      const token = document.querySelector('.code-block-wrap .token')
      if (!wrap || !btn) return { ok: false }
      btn.click()
      await new Promise(r => setTimeout(r, 300))
      return { ok: true, label: btn.textContent, hasToken: !!token }
    })()`)) as { ok?: boolean; label?: string | null; hasToken?: boolean }
    check('code block has copy button', codeCopy?.ok === true, JSON.stringify(codeCopy))
    const clipText = clipboard.readText()
    check(
      'copy button writes code to clipboard',
      clipText.includes('console.log("hi")'),
      JSON.stringify(clipText)
    )
    check('copy button shows feedback', codeCopy?.label === '已复制', String(codeCopy?.label))
    check('prism highlighting preserved', codeCopy?.hasToken === true, String(codeCopy?.hasToken))

    // 9c. Math and Mermaid previews keep their Markdown representation while
    // rendering inline in the WYSIWYG editor.
    await fs.writeFile(
      join(TEST_DIR, 'docs', 'diagram-test.md'),
      [
        '# Diagram Test',
        '',
        'Inline math: $E = mc^2$.',
        '',
        '$$\\begin{bmatrix} X \\\\ Y \\\\ Z \\end{bmatrix}$$',
        '',
        '$$p_i = \\begin{cases}',
        '1, & r_i \\le c \\\\',
        '0, & r_i > c',
        '\\end{cases}$$',
        '',
        '## Formula Tail',
        '',
        '```mermaid',
        'flowchart LR',
        '  A[Start] -->|Continue to the final step| B["Done\\nNext line"]',
        '```',
        '',
        '```mermaid',
        'sequenceDiagram',
        '  participant Client as Client Application',
        '  participant Server as Database Server',
        '  Client->>Server: Request',
        '  Server-->>Client: Response',
        '```',
        '',
        'Paragraph after diagrams.',
        ''
      ].join('\n')
    )
    win.webContents.send(IPC.openPath, `${TEST_DIR}/docs/diagram-test.md`)
    const diagrams = (await js(`(async () => {
      for (let i = 0; i < 40; i += 1) {
        const rendered = document.querySelector('.inkmark-math-inline .katex') &&
          document.querySelector('.formula-preview .katex') &&
          document.querySelector('.mermaid-preview svg')
        if (rendered) break
        await new Promise(r => setTimeout(r, 250))
      }
      return {
        inline: !!document.querySelector('.inkmark-math-inline .katex'),
        block: !!document.querySelector('.formula-preview .katex'),
        blockCount: document.querySelectorAll('.formula-preview .katex').length,
        mermaid: !!document.querySelector('.mermaid-preview svg'),
        mermaidNewline: Array.from(document.querySelectorAll('.mermaid-preview svg .node text'))
          .some(label => ['Done', 'Next line'].every(line =>
            Array.from(label.children).some(span => span.textContent === line))) &&
          !document.querySelector('.mermaid-preview svg')?.textContent?.includes('\\n'),
        formulaTail: Array.from(document.querySelectorAll('.ProseMirror h2'))
          .some(heading => heading.textContent === 'Formula Tail'),
        sourcesHidden: Array.from(document.querySelectorAll('.code-block-wrap[data-preview-kind]'))
          .every(wrap => getComputedStyle(wrap.querySelector('pre')).display === 'none'),
        markdown: window.__inkmarkGetMarkdown()
      }
    })()`)) as {
      inline?: boolean
      block?: boolean
      blockCount?: number
      mermaid?: boolean
      mermaidNewline?: boolean
      formulaTail?: boolean
      sourcesHidden?: boolean
      markdown?: string
    }
    check('inline math renders with KaTeX', diagrams?.inline === true, JSON.stringify(diagrams))
    check(
      'compact and multiline block math render with KaTeX',
      diagrams?.block === true && diagrams.blockCount === 2 && diagrams.formulaTail === true,
      JSON.stringify(diagrams)
    )
    check('Mermaid flowchart renders as SVG', diagrams?.mermaid === true, JSON.stringify(diagrams))
    check('Mermaid escaped newline renders as a line break', diagrams?.mermaidNewline === true)
    check('math and Mermaid editable source is hidden by default', diagrams?.sourcesHidden === true)
    check(
      'math and Mermaid Markdown round-trip',
      diagrams?.markdown?.includes('$E = mc^2$') === true &&
        diagrams.markdown.includes('$$') &&
        diagrams.markdown.includes('```mermaid') &&
        diagrams.markdown.includes('Done\\nNext line'),
      diagrams?.markdown ?? ''
    )
    const pngPath = join(TEST_DIR, 'diagram.png')
    const originalDiagramSaveDialog = dialog.showSaveDialog
    let cancelPng = false
    let pngDialogs = 0
    dialog.showSaveDialog = (async () => {
      pngDialogs++
      return { canceled: cancelPng, filePath: cancelPng ? undefined : pngPath }
    }) as typeof dialog.showSaveDialog
    try {
      const saveDiagram = () => js(`(async () => {
        const button = document.querySelector('.diagram-png-btn:not([hidden])')
        if (!button || button.disabled) return false
        button.click()
        for (let i = 0; button.disabled && i < 100; i++) {
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        return !button.disabled
      })()`)
      await saveDiagram()
      const png = await fs.readFile(pngPath)
      const size = nativeImage.createFromBuffer(png).getSize()
      check('diagram toolbar saves a decodable PNG', pngDialogs === 1 &&
        png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && size.width > 100 && size.height > 50)
      cancelPng = true
      const ready = await saveDiagram()
      check('canceling PNG export restores the toolbar', ready === true && pngDialogs === 2)
    } finally {
      dialog.showSaveDialog = originalDiagramSaveDialog
    }

    const previewSourceToggle = (await js(`(async () => {
      const preview = document.querySelector('.formula-preview')
      const wrap = preview?.closest('.code-block-wrap')
      if (!preview || !wrap) return { ok: false }
      preview.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: 320, clientY: 260
      }))
      await new Promise(r => setTimeout(r, 300))
      const show = Array.from(document.querySelectorAll('.ctx-item'))
        .find(item => item.textContent.includes('显示可编辑源码'))
      if (!show) return { ok: false, showFound: false }
      show.click()
      await new Promise(r => setTimeout(r, 200))
      const revealed = wrap.dataset.sourceVisible === 'true' &&
        getComputedStyle(wrap.querySelector('pre')).display !== 'none'

      preview.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: 320, clientY: 260
      }))
      await new Promise(r => setTimeout(r, 300))
      const hide = Array.from(document.querySelectorAll('.ctx-item'))
        .find(item => item.textContent.includes('隐藏可编辑源码'))
      if (hide) hide.click()
      await new Promise(r => setTimeout(r, 200))
      return {
        ok: true,
        showFound: true,
        revealed,
        hideFound: !!hide,
        hiddenAgain: wrap.dataset.sourceVisible === 'false' &&
          getComputedStyle(wrap.querySelector('pre')).display === 'none'
      }
    })()`)) as {
      ok?: boolean
      showFound?: boolean
      revealed?: boolean
      hideFound?: boolean
      hiddenAgain?: boolean
    }
    check(
      'preview context menu toggles editable source',
      previewSourceToggle?.ok === true &&
        previewSourceToggle.revealed === true &&
        previewSourceToggle.hideFound === true &&
        previewSourceToggle.hiddenAgain === true,
      JSON.stringify(previewSourceToggle)
    )
    const diagramHtml = (await js(`window.__inkmarkBuildExportHtml()`)) as string
    check(
      'HTML export renders inline and block math with embedded KaTeX fonts',
      diagramHtml.includes('class="formula-export"') &&
        diagramHtml.includes('data-type="math_inline"') &&
        diagramHtml.includes('class="katex"') &&
        diagramHtml.includes('data:font/woff2;base64,') &&
        !diagramHtml.includes('url(fonts/'),
      `len=${diagramHtml.length}`
    )
    check(
      'HTML export includes rendered Mermaid SVG',
      diagramHtml.includes('class="diagram-export"') && diagramHtml.includes('<svg'),
      `len=${diagramHtml.length}`
    )

    check(
      'Mermaid defaults to Default in the editor and menu',
      await js('document.documentElement.dataset.mermaidStyle') === 'default' &&
        Menu.getApplicationMenu()?.getMenuItemById('mermaid-style-settings')?.submenu?.items
          .find(item => item.label === 'Default')?.checked === true
    )
    for (const style of ['default', 'soft', 'github'] as const) {
      const previous = await js(`({
        style: document.documentElement.dataset.mermaidStyle,
        ids: Array.from(document.querySelectorAll('.mermaid-preview svg'), svg => svg.id)
      })`)
      win.webContents.send(IPC.menuAction, `mermaid-style-${style}`)
      const complete = (await js(`(async () => {
        const previous = ${JSON.stringify(previous)}
        for (let i = 0; i < 40; i += 1) {
          const [flow, sequence] = document.querySelectorAll('.mermaid-preview svg')
          const actorCount = sequence?.querySelectorAll('rect.actor-bottom').length
          const label = Array.from(flow?.querySelectorAll('.edgeLabel text, .edgeLabel foreignObject') ?? [])
            .find(text => text.textContent.includes('Continue'))
          const requestedStyle = document.documentElement.dataset.mermaidStyle === '${style}'
          const updated = previous.style === '${style}' ||
            (flow?.id !== previous.ids[0] && sequence?.id !== previous.ids[1])
          if (requestedStyle && updated && actorCount === 2 && label?.getBBox().width > 0) return true
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        return false
      })()`)) === true
      check(`Mermaid ${style} renders flowchart edge labels and both rows of sequence actors`, complete)
    }
    win.webContents.send(IPC.menuAction, 'mermaid-style-default')

    // Force Chromium's hover state without scrolling or relying on the OS pointer.
    const debuggerSession = win.webContents.debugger
    debuggerSession.attach()
    try {
      await debuggerSession.sendCommand('DOM.enable')
      await debuggerSession.sendCommand('CSS.enable')
      const { root } = await debuggerSession.sendCommand('DOM.getDocument')
      const { nodeIds } = await debuggerSession.sendCommand('DOM.querySelectorAll', {
        nodeId: root.nodeId, selector: '.code-block-wrap[data-preview-kind="mermaid"]'
      })
      await debuggerSession.sendCommand('CSS.forcePseudoState', { nodeId: nodeIds[1], forcedPseudoClasses: ['hover'] })
      const hoverState = (await js(`(() => {
        const sequence = document.querySelectorAll('.code-block-wrap[data-preview-kind="mermaid"]')[1]
        const buttons = [...sequence.querySelectorAll('.diagram-edit-btn, .code-copy-btn')]
        for (const button of buttons) {
          getComputedStyle(button).opacity
          for (const animation of button.getAnimations()) animation.finish()
        }
        return { opacities: buttons.map(button => getComputedStyle(button).opacity),
          selected: sequence.classList.contains('ProseMirror-selectednode') }
      })()`)) as { opacities: string[]; selected: boolean }
      check('hovering an unselected Mermaid diagram shows Copy and Edit source',
        !hoverState.selected && hoverState.opacities.join(',') === '1,1', JSON.stringify(hoverState))
    } finally {
      debuggerSession.detach()
    }
    const sourceFocused = (await js(`(() => {
      const [flow, sequence] = document.querySelectorAll('.code-block-wrap[data-preview-kind="mermaid"]')
      const button = sequence?.querySelector('.diagram-edit-btn')
      if (!button || sequence.classList.contains('ProseMirror-selectednode')) return false
      button.click()
      return sequence.dataset.sourceVisible === 'true' && flow?.dataset.sourceVisible === 'false' &&
        sequence.querySelector('code').contains(window.getSelection().anchorNode)
    })()`)) === true
    if (sourceFocused) await win.webContents.insertText(' updated')
    const sourceUpdated = sourceFocused && (await js(`(async () => {
      for (let i = 0; i < 40; i += 1) {
        const sequence = document.querySelectorAll('.mermaid-preview')[1]
        if (window.__inkmarkGetMarkdown().includes('Server-->>Client: Response updated') &&
            sequence?.querySelector('svg')?.textContent.includes('Response updated')) return true
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      return false
    })()`)) === true
    check('editing an unselected Mermaid diagram updates its source and preview', sourceUpdated)

    const finishedByButton = (await js(`(() => {
      const sequence = document.querySelectorAll('.code-block-wrap[data-preview-kind="mermaid"]')[1]
      const button = sequence?.querySelector('.diagram-edit-btn')
      if (sequence?.dataset.sourceVisible !== 'true' || button?.textContent !== '完成编辑') return false
      button.click()
      const closed = getComputedStyle(sequence.querySelector('pre')).display === 'none' &&
        button.textContent === '编辑源码' && sequence.classList.contains('ProseMirror-selectednode')
      button.click()
      return closed && sequence.dataset.sourceVisible === 'true'
    })()`)) === true
    check('Mermaid Done editing closes the source and allows reopening', finishedByButton)
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    const finishedByEscape = (await js(`(() => {
      const sequence = document.querySelectorAll('.code-block-wrap[data-preview-kind="mermaid"]')[1]
      return getComputedStyle(sequence.querySelector('pre')).display === 'none' &&
        sequence.classList.contains('ProseMirror-selectednode') &&
        window.__inkmarkGetMarkdown().includes('Server-->>Client: Response updated')
    })()`)) === true
    check('Escape exits Mermaid source editing and preserves the changes', finishedByEscape)

    const selectedDiagram = (await js(`(() => {
      const preview = document.querySelector('.mermaid-preview')
      preview?.click()
      return preview?.parentElement.classList.contains('ProseMirror-selectednode') &&
        preview.parentElement.dataset.sourceVisible === 'false'
    })()`)) === true
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Delete' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Delete' })
    await sleep(150)
    const afterDiagramDelete = (await js(`window.__inkmarkGetMarkdown()`)) as string
    check('click and Delete removes only the selected Mermaid block', selectedDiagram &&
      !afterDiagramDelete.includes('flowchart LR') && afterDiagramDelete.includes('sequenceDiagram') &&
      afterDiagramDelete.includes('Paragraph after diagrams.'))

    await js(`document.querySelector('.editor-scroll').scrollTo({ behavior: 'instant', top: 0 })`)
    await sleep(150)
    const diagramMenuDeleted = (await js(`(async () => {
      const previews = document.querySelectorAll('.mermaid-preview')
      previews[previews.length - 1]?.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: 320, clientY: 260
      }))
      await new Promise(resolve => setTimeout(resolve, 100))
      const deleteItem = Array.from(document.querySelectorAll('.ctx-menu .ctx-item'))
        .find(item => item.textContent === '删除图表')
      deleteItem?.click()
      await new Promise(resolve => setTimeout(resolve, 100))
      const markdown = window.__inkmarkGetMarkdown()
      return !!deleteItem && !markdown.includes('sequenceDiagram') && markdown.includes('Paragraph after diagrams.')
    })()`)) === true
    check('Mermaid context menu deletes the diagram under the pointer', diagramMenuDeleted)

    // 10. Folder-wide keyword search (content + filename).
    await fs.writeFile(
      join(TEST_DIR, 'docs', 'search-test.md'),
      '# Keyword Alpha\n\nhello world\n\nfoo bar\n\nHELLO again\n'
    )
    const searchRes = (await js(
      `window.api.searchFiles('/tmp/inkmark-selftest/docs', 'hello')`
    )) as Array<{ path: string; name: string; nameMatch: boolean; matches: unknown[] }>
    check(
      'search files by content',
      Array.isArray(searchRes) &&
        searchRes.some((r) => r.name === 'search-test.md' && r.matches.length === 2) &&
        searchRes.every((r) => r.matches.length > 0),
      JSON.stringify(searchRes?.map((r) => ({ name: r.name, matches: r.matches.length })))
    )
    const searchName = (await js(
      `window.api.searchFiles('/tmp/inkmark-selftest/docs', 'search-test')`
    )) as Array<{ path: string; name: string; nameMatch: boolean }>
    check(
      'search files by name',
      Array.isArray(searchName) && searchName.some((r) => r.nameMatch && r.path.endsWith('search-test.md')),
      JSON.stringify(searchName?.map((r) => r.name))
    )

    const regexName = (await js(
      `window.api.searchFiles('/tmp/inkmark-selftest/docs', 'search-.*', { regex: true })`
    )) as Array<{ name: string; nameMatch: boolean }>
    check(
      'regex filename search',
      Array.isArray(regexName) && regexName.some((r) => r.name === 'search-test.md' && r.nameMatch),
      JSON.stringify(regexName?.map((r) => r.name))
    )
    const caseSensitive = (await js(
      `window.api.searchFiles('/tmp/inkmark-selftest/docs', 'hello', { caseSensitive: true })`
    )) as Array<{ name: string; matches: unknown[] }>
    check(
      'case-sensitive content search',
      Array.isArray(caseSensitive) &&
        caseSensitive.some((r) => r.name === 'search-test.md' && r.matches.length === 1),
      JSON.stringify(caseSensitive?.map((r) => ({ name: r.name, matches: r.matches.length })))
    )
    const wholeWord = (await js(
      `window.api.searchFiles('/tmp/inkmark-selftest/docs', 'hell', { wholeWord: true })`
    )) as Array<{ name: string; matches: unknown[] }>
    check(
      'whole-word content search',
      Array.isArray(wholeWord) && wholeWord.length === 0,
      JSON.stringify(wholeWord?.map((r) => ({ name: r.name, matches: r.matches.length })))
    )
    const regexContent = (await js(
      `window.api.searchFiles('/tmp/inkmark-selftest/docs', '^foo', { regex: true })`
    )) as Array<{ name: string; matches: unknown[] }>
    check(
      'regex content search (line anchor)',
      Array.isArray(regexContent) &&
        regexContent.some((r) => r.name === 'search-test.md' && r.matches.length === 1),
      JSON.stringify(regexContent?.map((r) => ({ name: r.name, matches: r.matches.length })))
    )
    const invalidRegex = (await js(
      `window.api.searchFiles('/tmp/inkmark-selftest/docs', '([unclosed', { regex: true })`
    )) as unknown[]
    check('invalid regex returns empty', Array.isArray(invalidRegex) && invalidRegex.length === 0)

    // 11. UI flow: open the folder in the app, switch to the search tab, type a
    // query, click a match → opens the file and jumps to the match.
    const originalShowOpen = dialog.showOpenDialog.bind(dialog)
    const looseSearchPath = join(TEST_DIR, 'sidebar-standalone.md')
    await fs.writeFile(looseSearchPath, 'hello from a standalone file')
    const setSearchInput = async (selector: string, value: string): Promise<void> => {
      await js(`(() => {
        const input = document.querySelector(${JSON.stringify(selector)})
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
    }
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [looseSearchPath]
    })) as typeof dialog.showOpenDialog
    try {
      win.webContents.send(IPC.menuAction, 'close-folder')
      win.webContents.send(IPC.menuAction, 'open')
      await sleep(500)
      win.webContents.send(IPC.menuAction, 'search-folder')
      await sleep(300)
      await setSearchInput('.search-input', 'standalone file')
      await sleep(600)
      const looseMatches = await js(`Array.from(document.querySelectorAll('.search-file-name'), row => row.textContent)`)
      check('sidebar searches a standalone file without opening a folder',
        JSON.stringify(looseMatches) === JSON.stringify(['sidebar-standalone.md']))
    } finally {
      dialog.showOpenDialog = originalShowOpen
    }
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [`${TEST_DIR}/docs`]
    })) as typeof dialog.showOpenDialog
    try {
      win.webContents.send(IPC.menuAction, 'open-folder')
      await sleep(800)
    } finally {
      dialog.showOpenDialog = originalShowOpen
    }
    win.webContents.send(IPC.menuAction, 'search-folder')
    await sleep(400)
    const replaceFile = join(TEST_DIR, 'docs', 'sidebar-token.md')
    const nameOnlyFile = join(TEST_DIR, 'docs', 'sidebar-token-name.md')
    const otherFile = join(TEST_DIR, 'docs', 'replace-other.md')
    const staleFile = join(TEST_DIR, 'docs', 'replace-stale.md')
    const token = 'sidebar-token'
    const repeated = Array.from({ length: 70 }, (_, n) => token + n)
    const documentText = (words: string[]): string => '\uFEFF# Results\r\n' + words.join(' ') + '\r\n'
    await fs.writeFile(replaceFile, documentText(repeated))
    await fs.writeFile(nameOnlyFile, 'name only\n')
    await fs.writeFile(otherFile, token + ' / ' + token)
    await fs.writeFile(staleFile, token)

    const clickSearch = async (selector: string): Promise<void> => {
      for (let i = 0; i < 50; i++) {
        if (await js(`(() => {
          const button = document.querySelector(${JSON.stringify(selector)})
          if (!button || button.matches(':disabled')) return false
          button.click()
          return true
        })()`)) return
        await sleep(100)
      }
      throw new Error('Missing search control: ' + selector)
    }
    const targetRow = `.search-file:has([title="${replaceFile}"])`
    await setSearchInput('.search-input', 'sidebar-refresh-test')
    await setSearchInput('.search-replacement input', 'replacement preview')
    await clickSearch('.search-options .mode-btn:first-child')
    await clickSearch('.sidebar-tabs .tab:first-child')
    const searchHidden = await js(`getComputedStyle(document.querySelector('.search-panel')).display === 'none'`)
    await clickSearch('.sidebar-tabs .tab:nth-child(2)')
    check('sidebar keeps search inputs and options when switching tabs', searchHidden === true &&
      (await js(`document.querySelector('.search-input').value === 'sidebar-refresh-test' &&
        document.querySelector('.search-replacement input').value === 'replacement preview' &&
        document.querySelector('.search-options .mode-btn:first-child').getAttribute('aria-pressed') === 'true'`)) === true)
    await sleep(600)
    const refreshedPath = join(TEST_DIR, 'docs', 'refresh-search.md')
    await fs.writeFile(refreshedPath, 'sidebar-refresh-test')
    await clickSearch('.refresh-search')
    await sleep(600)
    check('sidebar refresh reruns the current query for new files',
      (await js(`document.querySelector('.search-input').value === 'sidebar-refresh-test' &&
        Array.from(document.querySelectorAll('.search-file-name')).some(name => name.textContent === 'refresh-search.md')`)) === true)
    await clickSearch('.search-options .mode-btn:first-child')
    const searchLayout = await js(`(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect()
      const sidebar = document.querySelector('.sidebar')
      const originalWidth = sidebar.style.width
      sidebar.style.width = '160px'
      const fitsNarrowSidebar = box('.search-input').width >= 36 &&
        box('.search-mode-toggle').right <= box('.search-options').right &&
        box('.refresh-search').right <= box('.search-bar').right &&
        box('.search-replacement .replace-all').right <= box('.search-bar').right
      sidebar.style.width = originalWidth
      const toggle = box('.search-disclosure')
      const search = box('.search-options')
      const options = box('.search-mode-toggle')
      const field = box('.search-replacement .search-field')
      const preserve = box('.preserve-case')
      const all = box('.search-replacement .replace-all')
      const refresh = box('.refresh-search')
      return fitsNarrowSidebar && toggle.right <= search.left && toggle.top <= search.top && toggle.bottom >= field.bottom &&
        search.left === field.left && search.bottom < field.top && options.right <= search.right &&
        options.top >= search.top && options.bottom <= search.bottom && preserve.right <= field.right &&
        preserve.top >= field.top && preserve.bottom <= field.bottom && field.right < all.left &&
        search.right === field.right && search.right < refresh.left &&
        refresh.left === all.left && refresh.right === all.right && refresh.bottom < all.top
    })()`)
    check('sidebar search and replacement controls align in two rows', searchLayout === true)
    await clickSearch('.search-disclosure')
    check('sidebar disclosure collapses the replacement row',
      (await js(`!document.querySelector('.search-replacement') && document.querySelector('.search-disclosure').getAttribute('aria-expanded') === 'false'`)) === true)
    await clickSearch('.search-disclosure')
    await setSearchInput('.search-input', token)
    await setSearchInput('.search-replacement input', '$&')
    await clickSearch(targetRow + ' .search-file-header')
    await sleep(400)
    await clickSearch(targetRow + ' .search-pagination button:last-child')
    await clickSearch(targetRow + ' .replace-hit')
    await sleep(600)
    const afterOne = [...repeated]
    afterOne[15] = '$&15'
    check('sidebar replaces the selected occurrence on a later page', await fs.readFile(replaceFile, 'utf8') === documentText(afterOne))
    await clickSearch(targetRow + ' .replace-file')
    await sleep(600)
    check('sidebar replaces the full file beyond the preview, preserving BOM and CRLF',
      await fs.readFile(replaceFile, 'utf8') === documentText(repeated.map((_, n) => '$&' + n)) &&
      await fs.readFile(otherFile, 'utf8') === token + ' / ' + token &&
      (await js(`window.__inkmarkGetMarkdown().includes('$&69')`)) === true)

    // Replace-all can finish other files when one result has become stale.
    await fs.writeFile(staleFile, 'external edit ' + token)
    await setSearchInput('.search-replacement input', '')
    await clickSearch('.search-replacement .replace-all')
    await sleep(800)
    check('sidebar replace-all deletes content, preserves filenames and reports a changed file',
      await fs.readFile(otherFile, 'utf8') === ' / ' &&
      await fs.readFile(nameOnlyFile, 'utf8') === 'name only\n' &&
      await fs.readFile(staleFile, 'utf8') === 'external edit ' + token &&
      (await js(`document.querySelector('.search-report')?.textContent.includes(${JSON.stringify(staleFile)})`)) === true)
    await clickSearch('.search-replacement .replace-all')
    await sleep(600)
    check('sidebar refreshes after replacement and excludes name-only hits',
      await fs.readFile(staleFile, 'utf8') === 'external edit ' &&
      (await js(`document.querySelector('.search-replacement .replace-all').disabled &&
        !document.querySelector('.replace-file, .replace-hit') && document.querySelectorAll('.search-badge').length === 2`)) === true)

    await fs.writeFile(otherFile, 'sample Sample SAMPLE')
    await setSearchInput('.search-input', 'sample')
    await setSearchInput('.search-replacement input', 'word')
    await clickSearch('.preserve-case')
    await sleep(600)
    const replacementPreview = await js(`Array.from(document.querySelectorAll('.search-hit'), hit => [
      hit.querySelector('del')?.textContent, hit.querySelector('ins')?.textContent
    ])`)
    check('sidebar previews removed text and case-preserved replacement before writing',
      JSON.stringify(replacementPreview) === JSON.stringify([['sample', 'word'], ['Sample', 'Word'], ['SAMPLE', 'WORD']]) &&
      await fs.readFile(otherFile, 'utf8') === 'sample Sample SAMPLE',
      JSON.stringify(replacementPreview))
    await clickSearch('.search-replacement .replace-all')
    await sleep(600)
    check('sidebar AB control preserves matched case', await fs.readFile(otherFile, 'utf8') === 'word Word WORD')
    await clickSearch('.preserve-case')

    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(300)
    await js(`(() => {
      const input = document.querySelector('.source-editor')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'unsaved X42 edit')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await fs.writeFile(otherFile, 'X23 X45')
    await clickSearch('.search-options .mode-btn:last-child')
    await setSearchInput('.search-input', 'X[0-9]+')
    await setSearchInput('.search-replacement input', 'done')
    await clickSearch('.search-replacement .replace-all')
    await sleep(650)
    check('sidebar regex replace-all updates a dirty buffer and a saved file together',
      (await js(`document.querySelector('.source-editor').value === 'unsaved done edit' && document.title.startsWith('●')`)) === true &&
      await fs.readFile(otherFile, 'utf8') === 'done done' &&
      await fs.readFile(replaceFile, 'utf8') === documentText(repeated.map((_, n) => '$&' + n)))
    await clickSearch('.search-options .mode-btn:last-child')
    await clickSearch('.search-disclosure')
    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(300)

    const uiSearch = (await js(`(async () => {
      const input = document.querySelector('.search-input')
      if (!input) return { ok: false }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, 'hello')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 1400))
      const hits = Array.from(document.querySelectorAll('.search-hit'))
      const looseMatch = hits.some(h => h.textContent.includes('hello from a standalone file'))
      const firstHit = hits.find(h => h.textContent.includes('hello world'))
      if (!firstHit) return { ok: true, hits: hits.length, labels: hits.slice(0, 3).map(h => h.textContent) }
      firstHit.click()
      await new Promise(r => setTimeout(r, 1200))
      const sel = window.getSelection()?.toString() ?? ''
      const h1 = document.querySelector('.ProseMirror h1')?.textContent
      return { ok: true, hits: hits.length, looseMatch, sel, h1 }
    })()`)) as { ok?: boolean; hits?: number; looseMatch?: boolean; labels?: string[]; sel?: string; h1?: string | null }
    check(
      'search panel shows results',
      uiSearch?.ok === true && (uiSearch.hits ?? 0) >= 2,
      JSON.stringify({ ok: uiSearch?.ok, hits: uiSearch?.hits, labels: uiSearch?.labels })
    )
    check(
      'search result opens + jumps to match',
      uiSearch?.h1 === 'Keyword Alpha' && uiSearch?.sel?.toLowerCase() === 'hello',
      JSON.stringify({ h1: uiSearch?.h1, sel: uiSearch?.sel })
    )
    check('sidebar searches standalone files together with open folders', uiSearch.looseMatch === true)

    const regexUi = (await js(`(async () => {
      const buttons = Array.from(document.querySelectorAll('.search-panel .mode-btn'))
      buttons[2]?.click()
      await new Promise(r => setTimeout(r, 300))
      const input = document.querySelector('.search-input')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, 'h.llo')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 1200))
      const files = Array.from(document.querySelectorAll('.search-file-name')).map(e => e.textContent)
      return { files }
    })()`)) as { files?: string[] }
    check(
      'search UI regex mode',
      Array.isArray(regexUi?.files) && regexUi.files.includes('search-test.md'),
      JSON.stringify(regexUi?.files)
    )
    // Turn the regex toggle back off for later tests.
    await js(`(Array.from(document.querySelectorAll('.search-panel .mode-btn'))[2]?.click(), true)`)

    // 12. In-document find bar: count matches, Enter navigates and selects.
    win.webContents.send(IPC.menuAction, 'find')
    await sleep(400)
    const find = (await js(`(async () => {
      const input = document.querySelector('.findbar input')
      if (!input) return { ok: false }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, 'hello')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 500))
      const count1 = document.querySelector('.find-count')?.textContent
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await new Promise(r => setTimeout(r, 400))
      const count2 = document.querySelector('.find-count')?.textContent
      const sel2 = window.getSelection()?.toString() ?? ''
      return { ok: true, count1: count1?.trim(), count2: count2?.trim(), sel2: sel2.toLowerCase() }
    })()`)) as { ok?: boolean; count1?: string; count2?: string; sel2?: string }
    check(
      'find bar counts matches',
      find?.ok === true && find?.count1 === '1/2',
      JSON.stringify(find)
    )
    check(
      'find bar Enter navigates to next match',
      find?.ok === true && find?.count2 === '2/2' && find?.sel2 === 'hello',
      JSON.stringify(find)
    )
    // VS Code-style options: Aa (case), ab (whole word), .* (regex).
    const findCase = (await js(`(async () => {
      const buttons = Array.from(document.querySelectorAll('.findbar .mode-btn'))
      buttons[0]?.click()
      await new Promise(r => setTimeout(r, 200))
      const input = document.querySelector('.findbar input')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, 'hello')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 600))
      return { count: document.querySelector('.find-count')?.textContent?.trim() }
    })()`)) as { count?: string }
    check('find bar case-sensitive (Aa)', findCase?.count === '1/1', JSON.stringify(findCase))
    const findWholeWord = (await js(`(async () => {
      const buttons = Array.from(document.querySelectorAll('.findbar .mode-btn'))
      buttons[0]?.click()
      buttons[1]?.click()
      await new Promise(r => setTimeout(r, 200))
      const input = document.querySelector('.findbar input')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, 'hell')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 600))
      buttons[1]?.click()
      await new Promise(r => setTimeout(r, 400))
      const without = document.querySelector('.find-count')?.textContent?.trim()
      buttons[1]?.click()
      await new Promise(r => setTimeout(r, 400))
      return {
        with: document.querySelector('.find-count')?.textContent?.trim(),
        without
      }
    })()`)) as { with?: string; without?: string }
    check(
      'find bar whole-word (ab)',
      findWholeWord?.with === '无匹配' && findWholeWord?.without === '1/2',
      JSON.stringify(findWholeWord)
    )
    const findRegex = (await js(`(async () => {
      const buttons = Array.from(document.querySelectorAll('.findbar .mode-btn'))
      buttons[2]?.click()
      await new Promise(r => setTimeout(r, 200))
      const input = document.querySelector('.findbar input')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, 'h.llo')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 600))
      const count = document.querySelector('.find-count')?.textContent?.trim()
      buttons[2]?.click()
      await new Promise(r => setTimeout(r, 400))
      return { count }
    })()`)) as { count?: string }
    check('find bar regex (.*)', findRegex?.count === '1/2', JSON.stringify(findRegex))
    // Leave all toggles off for the replace tests.
    await js(`(async () => {
      const buttons = Array.from(document.querySelectorAll('.findbar .mode-btn'))
      if (buttons[0]?.classList.contains('active')) buttons[0].click()
      if (buttons[1]?.classList.contains('active')) buttons[1].click()
      if (buttons[2]?.classList.contains('active')) buttons[2].click()
      return true
    })()`)

    // With the find bar already open, Ctrl+F should use a non-empty editor
    // selection as the new query and immediately run that search.
    const findSelectionReady = (await js(`(() => {
      const editor = document.querySelector('.ProseMirror')
      if (!editor) return false
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        const index = node.textContent?.indexOf('world') ?? -1
        if (index < 0) continue
        const range = document.createRange()
        range.setStart(node, index)
        range.setEnd(node, index + 'world'.length)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        editor.focus()
        return selection?.toString() === 'world'
      }
      return false
    })()`)) as boolean
    await sleep(200)
    win.webContents.send(IPC.menuAction, 'find')
    await sleep(700)
    const selectionFind = (await js(`(() => ({
      query: document.querySelector('.findbar input')?.value,
      count: document.querySelector('.find-count')?.textContent?.trim()
    }))()`)) as { query?: string; count?: string }
    check(
      'Ctrl+F searches the selected editor text when find is already open',
      findSelectionReady && selectionFind?.query === 'world' && selectionFind?.count === '1/1',
      JSON.stringify({ findSelectionReady, ...selectionFind })
    )

    // Close the find bar.
    await js(`(document.querySelector('.findbar .find-btn:last-child')?.click(), true)`)

    // 12b. Find & replace: the Ctrl+H menu action opens the replace row;
    // replace one occurrence, then replace all.
    win.webContents.send(IPC.menuAction, 'replace')
    await sleep(400)
    const replaceUi = (await js(`(async () => {
      const input = document.querySelector('.findbar input')
      const repInput = document.querySelector('.findbar .findbar-replace input')
      if (!input || !repInput) return { ok: false }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, 'hello')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      setter.call(repInput, 'WORLD')
      repInput.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 600))
      const count = document.querySelector('.find-count')?.textContent?.trim()
      const one = document.querySelector('.findbar-replace .replace-btn')
      if (!one) return { ok: false }
      const editor = document.querySelector('.ProseMirror')
      editor.focus()
      getSelection().collapse(editor.querySelector('p').firstChild, 0)
      document.execCommand('insertText', false, 'prefix ')
      await new Promise(r => setTimeout(r, 150))
      one.click()
      await new Promise(r => setTimeout(r, 700))
      const afterOne = window.__inkmarkGetMarkdown()
      const allBtn = Array.from(document.querySelectorAll('.findbar-replace .replace-btn'))[1]
      allBtn?.click()
      await new Promise(r => setTimeout(r, 700))
      return { ok: true, count, afterOne, afterAll: window.__inkmarkGetMarkdown() }
    })()`)) as { ok?: boolean; count?: string; afterOne?: string | null; afterAll?: string | null }
    check(
      'replace row opens via Ctrl+H action',
      replaceUi?.ok === true && replaceUi?.count === '1/2',
      JSON.stringify({ ok: replaceUi?.ok, count: replaceUi?.count })
    )
    check(
      'replace one occurrence at its new position after a visual edit',
      (replaceUi?.afterOne ?? '').includes('prefix WORLD world') &&
        (replaceUi?.afterOne ?? '').includes('HELLO again'),
      JSON.stringify(replaceUi?.afterOne)
    )
    check(
      'replace all occurrences',
      (replaceUi?.afterAll ?? '').includes('WORLD world') &&
        (replaceUi?.afterAll ?? '').includes('WORLD again') &&
        !(replaceUi?.afterAll ?? '').toLowerCase().includes('hello'),
      JSON.stringify(replaceUi?.afterAll)
    )

    // 12c. Typora-style editor keymaps (Ctrl+1..6 headings, Ctrl+0 paragraph,
    // Ctrl+=/- heading level, Ctrl+Shift+K code fence, Ctrl+Shift+Q quote,
    // Ctrl+Shift+[ / ] lists, Ctrl+T table). Each block-level shortcut is
    // preceded by Ctrl+0 so every command runs on a plain paragraph.
    const press = async (key: string, ctrl = true, shift = false): Promise<void> => {
      await js(`(async () => {
        const pm = document.querySelector('.ProseMirror')
        pm.focus()
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ctrlKey: ${ctrl}, shiftKey: ${shift}, bubbles: true, cancelable: true }))
        await new Promise(r => setTimeout(r, 300))
        return true
      })()`)
    }
    const h1Count = async (): Promise<number> =>
      (await js(`document.querySelectorAll('.ProseMirror h1').length`)) as number
    await press('1')
    check('Ctrl+1 heading', (await h1Count()) === 2, String(await h1Count()))
    await press('0')
    check('Ctrl+0 paragraph', (await h1Count()) === 1, String(await h1Count()))
    await press('=')
    check('Ctrl+= increase heading', (await h1Count()) === 2, String(await h1Count()))
    await press('-')
    check('Ctrl+- decrease heading', (await h1Count()) === 1, String(await h1Count()))
    await press('[', true, true)
    check(
      'Ctrl+Shift+[ ordered list',
      (await js(`!!document.querySelector('.ProseMirror ol')`)) === true
    )
    await press('0')
    await press(']', true, true)
    check(
      'Ctrl+Shift+] bullet list',
      (await js(`!!document.querySelector('.ProseMirror ul')`)) === true
    )
    await press('0')
    await press('q', true, true)
    check(
      'Ctrl+Shift+Q blockquote',
      (await js(`!!document.querySelector('.ProseMirror blockquote')`)) === true
    )
    await press('0')
    await press('k', true, true)
    check(
      'Ctrl+Shift+K code fence',
      (await js(`!!document.querySelector('.ProseMirror pre')`)) === true
    )
    await press('0')
    await press('t')
    check(
      'Ctrl+T table',
      (await js(`!!document.querySelector('.ProseMirror table')`)) === true
    )
    // Close the find bar again (it was reopened by the replace action).
    await js(`(document.querySelector('.findbar .find-btn:last-child')?.click(), true)`)
    await sleep(200)

    // 12d. New document: focus moves to the editor and the caret is shown.
    await js(`(document.querySelector('.zoom-in')?.focus(), true)`)
    win.webContents.send(IPC.menuAction, 'new')
    await sleep(500)
    const afterNew = (await js(`(async () => {
      const pm = document.querySelector('.ProseMirror')
      return {
        isPm: document.activeElement === pm,
        h1Gone: !document.querySelector('.ProseMirror h1')
      }
    })()`)) as { isPm?: boolean; h1Gone?: boolean }
    check('new document focuses editor', afterNew?.isPm === true, JSON.stringify(afterNew))
    check('new document clears content', afterNew?.h1Gone === true)
    // Source mode variant: the textarea gets the caret instead.
    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(400)
    await js(`(document.querySelector('.zoom-in')?.focus(), true)`)
    win.webContents.send(IPC.menuAction, 'new')
    await sleep(400)
    const srcFocus = (await js(
      `document.activeElement === document.querySelector('.source-editor')`
    )) as boolean
    check('new document focuses source editor', srcFocus === true)
    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(400)

    // 12e. Status bar zoom display.
    const zoomInitial = (await js(`document.querySelector('.zoom-value')?.textContent`)) as string | null
    check('status bar shows zoom', zoomInitial === '100%', String(zoomInitial))
    const zoomIn = (await js(`(async () => {
      document.querySelector('.zoom-in')?.click()
      await new Promise(r => setTimeout(r, 400))
      return document.querySelector('.zoom-value')?.textContent
    })()`)) as string | null
    check('zoom in updates display', zoomIn === '110%', String(zoomIn))
    win.webContents.send(IPC.menuAction, 'zoom-reset')
    await sleep(400)
    const zoomReset = (await js(`document.querySelector('.zoom-value')?.textContent`)) as string | null
    check('zoom reset via menu action', zoomReset === '100%', String(zoomReset))
    win.webContents.send(IPC.menuAction, 'zoom-out')
    await sleep(400)
    const zoomOut = (await js(`document.querySelector('.zoom-value')?.textContent`)) as string | null
    check('zoom out via menu action', zoomOut === '91%', String(zoomOut))
    win.webContents.send(IPC.menuAction, 'zoom-reset')
    await sleep(400)

    // 12d. Sidebar toggle icons and drag-resize.
    const toggleIcons = (await js(`(async () => {
      const left = '.app > aside.sidebar:not(.outline-sidebar)'
      const outline = '.app > aside.sidebar.outline-sidebar'
      const beforeSidebar = !!document.querySelector(left)
      const beforeOutline = !!document.querySelector(outline)
      document.querySelector('.toggle-sidebar-btn')?.click()
      await new Promise(r => setTimeout(r, 300))
      const afterSidebar = !!document.querySelector(left)
      document.querySelector('.toggle-sidebar-btn')?.click()
      await new Promise(r => setTimeout(r, 300))
      const restoredSidebar = !!document.querySelector(left)
      document.querySelector('.toggle-outline-btn')?.click()
      await new Promise(r => setTimeout(r, 300))
      const afterOutline = !!document.querySelector(outline)
      document.querySelector('.toggle-outline-btn')?.click()
      await new Promise(r => setTimeout(r, 300))
      const restoredOutline = !!document.querySelector(outline)
      return { beforeSidebar, afterSidebar, restoredSidebar, beforeOutline, afterOutline, restoredOutline }
    })()`)) as {
      beforeSidebar?: boolean; afterSidebar?: boolean; restoredSidebar?: boolean
      beforeOutline?: boolean; afterOutline?: boolean; restoredOutline?: boolean
    }
    check(
      'sidebar toggle icon works',
      toggleIcons?.beforeSidebar === true && toggleIcons?.afterSidebar === false && toggleIcons?.restoredSidebar === true,
      JSON.stringify(toggleIcons)
    )
    check(
      'outline toggle icon works',
      toggleIcons?.beforeOutline === true && toggleIcons?.afterOutline === false && toggleIcons?.restoredOutline === true,
      JSON.stringify(toggleIcons)
    )

    const resizeLeft = (await js(`(async () => {
      const sidebar = document.querySelector('.app > aside.sidebar:not(.outline-sidebar)')
      const handle = sidebar?.querySelector('.resize-handle')
      if (!sidebar || !handle) return { ok: false }
      const before = sidebar.getBoundingClientRect().width
      const rect = handle.getBoundingClientRect()
      const x = rect.left + 3
      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: 200 }))
      await new Promise(r => setTimeout(r, 50))
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: x + 120, clientY: 200 }))
      await new Promise(r => setTimeout(r, 50))
      window.dispatchEvent(new MouseEvent('mouseup', { clientX: x + 120, clientY: 200 }))
      await new Promise(r => setTimeout(r, 200))
      return { ok: true, before, after: sidebar.getBoundingClientRect().width }
    })()`)) as { ok?: boolean; before?: number; after?: number }
    check(
      'left sidebar drag resize',
      resizeLeft?.ok === true &&
        (resizeLeft.after ?? 0) >= (resizeLeft.before ?? 0) + 100 &&
        (resizeLeft.after ?? 0) <= 620,
      JSON.stringify(resizeLeft)
    )
    const resetLeft = (await js(`(async () => {
      const handle = document.querySelector('.app > aside.sidebar:not(.outline-sidebar) .resize-handle')
      handle?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      await new Promise(r => setTimeout(r, 250))
      const w = document.querySelector('.app > aside.sidebar:not(.outline-sidebar)')?.getBoundingClientRect().width
      return { w }
    })()`)) as { w?: number }
    check('sidebar dblclick resets width', Math.abs((resetLeft?.w ?? 0) - 260) < 2, JSON.stringify(resetLeft))

    const resizeOutline = (await js(`(async () => {
      const sidebar = document.querySelector('.app > aside.sidebar.outline-sidebar')
      const handle = sidebar?.querySelector('.resize-handle')
      if (!sidebar || !handle) return { ok: false }
      const before = sidebar.getBoundingClientRect().width
      const rect = handle.getBoundingClientRect()
      const x = rect.left + 3
      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: 200 }))
      await new Promise(r => setTimeout(r, 50))
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: x - 100, clientY: 200 }))
      await new Promise(r => setTimeout(r, 50))
      window.dispatchEvent(new MouseEvent('mouseup', { clientX: x - 100, clientY: 200 }))
      await new Promise(r => setTimeout(r, 200))
      return { ok: true, before, after: sidebar.getBoundingClientRect().width }
    })()`)) as { ok?: boolean; before?: number; after?: number }
    check(
      'outline sidebar drag resize',
      resizeOutline?.ok === true &&
        (resizeOutline.after ?? 0) >= (resizeOutline.before ?? 0) + 80 &&
        (resizeOutline.after ?? 0) <= 620,
      JSON.stringify(resizeOutline)
    )

    // 12e. Status bar context menu: show/hide items.
    const menuOpen = (await js(`(async () => {
      document.querySelector('.statusbar').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 700 }))
      await new Promise(r => setTimeout(r, 400))
      const items = Array.from(document.querySelectorAll('.statusbar-menu .menu-item')).map(e => e.textContent || '')
      return { ok: !!document.querySelector('.statusbar-menu'), n: items.length }
    })()`)) as { ok?: boolean; n?: number }
    check(
      'status bar context menu opens',
      menuOpen?.ok === true && menuOpen.n === 9,
      JSON.stringify(menuOpen)
    )
    const toggleWords = (await js(`(async () => {
      const item = Array.from(document.querySelectorAll('.statusbar-menu .menu-item')).find(e => (e.textContent || '').includes('词') && !(e.textContent || '').includes('字符'))
      if (!item) return { ok: false }
      item.click()
      await new Promise(r => setTimeout(r, 300))
      const right = document.querySelector('.statusbar-right')?.textContent ?? ''
      return {
        ok: true,
        wordsHidden: !right.includes('词'),
        menuStill: !!document.querySelector('.statusbar-menu'),
        checked: !!item.querySelector('.menu-check.checked')
      }
    })()`)) as { ok?: boolean; wordsHidden?: boolean; menuStill?: boolean; checked?: boolean }
    check(
      'menu toggle hides words',
      toggleWords?.ok === true && toggleWords?.wordsHidden === true && toggleWords?.menuStill === true && toggleWords?.checked === false,
      JSON.stringify(toggleWords)
    )
    const toggleBack = (await js(`(async () => {
      const item = Array.from(document.querySelectorAll('.statusbar-menu .menu-item')).find(e => (e.textContent || '').includes('词') && !(e.textContent || '').includes('字符'))
      if (!item) return { ok: false }
      item.click()
      await new Promise(r => setTimeout(r, 300))
      const right = document.querySelector('.statusbar-right')?.textContent ?? ''
      return { ok: true, wordsVisible: right.includes('词') }
    })()`)) as { ok?: boolean; wordsVisible?: boolean }
    check(
      'menu toggle restores words',
      toggleBack?.ok === true && toggleBack?.wordsVisible === true,
      JSON.stringify(toggleBack)
    )
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await sleep(300)
    const menuGone = (await js(`!document.querySelector('.statusbar-menu')`)) as boolean
    check('status bar menu closes on escape', menuGone === true)

    // 12f. Task checkbox clicks update Markdown, but text clicks do not.
    const taskClickPath = join(TEST_DIR, 'docs', 'task-click.md')
    await fs.writeFile(taskClickPath, '- [ ] Toggle me\n- [x] Keep checked\n')
    win.webContents.send(IPC.openPath, taskClickPath)
    await sleep(800)
    if ((await js(`!!document.querySelector('.source-editor')`)) === true) {
      win.webContents.send(IPC.menuAction, 'toggle-source')
      await sleep(400)
    }
    const checkboxStyle = (await js(`(async () => {
      const li = document.querySelector('.md-body li[data-item-type="task"][data-checked="true"]')
      if (!li) return { ok: false }
      const st = getComputedStyle(li, '::after')
      return {
        ok: true,
        content: st.content,
        borderRightWidth: st.borderRightWidth,
        transformed: st.transform !== 'none'
      }
    })()`)) as { ok?: boolean; content?: string; borderRightWidth?: string; transformed?: boolean }
    check(
      'checkbox uses css-drawn checkmark',
      checkboxStyle?.ok === true &&
        !(checkboxStyle?.content ?? '').includes('✓') &&
        checkboxStyle?.borderRightWidth === '2px' &&
        checkboxStyle?.transformed === true,
      JSON.stringify(checkboxStyle)
    )

    const taskClick = (await js(`(async () => {
      const task = () => document.querySelector('.md-body li[data-item-type="task"]')
      if (!task()) return { found: false }
      const clickBox = () => {
        const li = task()
        if (!li) throw new Error('task item disappeared')
        const box = getComputedStyle(li, '::before')
        const rect = li.getBoundingClientRect()
        const x = rect.left + parseFloat(box.left) + parseFloat(box.width) / 2
        const y = rect.top + parseFloat(box.top) + parseFloat(box.height) / 2
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('task checkbox has no layout')
        li.dispatchEvent(new MouseEvent('click', {
          bubbles: true, cancelable: true,
          clientX: x,
          clientY: y
        }))
      }
      clickBox()
      await new Promise(r => setTimeout(r, 100))
      const checked = task()?.getAttribute('data-checked') === 'true' &&
        window.__inkmarkGetMarkdown()?.includes('[x] Toggle me')
      clickBox()
      await new Promise(r => setTimeout(r, 100))
      const unchecked = task()?.getAttribute('data-checked') === 'false' &&
        window.__inkmarkGetMarkdown()?.includes('[ ] Toggle me')
      const text = task()?.querySelector('p')
      const textRect = text?.getBoundingClientRect()
      text?.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true,
        clientX: (textRect?.left ?? 0) + 5,
        clientY: (textRect?.top ?? 0) + 5
      }))
      await new Promise(r => setTimeout(r, 100))
      return {
        found: true, checked, unchecked,
        textUnchanged: task()?.getAttribute('data-checked') === 'false',
        markdown: window.__inkmarkGetMarkdown()
      }
    })()`)) as { found?: boolean; checked?: boolean; unchecked?: boolean; textUnchanged?: boolean; markdown?: string }
    check('task checkbox toggles on and off in Markdown', taskClick?.checked === true && taskClick?.unchecked === true, JSON.stringify(taskClick))
    check('clicking task text does not toggle checkbox', taskClick?.textUnchanged === true, JSON.stringify(taskClick))

    // 12f. Read-only / edit mode.
    const ro1 = (await js(`(async () => {
      document.querySelector('.toggle-readonly-btn')?.click()
      await new Promise(r => setTimeout(r, 400))
      return {
        editable: document.querySelector('.ProseMirror')?.getAttribute('contenteditable'),
        title: document.title,
        pressed: document.querySelector('.toggle-readonly-btn')?.getAttribute('aria-pressed')
      }
    })()`)) as { editable?: string | null; title?: string; pressed?: string | null }
    check(
      'read-only disables editor',
      ro1?.editable === 'false' && ro1?.pressed === 'true',
      JSON.stringify(ro1)
    )
    check('read-only title suffix', (ro1?.title ?? '').includes('只读'), String(ro1?.title))
    const readOnlyTask = (await js(`(async () => {
      const li = document.querySelector('.md-body li[data-item-type="task"]')
      if (!li) return { found: false }
      const box = getComputedStyle(li, '::before')
      const rect = li.getBoundingClientRect()
      li.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true,
        clientX: rect.left + parseFloat(box.left) + parseFloat(box.width) / 2,
        clientY: rect.top + parseFloat(box.top) + parseFloat(box.height) / 2
      }))
      await new Promise(r => setTimeout(r, 100))
      return {
        found: true,
        unchecked: li.getAttribute('data-checked') === 'false',
        markdown: window.__inkmarkGetMarkdown()
      }
    })()`)) as { found?: boolean; unchecked?: boolean; markdown?: string }
    check('read-only blocks task checkbox clicks', readOnlyTask?.unchecked === true && readOnlyTask?.markdown?.includes('[ ] Toggle me') === true, JSON.stringify(readOnlyTask))
    clipboard.writeText('Before read-only copy')
    const readOnlyCopy = (await js(`(async () => {
      const pm = document.querySelector('.ProseMirror')
      const text = pm.querySelector('li[data-item-type="task"] p')?.firstChild
      if (!text) return null
      const openMenu = async () => {
        text.parentElement.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, clientX: 500, clientY: 300
        }))
        await new Promise(r => setTimeout(r, 100))
        return Array.from(document.querySelectorAll('.ctx-menu .ctx-item'))
      }
      const selection = window.getSelection()
      selection.removeAllRanges()
      const [disabledCopy] = await openMenu()
      const disabledWithoutSelection = disabledCopy?.disabled
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))

      const range = document.createRange()
      range.setStart(text, 0)
      range.setEnd(text, 'Toggle'.length)
      selection.addRange(range)
      const before = window.__inkmarkGetMarkdown()
      const items = await openMenu()
      const labels = items.map(item => item.querySelector('.ctx-label')?.textContent)
      const [copy] = items
      copy?.click()
      await new Promise(r => setTimeout(r, 100))
      return {
        labels,
        disabledWithoutSelection,
        enabledWithSelection: copy?.disabled === false,
        unchanged: window.__inkmarkGetMarkdown() === before,
        menuClosed: !document.querySelector('.ctx-menu')
      }
    })()`)) as {
      labels?: string[]
      disabledWithoutSelection?: boolean
      enabledWithSelection?: boolean
      unchanged?: boolean
      menuClosed?: boolean
    } | null
    check('read-only context menu offers only Copy', JSON.stringify(readOnlyCopy?.labels) === JSON.stringify(['复制']))
    check('read-only Copy requires a selection', readOnlyCopy?.disabledWithoutSelection === true && readOnlyCopy?.enabledWithSelection === true, JSON.stringify(readOnlyCopy))
    check('read-only Copy writes the selected text', clipboard.readText() === 'Toggle')
    check('read-only Copy closes the menu without editing', readOnlyCopy?.unchanged === true && readOnlyCopy?.menuClosed === true)
    win.webContents.send(IPC.menuAction, 'mode-edit')
    await sleep(400)
    const ro3 = (await js(`document.querySelector('.ProseMirror')?.getAttribute('contenteditable')`)) as string | null
    check('mode-edit restores editing', ro3 === 'true', String(ro3))

    const outlinePadding = 'Paragraph between headings.\n\n'.repeat(80)
    await fs.writeFile(join(TEST_DIR, 'docs', 'outline-test.md'),
      `# 同名标题 <!-- first -->\n\n${'😀 Wrapped source line. '.repeat(100)}\n\n${outlinePadding}# 同名标题 <!-- second -->\n\n${outlinePadding}`
        .replaceAll('\n', '\r\n'))
    win.webContents.send(IPC.openPath, `${TEST_DIR}/docs/outline-test.md`)
    const outlineNavigation = (await js(`(async () => {
      const waitFor = async (condition) => {
        for (let i = 0; i < 60; i += 1) {
          if (condition()) return true
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        return false
      }
      if (!await waitFor(() => document.querySelectorAll('.outline-item[title="同名标题"]').length === 2)) return null
      const items = document.querySelectorAll('.outline-item[title="同名标题"]')
      const headings = document.querySelectorAll('.ProseMirror h1')
      const scroller = document.querySelector('.editor-scroll')
      scroller.scrollTo({ behavior: 'instant', top: 0 })
      const { top, bottom } = scroller.getBoundingClientRect()
      const isVisible = (heading) => {
        const rect = heading.getBoundingClientRect()
        return rect.top >= top - 2 && rect.bottom <= bottom
      }
      const secondStartsOffscreen = !isVisible(headings[1])
      items[1].click()
      const reachedSecond = await waitFor(() => isVisible(headings[1]) && !isVisible(headings[0]))
      items[0].click()
      const reachedFirst = await waitFor(() => isVisible(headings[0]) && !isVisible(headings[1]))
      return { secondStartsOffscreen, reachedSecond, reachedFirst }
    })()`)) as { secondStartsOffscreen: boolean; reachedSecond: boolean; reachedFirst: boolean } | null
    check('outline navigation scrolls to each of two same-name headings with comments',
      outlineNavigation?.secondStartsOffscreen && outlineNavigation.reachedSecond && outlineNavigation.reachedFirst || false,
      JSON.stringify(outlineNavigation))

    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(300)
    const sourceNavigation = (await js(`(() => {
      const textarea = document.querySelector('.source-editor')
      const [first, second] = document.querySelectorAll('.outline-item[title="同名标题"]')
      if (!textarea || !second) return null
      const secondOffset = textarea.value.indexOf('# 同名标题 <!-- second -->')
      second.click()
      const scroll = textarea.scrollTop
      const physicalLines = textarea.value.slice(0, secondOffset).split('\\n').length - 1
      const wrapsIncluded = scroll > physicalLines * parseFloat(getComputedStyle(textarea).lineHeight)
      const reachedSecond = document.activeElement === textarea && textarea.selectionStart === secondOffset &&
        textarea.selectionEnd === secondOffset
      first.click()
      return { reachedSecond, wrapsIncluded, reachedFirst: textarea.selectionStart === 0 && textarea.scrollTop === 0 }
    })()`)) as { reachedSecond: boolean; wrapsIncluded: boolean; reachedFirst: boolean } | null
    check('source outline jumps to duplicate headings in CRLF Markdown and accounts for wrapped lines',
      sourceNavigation?.reachedSecond === true && sourceNavigation.wrapsIncluded && sourceNavigation.reachedFirst,
      JSON.stringify(sourceNavigation))

    const sourceAddition = '\n```md\n# Fenced heading\n```\n\n<!--\n# Comment heading\n-->\n\n**实时标题**\n------------\n'
    const liveSourceOutline = (await js(`(async () => {
      const textarea = document.querySelector('.source-editor')
      if (!textarea) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(textarea, textarea.value + ${JSON.stringify(sourceAddition)})
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      for (let i = 0; i < 20; i += 1) {
        const target = document.querySelector('.outline-item[title="实时标题"]')
        if (target) {
          target.click()
          return textarea.selectionStart === textarea.value.indexOf('**实时标题**') &&
            document.querySelectorAll('.outline-item').length === 3
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      return false
    })()`)) === true
    check('source outline updates on edit, supports Setext headings, and ignores fenced code and comments', liveSourceOutline)
    const exportedOutline = await js(`(async () => {
      const doc = new DOMParser().parseFromString(await window.__inkmarkBuildExportHtml(), 'text/html')
      const links = Array.from(doc.querySelectorAll('details.export-outline[open] nav a'))
      const headings = doc.querySelectorAll('main h1, main h2')
      return links.length === 3 && headings.length === 3 && links.every((link, i) =>
        link.textContent === ['同名标题', '同名标题', '实时标题'][i] &&
        doc.getElementById(decodeURIComponent(link.hash.slice(1))) === headings[i])
    })()`)
    check('HTML outline links to each exported heading, including duplicate names', exportedOutline === true)
    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(300)

    // 13. Export documents end to end (save dialogs stubbed).
    await fs.mkdir(join(TEST_DIR, 'docs', 'assets'), { recursive: true })
    await fs.writeFile(join(TEST_DIR, 'docs', 'assets', 'export.png'), png)
    await fs.writeFile(
      join(TEST_DIR, 'docs', 'export-test.md'),
      '# Export Test <!-- heading id export secret -->\n\n## Equation $x$ <!-- math heading export secret -->\n\nInline: $E = mc^2$. <!-- inline export secret -->\n\n*Marked before <!-- emphasis export secret --> marked after.*\n\n[Link before <!-- link export secret --> link after](https://example.com)\n\nKeyboard: <!-- keyboard edit secret --> after keyboard.\n\nLiteral less: 2 < 3 <!-- less-than export secret -->\n\n<!--\n# Comment heading export secret\nComment body export secret\n-->\n\n<!-- first mixed export secret --><span>visible html suffix</span><!-- second mixed export secret -->\n\n<div>\n<!-- nested export secret -->\n</div>\n\n<pre>\n<!-- pre export secret -->\ntext\n</pre>\n\n<!-- trailing export secret -->   \n\n<span title="<!--">attribute marker remains</span>\n\n$$\\frac{a}{b} = \\sqrt{x}$$\n\n![img](assets/export.png)\n\nMenu comment target\n\nTyping target:\n\nCode typing target:\n\nAttribute typing target:\n'
    )
    win.webContents.send(IPC.openPath, `${TEST_DIR}/docs/export-test.md`)
    await sleep(1200)
    const commentState = (await js(`(() => ({
      comments: Array.from(document.querySelectorAll('.ProseMirror .md-comment')).map((node) => ({
        text: node.textContent,
        hasContent: !!node.querySelector('.md-comment-content'),
        contenteditable: node.querySelector('.md-comment-content')?.getAttribute('contenteditable'),
        delimiterCount: node.querySelectorAll('.md-comment-delimiter').length,
        delimitersProtected: Array.from(node.querySelectorAll('.md-comment-delimiter')).every(
          (delimiter) => delimiter.getAttribute('contenteditable') === 'false'
        )
      })),
      headings: Array.from(document.querySelectorAll('.ProseMirror h1,.ProseMirror h2')).map((node) => ({
        text: node.textContent,
        id: node.id
      })),
      outline: Array.from(document.querySelectorAll('.outline-text')).map((node) => node.textContent),
      emphasis: document.querySelector('.ProseMirror em')?.textContent,
      link: document.querySelector('.ProseMirror a[href="https://example.com"]')?.textContent,
      markdown: window.__inkmarkGetMarkdown()
    }))()`)) as {
      comments?: Array<{
        text?: string | null
        hasContent?: boolean
        contenteditable?: string | null
        delimiterCount?: number
        delimitersProtected?: boolean
      }>
      headings?: Array<{ text?: string | null; id?: string }>
      outline?: Array<string | null>
      emphasis?: string | null
      link?: string | null
      markdown?: string
    }
    check(
      'html comments preserve marks, mixed HTML, heading IDs, and outline semantics',
      commentState.comments?.length === 13 &&
        commentState.comments.every(
          (value) =>
            value.hasContent === true &&
            value.contenteditable !== 'false' &&
            value.delimiterCount === 2 &&
            value.delimitersProtected === true
        ) &&
        commentState.comments.some((value) => value.text?.includes('inline export secret')) &&
        commentState.comments.some((value) => value.text?.includes('Comment heading export secret')) &&
        commentState.comments.some((value) => value.text?.includes('second mixed export secret')) &&
        commentState.comments.some((value) => value.text?.includes('nested export secret')) &&
        commentState.comments.some((value) => value.text?.includes('less-than export secret')) &&
        commentState.comments.some((value) => value.text?.includes('pre export secret')) &&
        commentState.headings?.length === 2 &&
        commentState.headings[0]?.id === 'export-test' &&
        commentState.headings[1]?.id === 'equation' &&
        commentState.outline?.includes('Export Test') === true &&
        commentState.outline.includes('Equation') &&
        commentState.outline.every((value) => !value?.includes('heading id export secret')) &&
        commentState.emphasis?.includes('marked after') === true &&
        commentState.link?.includes('link after') === true &&
        commentState.markdown?.includes('<!-- inline export secret -->') === true &&
        commentState.markdown.includes('# Comment heading export secret') &&
        commentState.markdown.includes(
          '*Marked before <!-- emphasis export secret --> marked after.*'
        ) &&
        commentState.markdown.includes(
          '[Link before <!-- link export secret --> link after](https://example.com)'
        ) &&
        commentState.markdown.includes('Literal less: 2 < 3 <!-- less-than export secret -->') &&
        commentState.markdown.includes('<div>\n<!-- nested export secret -->\n</div>') &&
        commentState.markdown.includes('<pre>\n<!-- pre export secret -->\ntext\n</pre>') &&
        commentState.markdown.includes('visible html suffix') &&
        commentState.markdown.includes('<!-- second mixed export secret -->'),
      JSON.stringify(commentState)
    )

    const contextComment = (await js(`(async () => {
      const paragraph = Array.from(document.querySelectorAll('.ProseMirror p'))
        .find((node) => node.textContent === 'Menu comment target')
      const text = paragraph?.firstChild
      const pm = document.querySelector('.ProseMirror')
      if (!(text instanceof Text) || !(pm instanceof HTMLElement)) return { ok: false }
      const start = text.data.indexOf('comment')
      const range = document.createRange()
      range.setStart(text, start)
      range.setEnd(text, start + 'comment'.length)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      pm.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 420,
        clientY: 320
      }))
      await new Promise((resolve) => setTimeout(resolve, 300))
      const button = Array.from(document.querySelectorAll('.ctx-menu .ctx-item'))
        .find((item) => item.querySelector('.ctx-label')?.textContent === '注释')
      const shortcut = button?.querySelector('.ctx-shortcut')?.textContent
      button?.click()
      await new Promise((resolve) => setTimeout(resolve, 300))
      return {
        ok: !!button,
        shortcut,
        count: document.querySelectorAll('.ProseMirror .md-comment').length,
        markdown: window.__inkmarkGetMarkdown()
      }
    })()`)) as { ok?: boolean; shortcut?: string | null; count?: number; markdown?: string }
    check(
      'context menu comments the selected text and shows its shortcut',
      contextComment.ok === true &&
        contextComment.shortcut === 'Ctrl+Alt+/' &&
        contextComment.count === 14 &&
        contextComment.markdown?.includes('Menu <!--comment--> target') === true,
      JSON.stringify(contextComment)
    )

    win.webContents.sendInputEvent({
      type: 'keyDown',
      keyCode: '/',
      modifiers: ['control', 'alt']
    })
    win.webContents.sendInputEvent({
      type: 'keyUp',
      keyCode: '/',
      modifiers: ['control', 'alt']
    })
    await sleep(300)
    const shortcutComment = (await js(`(() => ({
      count: document.querySelectorAll('.ProseMirror .md-comment').length,
      markdown: window.__inkmarkGetMarkdown()
    }))()`)) as { count?: number; markdown?: string }
    check(
      'Ctrl+Alt+/ removes the comment while preserving its text',
      shortcutComment.count === 13 &&
        shortcutComment.markdown?.includes('Menu comment target') === true &&
        !shortcutComment.markdown.includes('Menu <!--comment--> target'),
      JSON.stringify(shortcutComment)
    )

    await js(`(() => {
      const content = Array.from(document.querySelectorAll('.ProseMirror .md-comment-content'))
        .find((node) => node.textContent?.includes('inline export secret'))
      const text = content?.firstChild
      if (!(text instanceof Text)) return false
      document.querySelector('.ProseMirror')?.focus()
      const range = document.createRange()
      range.setStart(text, Math.min(1, text.data.length))
      range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return document.execCommand('insertText', false, 'edited ')
    })()`)
    await sleep(300)
    const editedCommentMarkdown = (await js(`window.__inkmarkGetMarkdown()`)) as string | null
    check(
      'html comment content accepts direct WYSIWYG edits while delimiters stay intact',
      editedCommentMarkdown?.includes('<!-- edited inline export secret -->') === true,
      editedCommentMarkdown ?? ''
    )

    const enterTargeted = (await js(`(() => {
      const content = Array.from(document.querySelectorAll('.ProseMirror .md-comment-content'))
        .find((node) => node.textContent?.includes('keyboard edit secret'))
      const text = content?.firstChild
      if (!(content instanceof HTMLElement) || !(text instanceof Text)) return false
      const offset = text.data.indexOf('keyboard') + 'keyboard'.length
      document.querySelector('.ProseMirror')?.focus()
      const range = document.createRange()
      range.setStart(text, offset)
      range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return selection?.anchorNode === text && selection.anchorOffset === offset
    })()`)) as boolean
    await sleep(100)
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'ENTER' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'ENTER' })
    await sleep(200)
    const newlineCommentState = (await js(`(() => ({
      count: document.querySelectorAll('.ProseMirror .md-comment').length,
      markdown: window.__inkmarkGetMarkdown()
    }))()`)) as { count?: number; markdown?: string }
    check(
      'Enter inserts one literal newline without creating extra comment delimiters',
      enterTargeted === true &&
        newlineCommentState.count === 13 &&
        newlineCommentState.markdown?.includes('<!-- keyboard\n edit secret -->') === true &&
        !newlineCommentState.markdown.includes('-->\n\n<!-- edit secret'),
      JSON.stringify(newlineCommentState)
    )

    const arrowTargeted = (await js(`(() => {
      const content = Array.from(document.querySelectorAll('.ProseMirror .md-comment-content'))
        .find((node) => node.textContent?.includes('keyboard\\n edit secret'))
      const text = content?.firstChild
      if (!(text instanceof Text)) return false
      document.querySelector('.ProseMirror')?.focus()
      const range = document.createRange()
      range.setStart(text, text.data.length)
      range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return selection?.anchorNode === text && selection.anchorOffset === text.data.length
    })()`)) as boolean
    await sleep(100)
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'RIGHT' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'RIGHT' })
    await sleep(100)
    await win.webContents.insertText('X')
    await sleep(150)
    const arrowCommentState = (await js(`(() => ({
      content: Array.from(document.querySelectorAll('.ProseMirror .md-comment-content'))
        .find((node) => node.textContent?.includes('keyboard'))?.textContent,
      markdown: window.__inkmarkGetMarkdown()
    }))()`)) as { content?: string; markdown?: string }
    check(
      'ArrowRight exits a comment without changing its delimiters',
      arrowTargeted === true &&
        arrowCommentState.content === ' keyboard\n edit secret ' &&
        arrowCommentState.markdown?.includes(
          '<!-- keyboard\n edit secret -->X after keyboard.'
        ) === true,
      JSON.stringify(arrowCommentState)
    )

    await js(`(() => {
      const paragraph = Array.from(document.querySelectorAll('.ProseMirror p'))
        .find((node) => node.textContent?.trim() === 'Typing target:')
      const text = paragraph?.firstChild
      if (!(paragraph instanceof HTMLElement) || !(text instanceof Text)) return false
      const range = document.createRange()
      range.setStart(text, text.data.length)
      range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      paragraph.focus()
      return true
    })()`)
    for (const character of ' <!-- typed export secret') {
      await win.webContents.insertText(character)
    }
    await sleep(150)
    const beforeTypedClose = (await js(`(() => ({
      count: document.querySelectorAll('.ProseMirror .md-comment').length,
      closed: Array.from(document.querySelectorAll('.ProseMirror .md-comment'))
        .at(-1)?.getAttribute('data-closed'),
      markdown: window.__inkmarkGetMarkdown()
    }))()`)) as { count?: number; closed?: string | null; markdown?: string }
    check(
      'typing an opener creates an open comment without adding a closing delimiter',
      beforeTypedClose.count === 14 &&
        beforeTypedClose.closed === 'false' &&
        beforeTypedClose.markdown?.includes('<!-- typed export secret') === true &&
        !beforeTypedClose.markdown.includes('typed export secret -->'),
      JSON.stringify(beforeTypedClose)
    )
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'ENTER' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'ENTER' })
    for (const character of 'second line -->') {
      await win.webContents.insertText(character)
    }
    await sleep(200)
    const afterTypedClose = (await js(`(() => ({
      count: document.querySelectorAll('.ProseMirror .md-comment').length,
      markdown: window.__inkmarkGetMarkdown()
    }))()`)) as { count?: number; markdown?: string }
    check(
      'a fully typed comment is recognized without inserting source characters',
      afterTypedClose.count === 14 &&
        afterTypedClose.markdown?.includes(
          'Typing target: <!-- typed export secret\nsecond line -->'
        ) === true,
      JSON.stringify(afterTypedClose)
    )

    await js(`(() => {
      const paragraph = Array.from(document.querySelectorAll('.ProseMirror p'))
        .find((node) => node.textContent?.trim() === 'Code typing target:')
      const text = paragraph?.firstChild
      if (!(text instanceof Text)) return false
      const range = document.createRange()
      range.setStart(text, text.data.length)
      range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return true
    })()`)
    for (const character of ' `<!-- code marker -->`') {
      await win.webContents.insertText(character)
    }
    await sleep(150)
    const codeTypingState = (await js(`(() => ({
      count: document.querySelectorAll('.ProseMirror .md-comment').length,
      code: Array.from(document.querySelectorAll('.ProseMirror code'))
        .some((node) => node.textContent === '<!-- code marker -->'),
      markdown: window.__inkmarkGetMarkdown()
    }))()`)) as { count?: number; code?: boolean; markdown?: string }
    check(
      'comment syntax typed inside inline code remains ordinary code',
      codeTypingState.count === 14 &&
        codeTypingState.code === true &&
        codeTypingState.markdown?.includes('`<!-- code marker -->`') === true,
      JSON.stringify(codeTypingState)
    )

    await js(`(() => {
      const paragraph = Array.from(document.querySelectorAll('.ProseMirror p'))
        .find((node) => node.textContent?.trim() === 'Attribute typing target:')
      const text = paragraph?.firstChild
      if (!(text instanceof Text)) return false
      const range = document.createRange()
      range.setStart(text, text.data.length)
      range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return true
    })()`)
    for (const character of ' <span title="<!-- marker -->">visible</span>') {
      await win.webContents.insertText(character)
    }
    await sleep(150)
    const attributeTypingState = (await js(`(() => ({
      count: document.querySelectorAll('.ProseMirror .md-comment').length,
      markdown: window.__inkmarkGetMarkdown()
    }))()`)) as { count?: number; markdown?: string }
    check(
      'comment syntax typed inside an HTML attribute remains ordinary text',
      attributeTypingState.count === 14 &&
        attributeTypingState.markdown?.includes('title="\\<!-- marker -->"') === true,
      JSON.stringify({
        count: attributeTypingState.count,
        tail: attributeTypingState.markdown?.slice(
          attributeTypingState.markdown.indexOf('Attribute typing target:')
        )
      })
    )

    const EXPORT_DIR = join(TEST_DIR, 'export')
    await fs.mkdir(EXPORT_DIR, { recursive: true })
    const originalShowSave = dialog.showSaveDialog.bind(dialog)
    dialog.showSaveDialog = (async (_win, options) => ({
      canceled: false,
      filePath: join(EXPORT_DIR, basename(options?.defaultPath ?? 'document.html'))
    })) as typeof dialog.showSaveDialog
    try {
      const exportResult = (await js(`(async () => {
        const html = await window.__inkmarkBuildExportHtml()
        const template = document.createElement('template')
        template.innerHTML = html
        const rendered = 'img,video,audio,canvas,svg,math,iframe,object,embed,input,textarea,select,button,br,hr,table,pre,[data-type="math_inline"]'
        const emptyParagraphs = Array.from(template.content.querySelectorAll('p')).filter(
          (paragraph) => !paragraph.textContent?.trim() && !paragraph.querySelector(rendered)
        ).length
        return { html, emptyParagraphs }
      })()`)) as { html?: string; emptyParagraphs?: number }
      const html = exportResult.html ?? ''
      check(
        'export html built with portable source before main-process embedding',
        typeof html === 'string' &&
          html.includes('class="md-body"') &&
          html.includes('src="assets/export.png"') &&
          html.includes('class="formula-export"') &&
          html.includes('data:font/woff2;base64,') &&
          !html.includes('url(fonts/') &&
          html.includes('rotate(45deg)') &&
          html.includes('id="export-test"') &&
          html.includes('id="equation"') &&
          html.includes('visible html suffix') &&
          html.includes('attribute marker remains') &&
          html.includes('Marked before') &&
          html.includes('marked after') &&
          html.includes('Link before') &&
          html.includes('link after') &&
          exportResult.emptyParagraphs === 0 &&
          !html.includes('inline export secret') &&
          !html.includes('heading id export secret') &&
          !html.includes('emphasis export secret') &&
          !html.includes('link export secret') &&
          !html.includes('keyboard edit secret') &&
          !html.includes('Comment heading export secret') &&
          !html.includes('first mixed export secret') &&
          !html.includes('second mixed export secret') &&
          !html.includes('nested export secret') &&
          !html.includes('less-than export secret') &&
          !html.includes('pre export secret') &&
          !html.includes('math heading export secret') &&
          !html.includes('trailing export secret') &&
          !html.includes('typed export secret'),
        `len=${html.length}, emptyParagraphs=${exportResult.emptyParagraphs ?? -1}`
      )
      win.webContents.send(IPC.menuAction, 'export-html')
      const htmlFile = join(EXPORT_DIR, 'export-test.html')
      for (let i = 0; i < 100 && !existsSync(htmlFile); i++) await sleep(50)
      const htmlContent = await fs.readFile(htmlFile, 'utf8').catch(() => '')
      check(
        'export html embeds local image',
        htmlContent.length > 0 &&
          htmlContent.includes('class="md-body"') &&
          htmlContent.includes('class="formula-export"') &&
          htmlContent.includes('data:font/woff2;base64,') &&
          htmlContent.includes('src="data:image/png;base64,'),
        `len=${htmlContent.length}`
      )
      await js(`window.api.exportPdf('test-doc', ${JSON.stringify(html)}, ${JSON.stringify(join(TEST_DIR, 'docs', 'export-test.md'))})`)
      const pdfBuf = await fs.readFile(join(EXPORT_DIR, 'test-doc.pdf')).catch(() => null)
      check(
        'export pdf file written',
        pdfBuf != null &&
          pdfBuf.length > 1000 &&
          pdfBuf.subarray(0, 4).toString() === '%PDF',
        `len=${pdfBuf?.length ?? 0} header=${pdfBuf?.subarray(0, 8).toString() ?? ''}`
      )

      // Exercise the print IPC and its real renderer, replacing only the
      // native print dialog so the test never submits a printer job.
      let reachedPrint = false
      app.once('browser-window-created', (_event, printWindow) => {
        const contents = printWindow.webContents
        contents.print = async (_options, done) => {
          reachedPrint = true
          try {
            const [ready, [navigation]] = await Promise.all([
              contents.executeJavaScript(`(() => {
                const ready = document.fonts.status === 'loaded' && document.title === 'Print test'
                const popupBlocked = window.open('about:blank') === null
                location.assign('/other-document')
                return ready && popupBlocked
              })()`, true),
              once(contents, 'will-frame-navigate', { signal: AbortSignal.timeout(5000) })
            ])
            check('print waits for fonts and blocks document scripts, popups and navigation',
              ready === true && navigation.defaultPrevented)
            done?.(true, '')
          } catch (error) {
            done?.(false, String(error))
          }
        }
      })
      const printHtml = '<title>Print test</title><script>document.title = "Script ran"</script>'
      await js(`window.api.exportPrint(${JSON.stringify(printHtml)}, null)`)
      check('print reaches the native print call', reachedPrint)

      win.webContents.send(IPC.menuAction, 'export-word')
      const wordPath = join(EXPORT_DIR, 'export-test.docx')
      for (let i = 0; i < 100 && !existsSync(wordPath); i++) await sleep(50)
      const word = await fs.readFile(wordPath).catch(() => null)
      check('Word export writes a DOCX package with local media', Boolean(
        word?.subarray(0, 4).equals(Buffer.from('504b0304', 'hex')) && word.includes('word/document.xml') &&
        word.includes('[Content_Types].xml') && word.includes('word/media/')
      ))

      // A realistic large image must not be expanded into a data: navigation
      // URL for PDF. The hidden export page loads it through inkmark-asset.
      const largeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><metadata>${'x'.repeat(4 * 1024 * 1024)}</metadata><rect width="120" height="80" fill="#4a90e2"/></svg>`
      await fs.writeFile(join(TEST_DIR, 'docs', 'assets', 'large.svg'), largeSvg)
      const largeHtml = html.replace('assets/export.png', 'assets/large.svg')
      await js(`window.api.exportPdf('large-image-doc', ${JSON.stringify(largeHtml)}, ${JSON.stringify(join(TEST_DIR, 'docs', 'export-test.md'))})`)
      const largePdf = await fs.readFile(join(EXPORT_DIR, 'large-image-doc.pdf')).catch(() => null)
      check(
        'export pdf handles large local image without data URL navigation',
        largePdf != null && largePdf.length > 1000 && largePdf.subarray(0, 4).toString() === '%PDF',
        `len=${largePdf?.length ?? 0}`
      )

      const missingHtml = html.replace('assets/export.png', 'assets/no-longer-exists.png')
      const previousMessageBox = dialog.showMessageBox
      let missingImageWarning = false
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const options = args[args.length - 1] as { type?: string; detail?: string }
        if (options?.type === 'warning' && options.detail?.includes('no-longer-exists.png')) {
          missingImageWarning = true
        }
        return { response: 0, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
      try {
        await js(`window.api.exportPdf('missing-image-doc', ${JSON.stringify(missingHtml)}, ${JSON.stringify(join(TEST_DIR, 'docs', 'export-test.md'))})`)
      } finally {
        dialog.showMessageBox = previousMessageBox
      }
      const missingPdf = await fs.readFile(join(EXPORT_DIR, 'missing-image-doc.pdf')).catch(() => null)
      check(
        'export pdf tolerates missing local image',
        missingPdf != null && missingPdf.length > 1000 && missingPdf.subarray(0, 4).toString() === '%PDF',
        `len=${missingPdf?.length ?? 0}`
      )
      check('export reports missing local images to the user', missingImageWarning)
    } finally {
      dialog.showSaveDialog = originalShowSave
    }

    // 13a. Remote images are opt-in in the editor, retained in HTML, and
    // fetched/embedded for PDF export.
    let remoteRequestCount = 0
    const remoteServer = createServer((_request, response) => {
      remoteRequestCount += 1
      response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.byteLength })
      response.end(png)
    })
    await new Promise<void>((resolve, reject) => {
      remoteServer.once('error', reject)
      remoteServer.listen(0, '127.0.0.1', () => resolve())
    })
    try {
      const address = remoteServer.address()
      if (!address || typeof address === 'string') throw new Error('Remote self-test server has no port')
      const remoteUrl = `http://127.0.0.1:${address.port}/remote.png`
      const remoteDocPath = join(TEST_DIR, 'docs', 'remote-test.md')
      await fs.writeFile(remoteDocPath, `# Remote Test\n\n![remote](${remoteUrl})\n`)
      win.webContents.send(IPC.openPath, remoteDocPath)
      await sleep(1000)
      const blockedRemote = (await js(`(async () => {
        const panel = document.querySelector('.inkmark-remote-image')
        const img = document.querySelector('.ProseMirror img:not(.ProseMirror-separator)')
        return {
          blocked: !!panel && (img?.hidden ?? false),
          requests: ${JSON.stringify(remoteRequestCount)},
          markdown: window.__inkmarkGetMarkdown()
        }
      })()`)) as { blocked?: boolean; requests?: number; markdown?: string }
      check(
        'remote image is blocked until explicitly loaded',
        blockedRemote?.blocked === true && blockedRemote.requests === 0 && blockedRemote.markdown?.includes(remoteUrl) === true,
        JSON.stringify(blockedRemote)
      )

      const loadedRemote = (await js(`(async () => {
        document.querySelector('.inkmark-remote-image-button')?.click()
        for (let i = 0; i < 40; i += 1) {
          await new Promise(r => setTimeout(r, 100))
          const img = document.querySelector('.ProseMirror img:not(.ProseMirror-separator)')
          if (img?.src.startsWith('data:image/png;base64,') && img.naturalWidth > 0) {
            return {
              loaded: true,
              src: img.src,
              panelHidden: document.querySelector('.inkmark-remote-image')?.hasAttribute('hidden') === true,
              markdown: window.__inkmarkGetMarkdown()
            }
          }
        }
        const img = document.querySelector('.ProseMirror img:not(.ProseMirror-separator)')
        return {
          loaded: false,
          src: img?.src || '',
          panelHidden: document.querySelector('.inkmark-remote-image')?.hasAttribute('hidden') === true,
          markdown: window.__inkmarkGetMarkdown()
        }
      })()`)) as { loaded?: boolean; src?: string; panelHidden?: boolean; markdown?: string }
      check(
        'explicit remote image load uses a validated data URL',
        loadedRemote?.loaded === true &&
          loadedRemote.panelHidden === true &&
          loadedRemote.markdown?.includes(remoteUrl) === true &&
          remoteRequestCount === 1,
        JSON.stringify({ ...loadedRemote, requests: remoteRequestCount })
      )

      const remoteOriginalShowSave = dialog.showSaveDialog.bind(dialog)
      dialog.showSaveDialog = (async (_win, options) => ({
        canceled: false,
        filePath: join(EXPORT_DIR, basename(options?.defaultPath ?? 'document.html'))
      })) as typeof dialog.showSaveDialog
      try {
        const remoteHtml = (await js(`window.__inkmarkBuildExportHtml()`)) as string
        await js(`window.api.exportHtml('remote-test', ${JSON.stringify(remoteHtml)}, ${JSON.stringify(remoteDocPath)})`)
        const remoteHtmlContent = await fs.readFile(join(EXPORT_DIR, 'remote-test.html'), 'utf8')
        check(
          'HTML export retains remote image URL without fetching it',
          remoteHtmlContent.includes(remoteUrl) &&
            remoteHtmlContent.includes('img-src data: http: https:') &&
            remoteRequestCount === 1,
          JSON.stringify({ requests: remoteRequestCount, len: remoteHtmlContent.length })
        )

        await js(`window.api.exportPdf('remote-test', ${JSON.stringify(remoteHtml)}, ${JSON.stringify(remoteDocPath)})`)
        const remotePdf = await fs.readFile(join(EXPORT_DIR, 'remote-test.pdf')).catch(() => null)
        check(
          'PDF export fetches and embeds remote image',
          remotePdf != null && remotePdf.length > 1000 && remotePdf.subarray(0, 4).toString() === '%PDF' && remoteRequestCount === 2,
          JSON.stringify({ requests: remoteRequestCount, len: remotePdf?.length ?? 0 })
        )

        const imageBody = `<p><img src="${remoteUrl}" alt="remote"></p>`
        await js(`window.api.exportWord('remote-test', ${JSON.stringify(imageBody)}, ${JSON.stringify(remoteDocPath)})`)
        const remoteWord = await fs.readFile(join(EXPORT_DIR, 'remote-test.docx'))
        check('Word export embeds a remote image', remoteWord.includes('word/media/') && remoteRequestCount === 3)

        dialog.showSaveDialog = async () => ({ canceled: true, filePath: '' })
        const canceled = await js(`window.api.exportWord('canceled', ${JSON.stringify(imageBody)}, null)`) as { canceled: boolean }
        check('canceling Word export skips downloads and file creation',
          canceled.canceled && remoteRequestCount === 3 && !existsSync(join(EXPORT_DIR, 'canceled.docx')))
      } finally {
        dialog.showSaveDialog = remoteOriginalShowSave
      }
    } finally {
      await new Promise<void>((resolve) => remoteServer.close(() => resolve()))
    }

    const rawHtmlPath = join(TEST_DIR, 'docs', 'raw-html.md')
    const rawHtml = [
      '# HTML rendering', '',
      '[Jump](#groundsec01)', '',
      '<a id="groundsec01"></a> <summary>总方案目录</summary>', '',
      'Inline <kbd>Ctrl</kbd> and <sup>2</sup>, with <span style="color: red; position: fixed">**bold**</span>.', '',
      '<details><summary>Fold</summary>', '',
      '**Markdown inside**', '',
      '</details>', '',
      '<table><tr><td>Cell</td></tr></table>', '',
      '<table id="merged-cells">',
      '  <thead><tr><th colspan="2">Heading across two columns</th></tr></thead>',
      '  <tbody><tr><td rowspan="2">', '',
      '**Markdown in a merged cell**', '',
      '```', '<td>Literal example</td>', '```', '',
      '    </td><td align="right">First</td>',
      '  </tr><tr><td>Second</td></tr></tbody>',
      '</table>', '',
      '| Left | Right |', '| :--- | ---: |', '| Text | 12 |', '',
      '<a href="javascript:void(0)" onclick="void(0)" class="html-preview">Unsafe link</a>', '',
      'Literal `<kbd>unrendered</kbd>`.', ''
    ].join('\n')
    await fs.writeFile(rawHtmlPath, rawHtml)
    win.webContents.send(IPC.openPath, rawHtmlPath)
    await sleep(350)
    const toggleHtml = () => {
      Menu.getApplicationMenu()?.getMenuItemById('render-html')?.click(undefined, win, win.webContents)
    }
    const htmlSourceBeforeToggle = await js('window.__inkmarkGetMarkdown()')
    check('HTML rendering defaults to on in menu and settings',
      Menu.getApplicationMenu()?.getMenuItemById('render-html')?.checked === true &&
      await js('window.api.getRenderHtml()') === true)
    const preview = await js(`(async () => {
      const editor = document.querySelector('.ProseMirror')
      const details = editor?.querySelector('.html-preview details')
      const anchor = editor?.querySelector('.html-preview #groundsec01')
      let jumped = false
      if (anchor) anchor.scrollIntoView = () => { jumped = true }
      editor?.querySelector('a[href="#groundsec01"]')?.click()
      details?.querySelector('summary')?.click()
      const unsafe = Array.from(editor?.querySelectorAll('.html-preview a') ?? [])
        .find(link => link.textContent === 'Unsafe link')
      const inline = editor?.querySelector('.html-preview span[style]')
      const exported = document.createElement('template')
      exported.innerHTML = await window.__inkmarkBuildExportHtml()
      const merged = editor?.querySelector('#merged-cells')
      const exportedMerged = exported.content.querySelector('#merged-cells')
      const markdownTable = editor?.querySelector('table:has(tr[data-is-header])')
      return {
        inline: editor?.querySelector('.html-preview kbd')?.textContent === 'Ctrl' &&
          editor?.querySelector('.html-preview sup')?.textContent === '2' &&
          inline?.style.color === 'red' && !inline?.style.position &&
          inline?.querySelector('strong')?.textContent === 'bold',
        table: editor?.querySelector('.html-preview td')?.textContent === 'Cell',
        mergedTable: merged?.rows[0]?.cells[0]?.colSpan === 2 &&
          merged.rows[1]?.cells[0]?.rowSpan === 2 && merged.rows[2]?.cells[0]?.textContent === 'Second' &&
          merged.rows[1]?.cells[0]?.querySelector('strong')?.textContent === 'Markdown in a merged cell' &&
          merged.rows[1]?.cells[0]?.querySelector('pre code')?.textContent === '<td>Literal example</td>' &&
          merged.rows[1]?.cells[1]?.textContent === 'First' &&
          ['right', '-webkit-right'].includes(getComputedStyle(merged.rows[1].cells[1]).textAlign) &&
          merged.parentElement?.classList.contains('tableWrapper') && getComputedStyle(merged).display === 'table',
        markdownTable: markdownTable?.parentElement?.classList.contains('tableWrapper') &&
          getComputedStyle(markdownTable).display === 'table' &&
          getComputedStyle(markdownTable.rows[1].cells[1]).textAlign === 'right',
        anchor: jumped && anchor?.closest('.html-preview')?.querySelector('summary')?.textContent === '总方案目录',
        details: details?.open && details?.querySelector('p strong')?.textContent === 'Markdown inside',
        sanitized: !!unsafe && !unsafe.hasAttribute('onclick') &&
          !unsafe.hasAttribute('href') && !unsafe.hasAttribute('class'),
        literal: editor?.querySelector('p code')?.textContent === '<kbd>unrendered</kbd>',
        export: !!exported.content.querySelector('details > summary') &&
          !!exported.content.querySelector('#groundsec01') &&
          exportedMerged?.rows[0]?.cells[0]?.colSpan === 2 && exportedMerged.rows[1]?.cells[0]?.rowSpan === 2 &&
          exportedMerged.rows[1]?.cells[1]?.textContent === 'First' &&
          !exported.content.querySelector('a[onclick], [data-inkmark-generated]')
      }
    })()`) as Record<string, boolean>
    check('HTML rendering supports inline tags, blocks, links and export', Object.values(preview).every(Boolean), JSON.stringify(preview))

    toggleHtml()
    try {
      await sleep(150)
      check('HTML rendering can be turned off', await js(
        `Boolean(document.querySelector('.ProseMirror [data-type="html"]')) && !document.querySelector(".html-preview")`
      ) === true && Menu.getApplicationMenu()?.getMenuItemById('render-html')?.checked === false &&
        await js('window.api.getRenderHtml()') === false)
      check('turning HTML rendering off preserves Markdown', await js('window.__inkmarkGetMarkdown()') === htmlSourceBeforeToggle)
    } finally {
      toggleHtml()
    }
    await sleep(150)
    check('HTML rendering can be turned on again', await js(
      `Boolean(document.querySelector('.ProseMirror .html-preview #groundsec01'))`
    ) === true && Menu.getApplicationMenu()?.getMenuItemById('render-html')?.checked === true &&
      await js('window.api.getRenderHtml()') === true)
    check('turning HTML rendering on preserves Markdown', await js('window.__inkmarkGetMarkdown()') === htmlSourceBeforeToggle)

    // Restore the export document for the following status-bar assertions.
    win.webContents.send(IPC.openPath, join(TEST_DIR, 'docs', 'export-test.md'))
    await sleep(800)

    // 13b. Status bar path copy → clipboard + toast feedback.
    const pathCopy = (await js(`(async () => {
      const btn = document.querySelector('.status-path-btn')
      if (!btn) return { ok: false }
      const shown = btn.textContent?.trim()
      btn.click()
      await new Promise(r => setTimeout(r, 300))
      const toastText = document.querySelector('.status-toast')?.textContent?.trim()
      await new Promise(r => setTimeout(r, 1800))
      const toastGone = !document.querySelector('.status-toast')
      return { ok: true, shown, toastText, toastGone }
    })()`)) as { ok?: boolean; shown?: string | null; toastText?: string | null; toastGone?: boolean }
    const copiedPath = clipboard.readText()
    check(
      'status path click copies path',
      pathCopy?.ok === true && copiedPath === pathCopy?.shown && copiedPath.endsWith('export-test.md'),
      JSON.stringify({ shown: pathCopy?.shown, copied: copiedPath })
    )
    check(
      'copy toast shows and hides',
      pathCopy?.toastText === '路径已复制 ✓' && pathCopy?.toastGone === true,
      JSON.stringify(pathCopy)
    )

    // 13c. About dialog: version info + repository link.
    let aboutUrl: string | null = null
    const originalOpenExternal2 = shell.openExternal.bind(shell)
    shell.openExternal = (async (url: string) => {
      aboutUrl = url
    }) as typeof shell.openExternal
    const originalShowMessageBox2 = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = (async () => ({
      response: 0,
      checkboxChecked: false
    })) as unknown as typeof dialog.showMessageBox
    try {
      win.webContents.send(IPC.menuAction, 'about')
      await sleep(700)
    } finally {
      dialog.showMessageBox = originalShowMessageBox2
      shell.openExternal = originalOpenExternal2
    }
    check('about dialog opens repository', aboutUrl === REPOSITORY_URL, String(aboutUrl))

    // 14. Multiple open folders + cross-folder search + per-folder close.
    await fs.mkdir(join(TEST_DIR, 'docs2'), { recursive: true })
    await fs.writeFile(join(TEST_DIR, 'docs2', 'second.md'), '# Second Folder File\n')
    const originalShowOpen2 = dialog.showOpenDialog.bind(dialog)
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [join(TEST_DIR, 'docs2')]
    })) as typeof dialog.showOpenDialog
    try {
      win.webContents.send(IPC.menuAction, 'open-folder')
      await sleep(900)
    } finally {
      dialog.showOpenDialog = originalShowOpen2
    }
    // Back to the files tab (the folder list lives there).
    await js(
      `(Array.from(document.querySelectorAll('.sidebar-tabs .tab')).find(b => (b.textContent || '').includes('文件'))?.click(), true)`
    )
    await sleep(300)
    const folderCount = (await js(`document.querySelectorAll('.folder-root').length`)) as number
    check('multiple folders open simultaneously', folderCount === 2, String(folderCount))

    // Cross-folder search before closing the second folder.
    win.webContents.send(IPC.menuAction, 'search-folder')
    await sleep(400)
    const multiSearch = (await js(`(async () => {
      const input = document.querySelector('.search-input')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, 'second')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 1200))
      const files = Array.from(document.querySelectorAll('.search-file-name')).map(e => e.textContent)
      return { files }
    })()`)) as { files?: string[] }
    check(
      'search across multiple folders',
      Array.isArray(multiSearch?.files) && multiSearch.files.includes('second.md'),
      JSON.stringify(multiSearch?.files)
    )

    // Back to the files tab and close the second folder.
    await js(
      `(Array.from(document.querySelectorAll('.sidebar-tabs .tab')).find(b => (b.textContent || '').includes('文件'))?.click(), true)`
    )
    await sleep(300)
    const closeOneFolder = (await js(`(async () => {
      const roots = document.querySelectorAll('.folder-root')
      if (roots.length < 2) return { ok: false, n: roots.length }
      roots[1].querySelector('.close-folder').click()
      await new Promise(r => setTimeout(r, 500))
      return { ok: true, n: document.querySelectorAll('.folder-root').length }
    })()`)) as { ok?: boolean; n?: number }
    check('close one folder keeps the other', closeOneFolder?.ok === true && closeOneFolder?.n === 1, JSON.stringify(closeOneFolder))

    // 14b. Drag-drop a FOLDER onto the window → opens in the sidebar.
    await fs.mkdir(join(TEST_DIR, 'docs3'), { recursive: true })
    await fs.writeFile(join(TEST_DIR, 'docs3', 'third.md'), '# Third Folder File\n')
    const folderDrop = (await js(`(async () => {
      const before = document.querySelectorAll('.folder-root').length
      window.api.queueSelfTestDroppedPath('/tmp/inkmark-selftest/docs3')
      const file = new File([], 'docs3', { type: '' })
      const dt = new DataTransfer()
      dt.items.add(file)
      document.querySelector('.statusbar').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 1200))
      const after = document.querySelectorAll('.folder-root').length
      const found = Array.from(document.querySelectorAll('.folder-header .folder-name')).some(e => e.textContent === 'docs3')
      return { before, after, found }
    })()`)) as { before?: number; after?: number; found?: boolean }
    check(
      'drop folder opens it in sidebar',
      folderDrop?.before === 1 && folderDrop?.after === 2 && folderDrop?.found === true,
      JSON.stringify(folderDrop)
    )
    const droppedAuthorizationAvailable = (await js(
      `typeof window.api.authorizeDroppedFile === 'function'`
    )) as boolean
    check('dropped files use preload authorization', droppedAuthorizationAvailable === true)
    // Close the dropped folder again to keep later assertions clean.
    await js(`(async () => {
      const roots = document.querySelectorAll('.folder-root')
      if (roots.length >= 2) roots[1].querySelector('.close-folder').click()
      return true
    })()`)
    await sleep(300)

    // 15. Open Files list: loose file, dirty close → Save / Discard / Cancel.
    await fs.writeFile(join(TEST_DIR, 'loose.md'), '# Loose File\n\nsome content\n')
    win.webContents.send(IPC.openPath, join(TEST_DIR, 'loose.md'))
    await sleep(1000)
    const looseListed = (await js(`(async () => {
      const rows = Array.from(document.querySelectorAll('.loose-row'))
      return { n: rows.length, names: rows.map(r => (r.textContent || '').trim()) }
    })()`)) as { n?: number; names?: string[] }
    check(
      'loose file listed in Open Files',
      (looseListed?.n ?? 0) >= 1 && (looseListed?.names ?? []).some((n) => n.includes('loose.md')),
      JSON.stringify(looseListed)
    )

    const insertHr = `(async () => {
      const pm = document.querySelector('.ProseMirror')
      const dirtyIndicator = () => document.querySelector('.statusbar-left .dirty-indicator')?.textContent?.trim()
      const waitFor = async (condition) => {
        const deadline = performance.now() + 3000
        while (!condition() && performance.now() < deadline) {
          await new Promise(r => setTimeout(r, 25))
        }
      }
      const before = pm.querySelectorAll('hr').length
      const initiallyClean = dirtyIndicator() === '○'
      pm.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 500, clientY: 300 }))
      const findHrButton = () => Array.from(document.querySelectorAll('.ctx-item'))
        .find(button => button.textContent?.includes('分割线'))
      await waitFor(findHrButton)
      const button = findHrButton()
      button?.click()
      if (button) await waitFor(() => pm.querySelectorAll('hr').length > before && dirtyIndicator() === '●')
      return { initiallyClean, commandFound: !!button, inserted: pm.querySelectorAll('hr').length > before,
        dirty: dirtyIndicator() === '●' }
    })()`
    const checkHrEdit = async (name: string): Promise<void> => {
      const result = (await js(insertHr)) as Record<string, boolean>
      check(name, Object.values(result).every(Boolean), JSON.stringify(result))
    }
    await checkHrEdit('loose file made dirty (hr insert)')

    const originalShowMessageBox = dialog.showMessageBox.bind(dialog)
    // Cancel keeps the file open.
    dialog.showMessageBox = (async () => ({ response: 2, checkboxChecked: false })) as unknown as typeof dialog.showMessageBox
    const closeCancel = (await js(`(async () => {
      const row = Array.from(document.querySelectorAll('.loose-row')).find(r => (r.textContent || '').includes('loose.md'))
      const btn = row?.querySelector('.icon-btn')
      if (!btn) return { ok: false }
      btn.click()
      await new Promise(r => setTimeout(r, 700))
      return {
        ok: true,
        listed: Array.from(document.querySelectorAll('.loose-row')).some(r => (r.textContent || '').includes('loose.md')),
        h1: document.querySelector('.ProseMirror h1')?.textContent
      }
    })()`)) as { ok?: boolean; listed?: boolean; h1?: string | null }
    check(
      'close file → cancel keeps it open',
      closeCancel?.ok === true && closeCancel?.listed === true && closeCancel?.h1 === 'Loose File',
      JSON.stringify(closeCancel)
    )
    // Discard closes and resets the editor.
    dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as unknown as typeof dialog.showMessageBox
    const closeDiscard = (await js(`(async () => {
      const row = Array.from(document.querySelectorAll('.loose-row')).find(r => (r.textContent || '').includes('loose.md'))
      row?.querySelector('.icon-btn').click()
      await new Promise(r => setTimeout(r, 700))
      return {
        listed: Array.from(document.querySelectorAll('.loose-row')).some(r => (r.textContent || '').includes('loose.md')),
        h1: document.querySelector('.ProseMirror h1')?.textContent
      }
    })()`)) as { listed?: boolean; h1?: string | null }
    check(
      'close file → discard resets editor',
      closeDiscard?.listed === false && closeDiscard?.h1 == null,
      JSON.stringify(closeDiscard)
    )
    // Save writes changes then closes.
    win.webContents.send(IPC.openPath, join(TEST_DIR, 'loose.md'))
    await sleep(800)
    await js(insertHr)
    dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as unknown as typeof dialog.showMessageBox
    const closeSave = (await js(`(async () => {
      const row = Array.from(document.querySelectorAll('.loose-row')).find(r => (r.textContent || '').includes('loose.md'))
      row?.querySelector('.icon-btn').click()
      await new Promise(r => setTimeout(r, 800))
      return {
        listed: Array.from(document.querySelectorAll('.loose-row')).some(r => (r.textContent || '').includes('loose.md')),
        h1: document.querySelector('.ProseMirror h1')?.textContent
      }
    })()`)) as { listed?: boolean; h1?: string | null }
    const savedContent = await fs.readFile(join(TEST_DIR, 'loose.md'), 'utf8').catch(() => '')
    check(
      'close file → save writes changes',
      closeSave?.listed === false && savedContent.includes('***'),
      JSON.stringify({ listed: closeSave?.listed, saved: savedContent.slice(0, 80) })
    )
    check(
      'close file → save resets editor',
      closeSave?.h1 == null,
      String(closeSave?.h1)
    )
    dialog.showMessageBox = originalShowMessageBox

    // 15b. Saving a new document lists it in the sidebar: outside any open
    // folder as a loose file, inside an open folder in its (refreshed) tree.
    win.webContents.send(IPC.menuAction, 'new')
    await sleep(400)
    const originalShowSave3 = dialog.showSaveDialog.bind(dialog)
    dialog.showSaveDialog = (async () => ({
      canceled: false,
      filePath: join(TEST_DIR, 'saved-new.md')
    })) as typeof dialog.showSaveDialog
    try {
      win.webContents.send(IPC.menuAction, 'save')
      await sleep(900)
    } finally {
      dialog.showSaveDialog = originalShowSave3
    }
    const savedLoose = (await js(
      `Array.from(document.querySelectorAll('.loose-row')).some(r => (r.textContent || '').includes('saved-new.md'))`
    )) as boolean
    check('saved new document listed as loose file', savedLoose === true)
    win.webContents.send(IPC.menuAction, 'new')
    await sleep(400)
    dialog.showSaveDialog = (async () => ({
      canceled: false,
      filePath: join(TEST_DIR, 'docs', 'saved-in-folder.md')
    })) as typeof dialog.showSaveDialog
    try {
      win.webContents.send(IPC.menuAction, 'save')
      await sleep(1200)
    } finally {
      dialog.showSaveDialog = originalShowSave3
    }
    const savedInTree = (await js(
      `Array.from(document.querySelectorAll('.tree .tree-name')).some(n => n.textContent === 'saved-in-folder.md')`
    )) as boolean
    check('saved document appears in open folder tree', savedInTree === true)

    const formattedPath = join(TEST_DIR, 'docs', 'source-format.md')
    const formatted = '# Original\r\n\r\n- First\r\n- Second\r\n\r\n|a|bb|\r\n|---|---|\r\n|c|d|\r\n\r\n$$x^2$$'
    await fs.writeFile(formattedPath, formatted)
    win.webContents.send(IPC.openPath, formattedPath)
    await sleep(450)
    win.webContents.send(IPC.menuAction, 'save')
    await sleep(450)
    check('unchanged visual save preserves exact Markdown', await fs.readFile(formattedPath, 'utf8') === formatted)

    await js(`(() => {
      const editor = document.querySelector('.ProseMirror')
      const heading = editor.querySelector('h1')
      editor.focus()
      window.getSelection().collapse(heading.firstChild, heading.textContent.length)
      return document.execCommand('insertText', false, ' edit')
    })()`)
    win.webContents.send(IPC.menuAction, 'save')
    await sleep(650)
    const formattedEdited = await fs.readFile(formattedPath, 'utf8')
    const expectedFormattedEdit = formatted.replace('Original', 'Original edit')
    check('visual edit saves without rewriting the surrounding Markdown',
      formattedEdited === expectedFormattedEdit, JSON.stringify(formattedEdited))

    await js(`(() => {
      const editor = document.querySelector('.ProseMirror')
      editor.focus()
      const listItem = editor.querySelector('li p')
      window.getSelection().collapse(listItem.firstChild, listItem.textContent.length)
      document.execCommand('insertText', false, ' edit')
      const cell = editor.querySelector('td p')
      window.getSelection().collapse(cell.firstChild, cell.textContent.length)
      return document.execCommand('insertText', false, ' longer')
    })()`)
    win.webContents.send(IPC.menuAction, 'save')
    await sleep(650)
    const expectedInlineEdits = expectedFormattedEdit.replace('- First', '- First edit').replace('|c|d|', '|c longer|d|')
    const inlineEdits = await fs.readFile(formattedPath, 'utf8')
    check('visual list and table edits preserve their source style', inlineEdits === expectedInlineEdits, JSON.stringify(inlineEdits))

    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(450)
    check('source mode shows preserved Markdown after a visual edit', await js(
      `document.querySelector('.source-editor')?.value === ${JSON.stringify(expectedInlineEdits.replace(/\r\n/g, '\n'))}`
    ) === true)
    await js(`(() => {
      const textarea = document.querySelector('.source-editor')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(textarea, textarea.value.replace('- First', '+ First').replace('- Second', '+ Second'))
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(400)
    win.webContents.send(IPC.menuAction, 'save')
    await sleep(450)
    const expectedSourceEdit = expectedInlineEdits.replaceAll('\r\n- ', '\r\n+ ')
    check('source formatting edits survive a switch to visual mode and saving',
      await fs.readFile(formattedPath, 'utf8') === expectedSourceEdit)

    await js(`(() => {
      const editor = document.querySelector('.ProseMirror')
      const heading = editor.querySelector('h1')
      editor.focus()
      getSelection().collapse(heading.firstChild, heading.textContent.length)
    })()`)
    debuggerSession.attach()
    try {
      await debuggerSession.sendCommand('Input.imeSetComposition', {
        text: 'han', selectionStart: 3, selectionEnd: 3
      })
      await sleep(650)
      check('active IME composition stays out of the recovery draft',
        await js(`document.querySelector('.ProseMirror h1')?.textContent === 'Original edithan'`) === true &&
        await js(`window.api.loadRecoveryDraft()`) === null)
      await debuggerSession.sendCommand('Input.insertText', { text: '汉' })
      await debuggerSession.sendCommand('Input.imeSetComposition', {
        text: 'zi', selectionStart: 2, selectionEnd: 2
      })
      await sleep(650)
      const lastCommit = await js('window.api.loadRecoveryDraft()') as { content: string } | null
      check('recovery keeps the preceding commit during the next composition',
        lastCommit?.content === expectedSourceEdit.replace('Original edit', 'Original edit汉') &&
        await js(`document.querySelector('.ProseMirror h1')?.textContent`) === 'Original edit汉zi')
      await debuggerSession.sendCommand('Input.insertText', { text: '字' })
    } finally {
      debuggerSession.detach()
    }
    await sleep(750)
    const imeDraft = await js(`window.api.loadRecoveryDraft()`) as { content: string } | null
    check('committed IME text and original formatting reach the recovery draft',
      imeDraft?.content === expectedSourceEdit.replace('Original edit', 'Original edit汉字'))
    win.webContents.send(IPC.openPath, join(TEST_DIR, 'docs', 'saved-in-folder.md'))
    await sleep(450)

    // 15c. Source mode must save the textarea buffer itself (not the hidden
    // Milkdown document), and New must respect Cancel/Discard.
    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(300)
    const sourceValue = '# Source Mode Save\n\nexact textarea revision\n'
    await js(`(() => {
      const textarea = document.querySelector('.source-editor')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(textarea, ${JSON.stringify(sourceValue)})
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await sleep(650)
    win.webContents.send(IPC.menuAction, 'save')
    await sleep(900)
    const sourceSaved = await fs.readFile(join(TEST_DIR, 'docs', 'saved-in-folder.md'), 'utf8').catch(() => '')
    check('source mode saves textarea content', sourceSaved === sourceValue, JSON.stringify(sourceSaved))
    const recoveryAfterSave = await js(`window.api.loadRecoveryDraft()`)
    check('successful save clears recovery draft immediately', recoveryAfterSave === null)
    const backupName = `${createHash('sha256').update(join(TEST_DIR, 'docs', 'saved-in-folder.md')).digest('hex')}.bak`
    const backupExists = await fs
      .access(join(app.getPath('userData'), 'backups', backupName))
      .then(() => true)
      .catch(() => false)
    check('save keeps a private previous-version backup', backupExists)

    const originalExternalDialog = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = (async () => ({
      response: 0,
      checkboxChecked: false
    })) as unknown as typeof dialog.showMessageBox
    await fs.writeFile(join(TEST_DIR, 'docs', 'saved-in-folder.md'), '# Reloaded External Revision\n')
    await sleep(1200)
    const reloadedExternal = (await js(
      `document.querySelector('.source-editor')?.value === '# Reloaded External Revision\\n'`
    )) as boolean
    check('external file watcher can reload changed document', reloadedExternal === true)
    dialog.showMessageBox = originalExternalDialog

    const originalNote = join(TEST_DIR, 'docs', 'saved-in-folder.md')
    const renamedNote = join(TEST_DIR, 'docs', 'renamed-note.md')
    const draftText = '# In-progress edits\n'
    await js(`(() => {
      const field = document.querySelector('.source-editor')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(draftText)})
      field.dispatchEvent(new Event('input', { bubbles: true }))
      field.setSelectionRange(2, 7)
    })()`)
    await fs.rename(originalNote, renamedNote)
    await js("document.querySelector('.folder-header .refresh-folder').click()")
    await sleep(450)
    check('manual folder refresh shows renamed file and preserves the active edit and selection', await js(`(() => {
      const names = Array.from(document.querySelectorAll('.tree-file')).map(row => row.title)
      const field = document.querySelector('.source-editor')
      return names.includes(${JSON.stringify(renamedNote)}) && !names.includes(${JSON.stringify(originalNote)}) &&
        !!document.querySelector('.missing-document') && field.value === ${JSON.stringify(draftText)} &&
        field.selectionStart === 2 && field.selectionEnd === 7
    })()`) === true)

    const locateDialog = dialog.showOpenDialog
    let selectedFile = formattedPath
    dialog.showOpenDialog = (async () => ({
      canceled: false, filePaths: [selectedFile]
    })) as typeof dialog.showOpenDialog
    try {
      await js("document.querySelector('.missing-document button')?.click()")
      await sleep(350)
      check('locating different content keeps the unsaved buffer', await js(`
        !!document.querySelector('.missing-document') && document.querySelector('.source-editor').value === ${JSON.stringify(draftText)}
      `) === true)
      selectedFile = renamedNote
      await js("document.querySelector('.missing-document button')?.click()")
      await sleep(350)
      check('locating renamed document updates its path and preserves selection', await js(`
        !document.querySelector('.missing-document') && document.querySelector('.tree-file.active')?.title === ${JSON.stringify(renamedNote)} &&
        document.querySelector('.source-editor').selectionEnd === 7
      `) === true)
      win.webContents.send(IPC.menuAction, 'save')
      await sleep(450)
      check('saving after locating writes edits to the renamed file',
        !existsSync(originalNote) && await fs.readFile(renamedNote, 'utf8') === draftText)
    } finally {
      dialog.showOpenDialog = locateDialog
    }

    await fs.unlink(renamedNote)
    await js("document.querySelector('.refresh-folder').click()")
    await sleep(350)
    const missingSaveDialog = dialog.showSaveDialog
    dialog.showSaveDialog = (async () => ({
      canceled: false, filePath: renamedNote
    })) as typeof dialog.showSaveDialog
    try {
      await js("document.querySelector('.missing-document button:last-child')?.click()")
      await sleep(450)
      check('Save As can explicitly recreate a missing file and update its tree entry',
        await fs.readFile(renamedNote, 'utf8').catch(() => '') === draftText &&
        await js("!document.querySelector('.missing-document') && !!document.querySelector('.tree-file.active')") === true)
    } finally {
      dialog.showSaveDialog = missingSaveDialog
    }

    await js(`(() => {
      const textarea = document.querySelector('.source-editor')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(textarea, textarea.value + 'unsaved-after-save')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    const originalGuardDialog = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = (async () => ({ response: 2, checkboxChecked: false })) as unknown as typeof dialog.showMessageBox
    win.webContents.send(IPC.menuAction, 'new')
    await sleep(500)
    const keptAfterCancel = (await js(
      `document.querySelector('.source-editor')?.value.endsWith('unsaved-after-save') === true`
    )) as boolean
    check('new document → cancel keeps source edits', keptAfterCancel === true)
    dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as unknown as typeof dialog.showMessageBox
    win.webContents.send(IPC.menuAction, 'new')
    await sleep(500)
    const clearedAfterDiscard = (await js(`document.querySelector('.source-editor')?.value === ''`)) as boolean
    check('new document → discard clears source edits', clearedAfterDiscard === true)
    dialog.showMessageBox = originalGuardDialog
    win.webContents.send(IPC.menuAction, 'toggle-source')
    await sleep(300)

    // Portable relative assets require an untitled document to be saved. If
    // that Save As is cancelled, no image is inserted or copied.
    const originalImageSaveDialog = dialog.showSaveDialog.bind(dialog)
    let imageSaveDialogCalled = false
    dialog.showSaveDialog = (async () => ({
      canceled: (imageSaveDialogCalled = true),
      filePath: ''
    })) as typeof dialog.showSaveDialog
    try {
      await js(`(async () => {
        window.api.queueSelfTestDroppedPath('/tmp/inkmark-selftest/source # 中文.png')
        const file = new File([], 'source # 中文.png', { type: 'image/png' })
        const dt = new DataTransfer()
        dt.items.add(file)
        const pm = document.querySelector('.ProseMirror')
        const r = pm.getBoundingClientRect()
        const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })
        Object.defineProperty(ev, 'clientX', { value: r.left + Math.min(100, r.width / 2) })
        Object.defineProperty(ev, 'clientY', { value: r.top + 10 })
        pm.dispatchEvent(ev)
        return true
      })()`)
      await sleep(1500)
    } finally {
      dialog.showSaveDialog = originalImageSaveDialog
    }
    const untitledDrop = (await js(`(() => {
      const src = Array.from(document.querySelectorAll('.ProseMirror img'))
        .map(i => i.getAttribute('src') || '')
        .find(src => src.includes('source')) || ''
      return { src, path: document.querySelector('.status-path-btn')?.textContent || '' }
    })()`)) as { src?: string; path?: string }
    check(
      'untitled local image drop stops when document save is canceled',
      untitledDrop?.src === '' &&
        untitledDrop?.path === '未命名' &&
        (imageSaveDialogCalled as boolean) === true,
      JSON.stringify(untitledDrop)
    )

    // 16. Hyperlinks: web link → external browser; local link → open in app;
    // ctrl+click also navigates.
    await fs.writeFile(join(TEST_DIR, 'docs', 'link-target.md'), '# Target File\n\nYou reached the target.\n')
    await fs.writeFile(
      join(TEST_DIR, 'docs', 'link-test.md'),
      '# Link Test\n\n[local](link-target.md)\n\n[web](https://example.com/inkmark-test)\n'
    )
    win.webContents.send(IPC.openPath, join(TEST_DIR, 'docs', 'link-test.md'))
    await sleep(1000)

    let openedUrl: string | null = null
    const originalOpenExternal = shell.openExternal.bind(shell)
    shell.openExternal = (async (url: string) => {
      openedUrl = url
    }) as typeof shell.openExternal
    const webClick = (await js(`(async () => {
      const a = Array.from(document.querySelectorAll('.ProseMirror a')).find(a => (a.getAttribute('href') || '').startsWith('https://'))
      if (!a) return { ok: false }
      a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 500))
      return { ok: true }
    })()`)) as { ok?: boolean }
    check(
      'click http link opens external browser',
      webClick?.ok === true && openedUrl === 'https://example.com/inkmark-test',
      String(openedUrl)
    )
    const localClick = (await js(`(async () => {
      const a = Array.from(document.querySelectorAll('.ProseMirror a')).find(a => (a.getAttribute('href') || '').includes('link-target'))
      if (!a) return { ok: false, h1: document.querySelector('.ProseMirror h1')?.textContent }
      a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 900))
      return { ok: true, h1: document.querySelector('.ProseMirror h1')?.textContent }
    })()`)) as { ok?: boolean; h1?: string | null }
    check(
      'click local link opens its content',
      localClick?.ok === true && localClick?.h1 === 'Target File',
      String(localClick?.h1)
    )
    win.webContents.send(IPC.openPath, join(TEST_DIR, 'docs', 'link-test.md'))
    await sleep(800)
    const ctrlClick = (await js(`(async () => {
      const a = Array.from(document.querySelectorAll('.ProseMirror a')).find(a => (a.getAttribute('href') || '').includes('link-target'))
      if (!a) return { ok: false }
      a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
      await new Promise(r => setTimeout(r, 900))
      return { ok: true, h1: document.querySelector('.ProseMirror h1')?.textContent }
    })()`)) as { ok?: boolean; h1?: string | null }
    check(
      'ctrl+click local link jumps',
      ctrlClick?.ok === true && ctrlClick?.h1 === 'Target File',
      String(ctrlClick?.h1)
    )
    shell.openExternal = originalOpenExternal

    // 17. Welcome page: first launch only, reopenable via Help.
    // 16c. Panel open/close state persists across restarts: hide both panels,
    // then verify they stay hidden after the renderer reload below.
    win.webContents.send(IPC.menuAction, 'toggle-sidebar')
    await sleep(300)
    win.webContents.send(IPC.menuAction, 'toggle-outline')
    await sleep(300)
    const panelsHidden = (await js(`(async () => ({
      sidebar: !!document.querySelector('.app > aside.sidebar:not(.outline-sidebar)'),
      outline: !!document.querySelector('.app > aside.sidebar.outline-sidebar')
    }))()`)) as { sidebar?: boolean; outline?: boolean }
    check(
      'panels hidden before reload',
      panelsHidden?.sidebar === false && panelsHidden?.outline === false,
      JSON.stringify(panelsHidden)
    )
    const modeMenuItem = (id: string) => Menu.getApplicationMenu()?.getMenuItemById(id)
    check('edit mode is the initial default', modeMenuItem('default-mode-edit')?.checked === true)
    modeMenuItem('default-mode-readonly')?.click(undefined, win, win.webContents)
    await sleep(300)
    const currentModeBeforeReload = await js(`document.querySelector('.ProseMirror')?.getAttribute('contenteditable')`)
    check(
      'selecting a default mode leaves the active mode unchanged',
      modeMenuItem('default-mode-readonly')?.checked === true && currentModeBeforeReload === 'true'
    )
    await js(`localStorage.setItem('inkmark.welcomeSeen', '1'); true`)
    // A final blank document can hide a welcome heading that was briefly mounted.
    debuggerSession.attach()
    await debuggerSession.sendCommand('Page.enable')
    await debuggerSession.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.startupHeading = null;
        const observer = new MutationObserver(() => {
          const heading = document.querySelector('.ProseMirror h1');
          if (heading) {
            window.startupHeading = heading.textContent;
            observer.disconnect();
          }
        });
        observer.observe(document, {subtree: true, childList: true});`
    })
    win.webContents.reload()
    let remounted = false
    for (let i = 0; i < 24; i++) {
      await sleep(250)
      try {
        remounted = (await js(`!!document.querySelector('.ProseMirror')`)) === true
      } catch {
        remounted = false
      }
      if (remounted) break
    }
    check('renderer remounted after reload', remounted)
    const startupHeading = await js('window.startupHeading')
    debuggerSession.detach()
    check('returning launch never mounts a welcome heading',
      startupHeading === null, String(startupHeading))
    await sleep(600)
    const panelsAfter = (await js(`(async () => ({
      sidebar: !!document.querySelector('.app > aside.sidebar:not(.outline-sidebar)'),
      outline: !!document.querySelector('.app > aside.sidebar.outline-sidebar')
    }))()`)) as { sidebar?: boolean; outline?: boolean }
    check(
      'panel visibility persists after reload',
      panelsAfter?.sidebar === false && panelsAfter?.outline === false,
      JSON.stringify(panelsAfter)
    )
    const startupMode = await js(`document.querySelector('.ProseMirror')?.getAttribute('contenteditable')`)
    check(
      'saved default starts the editor in read-only mode',
      startupMode === 'false' && modeMenuItem('default-mode-readonly')?.checked === true &&
        modeMenuItem('read-only-mode')?.checked === true
    )
    win.webContents.send(IPC.menuAction, 'mode-edit')
    await sleep(300)
    check('changing the active mode preserves the default', modeMenuItem('default-mode-readonly')?.checked === true)
    modeMenuItem('default-mode-edit')?.click(undefined, win, win.webContents)
    await sleep(300)
    check(
      'switching the default back to edit saves the preference',
      modeMenuItem('default-mode-edit')?.checked === true && (await js(`localStorage.getItem('inkmark.defaultReadOnly')`)) === '0'
    )
    const blankH1 = (await js(`document.querySelector('.ProseMirror h1')?.textContent ?? null`)) as string | null
    check('welcome page only on first launch', blankH1 == null, String(blankH1))
    const helpMenu = Menu.getApplicationMenu()?.items.find(item => item.label === t('menu.help'))
    const openWelcome = helpMenu?.submenu?.items.find(item => item.label === t('menu.welcome'))
    openWelcome?.click(undefined, win, win.webContents)
    await sleep(900)
    const welcomeH1 = (await js(`document.querySelector('.ProseMirror h1')?.textContent ?? null`)) as string | null
    check(
      'Help menu reopens welcome page',
      (welcomeH1 ?? '').includes('InkMark'),
      String(welcomeH1)
    )
    check('welcome features are grouped under navigable headings', await js(`
      (() => {
        const sections = [...document.querySelectorAll('.ProseMirror h2')]
        return sections.length > 1 && sections.every(heading => heading.nextElementSibling?.matches('ul'))
      })()`) === true)
    check('each welcome feature has its own icon', await js(`
      (() => {
        const items = [...document.querySelectorAll('.welcome-guide .ProseMirror li')]
        const icons = items.map(item => getComputedStyle(item, '::before').maskImage)
        return items.length > 0 && icons.every(mask => mask.startsWith('url(')) &&
          new Set(icons).size === items.length
      })()`) === true)
    win.webContents.send(IPC.menuAction, 'new')
    await sleep(300)
    check('New starts a clean blank document from the welcome page', await js(`
      document.querySelector('.ProseMirror')?.textContent === '' &&
      !document.querySelector('.welcome-guide, .welcome-feature') &&
      !document.title.startsWith('●')`) === true)

    // 18. Closing the whole window with unsaved changes must prompt:
    // Cancel keeps the window open, Discard closes it.
    await checkHrEdit('window close test: doc is dirty')
    const originalCloseMessageBox = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = (async () => ({
      response: 2,
      checkboxChecked: false
    })) as unknown as typeof dialog.showMessageBox
    win.close()
    await sleep(900)
    check('window close → cancel keeps window open', !win.isDestroyed())
    dialog.showMessageBox = (async () => ({
      response: 1,
      checkboxChecked: false
    })) as unknown as typeof dialog.showMessageBox
    // Keep a second native window alive after the tested window is gone.
    // Otherwise Electron can terminate before the awaited close and finally
    // block run, hiding failures behind a successful process exit.
    keepAliveWindow = new BrowserWindow({ show: false })
    win.close()
    await sleep(900)
    check('window close → discard closes window', win.isDestroyed())
    dialog.showMessageBox = originalCloseMessageBox

  } catch (error) {
    check('selftest crashed', false, error instanceof Error ? error.message : String(error))
  } finally {
    dialog.showMessageBox = realShowMessageBox
    const output = results.map((line) => `[SELFTEST] ${line}`).join('\n') + '\n'
    writeFileSync(join(TEST_DIR, 'results.log'), output, 'utf8')
    writeSync(process.stderr.fd, output)
    keepAliveWindow?.hide()
    app.exit(results.some((r) => r.startsWith('FAIL')) ? 1 : 0)
  }
}
