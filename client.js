/* Local-directory helpers, used only for the optional user-chosen output folder.
 * The board document, assets and settings stay in the DSH Host data directory.
 * Adapted from the web edition's db.js/files.js; keep GeasyDB/GeasyFiles attached
 * to the renderer window before the canvas module evaluates. */
/*
 * IndexedDB for the standalone canvas.
 *
 * The DSH build kept the board document and the image files on the Host's
 * disk.  A static page has no Host, so both live here instead:
 *
 *   kv      small values: the board document, provider settings, the API key,
 *           onboarding state, and the remembered local-directory handle.
 *   assets  one record per picture: { id, blob, mime, width, height, size, at }.
 *   jobs    generation jobs, so an accidental refresh can report them as
 *           interrupted instead of leaving a card spinning forever.
 */
;(function () {
  'use strict'

  const NAME = 'geasy-canvas-web'
  const VERSION = 1
  let opening = null

  function open() {
    if (opening !== null) return opening
    opening = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('这个浏览器不支持 IndexedDB，无法在本地保存画板。'))
        return
      }
      const request = indexedDB.open(NAME, VERSION)
      request.onupgradeneeded = () => {
        const database = request.result
        if (!database.objectStoreNames.contains('kv')) database.createObjectStore('kv')
        if (!database.objectStoreNames.contains('assets')) database.createObjectStore('assets', { keyPath: 'id' })
        if (!database.objectStoreNames.contains('jobs')) database.createObjectStore('jobs', { keyPath: 'id' })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => {
        opening = null
        reject(request.error ?? new Error('无法打开本地画板数据库。'))
      }
      request.onblocked = () => {
        // Another tab is on an older version; the caller will see no success
        // and the page's error state will explain it.
      }
    })
    return opening
  }

  function result(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败。'))
    })
  }

  function completed(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB 事务失败。'))
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 事务被中止（可能是浏览器存储空间不足）。'))
    })
  }

  async function kvGet(key) {
    const database = await open()
    return result(database.transaction('kv').objectStore('kv').get(key))
  }

  async function kvSet(key, value) {
    const database = await open()
    const transaction = database.transaction('kv', 'readwrite')
    transaction.objectStore('kv').put(value, key)
    await completed(transaction)
  }

  async function kvDelete(key) {
    const database = await open()
    const transaction = database.transaction('kv', 'readwrite')
    transaction.objectStore('kv').delete(key)
    await completed(transaction)
  }

  async function assetGet(id) {
    const database = await open()
    return result(database.transaction('assets').objectStore('assets').get(id))
  }

  async function assetPut(record) {
    const database = await open()
    const transaction = database.transaction('assets', 'readwrite')
    transaction.objectStore('assets').put(record)
    await completed(transaction)
  }

  async function assetDelete(ids) {
    const database = await open()
    const transaction = database.transaction('assets', 'readwrite')
    const store = transaction.objectStore('assets')
    for (const id of ids) store.delete(id)
    await completed(transaction)
  }

  async function assetAll() {
    const database = await open()
    const rows = await result(database.transaction('assets').objectStore('assets').getAll())
    return rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
  }

  async function jobPut(job) {
    const database = await open()
    const transaction = database.transaction('jobs', 'readwrite')
    transaction.objectStore('jobs').put(job)
    await completed(transaction)
  }

  async function jobDelete(ids) {
    const database = await open()
    const transaction = database.transaction('jobs', 'readwrite')
    const store = transaction.objectStore('jobs')
    for (const id of ids) store.delete(id)
    await completed(transaction)
  }

  async function jobAll() {
    const database = await open()
    return result(database.transaction('jobs').objectStore('jobs').getAll())
  }

  /** Ask the browser not to evict this origin's data under storage pressure. */
  async function requestPersistence() {
    try {
      if (navigator.storage?.persist) return await navigator.storage.persist()
    } catch {
      // The canvas still works without it; the export remains the durable backup.
    }
    return false
  }

  window.GeasyDB = {
    name: NAME,
    open,
    kvGet,
    kvSet,
    kvDelete,
    assetGet,
    assetPut,
    assetDelete,
    assetAll,
    jobPut,
    jobDelete,
    jobAll,
    requestPersistence,
  }
})()

/*
 * Local image directory.
 *
 * Browsers cannot write to arbitrary folders by themselves.  The File System
 * Access API (Chromium: Chrome / Edge) lets the user grant one directory; the
 * handle is remembered in IndexedDB and reused after a reload.  When the
 * browser has no such API, the app still works: downloads fall back to the
 * browser's normal download folder.
 *
 * Two entry points:
 *   saveBlob(name, blob, { interactive })  — explicit "save image" actions.
 *   mirrorAsset(name, blob)                — a quiet copy of every new image
 *                                             when the grant is already active.
 */
;(function () {
  'use strict'


  const DB = window.GeasyDB
  const HANDLE_KEY = 'directoryHandle'
  const CANVAS_HANDLES_KEY = 'canvasFileHandles'
  const state = {
    supported: typeof window.showDirectoryPicker === 'function',
    handle: null,
    name: '',
    permission: 'none',
  }
  const listeners = new Set()
  const canvasHandles = new Map()
  const canvasPermissions = new Map()
  const canvasListeners = new Map()

  function snapshot() {
    return {
      supported: state.supported,
      name: state.name,
      permission: state.permission,
      selected: state.handle !== null,
    }
  }

  function emit() {
    const value = snapshot()
    for (const listener of listeners) {
      try {
        listener(value)
      } catch {
        // A broken listener must not block the directory operation itself.
      }
    }
  }

  function subscribe(listener) {
    listeners.add(listener)
    try {
      listener(snapshot())
    } catch {
      // ignore
    }
    return () => listeners.delete(listener)
  }

  function canvasSnapshot(canvasId) {
    const handle = canvasHandles.get(canvasId)
    return {
      selected: handle !== undefined,
      name: typeof handle?.name === 'string' ? handle.name : '',
      permission: handle === undefined ? 'none' : (canvasPermissions.get(canvasId) ?? 'prompt'),
    }
  }

  function emitCanvas(canvasId) {
    const listenersForCanvas = canvasListeners.get(canvasId)
    if (listenersForCanvas === undefined) return
    const value = canvasSnapshot(canvasId)
    for (const listener of listenersForCanvas) {
      try {
        listener(value)
      } catch {
        // A broken listener must not block the file write itself.
      }
    }
  }

  function subscribeCanvas(canvasId, listener) {
    let listenersForCanvas = canvasListeners.get(canvasId)
    if (listenersForCanvas === undefined) {
      listenersForCanvas = new Set()
      canvasListeners.set(canvasId, listenersForCanvas)
    }
    listenersForCanvas.add(listener)
    try {
      listener(canvasSnapshot(canvasId))
    } catch {
      // ignore
    }
    return () => {
      listenersForCanvas.delete(listener)
      if (listenersForCanvas.size === 0) canvasListeners.delete(canvasId)
    }
  }

  async function queryFile(handle) {
    try {
      if (typeof handle?.queryPermission === 'function') {
        return await handle.queryPermission({ mode: 'readwrite' })
      }
    } catch {
      // A handle that cannot be queried needs a user-authorized save.
    }
    return 'prompt'
  }

  async function query(handle) {
    try {
      if (typeof handle.queryPermission === 'function') {
        return await handle.queryPermission({ mode: 'readwrite' })
      }
    } catch {
      // Fall through: without a permission query an old handle cannot be used
      // silently, only after a fresh pick.
    }
    return 'prompt'
  }

  async function init() {
    let stored
    try {
      stored = await DB.kvGet(HANDLE_KEY)
    } catch {
      stored = undefined
    }
    if (stored && typeof stored === 'object' && typeof stored.name === 'string') {
      state.handle = stored
      state.name = stored.name
      state.permission = await query(stored)
    }
    let storedFiles
    try {
      storedFiles = await DB.kvGet(CANVAS_HANDLES_KEY)
    } catch {
      storedFiles = undefined
    }
    if (storedFiles !== null && typeof storedFiles === 'object' && !Array.isArray(storedFiles)) {
      for (const [canvasId, handle] of Object.entries(storedFiles)) {
        if (typeof canvasId !== 'string' || handle === null || typeof handle !== 'object') continue
        canvasHandles.set(canvasId, handle)
        canvasPermissions.set(canvasId, await queryFile(handle))
      }
    }
    emit()
    return snapshot()
  }

  async function persist(handle) {
    try {
      await DB.kvSet(HANDLE_KEY, handle)
    } catch (error) {
      // A handle could not be cloned (older browser); the selection still works
      // for this tab, it just will not survive a reload.
      console.warn('[Geasy canvas] 无法记住本地保存目录：', error)
    }
  }

  async function persistCanvasHandles() {
    try {
      await DB.kvSet(CANVAS_HANDLES_KEY, Object.fromEntries(canvasHandles))
    } catch (error) {
      // A handle could not be cloned (older browser); this tab can still write
      // until it closes, but the location will not survive a reload.
      console.warn('[Geasy canvas] 无法记住画布保存位置：', error)
    }
  }

  async function remember(handle) {
    state.handle = handle
    state.name = typeof handle?.name === 'string' ? handle.name : '已选目录'
    state.permission = await query(handle)
    if (state.permission !== 'granted' && typeof handle.requestPermission === 'function') {
      try {
        state.permission = await handle.requestPermission({ mode: 'readwrite' })
      } catch {
        // The caller sees the permission state and can ask again from a click.
      }
    }
    await persist(handle)
    emit()
    return snapshot()
  }

  async function pickDirectory() {
    if (!state.supported) {
      throw new Error('当前浏览器不支持选择本地目录。')
    }
    const handle = await window.showDirectoryPicker({
      id: 'geasy-canvas-images',
      mode: 'readwrite',
      startIn: 'pictures',
    })
    return await remember(handle)
  }

  async function grantPermission() {
    if (state.handle === null) return 'none'
    let permission = await query(state.handle)
    if (permission !== 'granted' && typeof state.handle.requestPermission === 'function') {
      try {
        permission = await state.handle.requestPermission({ mode: 'readwrite' })
      } catch {
        permission = 'prompt'
      }
    }
    state.permission = permission
    emit()
    return permission
  }

  async function clearDirectory() {
    state.handle = null
    state.name = ''
    state.permission = 'none'
    try {
      await DB.kvDelete(HANDLE_KEY)
    } catch {
      // The in-memory state is gone either way; the next init re-reads.
    }
    emit()
  }

  async function revealDirectory() {
    if (state.handle === null) throw new Error('尚未选择图片保存目录。')
    if (typeof window.showDirectoryPicker !== 'function') throw new Error('当前浏览器不支持打开本地目录。')
    try {
      await window.showDirectoryPicker({ id: 'geasy-canvas-images', mode: 'read', startIn: state.handle })
      return true
    } catch (error) {
      if (error?.name === 'AbortError') return false
      throw error
    }
  }

  function safeName(name) {
    const fallback = 'image.png'
    let text = typeof name === 'string' && name.trim() !== '' ? name.trim() : fallback
    const dot = text.lastIndexOf('.')
    const stem = dot > 0 ? text.slice(0, dot) : text
    const ext = dot > 0 ? text.slice(dot) : ''
    const safeStem = stem
      .replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '_')
      .replace(/^\.+/u, '_')
      .replace(/[. ]+$/u, '')
      .slice(0, 120) || 'image'
    const safeExt = ext.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '').slice(0, 16)
    return safeStem + (safeExt || (dot > 0 ? '' : '.png'))
  }

  async function write(handle, fileName, blob) {
    const name = safeName(fileName)
    const file = await handle.getFileHandle(name, { create: true })
    const writable = await file.createWritable()
    try {
      await writable.write(blob)
    } finally {
      await writable.close()
    }
    return name
  }

  function browserDownload(fileName, blob) {
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = safeName(fileName)
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 30_000)
    return anchor.download
  }

  /**
   * Save a blob.  With a granted directory the file lands there; otherwise
   * an explicit save falls back to the browser's download behaviour.
   */
  async function saveBlob(fileName, blob, options = {}) {
    const interactive = options.interactive === true
    const name = safeName(fileName)
    if (state.handle !== null) {
      let permission = await query(state.handle)
      if (permission !== 'granted' && interactive && typeof state.handle.requestPermission === 'function') {
        try {
          permission = await state.handle.requestPermission({ mode: 'readwrite' })
        } catch {
          permission = 'prompt'
        }
      }
      state.permission = permission
      emit()
      if (permission === 'granted') {
        try {
          const written = await write(state.handle, name, blob)
          return { mode: 'dir', name: written }
        } catch (error) {
          if (!interactive) throw error
          // The directory may have been removed; tell the user rather than
          // quietly putting a file somewhere they did not choose.
          throw new Error(`无法写入「${state.name}」：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (!interactive) return { mode: 'none', name }
    }
    if (!interactive) return { mode: 'none', name }
    const downloaded = browserDownload(name, blob)
    return { mode: 'download', name: downloaded }
  }

  /**
   * Copy a newly stored image into the selected folder, when the permission
   * is already there.  Never opens a permission prompt or triggers a browser
   * download — those would happen on an ordinary generation/edit action.
   */
  async function mirrorAsset(fileName, blob) {
    if (state.handle === null) return { mode: 'none' }
    let permission = await query(state.handle)
    state.permission = permission
    emit()
    if (permission !== 'granted') return { mode: 'none' }
    try {
      const name = await write(state.handle, fileName, blob)
      return { mode: 'dir', name }
    } catch (error) {
      console.warn('[Geasy canvas] 自动保存图片到本地目录失败：', error)
      return { mode: 'error', error: String(error?.message ?? error) }
    }
  }

  /**
   * Write the canvas autosave into the chosen image folder.
   *
   * Autosave never prompts for a permission: without an already granted
   * directory it reports `no-directory` / `no-permission` so the panel can
   * show "未保存" instead of pretending the document reached the folder.
   */
  async function saveDocument(fileName, text) {
    if (state.handle === null) {
      const error = new Error('尚未选择图片保存目录。')
      error.code = 'no-directory'
      throw error
    }
    const permission = await query(state.handle)
    const changed = state.permission !== permission
    state.permission = permission
    if (changed) emit()
    if (permission !== 'granted') {
      const error = new Error('图片保存目录没有写入权限。')
      error.code = 'no-permission'
      throw error
    }
    const name = await write(state.handle, fileName, new Blob([String(text)], { type: 'application/json' }))
    return { mode: 'dir', name }
  }

  /**
   * Choose (or re-authorize) the save file for one canvas.
   *
   * Only this interactive path opens the browser save dialog. Subsequent
   * automatic saves reuse the remembered handle without prompting.
   */
  async function authorizeCanvasFile(canvasId, suggestedName) {
    if (typeof canvasId !== 'string' || canvasId === '') throw new Error('画布不存在。')
    let handle = canvasHandles.get(canvasId)
    if (handle === undefined) {
      if (typeof window.showSaveFilePicker !== 'function') throw new Error('当前浏览器不支持选择画布保存位置。')
      handle = await window.showSaveFilePicker({
        suggestedName: typeof suggestedName === 'string' && suggestedName.trim() !== '' ? suggestedName.trim() : '画布.json',
        types: [{ description: 'GEasy 画布文件', accept: { 'application/json': ['.json'] } }],
      })
      canvasHandles.set(canvasId, handle)
      await persistCanvasHandles()
      canvasPermissions.set(canvasId, 'granted')
      emitCanvas(canvasId)
      return canvasSnapshot(canvasId)
    }
    let permission = await queryFile(handle)
    if (permission !== 'granted' && typeof handle.requestPermission === 'function') {
      try {
        permission = await handle.requestPermission({ mode: 'readwrite' })
      } catch {
        permission = 'prompt'
      }
    }
    const changed = canvasPermissions.get(canvasId) !== permission
    canvasPermissions.set(canvasId, permission)
    if (changed) emitCanvas(canvasId)
    if (permission !== 'granted') {
      const error = new Error('没有该画布保存位置的写入权限。')
      error.code = 'no-permission'
      throw error
    }
    return canvasSnapshot(canvasId)
  }

  /** Quietly write one canvas to its already chosen file. Never opens a dialog. */
  async function saveCanvasDocument(canvasId, text) {
    const handle = canvasHandles.get(canvasId)
    if (handle === undefined) return { mode: 'none', reason: 'no-file' }
    const permission = await queryFile(handle)
    const changed = canvasPermissions.get(canvasId) !== permission
    canvasPermissions.set(canvasId, permission)
    if (changed) emitCanvas(canvasId)
    if (permission !== 'granted') return { mode: 'none', reason: 'permission' }
    try {
      const writable = await handle.createWritable()
      try {
        await writable.write(new Blob([String(text)], { type: 'application/json' }))
      } finally {
        await writable.close()
      }
      return { mode: 'file', name: typeof handle.name === 'string' && handle.name !== '' ? handle.name : '画布.json' }
    } catch (error) {
      if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
        canvasPermissions.set(canvasId, 'prompt')
        emitCanvas(canvasId)
        return { mode: 'none', reason: 'permission' }
      }
      return { mode: 'error', error: String(error?.message ?? error) }
    }
  }

  /** Forget a closed canvas's save location; the user's file on disk is kept. */
  async function forgetCanvasFile(canvasId) {
    const existed = canvasHandles.delete(canvasId)
    canvasPermissions.delete(canvasId)
    if (existed) {
      await persistCanvasHandles()
      emitCanvas(canvasId)
    }
  }

  /**
   * Write every picture already stored in IndexedDB into the chosen folder.
   * Files whose name already exists are left alone (the name is the content
   * hash, so an existing file is the same picture). Returns how many new files
   * were written; throws when there is no writable folder.
   */
  async function copyAllAssets() {
    if (state.handle === null) throw new Error('尚未选择本地保存目录。')
    if (state.permission !== 'granted') throw new Error('没有写入该目录的权限。')
    const rows = await DB.assetAll()
    let written = 0
    for (const row of rows) {
      if (!row?.blob || typeof row.id !== 'string') continue
      try {
        await state.handle.getFileHandle(row.id)
        continue
      } catch {
        // not there yet — write it below
      }
      await write(state.handle, row.id, row.blob)
      written += 1
    }
    return written
  }

  window.GeasyFiles = {
    init,
    subscribe,
    state: snapshot,
    pickDirectory,
    revealDirectory,
    grantPermission,
    clearDirectory,
    saveBlob,
    mirrorAsset,
    saveDocument,
    canvasState: canvasSnapshot,
    subscribeCanvas,
    authorizeCanvasFile,
    saveCanvasDocument,
    forgetCanvasFile,
    copyAllAssets,
    safeName,
    browserDownload,
  }
})()

;window.__ModuleLoader__.load({
  id: 'dsh-image-canvas',
  factory(require) {
    const React = require('react')
    // react-dom is only needed to lift a modal out of the panel; when the module
    // table does not expose it, the modal still renders where it is declared.
    let ReactDOM
    try {
      ReactDOM = require('react-dom')
    } catch {
      ReactDOM = undefined
    }
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /* ------------------------------------------------------------------ *
     * Vocabulary
     * ------------------------------------------------------------------ */

    const NS = 'image-canvas'
    // LOGO_SQUARE_BEGIN (extracted from updated PSD artboards: DSH插件logo 2 / DSH插件logo; lossless WebP 120x120 @5x for 24x24 CSS)
    const LOGO_SQUARE_LIGHT = 'data:image/webp;base64,UklGRogEAABXRUJQVlA4THsEAAAvd8AdEHWGgrZtmJQ/7P0DICImgH8lZFERN7GdpGG53EiSZVspFu2bhYaOD3iBhDM4ud2333NAIqKnZ+acCDm3bRvbcy4+27bV2nal2K31H+zKSW3b6JxUTiqnM/a9d0+ApGnbC13qTnJsnzO27ZU9szvzE2zbWtu2rbXxC2yubb2r6fq6kuwGXc87qUT0fwL0F4pCD7BfrjHY0CBjR79Obh1JooSa01Mi5LjzNTIlImhkHUd5zjf+w9NXiqN7NSJ0Pg8VEg1s5IWHmmwMCdNPColWTgJoAsDhq85XtQQKGiStiOIZHSKfI9AGeDjUBaAdLQzqYd1iHl9cOA9YZb4E0v0gtJI9NoCDBtCVyoekiOMiBAQ47AKQi0LyAd3EcRvy30MvL3Xf1ZjgKiwPvszViL4HK/bC8vDLW9g7QixyeYLlEOambIr4jifMoFZvVN4S4pRxnqIcCOaGEN0Q50nKdCNxLcXtmSwkr4RoMt7TXC7FNQ4YzAPAuNIigS8mzKMsEpA+hBj28kSXQ5gDVmwhgJmAYov2IcUdiJuJnAhaUotYPnjNZFmJtIQWJQASZlIGlCilEE2Q4KmWaVIc6POay3Jeonc+/X+oUEhdP/j91n+iUDH0XabtNOwBlLTp0btXkmh/4q39og6IOijqEL/3Z7+/L0O+mHMIoGrqjR+k7c/QP//+TNNPpYNE+rz39PXCylnTMHVKxElRJ0QcPy7i2DG//Orzx4af+ptGNJCod50ejyyHvnjTjMQJBBo/oRW5gFDafvR66z+DcAU3aSygQui7TO8ZJHbRXKRxoPM5PLrRhUAxLHSaOgYS1hGo/H4tcLCPQjVNCJWVllE3SCvtproQVjpMVb9JOkA1LbWGWlpq9M+hobKQQBvaCWkhsL/3plA4CymMpuVIsxCLrLtfOyEtLuHYOJDoTo/rBWkcBzMANg4kxtHjroDyIsXsgGZtADYOFMaRW1yGGHNO/KCrdVgYBxJ979C7rdUtqipSWiNZR98Tdz4wEDyyJ9ymOL+5n99fFQSheeAB7jhu/dHjKT35/yV9/fLzSUZoIrBCnD2+kXPDIGEiIPQq8SlOC7ps3DkYAoaKVQAAw0IQKpGwUuz/cPTNJy/RPh/aD2hRueBkl5CUUCKJbybMpJxCWlKLB8bNRF5ISxJW7DWYCYBb2EvMNm4m8r6EFln8cM2jnFvog0KcKdw8VI2ErjDhmXhdE4oIXhR+FrjKRiFXsWKhcdNwIvua0MFj4+Yg8zgSuTFEq0HNoABcilsUYpP5P4NyCKObO4K7BuMDMDDRtymbLN4bjA7A3qjUvSGq+WAwNgBVSOj+EDW8h/wfWbmpUeiRIfK4D/FrVGu5t0KPDRHJTmiwRrQANDtToUejJYZ5Bo0TYSwl2TwLRKnHozAiipW8hTbArRpDLQFoByuJQjCtp4ZEPIu5BaDtwoHTq6BtwK29EIWe3SGJGpZzgjf8hUNUNsupQaRA6QU7WhIRFNPGJAtP72oiJKGi9apobGiYsVOv3RmxTx+Rrb9OAA=='
    const LOGO_SQUARE_DARK = 'data:image/webp;base64,UklGRpQEAABXRUJQVlA4TIgEAAAvd8AdEHWGgrZtmIQ/7P0hiIgJ4LOTdcWIQ9LGd5qB4WiRbiRJluxolIQwUATQATTI0wrc/YLY/840jjqzqO3Jrgg5t20b23Pu2S8+27a/1vYXVTZb6z/YlZPattE5qZxUTufkee69ewIkW9tmSNLfGHNt8wqMtW3bWtu2dQkzO3tmZdu2jcyIyNXkqTyRsRv+f3+REf2fAH9DMegB1tsVIBIPMjP1Pj29JJ1KGne/Ti9nv0e3EqWN9RzjBd8J4O7tybEPbbWJaL8OA5RWNvESHmovWhXUi6J0cYoQBr+wuO79dddcnSxOfRS8AhMp4ShMFi6HWivJ6SYA87Qqmc9XiMfmgGeHr8y36kmozV6YlYNeSaP2U1qSuRRCfA67V7h0ij6h6uROCHLopk5MPVQgXIMEOXizQOoRIrIPEuTwzdyEyANAFkOCDNCcm4C7uijnBw4/gi4/GPQeIKchNkMUcFpwR2QAzgxSwoDgVsudkZR9A0g7xGWYFTcBtzgICcexct7ASCpfIX4cnekmdQFkAuIy0MopuCAiW3uNZLWbzAtU7gY7kpkWVTGSxMfgRlI5lxhtqSQMfiSdRaWoAmmH+Ay14ybggmGIG0ulrzE0Hob+H8poZetfzl8jOzKhwN4K3bsRBeD1hSMHD3m//IP37ou7J+6uuDuy7p+uvy7f5Af2wcDTZY3zydrNf7Z/W/Ymm7FB4cfcMlys9aSFS4uWLY+5Mu7qmGvWxly3/qff3Hd+2bgpuokFCveaUI1NL2AvLnRsAnagcbM6Tf4E6NDaP936NbIH5veNaB3gDeytMLQHhYE8D4FENu9D4Ri3jrzAQR34NBSco/GsoGnEcI/HdlptQidNpWNQThrA96Gd1IOe/iKpNz121Hi67KgNeduMd5DGBRoE5SAYVbf8O80O8shoCgIHif5ar9gpBElpltSBwlGqcS8KJAkRAJI6UFhL2XEg/KdzLAxcuwBI6sBjLfGMl0jwc+d8avbA6NSBwv76VHZY0ZWnz3P6JBtLBRm3iVIICl9WN6AkCzkvq/g+MukDBcjptWO6dclpJ6lExYrnVf9u0ggSIskjhcS8FQppBIjy/l+Og+jEqEE7oZFSiTIAGDgI7L2CkxL/D8fwePoaPeOh5wKVuoKDrdNWjKTzPfiRdPh+WmrJw2BHMvOxVInIvhCOZGVK5Bpzgh3JDHOuoZLPz+DH0VlT9EIgZ/HYccx2E+ANpsGR5HPLIspLPG4U0rwkivEmEVkU7DCyJHJLFPAEYscgOEF7Z6QLEuJH0CsfwT1GNkOCEZhzE+DdlXAPruNb4R5I3Sda5PMBrqNbcVZv8iiQBj7CdWwrZwt8PNLIB0hwZIYPNG4CfGakmAcQV0dVFR5Mgc+NxNgFQ4g7oloJu1rgs1Flgucw2Ik/lp4z4fmpqM/HAImzincwIZw4/DF0zZXkZBVxAcaXRklhCbcXTNLYtfvZSbK4/SFFga+uqDSygpO85R88xHMVK2hUAcY3rJRKlAq6mc6i3UcqahPFgPJdUSLxMDPb965O5u6TLn87AQ=='
    // LOGO_SQUARE_END
    const API = '/image-canvas'
    /** This plugin's tab type in the right sidebar (one per implementation). */
    const RIGHT_TAB_ID = 'dsh-image-canvas'
    const RIGHT_TAB_KIND = 'image-canvas'
    /** Mac trackpads send two-finger swipes as plain wheel events and pinch as ctrlKey wheel. */
    const IS_MAC_PLATFORM = (() => {
      if (typeof navigator === 'undefined') return false
      const uaPlatform = navigator.userAgentData?.platform || ''
      const platform = navigator.platform || ''
      const ua = navigator.userAgent || ''
      return /mac|iphone|ipad|ipod/i.test(`${uaPlatform} ${platform} ${ua}`)
    })()
    /** The last panel to receive a pointer gesture owns page-level clipboard events. */
    let lastCanvasPanel = ''
    /** How many CanvasPanel instances are mounted right now. */
    let canvasPanelCount = 0
    /** Canvases being closed must not receive a late flush after deletion. */
    const closedCanvasIds = new Set()
    const activeCanvasFlushes = new Map()

    const DICT = {
      zh: {
        'panel.title': 'GEasy简单画布',
        'panel.guideDescription': '在右侧栏中打开 GEasy简单画布',
        'panel.hint': '左键框选 · 右键拖动画布 · 滚轮缩放 · 右键或双击空白处添加节点',
        'panel.hintMac': '左键框选 · 右键拖动画布 · 双指滑动=移动画布 · 双指捏合或 ⌘/Ctrl+滚轮=缩放 · 双击空白处添加节点',
        'panel.selection': '已选 {n} 个节点 · {mod}+C 复制 · {mod}+V 粘贴',
        'panel.multi': '已选 {n} 个节点 · 右键空白处或按 {mod}+G 打组 · {mod}+C 复制 · {mod}+V 粘贴',
        'panel.group': '点击组名重命名 · 拖动组头移动 · {mod}+G 重新整理 · 右键组框解除分组',
        'group.create': '打组',
        'group.name': '分组 {n}',
        'group.rename': '点击修改组名',
        'group.move': '点击选中整组，拖动移动整组',
        'group.ungroup': '解除分组',
        'group.link': '拖动引脚连接分组内的图片或视频',
        'group.linked': '已引入 {n} 个素材',
        'group.linkLimit': '最多引入 10 张图片和 1 个视频',
        'group.linkInside': '不能连接到分组内的节点',
        'group.noMedia': '分组内没有可引入的图片或视频',
        'group.alreadyLinked': '这些素材已经连接到目标节点',
        'group.color': '编组颜色',
        'group.colorDefault': '默认',
        'panel.copied': '已复制 {n} 个节点 · {mod}+V 粘贴',
        'action.upload': '上传',
        'action.addNode': '添加节点',
        'action.fit': '显示全部',
        'action.refresh': '刷新',
        'action.save': '保存',
        'canvas.new': '新建画布',
        'canvas.tabs': '画布标签',
        'canvas.saveNow': '保存当前画布',
        'canvas.saveLocationFailed': '无法选择画布保存位置',
        'canvas.loading': '正在加载画布列表…',
        'canvas.loadFailed': '画布列表加载失败',
        'canvas.close': '关闭画布',
        'canvas.keepOne': '至少保留一个画布',
        'canvas.closeFailed': '关闭画布失败',
        'canvas.reorderFailed': '调整画布顺序失败',
        'canvas.rename': '双击重命名画布',
        'canvas.renameFailed': '重命名画布失败',
        'action.export': '导出',
        'action.import': '导入',
        'action.importExport': '导入 / 导出',
        'action.settings': '设置',
        'action.preview': '预览',
        'action.zoomImage': '放大图片',
        'action.crop': '裁切',
        'action.download': '下载',
        'action.delete': '删除',
        'action.close': '关闭',
        'action.cancel': '取消',
        'vip.title': 'VIP 密码',
        'vip.passwordLabel': 'VIP 密码',
        'vip.placeholder': '请输入密码',
        'vip.confirm': '确定',
        'vip.required': '请充值 VIP',
        'vip.wrong': '密码错误',
        'vip.empty': '请输入密码',
        'vip.unlocked': 'VIP 已解锁',
        'vip.unlockHint': '点击解锁 VIP',
        'vip.unlockedToast': '恭喜解锁尊贵的VIP。',
        'vip.lockOpen': '已解锁',
        'vip.lockClosed': '未解锁',
        'vip.menuLabel': 'VIP 模型状态',
        'action.generate': '生成',
        'action.regenerate': '重新生成',
        'action.removeReference': '移除参考',
        'action.prev': '上一张',
        'action.next': '下一张',
        'action.dismiss': '知道了',
        'update.available': '有新版本',
        'update.open': '去下载',
        'update.recheck': '重新检查',
        'update.checking': '检查中…',
        'update.later': '稍后',
        'update.prompt': '有新版本，是否更新？',
        'update.update': '更新',
        'update.notNow': '不更新',
        'update.badge': '可更新到',
        'update.latest': '最新版',
        'update.source': '数据源',
        'update.checkHint': '点击检查新版本',
        'update.latestNow': '当前已是最新版本',
        'update.failed': '更新失败',
        'action.copy': '复制图片',
        'action.copyLink': '复制图片地址',
        'action.paste': '粘贴',
        'action.openNew': '在新标签打开',
        'action.saveAs': '另存为…',
        'notice.copied': '已复制到剪贴板',
        'notice.copyFailed': '复制失败，已改为下载',
        'action.expand': '放大编辑',
        'action.apply': '应用',
        'status.loading': '载入中…',
        'status.saved': '已保存',
        'status.saving': '保存中…',
        'status.saveFailed': '保存失败',
        'status.unsaved': '未保存',
        'status.unsavedHint': '尚未选择保存位置，点击此处选择保存位置并保存',
        'status.generating': '生成中…',
        'status.refreshing': '刷新中…',
        'status.failed': '失败',
        'status.noKey': '未配置 API Key',
        'status.zoomHint': '双击显示全部',
        'status.savedHint': '点击立即保存',
        'status.saveRetry': '保存失败，点击重试',
        'status.noKeyHint': '点击打开设置填写 API Key',
        'balance.loading': '…',
        'balance.unavailable': '余额 —',
        'balance.tip': 'API 中转站：{name} · 余额 {amount}（点击刷新）',
        'balance.loadingTip': 'API 中转站：{name} · 正在查询余额…',
        'balance.errorTip': 'API 中转站：{name} · 余额查询失败：{error}（点击重试）',
        'balance.noKeyTip': 'API 中转站：{name} · 未配置 API Key',
        'prompt.placeholder': '描述你想要生成的画面，@ 引用素材',
        'prompt.empty': '提示词不能为空',
        'prompt.needText': '请先写提示词',
        'menu.title': '添加节点',
        'menu.canvas': '画布操作',
        'menu.search': '搜索',
        'menu.text': '文本',
        'menu.file': '文本文件',
        'menu.merge': '合并文本',
        'merge.hint': '从文本或文件节点拖线到这里，内容按连线顺序换行合并。',
        'merge.inputs': '按连线顺序合并 · {n} 个输入',
        'text.output': '拖到图片节点作为提示词，或拖到合并文本节点',
        'text.input': '接收文本提示词或参考图',
        'text.linked': '已连接的提示词 · {n} 个输入',
        'text.optional': '可选，补充提示词会放在连接内容之前',
        'text.blank': '连接的文本为空',
        'text.invalid': '文本连线存在循环或合并结果过长，请断开部分连线。',
        'text.cycle': '不能循环连接合并文本节点',
        'text.detach': '单击断开连线',
        'text.target': '文本可连接到图片、白板或合并文本节点；图片和白板可连接到图片或白板节点。',
        'file.invalid': '请选择 UTF-8 纯文本文件（TXT、Markdown、CSV 或 JSON）',
        'file.large': '文本文件不能超过 1 MiB',
        'menu.image': '图片',
        'menu.video': '视频',
        'menu.whiteboard': '白板',
        'menu.resources': '添加资源',
        'menu.upload': '上传',
        'menu.none': '没有匹配的条目',
        'node.text': '文本',
        'node.textPlaceholder': '写点什么，例如某个角色的设定或画面风格',
        'node.image': '图片节点',
        'node.video': '视频节点',
        'node.whiteboard': '白板',
        'video.placeholder': '描述你想生成的视频…',
        'node.asset': '素材',
        'node.title': '标题',
        'node.detailsShow': '展开提示词与参数',
        'node.detailsHide': '收起提示词与参数',
        'node.titleHint': '双击节点名可改名',
        'node.insertFragment': '插入',
        'node.references': '@ 引用素材',
        'label.ratio': '比例',
        'ratio.auto': '自动',
        'label.resolution': '分辨率',
        'label.quality': '质量',
        'label.generationQuality': '模型生成质量',
        'label.complexity': '复杂度',
  'option.default': '默认',
        'option.low': '低',
        'option.medium': '中',
        'option.high': '高',
        'option.xhigh': '超高',
        'option.max': '最高',
        'thinking.minimal': '最少',
        'thinking.label': '思考强度',
        'whiteboard.solid': '实心',
        'whiteboard.soft': '虚边',
        'whiteboard.size': '笔刷大小',
        'whiteboard.color': '颜色',
        'whiteboard.input': '接收连线',
        'whiteboard.output': '拖出连线',
        'whiteboard.undo': '撤销',
        'whiteboard.exportPng': '导出 PNG',
        'whiteboard.eraser': '橡皮擦',
        'whiteboard.rect': '方块',
        'whiteboard.triangle': '三角',
        'whiteboard.ellipse': '圆形',
        'whiteboard.arrow': '箭头',
        'whiteboard.dashed': '虚线',
        'whiteboard.maximize': '放大画布',
        'whiteboard.select': '框选',
        'whiteboard.text': '文字',
        'whiteboard.textPlaceholder': '输入文字，回车确认',
        'whiteboard.scale': '缩放',
        'whiteboard.rotate': '旋转',
        'label.background': '背景',
        'background.transparent': '透明',
        'background.opaque': '不透明',
        'resolution.generic': '具体像素由模型决定',
        'resolution.autoHint': '自动比例：具体像素由模型按提示词决定',
        'label.count': '张数',
        'label.model': '模型',
        'label.noModel': '未配置模型',
        'library.title': '素材库',
        'library.empty': '还没有任何图片。生成或上传后，这里会一直保留。',
        'library.hint': '双击缩略图可直接放回画布。删除节点不会删掉这里的图片。',
        'library.insert': '放回画布',
        'library.picked': '已选',
        'library.saveBatch': '批量保存',
        'library.savedBatch': '已保存',
        'library.delete': '删除',
        'library.deleted': '已删除',
        'library.deleteFailed': '删除失败',
        'library.openFolder': '打开图片保存文件夹',
        'library.openFolderFailed': '打开文件夹失败',
        'crash.title': '这块内容出错了',
        'crash.reset': '重试',
        'label.size': '尺寸',
        'label.references': '参考图',
        'label.baseUrl': '接口地址',
        'label.apiKey': 'API Key',
        'label.defaultSize': '默认尺寸',
        'label.duration': '时长',
        'label.videoMode': '模式',
        'videoMode.text': '文生视频',
        'videoMode.first_frame': '首帧生视频',
        'videoMode.first_last': '首尾帧',
        'videoMode.reference': '多参生成',
        'videoMode.textHint': '仅使用文字提示词生成',
        'videoMode.firstFrameHint': '使用第 1 张已连图片作为首帧',
        'videoMode.firstLastHint': '按连线顺序使用前 2 张图片：首帧、尾帧',
        'videoMode.referenceHint': '使用已连图片和最多 1 个视频作为参考',
        'videoMode.needOneImage': '首帧模式需要至少连接 1 张图片，且不能连接视频',
        'videoMode.needTwoImages': '首尾帧模式需要按顺序连接至少 2 张图片，且不能连接视频',
        'videoMode.needMedia': '多参生成需要先连接图片或视频',
        'videoMode.tooManyImages': '参考图片最多 {n} 张',
        'videoMode.oneVideo': '多参生成最多连接 1 个视频',
        'videoMode.readingVideo': '正在读取参考视频时长…',
        'videoMode.priceHint': '按 65535 当前分组价与视频 token 公式估算；最终以任务实际结算为准',
        'label.keyConfigured': '已配置',
        'label.keyMissing': '未配置',
        'empty.title': '开始你的第一张画布',
        'empty.body': '右键或双击空白处添加节点。从「文本」或「文本文件」右侧圆点拖到「图片」即可输入提示词，也可以先用「合并文本」拼接多段内容。图片之间拖线可添加参考图。',
        'empty.shortcut': '图片文件可以直接拖进画布，或用 {mod}+V 粘贴。',
        'crop.title': '裁切',
        'preview.zoomHint': '滚轮缩放 · 拖动平移 · 双击复位',
        'preview.zoomHintMac': '双指滑动平移 · 双指捏合或 ⌘/Ctrl+滚轮缩放 · 拖动平移 · 双击复位',
        'preview.zoomIn': '放大',
        'preview.zoomOut': '缩小',
        'preview.reset': '复位',
        'preview.zoom': '缩放',
        'preview.zoomSliderHint': '拖动圆点缩放：向上放大 · 向下缩小',
        'preview.compare': '图片对比',
        'preview.maximize': '最大化预览',
        'preview.restore': '还原预览',
        'preview.resize': '拖动边缘或四角调整预览面板大小',
        'preview.dual': '双栏对比',
        'preview.exitDual': '退出双栏对比',
        'preview.dualNeedsTwo': '打开两个预览窗口后可使用双栏对比',
      'theme.toDark': '切换到暗色',
        'annotate.title': '标注',
        'annotate.pen': '画笔',
        'annotate.arrow': '箭头',
        'annotate.square': '方框',
        'annotate.eraser': '橡皮擦',
        'annotate.text': '文字',
        'annotate.textPlaceholder': '输入文字，回车确认',
        'annotate.moving': '移动中',
        'annotate.undo': '撤销',
        'annotate.clear': '清空',
        'annotate.size': '粗细',
        'annotate.sizeWheel': '粗细（选中图形后可用滚轮调整）',
        'annotate.done': '完成',
        'annotate.hint': '在图上拖动即可标注，点对号生成新图（原图不变）',
        'annotate.scale': '缩放',
        'annotate.rotate': '旋转',
      'theme.toLight': '切换到亮色',
        'crop.size': '输出尺寸',
        'crop.apply': '应用裁切',
        'crop.reset': '重置',
        'crop.ratio': '比例',
        'crop.free': '自由',
        'grid.title': '宫格切分',
        'grid.apply': '切分',
        'grid.tiles': '切片数',
        'grid.custom': '自定义',
        'grid.note': '每片生成一张卡片，并自动连线到原图',
        'grid.done': '已切分为 {n} 张卡片',
        'grid.failed': '切分失败',
        'upscale.title': '高清放大',
        'upscale.confirm': '将消耗约 ¥0.38，是否执行？',
        'upscale.apply': '执行',
        'upscale.running': '正在放大',
        'upscale.compiling': '正在生成高清图',
        'upscale.noImage': '这张卡片还没有图片',
        'upscale.failed': '高清放大失败',
        'upscale.short': '高清',
        'settings.title': '设置',
        'settings.baseUrlHint': 'OpenAI 兼容接口的根地址，例如 https://sub-proxy-us.65535.space',
        'settings.modelHint': '可填列表里的模型名，也可直接输入自定义模型名；留空则使用默认模型',
        'settings.keyHint': '密钥只保存在本机，不会写进画布文件。',
        'settings.showPrices': '显示模型价格',
        'settings.hidePrices': '隐藏模型价格',
        'settings.unlockBaseUrl': '解锁接口地址',
        'settings.lockBaseUrl': '锁定接口地址',
        'settings.keyStripLabel': '生图密钥',
        'settings.saveKey': '保存',
        'settings.savingKey': '保存中',
        'settings.keySaved': '密钥已更新',
        'settings.keySavedFallback': '密钥已存到本机文件',
        'settings.keyFailed': '密钥保存失败',
        'settings.keyPlaceholder': '粘贴新的 API Key 换绑',
        'settings.keyPlaceholderEmpty': '粘贴 API Key 后点保存',
        'settings.saved': '设置已保存',
        'settings.save': '保存设置',
        'settings.clearKey': '清除密钥',
        'settings.guide': '使用说明',
        'settings.modelsFromCatalog': '模型列表：来自 65535 目录（含价格）',
        'settings.modelsFromApi': '模型列表：已从当前 API 地址自动读取',
        'settings.modelsFallback': '模型列表：未能自动读取，显示内置备用列表',
        'settings.modelsNone': '模型列表：无',
        'settings.modelsError': '模型列表读取失败',
        'settings.keyFromCredentials': 'API Key：已从凭据库读取',
        'settings.keyFromFile': 'API Key：已从本机文件读取',
        'settings.keyNotRead': 'API Key：未读取到',
        'settings.keyFromBrowser': 'API Key：只保存在此浏览器本地',
        'settings.folderTitle': '图片保存目录',
        'settings.folderHint': '生成、上传、裁切、标注产生的新图片会自动另存一份到这里；点「下载」也会直接写入。',
        'settings.folderNoDir': '尚未选择目录 — 图片保存在浏览器里，下载走浏览器默认目录。',
        'settings.folderGranted': '可写入',
        'settings.folderPrompt': '需要重新授权',
        'settings.folderUnsupported': '此浏览器不支持选择本地目录，请用 Chrome 或 Edge；下载仍走浏览器默认目录。',
        'settings.folderChoose': '选择目录',
        'settings.folderChange': '更换目录…',
        'settings.folderGrant': '授权写入',
        'settings.folderClear': '取消目录',
        'settings.folderChooseFailed': '目录操作失败',
        'settings.folderSync': '把已有图片写入此目录',
        'settings.folderSyncing': '正在写入…',
        'settings.folderSynced': '已写入 {n} 张已有图片',
        'settings.folderNothing': '没有新的图片需要写入',
        'settings.folderDenied': '没有写入该目录的权限',
        'error.saveImage': '保存图片失败',
        'library.saveFailed': '保存失败',
        'option.custom': '自定义',
        'action.refreshFailed': '刷新失败',
        'notice.refreshed': '已刷新',
        'notice.exported': '已导出（内嵌 {n} 张图片）',
        'error.export': '导出失败',
        'error.upload': '上传失败',
        'error.generate': '生成失败',
        'error.load': '载入画布失败',
        'error.tooLarge': '超过 24 MB 上限',
        'error.import': '导入失败',
        'error.importShape': '文件不是有效的画布工程（缺少 nodes 数组）',
        'error.readOnly': '画布没有载入成功，为避免覆盖原有内容，编辑已锁定。请刷新后重试。',
        'confirm.deleteTitle': '删除这个节点？',
        'confirm.deleteBody': '节点和它的连线会一起删除，已经保存的图片素材仍然留在磁盘上。',
      },
      en: {
        'panel.title': 'GEasy简单画布',
        'panel.guideDescription': 'Open GEasy简单画布 in the right sidebar',
        'panel.hint': 'Drag to select · right-drag to pan · scroll to zoom · right-click or double-click to add',
        'panel.hintMac': 'Drag to select · right-drag to pan · two-finger swipe = move canvas · pinch or ⌘/Ctrl+wheel = zoom · double-click blank space to add',
        'panel.selection': 'Selected {n} · {mod}+C to copy · {mod}+V to paste',
        'panel.multi': 'Selected {n} · right-click empty space or press {mod}+G to group · {mod}+C to copy · {mod}+V to paste',
        'panel.group': 'Click name to rename · drag header to move · {mod}+G to tidy up · right-click frame to ungroup',
        'group.create': 'Group',
        'group.name': 'Group {n}',
        'group.rename': 'Click to rename group',
        'group.move': 'Click to select the group or drag to move it',
        'group.ungroup': 'Ungroup',
        'group.link': 'Drag the pin to connect the group’s images or video',
        'group.linked': 'Connected {n} asset(s)',
        'group.linkLimit': 'Up to 10 images and 1 video',
        'group.linkInside': 'Cannot connect to a node inside this group',
        'group.noMedia': 'This group has no images or video to connect',
        'group.alreadyLinked': 'These assets are already connected to the target',
        'group.color': 'Group color',
        'group.colorDefault': 'Default',
        'panel.copied': 'Copied {n} · {mod}+V to paste',
        'action.upload': 'Upload',
        'action.addNode': 'Add node',
        'action.fit': 'Show all',
        'action.refresh': 'Refresh',
        'action.save': 'Save',
        'canvas.new': 'New canvas',
        'canvas.tabs': 'Canvas tabs',
        'canvas.saveNow': 'Save the current canvas',
        'canvas.saveLocationFailed': 'Could not choose the canvas save location',
        'canvas.loading': 'Loading canvases…',
        'canvas.loadFailed': 'Could not load the canvas list',
        'canvas.close': 'Close canvas',
        'canvas.keepOne': 'Keep at least one canvas',
        'canvas.closeFailed': 'Could not close the canvas',
        'canvas.reorderFailed': 'Could not reorder the canvases',
        'canvas.rename': 'Double-click to rename the canvas',
        'canvas.renameFailed': 'Could not rename the canvas',
        'action.export': 'Export',
        'action.import': 'Import',
        'action.importExport': 'Import / Export',
        'action.settings': 'Settings',
        'action.preview': 'Preview',
        'action.zoomImage': 'Enlarge image',
        'action.crop': 'Crop',
        'action.download': 'Download',
        'action.delete': 'Delete',
        'action.close': 'Close',
        'action.cancel': 'Cancel',
        'vip.title': 'VIP password',
        'vip.passwordLabel': 'VIP password',
        'vip.placeholder': 'Enter password',
        'vip.confirm': 'OK',
        'vip.required': 'Please top up for VIP',
        'vip.wrong': 'Incorrect password',
        'vip.empty': 'Enter the password',
        'vip.unlocked': 'VIP unlocked',
        'vip.unlockHint': 'Click to unlock VIP',
        'vip.unlockedToast': 'Congratulations, you have unlocked VIP.',
        'vip.lockOpen': 'Unlocked',
        'vip.lockClosed': 'Locked',
        'vip.menuLabel': 'VIP model status',
        'action.generate': 'Generate',
        'action.regenerate': 'Generate again',
        'action.removeReference': 'Remove reference',
        'action.prev': 'Previous',
        'action.next': 'Next',
        'action.dismiss': 'Dismiss',
        'update.available': 'New version available:',
        'update.open': 'Get it',
        'update.recheck': 'Check again',
        'update.checking': 'Checking…',
        'update.later': 'Later',
        'update.prompt': 'A new version is available. Update now?',
        'update.update': 'Update',
        'update.notNow': 'Not now',
        'update.badge': 'Update to',
        'update.latest': 'Latest',
        'update.source': 'source',
        'update.checkHint': 'Check for a newer version',
        'update.latestNow': 'You are on the latest version',
        'update.failed': 'Update failed',
        'action.copy': 'Copy image',
        'action.copyLink': 'Copy image address',
        'action.paste': 'Paste',
        'action.openNew': 'Open in new tab',
        'action.saveAs': 'Save as…',
        'notice.copied': 'Copied to clipboard',
        'notice.copyFailed': 'Copy failed; downloaded instead',
        'notice.refreshed': 'Refreshed',
        'notice.exported': 'Exported with {n} embedded image(s)',
        'error.export': 'Could not export',
        'action.refreshFailed': 'Refresh failed',
        'action.expand': 'Expand editor',
        'action.apply': 'Apply',
        'status.loading': 'Loading…',
        'status.saved': 'Saved',
        'status.saving': 'Saving…',
        'status.saveFailed': 'Save failed',
        'status.unsaved': 'Not saved',
        'status.unsavedHint': 'No save location selected. Click here to choose one and save.',
        'status.generating': 'Generating…',
        'status.refreshing': 'Refreshing…',
        'status.failed': 'Failed',
        'status.noKey': 'No API key',
        'status.zoomHint': 'Double-click to show all',
        'status.savedHint': 'Click to save now',
        'status.saveRetry': 'Save failed. Click to retry.',
        'status.noKeyHint': 'Open settings to add an API key',
        'balance.loading': '…',
        'balance.unavailable': 'balance —',
        'balance.tip': 'API relay: {name} · balance {amount} (click to refresh)',
        'balance.loadingTip': 'API relay: {name} · checking balance…',
        'balance.errorTip': 'API relay: {name} · balance check failed: {error} (click to retry)',
        'balance.noKeyTip': 'API relay: {name} · no API key configured',
        'prompt.placeholder': 'Describe the image you want, @ to reference material',
        'prompt.empty': 'The prompt is empty',
        'prompt.needText': 'Write a prompt first',
        'menu.title': 'Add node',
        'menu.canvas': 'Canvas actions',
        'menu.search': 'Search',
        'menu.text': 'Text',
        'menu.file': 'Text file',
        'menu.merge': 'Merge text',
        'merge.hint': 'Connect text or file nodes here. Each input starts on a new line in connection order.',
        'merge.inputs': 'In connection order · {n} inputs',
        'text.output': 'Drag to an image for a prompt or to Merge text',
        'text.input': 'Accepts prompt text or reference images',
        'text.linked': 'Linked prompt · {n} inputs',
        'text.optional': 'Optional extra prompt before the linked text',
        'text.blank': 'Linked text is empty',
        'text.invalid': 'Text inputs form a cycle or are too long. Disconnect some inputs.',
        'text.cycle': 'Merge connections cannot form a cycle',
        'text.detach': 'Click to disconnect',
        'text.target': 'Connect text to Image, Whiteboard or Merge text. Pictures and whiteboards connect to Image or Whiteboard.',
        'file.invalid': 'Choose a UTF-8 text file (TXT, Markdown, CSV or JSON)',
        'file.large': 'Text files cannot exceed 1 MiB',
        'menu.image': 'Image',
        'menu.video': 'Video',
        'menu.whiteboard': 'Whiteboard',
        'menu.resources': 'Add material',
        'menu.upload': 'Upload',
        'menu.none': 'Nothing matches',
        'node.text': 'Text',
        'node.textPlaceholder': 'Write something — a character sheet, or a style note',
        'node.image': 'Image node',
        'node.video': 'Video node',
        'node.whiteboard': 'Whiteboard',
        'video.placeholder': 'Describe the video you want…',
        'node.asset': 'Material',
        'node.title': 'Title',
        'node.detailsShow': 'Show prompt and settings',
        'node.detailsHide': 'Hide prompt and settings',
        'node.titleHint': 'Double-click the node name to rename it',
        'node.insertFragment': 'Insert',
        'node.references': '@ Reference material',
        'label.ratio': 'Ratio',
        'ratio.auto': 'Auto',
        'label.resolution': 'Resolution',
        'label.quality': 'Quality',
        'label.generationQuality': 'Generation quality',
        'label.complexity': 'Complexity',
        'option.default': 'Default',
        'option.low': 'Low',
        'option.medium': 'Medium',
        'option.high': 'High',
        'option.xhigh': 'XHigh',
        'option.max': 'Max',
        'thinking.minimal': 'Minimal',
        'thinking.label': 'Thinking strength',
        'whiteboard.solid': 'Solid',
        'whiteboard.soft': 'Soft edge',
        'whiteboard.size': 'Brush size',
        'whiteboard.color': 'Color',
        'whiteboard.input': 'Accepts links',
        'whiteboard.output': 'Drag out a link',
        'whiteboard.undo': 'Undo',
        'whiteboard.exportPng': 'Export PNG',
        'whiteboard.eraser': 'Eraser',
        'whiteboard.rect': 'Square',
        'whiteboard.triangle': 'Triangle',
        'whiteboard.ellipse': 'Circle',
        'whiteboard.arrow': 'Arrow',
        'whiteboard.dashed': 'Dashed line',
        'whiteboard.maximize': 'Maximize canvas',
        'whiteboard.select': 'Select',
        'whiteboard.text': 'Text',
        'whiteboard.textPlaceholder': 'Type text, press Enter',
        'whiteboard.scale': 'Scale',
        'whiteboard.rotate': 'Rotate',
        'label.background': 'Background',
        'background.transparent': 'Transparent',
        'background.opaque': 'Opaque',
        'resolution.generic': 'exact pixels depend on the model',
        'resolution.autoHint': 'Auto ratio: pixels depend on the prompt',
        'label.count': 'Count',
        'label.model': 'Model',
        'label.noModel': 'No model',
        'library.title': 'Library',
        'library.empty': 'No pictures yet. Anything you generate or upload is kept here.',
        'library.hint': 'Double-click a thumbnail to put it back on the board. Deleting a card never removes a picture here.',
        'library.insert': 'Put on board',
        'library.picked': 'selected',
        'library.saveBatch': 'Save all',
        'library.savedBatch': 'Saved',
        'library.delete': 'Delete',
        'library.deleted': 'Deleted',
        'library.deleteFailed': 'Delete failed',
        'library.openFolder': 'Open image folder',
        'library.openFolderFailed': 'Could not open the folder',
        'crash.title': 'This part failed to render',
        'crash.reset': 'Try again',
        'label.size': 'Size',
        'label.references': 'References',
        'label.baseUrl': 'Endpoint',
        'label.apiKey': 'API key',
        'label.defaultSize': 'Default size',
        'label.duration': 'Duration',
        'label.videoMode': 'Mode',
        'videoMode.text': 'Text to video',
        'videoMode.first_frame': 'First-frame video',
        'videoMode.first_last': 'First & last frames',
        'videoMode.reference': 'Multi-reference',
        'videoMode.textHint': 'Generate from the prompt only',
        'videoMode.firstFrameHint': 'Use the first connected image as the first frame',
        'videoMode.firstLastHint': 'Use the first two connected images as the first and last frames',
        'videoMode.referenceHint': 'Use connected images and at most one connected video as references',
        'videoMode.needOneImage': 'First-frame mode needs at least one connected image and no video',
        'videoMode.needTwoImages': 'First & last frames needs at least two images in order and no video',
        'videoMode.needMedia': 'Multi-reference needs at least one connected image or video',
        'videoMode.tooManyImages': 'At most {n} reference images',
        'videoMode.oneVideo': 'Multi-reference accepts at most one video',
        'videoMode.readingVideo': 'Reading the reference video duration…',
        'videoMode.priceHint': 'Estimated from the current 65535 group price and the video token formula; the final task charge may differ',
        'label.keyConfigured': 'Configured',
        'label.keyMissing': 'Not set',
        'empty.title': 'Start your first board',
        'empty.body': 'Right-click or double-click empty space to add nodes. Drag from Text or Text file to Image for a prompt, or combine inputs with Merge text first. Connect images to add references.',
        'empty.shortcut': 'You can also drop image files onto the canvas, or paste with {mod}+V.',
        'crop.title': 'Crop',
        'preview.zoomHint': 'Scroll to zoom · drag to pan · double-click to reset',
        'preview.zoomHintMac': 'Two-finger swipe to pan · pinch or ⌘/Ctrl+wheel to zoom · drag to pan · double-click to reset',
        'preview.zoomIn': 'Zoom in',
        'preview.zoomOut': 'Zoom out',
        'preview.reset': 'Reset',
        'preview.zoom': 'Zoom',
        'preview.zoomSliderHint': 'Drag the dot to zoom: up = in · down = out',
        'preview.compare': 'Image compare',
        'preview.maximize': 'Maximize preview',
        'preview.restore': 'Restore preview',
        'preview.resize': 'Drag an edge or corner to resize the preview panel',
        'preview.dual': 'Split compare',
        'preview.exitDual': 'Exit split compare',
        'preview.dualNeedsTwo': 'Open two preview windows to use Split compare',
      'theme.toDark': 'Switch to dark',
        'annotate.title': 'Annotate',
        'annotate.pen': 'Pen',
        'annotate.arrow': 'Arrow',
        'annotate.square': 'Box',
        'annotate.eraser': 'Eraser',
        'annotate.text': 'Text',
        'annotate.textPlaceholder': 'Type a label, press Enter',
        'annotate.moving': 'Moving',
        'annotate.undo': 'Undo',
        'annotate.clear': 'Clear',
        'annotate.size': 'Size',
        'annotate.sizeWheel': 'Size (select a mark and use the mouse wheel)',
        'annotate.done': 'Done',
        'annotate.hint': 'Drag on the picture to annotate, then press Done to bake a copy',
        'annotate.scale': 'Scale',
        'annotate.rotate': 'Rotate',
      'theme.toLight': 'Switch to light',
        'crop.size': 'Output size',
        'crop.apply': 'Apply crop',
        'crop.reset': 'Reset',
        'crop.ratio': 'Ratio',
        'crop.free': 'Free',
        'grid.title': 'Slice into a grid',
        'grid.apply': 'Slice',
        'grid.tiles': 'Tiles',
        'grid.custom': 'Custom',
        'grid.note': 'Each tile becomes its own card, linked back to the source',
        'grid.done': 'Sliced into {n} cards',
        'grid.failed': 'Slice failed',
        'upscale.title': 'Upscale',
        'upscale.confirm': 'This will cost about ¥0.38. Continue?',
        'upscale.apply': 'Upscale',
        'upscale.running': 'Upscaling',
        'upscale.compiling': 'Building the HD picture',
        'upscale.noImage': 'This card has no picture yet',
        'upscale.failed': 'Upscale failed',
        'upscale.short': 'HD',
        'settings.title': 'Settings',
        'settings.baseUrlHint': 'Root URL of an OpenAI-compatible endpoint, e.g. https://sub-proxy-us.65535.space',
        'settings.modelHint': 'Use a name from the list, or type a custom model name; leave empty for the default model',
        'settings.keyHint': 'The key stays on this machine and is never written into the board file.',
        'settings.showPrices': 'Show model prices',
        'settings.hidePrices': 'Hide model prices',
        'settings.unlockBaseUrl': 'Unlock API address',
        'settings.lockBaseUrl': 'Lock API address',
        'settings.keyStripLabel': 'Image API key',
        'settings.saveKey': 'Save',
        'settings.savingKey': 'Saving',
        'settings.keySaved': 'Key updated',
        'settings.keySavedFallback': 'Key stored in local file',
        'settings.keyFailed': 'Key not saved',
        'settings.keyPlaceholder': 'Paste a new API key',
        'settings.keyPlaceholderEmpty': 'Paste your API key, then Save',
        'settings.saved': 'Settings saved',
        'settings.save': 'Save settings',
        'settings.clearKey': 'Clear key',
        'settings.guide': 'Guide',
        'settings.modelsFromCatalog': 'Model list: from the 65535 catalogue (with prices)',
        'settings.modelsFromApi': 'Model list: read automatically from the configured API address',
        'settings.modelsFallback': 'Model list: could not load automatically; showing the built-in fallback list',
        'settings.modelsNone': 'Model list: none',
        'settings.modelsError': 'Could not read the model list',
        'settings.keyFromCredentials': 'API key: read from the credential store',
        'settings.keyFromFile': 'API key: read from the local file',
        'settings.keyNotRead': 'API key: not read',
        'settings.keyFromBrowser': 'API key: stored only in this browser',
        'settings.folderTitle': 'Image save folder',
        'settings.folderHint': 'New pictures from generation, upload, crop and annotate are copied here; Download writes into it too.',
        'settings.folderNoDir': 'No folder chosen — pictures live in the browser; downloads use your browser\'s default folder.',
        'settings.folderGranted': 'writable',
        'settings.folderPrompt': 'permission needed',
        'settings.folderUnsupported': 'This browser cannot choose a local folder; use Chrome or Edge (downloads still use the browser\'s default folder).',
        'settings.folderChoose': 'Choose folder',
        'settings.folderChange': 'Change folder…',
        'settings.folderGrant': 'Allow writing',
        'settings.folderClear': 'Clear folder',
        'settings.folderChooseFailed': 'Folder operation failed',
        'settings.folderSync': 'Write existing pictures to this folder',
        'settings.folderSyncing': 'Writing…',
        'settings.folderSynced': 'Wrote {n} existing picture(s)',
        'settings.folderNothing': 'No new pictures needed writing',
        'settings.folderDenied': 'Writing to this folder is not allowed',
        'error.saveImage': 'Could not save the picture',
        'library.saveFailed': 'Save failed',
        'option.custom': 'custom',
        'error.upload': 'Upload failed',
        'error.generate': 'Generation failed',
        'error.load': 'Could not load the board',
        'error.tooLarge': 'is larger than the 24 MB limit',
        'error.import': 'Could not import',
        'error.importShape': 'That file is not a board document (no nodes array)',
        'error.readOnly': 'The board did not load. Editing stays locked so the stored content cannot be overwritten — refresh and try again.',
        'confirm.deleteTitle': 'Delete this node?',
        'confirm.deleteBody': 'The node and its connections are removed; saved image assets stay on disk.',
      },
    }

    /**
     * Ratios and resolutions the provider really accepts.
     *
     * `size` carries the ratio (or `auto`), and `resolution` is sent as its own
     * field. That is why Auto changes only the ratio and never the resolution.
     * 4K is offered for models known to take it; the rest keep the tiers this
     * canvas already used. The pixel table is only for reading older boards
     * that stored a literal `WxH`.
     */
    const AUTO_RATIO = 'auto'
    const RATIOS = ['1:1', '4:3', '3:4', '4:5', '5:4', '16:9', '9:16', '3:2', '2:3', '2:1', '1:2', '21:9']
    /** Every choice in the ratio picker: automatic first, then the fixed presets. */
    const RATIO_OPTIONS = [AUTO_RATIO, ...RATIOS]
    const RESOLUTIONS = ['1K', '2K', '4K']
    /** The ratio a new card starts on. */
    const DEFAULT_RATIO = AUTO_RATIO
    /** Legacy 1K/2K reading for stored pixel sizes; new cards use the setting. */
    const DEFAULT_RESOLUTION = '1K'
    const DEFAULT_GENERATION_QUALITY = '2K'
    const AUTOSAVE_FILE = 'GEasy简单画布-自动保存.json'
    const RATIO_BASE = {
      '1:1': [1024, 1024],
      '4:3': [1360, 1020],
      '3:4': [1020, 1360],
      '4:5': [1024, 1280],
      '5:4': [1280, 1024],
      '16:9': [1360, 768],
      '9:16': [768, 1360],
      '3:2': [1360, 908],
      '2:3': [908, 1360],
      '2:1': [1360, 680],
      '1:2': [680, 1360],
      // Ultrawide, kept on the same 1360 long edge as the other presets so one
      // resolution step means the same thing across the row: 1360x583 is what
      // a 21:9 frame actually measures, where a rounded 1360x580 would drift.
      '21:9': [1360, 583],
    }

    /** Recover a picker pair from a stored `size` string. */
    function pickersFrom(size) {
      if (size === AUTO_RATIO) return { ratio: AUTO_RATIO, resolution: DEFAULT_RESOLUTION }
      if (typeof size !== 'string') return { ratio: DEFAULT_RATIO, resolution: DEFAULT_RESOLUTION }
      const match = /^(\d+)x(\d+)$/u.exec(size)
      if (match === null) return { ratio: DEFAULT_RATIO, resolution: DEFAULT_RESOLUTION }
      const width = Number(match[1])
      const height = Number(match[2])
      const ratio = RATIOS.reduce((best, entry) => {
        const [w, hgt] = RATIO_BASE[entry]
        const distance = Math.abs(width / height - w / hgt)
        return distance < best.distance ? { entry, distance } : best
      }, { entry: '1:1', distance: Infinity }).entry
      const [w, hgt] = RATIO_BASE[ratio]
      return { ratio, resolution: width > w * 1.5 || height > hgt * 1.5 ? '2K' : DEFAULT_RESOLUTION }
    }

    /** A node's ratio token, reading an older literal `WxH` size if needed. */
    function ratioOfNode(node) {
      if (typeof node?.size === 'string') {
        if (RATIO_OPTIONS.includes(node.size)) return node.size
        if (/^\d+x\d+$/u.test(node.size)) return pickersFrom(node.size).ratio
      }
      return DEFAULT_RATIO
    }

    /** A node's resolution tier, reading an older literal `WxH` size if needed. */
    function resolutionOfNode(node) {
      if (typeof node?.resolution === 'string' && RESOLUTIONS.includes(node.resolution)) return node.resolution
      if (typeof node?.size === 'string' && /^\d+x\d+$/u.test(node.size)) return pickersFrom(node.size).resolution
      return DEFAULT_GENERATION_QUALITY
    }

    /** 4K is offered only on the model families that accepted it upstream. */
    function supports4K(model) {
      const text = typeof model === 'string' ? model : ''
      return text.startsWith('gemini-') || (text.startsWith('gpt-image-') && text !== 'gpt-image-2-n')
    }

    /** The tier to send: a stored 4K on a model without it is sent as 2K. */
    function resolutionForModel(node, model) {
      const wanted = resolutionOfNode(node)
      return wanted === '4K' && !supports4K(model) ? '2K' : wanted
    }

    /** Models verified to take the ratio + resolution pair; others keep a literal W×H. */
    const RATIO_PAIR_MODELS = new Set([
      'gemini-nano-banana-3',
      'gemini-nano-banana-2.1',
      'gemini-3-pro-image',
      'gemini-3.1-flash-image',
      'gpt-image-2',
      'gpt-image-2.5',
      'gpt-image-2.5-flare',
      'gpt-image-2.5-sunburst',
      'gpt-image-2.6-flare',
      'gpt-image-2.6-sunburst',
    ])

    function usesRatioPair(model) {
      return typeof model === 'string' && RATIO_PAIR_MODELS.has(model)
    }

    /** GPT image models that accept `quality`; the `-n` channel is known not to. */
    function hasQuality(model) {
      return typeof model === 'string' && model.startsWith('gpt-image-') && model !== 'gpt-image-2-n'
    }

    /** The `WxH` that an older model expects, from the ratio/resolution pickers. */
    function pixelSize(ratio, resolution) {
      if (ratio === AUTO_RATIO) return AUTO_RATIO
      const base = RATIO_BASE[ratio]
      if (base === undefined) return ''
      const scale = resolution === '4K' ? 4 : resolution === '2K' ? 2 : 1
      return `${String(base[0] * scale)}x${String(base[1] * scale)}`
    }

    /**
     * Exact pixels each tier produces for a ratio, as measured against this
     * provider. Only the two model families the canvas exposes tiers for have
     * a table; anything else says the model decides.
     */
    const PIXELS_NB3 = {
      '1K': { '1:1': '1024×1024', '4:3': '1152×864', '3:4': '864×1152', '4:5': '895×1120', '5:4': '1120×895', '16:9': '1344×756', '9:16': '756×1344', '3:2': '1248×832', '2:3': '832×1248', '2:1': '1344×756', '1:2': '756×1344', '21:9': '1493×640' },
      '2K': { '1:1': '2048×2048', '4:3': '2336×1752', '3:4': '1752×2336', '4:5': '1817×2272', '5:4': '2272×1817', '16:9': '2720×1530', '9:16': '1530×2720', '3:2': '2496×1664', '2:3': '1664×2496', '2:1': '2720×1530', '1:2': '1530×2720', '21:9': '3061×1312' },
      '4K': { '1:1': '4096×4096', '4:3': '4672×3504', '3:4': '3504×4672', '4:5': '3634×4544', '5:4': '4544×3634', '16:9': '5440×3060', '9:16': '3060×5440', '3:2': '4992×3328', '2:3': '3328×4992', '2:1': '5440×3060', '1:2': '3060×5440', '21:9': '6122×2624' },
    }
    const PIXELS_GPT = {
      '1K': { '1:1': '1024×1024', '4:3': '1200×896', '3:4': '896×1200', '4:5': '928×1152', '5:4': '1152×928', '16:9': '1376×768', '9:16': '768×1376', '3:2': '1536×1024', '2:3': '1024×1536', '2:1': '1024×512', '1:2': '512×1024', '21:9': '1568×672' },
      '2K': { '1:1': '2048×2048', '4:3': '2400×1792', '3:4': '1792×2400', '4:5': '1856×2304', '5:4': '2304×1856', '16:9': '2048×1152', '9:16': '1152×2048', '3:2': '2528×1696', '2:3': '1696×2528', '2:1': '2048×1024', '1:2': '1024×2048', '21:9': '3136×1344' },
      '4K': { '1:1': '2880×2880', '4:3': '3264×2448', '3:4': '2448×3264', '4:5': '2560×3200', '5:4': '3200×2560', '16:9': '3840×2160', '9:16': '2160×3840', '3:2': '3504×2336', '2:3': '2336×3504', '2:1': '3840×1920', '1:2': '1920×3840', '21:9': '3808×1632' },
    }

    /** The tooltip for one resolution button: tier plus its pixel size. */
    function resolutionHint(model, ratio, resolution, t) {
      const table = model === 'gemini-nano-banana-3' ? PIXELS_NB3 : /^gpt-image-2\.[56]-/u.test(model) ? PIXELS_GPT : null
      if (ratio === AUTO_RATIO) return `${resolution} · ${t('resolution.autoHint')}`
      const pixels = table?.[resolution]?.[ratio]
      return `${resolution} · ${pixels ?? t('resolution.generic')}`
    }

    /** The settings default, stored as `ratio@resolution`; older builds stored `WxH`. */
    function defaultSizeKey(stored) {
      if (typeof stored === 'string' && stored.includes('@')) return stored
      const pickers = pickersFrom(stored)
      return `${pickers.ratio}@${pickers.resolution}`
    }

    /** Longest edge allowed for an upscaled picture. */
    const UPSCALE_LONG_EDGE = 1360

    /**
     * The output size for an upscale, keeping the source's aspect ratio.
     *
     * The longest edge is pinned to UPSCALE_LONG_EDGE and the other side follows
     * the source's own proportion, so a tall picture stays tall and a wide one
     * stays wide instead of being forced into one of the preset ratios. Both
     * sides are rounded to even numbers, which encoders prefer.
     */
    function upscaleSize(width, height) {
      const w = Number.isFinite(width) && width > 0 ? width : 0
      const h = Number.isFinite(height) && height > 0 ? height : 0
      if (w === 0 || h === 0) return { width: UPSCALE_LONG_EDGE, height: UPSCALE_LONG_EDGE }
      const scale = UPSCALE_LONG_EDGE / Math.max(w, h)
      const even = (value) => Math.max(2, Math.round(value / 2) * 2)
      return {
        width: even(w * scale),
        height: even(h * scale),
      }
    }

    /** The prompt an upscale sends; the size is handled separately. */
    const UPSCALE_PROMPT =
      '将这张图片放大到 4K 超高清：保持原有构图、人物、光影、色彩与风格完全不变，只提升分辨率与细节锐度，补充纹理与边缘细节，去除噪点与模糊，不新增、不删除、不移动任何元素。'

    /**
     * The model an upscale always uses.
     *
     * Fixed rather than following the card's picker: upscaling is one specific
     * job with one price, and leaving it on whatever model the card happened to
     * be set to would silently change both the result and the bill.
     */
    const UPSCALE_MODEL = 'gpt-image-2.5-flare'

    /**
     * The model a brand-new image card starts on.
     *
     * The Host has the same constant; it is repeated here so a fresh card shows
     * and sends the intended model even before `/settings` has answered, and so
     * the picker never quietly displays an unrelated entry simply because the
     * catalogue happens to list it first. The Host validates this against the
     * live catalogue, so an obsolete name cannot reach the provider.
     */
    const DEFAULT_MODEL = 'gpt-image-2.5-flare'
    const DEFAULT_VIDEO_MODEL = 'seedance-2.0-fast-native'
    const LAST_MODEL_STORAGE_KEY = 'geasy-canvas-last-models'
    const SHOW_PRICES_STORAGE_KEY = 'geasy-canvas-show-prices'
    const UPDATED_VERSION_STORAGE_KEY = 'geasy-canvas-updated-version'
    const VIP_MODEL = 'seedream-5.5'
    const VIDEO_MODES = ['text', 'first_frame', 'first_last', 'reference']
    const SEEDANCE_25_PIXELS = {
      '480p': { '16:9': [854, 480], '4:3': [752, 560], '1:1': [640, 640], '3:4': [560, 752], '9:16': [480, 854], '21:9': [992, 432] },
      '720p': { '16:9': [1280, 720], '4:3': [1112, 834], '1:1': [960, 960], '3:4': [834, 1112], '9:16': [720, 1280], '21:9': [1470, 630] },
      '1080p': { '16:9': [1920, 1080], '4:3': [1664, 1248], '1:1': [1440, 1440], '3:4': [1248, 1664], '9:16': [1080, 1920], '21:9': [2206, 946] },
      '4K': { '16:9': [3840, 2160], '4:3': [3326, 2494], '1:1': [2880, 2880], '3:4': [2494, 3326], '9:16': [2160, 3840], '21:9': [4398, 1886] },
    }
    const SEEDANCE_20_PIXELS = {
      ...SEEDANCE_25_PIXELS,
      '480p': { ...SEEDANCE_25_PIXELS['480p'], '16:9': [864, 496], '9:16': [496, 864] },
    }

    function videoModeOf(node, references = []) {
      if (VIDEO_MODES.includes(node?.videoMode)) return node.videoMode
      if (references.length === 0) return 'text'
      if (references.length === 1 && references[0]?.isVideo !== true) return 'first_frame'
      return 'reference'
    }

    function videoPixels(model, resolution, ratio, reference) {
      const table = /^seedance-2\.5-|^seedance-2-5-/u.test(model) ? SEEDANCE_25_PIXELS : SEEDANCE_20_PIXELS
      const row = table[resolution]
      if (row === undefined) return undefined
      if (typeof ratio === 'string' && row[ratio] !== undefined) return row[ratio]
      if (reference?.width > 0 && reference?.height > 0) {
        const aspect = reference.width / reference.height
        const nearest = Object.keys(row).reduce((best, key) => {
          const [w, h] = row[key]
          const distance = Math.abs(w / h - aspect)
          return distance < best.distance ? { key, distance } : best
        }, { key: '16:9', distance: Infinity }).key
        return row[nearest]
      }
      return row['16:9']
    }

    function videoPriceFor(modelEntry, model, node, references, durations) {
      const pricing = modelEntry?.pricing
      if (pricing === undefined || pricing === null) return null
      const seconds = Number(node?.seconds) || modelEntry.defaultDuration || 5
      const mode = videoModeOf(node, references)
      if (pricing.type === 'per_second') {
        const micro = Number(pricing.sizePrices?.[node?.resolution]) || Number(pricing.perSecondMicro) || 0
        if (micro <= 0) return null
        const amount = (micro / 1e6) * seconds
        return { label: `$${amount.toFixed(amount < 0.1 ? 3 : 2)}`, amount, currency: 'USD' }
      }
      if (pricing.type === 'per_request') {
        const amount = (Number(pricing.perRequestMicro) || 0) / 1e6
        if (amount <= 0) return null
        return { label: `$${amount.toFixed(3)}`, amount, currency: 'USD' }
      }
      if (pricing.type !== 'token') return null
      const resolution = modelEntry.resolutions?.includes(node?.resolution) ? node.resolution : (modelEntry.resolutions?.[0] ?? '720p')
      const ratio = node?.ratio === 'auto' || !node?.ratio ? 'auto' : node.ratio
      const reference = (mode === 'first_frame' || mode === 'first_last') ? references.find((entry) => !entry.isVideo) : undefined
      const dims = videoPixels(model, resolution, ratio, reference)
      const rate = pricing.tokenPrices?.[resolution]
      if (dims === undefined || rate === undefined) return null
      const videoRefs = mode === 'reference'
        ? references.filter((entry) => entry.isVideo && durations[entry.assetId] > 0)
        : []
      const inputSeconds = videoRefs.reduce((total, entry) => total + durations[entry.assetId], 0)
      const inputRate = videoRefs.length > 0 ? (rate.withVideo ?? rate.noVideo) : rate.noVideo
      if (!(inputRate > 0)) return null
      const tokens = (inputSeconds + seconds) * dims[0] * dims[1] * 24 / 1024
      const amount = tokens * inputRate / 1e9
      return {
        label: `${ratio === 'auto' ? '约 ' : ''}¥${amount.toFixed(2)}`,
        amount,
        currency: 'CNY',
        tokens,
        inputSeconds,
        rateCnyPerMillion: inputRate / 1000,
      }
    }

    function readLastModels() {
      try {
        const stored = JSON.parse(window.localStorage.getItem(LAST_MODEL_STORAGE_KEY) ?? '{}')
        return {
          image: typeof stored?.image === 'string' ? stored.image : '',
          video: typeof stored?.video === 'string' ? stored.video : '',
        }
      } catch {
        return { image: '', video: '' }
      }
    }

    function modelOptionLabel(entry, showPrices) {
      if (entry === null || entry === undefined) return ''
      const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : String(entry.value ?? '')
      const priceLabel = typeof entry.priceLabel === 'string' ? entry.priceLabel : ''
      if (priceLabel !== '') return showPrices ? `${name} · ${priceLabel}` : name
      if (typeof entry.label === 'string' && entry.label !== '') {
        if (showPrices) return entry.label
        const prefix = `${name} · `
        if (entry.label.startsWith(prefix)) {
          const tail = entry.label.slice(prefix.length)
          if (/^(?:\$|¥|价格|参考价)/u.test(tail) && !/自定义/u.test(tail)) return name
        }
        return entry.label
      }
      return name
    }

    const MIN_ZOOM = 0.08
    const MAX_ZOOM = 4
    const NODE_MIN_WIDTH = 260
    const NODE_MAX_WIDTH = 720
    /** Wide enough for the model picker (name + price) on one row with ratio. */
    const IMAGE_WIDTH = 420
    const TEXT_WIDTH = 280
    /** Whiteboard logical drawing surface; cards scale it to their width. */
    const WHITEBOARD_WIDTH = 420
    const WHITEBOARD_HEIGHT = 300
    const WHITEBOARD_MIN_BRUSH = 1
    const WHITEBOARD_MAX_BRUSH = 48
    const WHITEBOARD_DEFAULT_BRUSH = 8
    const WHITEBOARD_DEFAULT_COLOR = '#111111'
    const WHITEBOARD_MIN_ZOOM = 0.05
    const WHITEBOARD_MAX_ZOOM = 16
    const TEXT_ACCEPT = '.txt,.md,.markdown,.csv,.json,text/plain,text/markdown,text/csv,application/json'
    const UPLOAD_ACCEPT = `image/png,image/jpeg,image/webp,image/gif,${TEXT_ACCEPT}`
    const TEXT_LIMIT = 1024 * 1024
    const UPLOAD_MAX_BYTES = 24 * 1024 * 1024
    const HEAD_HEIGHT = 30
    const DOT_TOP = 32

    const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
    const newId = (prefix) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const errText = (error) => (error instanceof Error ? error.message : String(error))

    /* ------------------------------------------------------------------ *
     * Whiteboard strokes
     * ------------------------------------------------------------------ */

    const EMPTY_STROKES = []
    const WHITEBOARD_TOOL_KINDS = ['select', 'text', 'solid', 'soft', 'eraser', 'rect', 'triangle', 'ellipse', 'arrow', 'dashed']
    const WHITEBOARD_SHAPE_KINDS = new Set(['rect', 'triangle', 'ellipse', 'arrow', 'dashed'])
    const whiteboardBrush = (value) => (WHITEBOARD_TOOL_KINDS.includes(value) ? value : 'solid')
    const whiteboardBrushSize = (value) => {
      const size = typeof value === 'number' ? value : Number(value)
      return Number.isFinite(size) ? clamp(size, WHITEBOARD_MIN_BRUSH, WHITEBOARD_MAX_BRUSH) : WHITEBOARD_DEFAULT_BRUSH
    }
    const whiteboardBrushColor = (value) =>
      (typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value) ? value : WHITEBOARD_DEFAULT_COLOR)

    function whiteboardRgba(hex, alpha) {
      const r = parseInt(hex.slice(1, 3), 16)
      const g = parseInt(hex.slice(3, 5), 16)
      const b = parseInt(hex.slice(5, 7), 16)
      return `rgba(${String(r)}, ${String(g)}, ${String(b)}, ${String(alpha)})`
    }

    /**
     * Paint one saved stroke. Points and sizes live in whiteboard coordinates
     * (WHITEBOARD_WIDTH × WHITEBOARD_HEIGHT), so a resized card keeps its drawing
     * sharp and proportional. `solid` is a round-capped line; `soft` stamps a
     * radial gradient along the same path for the feathered edge.
     */
    function drawWhiteboardStroke(ctx, stroke) {
      const points = Array.isArray(stroke?.points)
        ? stroke.points.filter((point) => Number.isFinite(point?.x) && Number.isFinite(point?.y))
        : []
      if (points.length === 0) return
      const tool = whiteboardBrush(stroke.brush)
      const color = whiteboardBrushColor(stroke.color)
      const size = whiteboardBrushSize(stroke.size)
      ctx.save()
      ctx.globalCompositeOperation = 'source-over'
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.lineWidth = size

      if (tool === 'solid' || tool === 'eraser') {
        const paint = tool === 'eraser' ? '#ffffff' : color
        ctx.strokeStyle = paint
        ctx.fillStyle = paint
        if (points.length === 1) {
          ctx.beginPath()
          ctx.arc(points[0].x, points[0].y, size / 2, 0, Math.PI * 2)
          ctx.fill()
        } else {
          ctx.beginPath()
          ctx.moveTo(points[0].x, points[0].y)
          for (let i = 1; i < points.length; i += 1) ctx.lineTo(points[i].x, points[i].y)
          ctx.stroke()
        }
        ctx.restore()
        return
      }

      if (tool === 'soft') {
        const radius = Math.max(0.5, size / 2)
        const stamp = (x, y) => {
          const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius)
          gradient.addColorStop(0, whiteboardRgba(color, 1))
          gradient.addColorStop(0.5, whiteboardRgba(color, 0.55))
          gradient.addColorStop(1, whiteboardRgba(color, 0))
          ctx.fillStyle = gradient
          ctx.beginPath()
          ctx.arc(x, y, radius, 0, Math.PI * 2)
          ctx.fill()
        }
        if (points.length === 1) stamp(points[0].x, points[0].y)
        for (let i = 1; i < points.length; i += 1) {
          const from = points[i - 1]
          const to = points[i]
          const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / Math.max(0.75, radius * 0.4)))
          for (let step = 1; step <= steps; step += 1) {
            const ratio = step / steps
            stamp(from.x + (to.x - from.x) * ratio, from.y + (to.y - from.y) * ratio)
          }
        }
        ctx.restore()
        return
      }

      /* Shape tools use the drag start and current point as the box corners. */
      if (points.length < 2) {
        ctx.restore()
        return
      }
      const from = points[0]
      const to = points[points.length - 1]
      const x = Math.min(from.x, to.x)
      const y = Math.min(from.y, to.y)
      const width = Math.abs(to.x - from.x)
      const height = Math.abs(to.y - from.y)
      ctx.strokeStyle = color
      ctx.fillStyle = color
      if (width < 0.5 && height < 0.5) {
        ctx.restore()
        return
      }
      if (tool === 'rect') {
        ctx.beginPath()
        ctx.moveTo(x, y)
        ctx.lineTo(x + width, y)
        ctx.lineTo(x + width, y + height)
        ctx.lineTo(x, y + height)
        ctx.lineTo(x, y)
        ctx.stroke()
      } else if (tool === 'triangle') {
        ctx.beginPath()
        ctx.moveTo(x + width / 2, y)
        ctx.lineTo(x + width, y + height)
        ctx.lineTo(x, y + height)
        ctx.lineTo(x + width / 2, y)
        ctx.stroke()
      } else if (tool === 'ellipse') {
        ctx.beginPath()
        ctx.ellipse(x + width / 2, y + height / 2, Math.max(width / 2, 0.5), Math.max(height / 2, 0.5), 0, 0, Math.PI * 2)
        ctx.stroke()
      } else if (tool === 'arrow') {
        const angle = Math.atan2(to.y - from.y, to.x - from.x)
        const head = Math.max(12, size * 3)
        ctx.beginPath()
        ctx.moveTo(from.x, from.y)
        ctx.lineTo(to.x, to.y)
        ctx.stroke()
        ctx.beginPath()
        ctx.moveTo(to.x, to.y)
        ctx.lineTo(to.x - Math.cos(angle - 0.45) * head, to.y - Math.sin(angle - 0.45) * head)
        ctx.lineTo(to.x - Math.cos(angle + 0.45) * head, to.y - Math.sin(angle + 0.45) * head)
        ctx.lineTo(to.x, to.y)
        ctx.fill()
      } else if (tool === 'dashed') {
        ctx.setLineDash([Math.max(6, size * 3), Math.max(4, size * 2)])
        ctx.beginPath()
        ctx.moveTo(from.x, from.y)
        ctx.lineTo(to.x, to.y)
        ctx.stroke()
      }
      ctx.restore()
    }

    /* Whiteboard text and selection helpers ---------------------------- */

    const WHITEBOARD_TEXT_DEFAULT_SIZE = 24
    const WHITEBOARD_TEXT_MIN_SIZE = 8
    const WHITEBOARD_TEXT_MAX_SIZE = 400
    let whiteboardMeasureContext = null

    function whiteboardTextSize(item) {
      const value = Number(item?.size)
      return Number.isFinite(value) ? clamp(value, WHITEBOARD_TEXT_MIN_SIZE, WHITEBOARD_TEXT_MAX_SIZE) : WHITEBOARD_TEXT_DEFAULT_SIZE
    }

    function whiteboardTextMetrics(item) {
      const size = whiteboardTextSize(item)
      if (whiteboardMeasureContext === null) whiteboardMeasureContext = document.createElement('canvas').getContext('2d')
      const font = `600 ${String(size)}px system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif`
      const lines = String(item?.text ?? '').split('\n')
      let width = size * 0.5
      if (whiteboardMeasureContext !== null) {
        whiteboardMeasureContext.font = font
        for (const line of lines) width = Math.max(width, whiteboardMeasureContext.measureText(line).width)
      } else {
        width = Math.max(width, Math.max(...lines.map((line) => line.length)) * size * 0.62)
      }
      const lineHeight = size * 1.25
      const height = Math.max(lineHeight, lines.length * lineHeight)
      const x = item.x
      const y = item.y
      return { x, y, w: width, h: height, cx: x + width / 2, cy: y + height / 2, size, lineHeight, lines, font }
    }

    function drawWhiteboardText(ctx, item) {
      const m = whiteboardTextMetrics(item)
      ctx.save()
      ctx.translate(m.cx, m.cy)
      ctx.rotate(((item.rotation ?? 0) * Math.PI) / 180)
      ctx.translate(-m.cx, -m.cy)
      ctx.font = m.font
      ctx.fillStyle = whiteboardBrushColor(item.color)
      ctx.textBaseline = 'top'
      for (let index = 0; index < m.lines.length; index += 1) {
        ctx.fillText(m.lines[index], m.x, m.y + index * m.lineHeight)
      }
      ctx.restore()
    }

    function whiteboardItemBounds(item) {
      if (item.brush === 'text') {
        const m = whiteboardTextMetrics(item)
        const angle = ((item.rotation ?? 0) * Math.PI) / 180
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        const corners = [
          [m.x, m.y], [m.x + m.w, m.y], [m.x + m.w, m.y + m.h], [m.x, m.y + m.h],
        ].map(([px, py]) => [
          m.cx + (px - m.cx) * cos - (py - m.cy) * sin,
          m.cy + (px - m.cx) * sin + (py - m.cy) * cos,
        ])
        const xs = corners.map(([px]) => px)
        const ys = corners.map(([, py]) => py)
        const minX = Math.min(...xs)
        const minY = Math.min(...ys)
        return { x: minX, y: minY, w: Math.max(...xs) - minX, h: Math.max(...ys) - minY }
      }
      const points = Array.isArray(item.points) ? item.points : []
      if (points.length === 0) return null
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const point of points) {
        if (point.x < minX) minX = point.x
        if (point.y < minY) minY = point.y
        if (point.x > maxX) maxX = point.x
        if (point.y > maxY) maxY = point.y
      }
      const pad = Math.max(4, (Number.isFinite(item.size) ? item.size : 4) * 1.2)
      return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 }
    }

    function whiteboardBoundsOfItems(items) {
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const item of items) {
        const box = whiteboardItemBounds(item)
        if (box === null) continue
        minX = Math.min(minX, box.x)
        minY = Math.min(minY, box.y)
        maxX = Math.max(maxX, box.x + box.w)
        maxY = Math.max(maxY, box.y + box.h)
      }
      if (!Number.isFinite(minX)) return null
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 }
    }

    function rotateWhiteboardPoint(point, centre, radians) {
      const dx = point.x - centre.x
      const dy = point.y - centre.y
      const cos = Math.cos(radians)
      const sin = Math.sin(radians)
      return { x: centre.x + dx * cos - dy * sin, y: centre.y + dx * sin + dy * cos }
    }

    function whiteboardItemAt(items, point, tolerance = 0) {
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const box = whiteboardItemBounds(items[index])
        if (box === null) continue
        if (point.x >= box.x - tolerance && point.x <= box.x + box.w + tolerance
          && point.y >= box.y - tolerance && point.y <= box.y + box.h + tolerance) return items[index]
      }
      return undefined
    }

    function transformWhiteboardItems(origin, ids, change) {
      const selected = new Set(ids)
      const bounds = whiteboardBoundsOfItems(origin.filter((item) => selected.has(item.id)))
      if (bounds === null) return origin
      const centre = { x: bounds.cx, y: bounds.cy }
      return origin.map((item) => {
        if (!selected.has(item.id)) return item
        if (change.type === 'move') {
          if (item.brush === 'text') return { ...item, x: item.x + change.dx, y: item.y + change.dy }
          return { ...item, points: item.points.map((p) => ({ x: p.x + change.dx, y: p.y + change.dy })) }
        }
        if (change.type === 'scale') {
          const factor = change.factor
          if (item.brush === 'text') {
            const before = whiteboardTextMetrics(item)
            const size = clamp(whiteboardTextSize(item) * factor, WHITEBOARD_TEXT_MIN_SIZE, WHITEBOARD_TEXT_MAX_SIZE)
            const after = whiteboardTextMetrics({ ...item, size })
            const newCentre = {
              x: centre.x + (before.cx - centre.x) * factor,
              y: centre.y + (before.cy - centre.y) * factor,
            }
            return { ...item, size, x: newCentre.x - after.w / 2, y: newCentre.y - after.h / 2 }
          }
          return {
            ...item,
            size: Math.max(0.5, (Number.isFinite(item.size) ? item.size : 4) * factor),
            points: item.points.map((p) => ({
              x: centre.x + (p.x - centre.x) * factor,
              y: centre.y + (p.y - centre.y) * factor,
            })),
          }
        }
        if (change.type === 'rotate') {
          const radians = (change.delta * Math.PI) / 180
          if (item.brush === 'text') {
            const m = whiteboardTextMetrics(item)
            const oldCentre = { x: m.cx, y: m.cy }
            const newCentre = rotateWhiteboardPoint(oldCentre, centre, radians)
            return {
              ...item,
              rotation: ((item.rotation ?? 0) + change.delta + 540) % 360 - 180,
              x: newCentre.x - m.w / 2,
              y: newCentre.y - m.h / 2,
            }
          }
          return { ...item, points: item.points.map((p) => rotateWhiteboardPoint(p, centre, radians)) }
        }
        return item
      })
    }

    function drawWhiteboard(canvas, strokes, view) {
      if (canvas === null) return
      const ctx = canvas.getContext('2d')
      if (ctx === null) return
      const ratio = canvas.width / WHITEBOARD_WIDTH
      const zoom = view?.k ?? 1
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.setTransform(ratio * zoom, 0, 0, ratio * zoom, ratio * (view?.x ?? 0), ratio * (view?.y ?? 0))
      for (const stroke of Array.isArray(strokes) ? strokes : []) {
        if (stroke.brush === 'text') drawWhiteboardText(ctx, stroke)
        else drawWhiteboardStroke(ctx, stroke)
      }
    }

    function assetUrl(id) {
      if (window.GeasyHost !== undefined) return window.GeasyHost.assetUrl(id)
      return `${API}/assets/${id}`
    }

    /** Copy a Host-stored asset into the optional user-chosen output folder. */
    async function mirrorHostAsset(id) {
      if (window.GeasyFiles === undefined || typeof id !== 'string' || id === '') return
      try {
        const response = await fetch(assetUrl(id))
        if (!response.ok) return
        const blob = await response.blob()
        await window.GeasyFiles.mirrorAsset(id, blob)
      } catch {
        // The Host copy is authoritative; a local-folder failure must not break the board.
      }
    }

    /** Turn one embedded data: URL from an exported board back into image bytes. */
    function dataUrlToBlob(dataUrl) {
      const comma = dataUrl.indexOf(',')
      const head = comma < 0 ? '' : dataUrl.slice(0, comma)
      if (!head.includes(';base64')) return null
      const mime = /^data:([^;,]+)/u.exec(head)?.[1] ?? 'application/octet-stream'
      try {
        const binary = atob(dataUrl.slice(comma + 1))
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        return new Blob([bytes], { type: mime })
      } catch {
        return null
      }
    }

    /** Read a fetched picture as the data: URL stored in the exported JSON. */
    async function blobToDataUrl(blob) {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`
    }

    /**
     * Send a JSON request and parse the answer.
     *
     * `timeoutMs` is set by the caller: generation can legitimately take minutes
     * (a slow model returned a picture after 84s in testing), and the browser's
     * own fetch has no timeout of its own. Without an explicit budget a long
     * generation surfaced as the opaque "fetch failed" instead of a real error.
     */
    async function requestJson(path, options, timeoutMs) {
      if (window.GeasyHost !== undefined) return await window.GeasyHost.request(path, options, timeoutMs)
      let signal
      let timer
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        const controller = new AbortController()
        signal = controller.signal
        timer = setTimeout(() => controller.abort(), timeoutMs)
      }
      let response
      try {
        response = await fetch(`${API}${path}`, signal === undefined ? options : { ...options, signal })
      } catch (caught) {
        clearTimeout(timer)
        // Undici/Browser both report a dropped connection as "fetch failed",
        // which says nothing about what to do. Name the likely causes instead.
        // Deliberately not routed through `t`: requestJson is defined outside the
        // panel and has no locale binding in scope.
        const reason = caught instanceof Error ? caught.message : String(caught)
        throw new Error(
          `无法连接到本地服务（${reason}）—— 常见原因：生成排队过久被中断、上游超时或本机网络断开。可换个模型或稍后重试。`,
        )
      }
      clearTimeout(timer)
      const text = await response.text()
      let payload
      try {
        payload = text === '' ? {} : JSON.parse(text)
      } catch {
        payload = { error: `响应不是 JSON（HTTP ${String(response.status)}）` }
      }
      if (!response.ok) throw new Error(payload.error ?? `HTTP ${String(response.status)}`)
      return payload
    }

    /** Measure one stored asset by loading it; resolves 0×0 rather than rejecting. */
    function measureAsset(assetId) {
      return new Promise((resolve) => {
        const image = new Image()
        image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight })
        image.onerror = () => resolve({ width: 0, height: 0 })
        image.src = assetUrl(assetId)
      })
    }

    const isTextSource = (node) => ['text', 'file', 'merge'].includes(node?.kind)

    async function readTextFile(file, t) {
      if (file.size > TEXT_LIMIT) throw new Error(t('file.large'))
      if (!/\.(txt|md|markdown|csv|json)$/iu.test(file.name) && !TEXT_ACCEPT.split(',').includes(file.type)) {
        throw new Error(t('file.invalid'))
      }
      const bytes = await file.arrayBuffer()
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        if (!text.includes('\0')) return text
      } catch { /* Report invalid encodings in the active locale. */ }
      throw new Error(t('file.invalid'))
    }

    // Keep only source text and ordered edges in the document. Resolve each merge
    // once, including when a board was imported with cycles or shared subgraphs.
    function textGraph(nodesById, edges) {
      const sources = new Map()
      const values = new Map()
      for (const { from, to } of edges) {
        if (!isTextSource(nodesById.get(from))) continue
        if (!sources.has(to)) sources.set(to, [])
        sources.get(to).push(from)
      }
      const inputs = (id) => sources.get(id) ?? []
      function join(ids, separator) {
        const parts = []
        let length = 0
        for (const id of ids) {
          const value = values.get(id)
          if (value == null) return null
          if (!value) continue
          length += value.length + (parts.length ? separator.length : 0)
          if (length > TEXT_LIMIT) return null
          parts.push(value)
        }
        return parts.join(separator)
      }
      const waiting = new Map()
      const consumers = new Map()
      const ready = []
      for (const node of nodesById.values()) {
        if (!isTextSource(node)) continue
        if (node.kind !== 'merge') {
          values.set(node.id, (node.text ?? '').trim())
          ready.push(node.id)
          continue
        }
        const ids = inputs(node.id)
        waiting.set(node.id, ids.length)
        if (!ids.length) ready.push(node.id)
        for (const id of ids) {
          if (!consumers.has(id)) consumers.set(id, [])
          consumers.get(id).push(node.id)
        }
      }
      for (const id of ready) {
        if (waiting.has(id)) values.set(id, join(inputs(id), '\n'))
        for (const target of consumers.get(id) ?? []) {
          waiting.set(target, waiting.get(target) - 1)
          if (waiting.get(target) === 0) ready.push(target)
        }
      }
      function wouldCycle(from, to) {
        const seen = new Set([from])
        for (const id of seen) {
          if (id === to) return true
          for (const source of inputs(id)) seen.add(source)
        }
        return false
      }
      return {
        inputs, wouldCycle,
        output: (id) => values.get(id) ?? null,
        linked: (id) => join(inputs(id), '\n\n'),
      }
    }

    function imagePrompt(node, graph) {
      const linked = graph.linked(node.id)
      return linked === null ? null : [(node.prompt ?? '').trim(), linked].filter(Boolean).join('\n\n')
    }

    function acceptsLink(source, kind) {
      // A whiteboard accepts any linkable source, and its own output can feed
      // an image node or another whiteboard.
      return kind === 'whiteboard' || kind === 'image' || kind === 'video' || (kind === 'merge' && isTextSource(source))
    }

    /** Images and one video a group pin can feed into another card. */
    function groupReferenceSources(group, nodes) {
      const byId = new Map(nodes.map((node) => [node.id, node]))
      const members = group.nodeIds.map((id) => byId.get(id)).filter((node) => node !== undefined)
      const images = members.filter((node) =>
        (node.kind === 'image' || node.kind === 'asset') && typeof node.assetId === 'string' && node.assetId !== '',
      )
      const videos = members.filter((node) =>
        node.kind === 'video' && typeof node.assetId === 'string' && node.assetId !== '',
      )
      return {
        images: images.slice(0, 10),
        videos: videos.slice(0, 1),
        clipped: images.length > 10 || videos.length > 1,
      }
    }

    /**
     * The card under a viewport point, wherever the pointer is on that card.
     *
     * Hit-testing the card's box means header, body, picture, canvas or controls
     * all count as "on the node" — no need to aim at its input port. The last
     * match wins because later cards are painted on top.
     */
    function nodeIdAtPoint(clientX, clientY) {
      const cards = document.querySelectorAll('[data-node-id]')
      for (let i = cards.length - 1; i >= 0; i -= 1) {
        const rect = cards[i].getBoundingClientRect()
        if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
          return cards[i].getAttribute('data-node-id')
        }
      }
      return null
    }

    /**
     * Normalize a stored node into the current shape.
     *
     * Early boards used a separate `gen` node for prompting; that role moved into
     * the image node, so a saved `gen` becomes an image node that keeps its
     * prompt, size and history instead of disappearing on load. A node that only
     * ever held an uploaded picture and has no prompt or generation history is
     * reclassified as material, so it stops showing generation tools it can
     * never use.
     */
    function migrateNode(node, hasInput) {
      if (isTextSource(node)) {
        return {
          ...node,
          text: node.kind === 'merge' ? undefined : typeof node.text === 'string' ? node.text : '',
          x: typeof node.x === 'number' ? node.x : 60,
          y: typeof node.y === 'number' ? node.y : 60,
          baseWidth: typeof node.baseWidth === 'number' ? node.baseWidth : TEXT_WIDTH,
          history: [],
          status: 'ready',
          error: '',
        }
      }
      if (node.kind === 'whiteboard') {
        return {
          ...node,
          kind: 'whiteboard',
          x: typeof node.x === 'number' ? node.x : 60,
          y: typeof node.y === 'number' ? node.y : 60,
          baseWidth: typeof node.baseWidth === 'number' ? node.baseWidth : WHITEBOARD_WIDTH,
          strokes: (Array.isArray(node.strokes) ? node.strokes : []).map((stroke, index) =>
            stroke !== null && typeof stroke === 'object' && typeof stroke.id === 'string'
              ? stroke
              : { ...stroke, id: `wb-legacy-${String(node.id)}-${String(index)}` },
          ),
          brush: whiteboardBrush(node.brush),
          brushSize: whiteboardBrushSize(node.brushSize),
          brushColor: whiteboardBrushColor(node.brushColor),
          status: 'ready',
          error: '',
        }
      }
      if (node.kind === 'video') {
        return {
          ...node,
          kind: 'video',
          x: typeof node.x === 'number' ? node.x : 60,
          y: typeof node.y === 'number' ? node.y : 60,
          baseWidth: typeof node.baseWidth === 'number' ? node.baseWidth : IMAGE_WIDTH,
          prompt: typeof node.prompt === 'string' ? node.prompt : '',
          model: typeof node.model === 'string' ? node.model : DEFAULT_VIDEO_MODEL,
          resolution: typeof node.resolution === 'string' ? node.resolution : '720p',
          ratio: typeof node.ratio === 'string' ? node.ratio : '16:9',
          seconds: typeof node.seconds === 'number' ? node.seconds : 5,
          history: Array.isArray(node.history) ? node.history : typeof node.assetId === 'string' ? [node.assetId] : [],
          status: 'ready',
          error: '',
        }
      }
      const history = Array.isArray(node.history) ? node.history : typeof node.assetId === 'string' ? [node.assetId] : []
      const generated = hasInput || node.kind === 'gen' || typeof node.model === 'string' || (Array.isArray(node.history) && node.history.length > 1)
      const hasPrompt = typeof node.prompt === 'string' && node.prompt.trim() !== ''
      const wasAsset = node.kind === 'asset'
      // Only a node that came from an upload is material; a deliberately emptied
      // image node keeps its editor.
      const kind = wasAsset || ((node.kind === 'image' || node.kind === 'gen') && !hasPrompt && !generated && node.assetId !== undefined)
        ? 'asset'
        : 'image'
      return {
        ...node,
        kind,
        x: typeof node.x === 'number' ? node.x : 60,
        y: typeof node.y === 'number' ? node.y : 60,
        baseWidth: typeof node.baseWidth === 'number' ? node.baseWidth : IMAGE_WIDTH,
        history,
        // A card saved mid-generation must not come back as a spinner.
        status: 'ready',
        error: '',
      }
    }

    function migrateBoard(board) {
      const edges = Array.isArray(board?.edges) ? board.edges : []
      const targets = new Set(edges.map((edge) => edge.to))
      const nodes = Array.isArray(board?.nodes) ? board.nodes.map((node) => migrateNode(node, targets.has(node.id))) : []
      const available = new Set(nodes.filter(node => node.request !== 'upscale').map(node => node.id))
      const groups = []
      const seen = new Set()
      for (const group of Array.isArray(board?.groups) ? board.groups : []) {
        if (!group?.id || typeof group.id !== 'string' || seen.has(group.id) || !Array.isArray(group.nodeIds)) continue
        const nodeIds = [...new Set(group.nodeIds.filter(id => available.has(id)))]
        if (nodeIds.length < 2) continue
        seen.add(group.id)
        for (const id of nodeIds) available.delete(id)
        const color = typeof group.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(group.color) ? group.color : ''
        groups.push({ id: group.id, nodeIds, name: typeof group.name === 'string' ? group.name.trim().slice(0, 60) : '', ...(color ? { color } : {}) })
      }
      return { nodes, edges, groups, lastVersion: typeof board?.lastVersion === 'string' ? board.lastVersion : '' }
    }

    // Keep card contents in this page. The native clipboard identifies the snapshot
    // so copying a file or text elsewhere immediately supersedes it.
    const NODE_CLIP = 'application/x-dsh-image-canvas'
    let nodeClipboard = null

    function copySelection(board, selectedIds) {
      const nodes = board.nodes.filter(node => selectedIds.has(node.id) && node.request !== 'upscale')
      if (!nodes.length) return null
      const ids = new Set(nodes.map(node => node.id))
      const edges = board.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to))
      const groups = (board.groups ?? []).filter(group => group.nodeIds.every(id => ids.has(id)))
      return { token: newId('clip'), ...structuredClone({ nodes, edges, groups }), offset: { x: 0, y: 0 } }
    }

    function cardSize(node, sizes, fallbackHeight = 200) {
      return sizes[node.id] ?? { width: node.baseWidth ?? (isTextSource(node) ? TEXT_WIDTH : IMAGE_WIDTH), height: fallbackHeight }
    }

    function nodeBounds(nodes, sizes, fallbackHeight = 200) {
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const node of nodes) {
        const size = cardSize(node, sizes, fallbackHeight)
        minX = Math.min(minX, node.x)
        minY = Math.min(minY, node.y)
        maxX = Math.max(maxX, node.x + size.width)
        maxY = Math.max(maxY, node.y + size.height)
      }
      return { minX, minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
    }

    const GROUP_GAP = 40
    const COLUMN_TOLERANCE = 80
    const GROUP_PAD = 24
    const GROUP_TOP = 56

    function groupBounds(group, byId, sizes) {
      const members = group.nodeIds.map(id => byId.get(id))
      const { minX, minY, width, height } = nodeBounds(members, sizes)
      return { left: minX - GROUP_PAD, top: minY - GROUP_TOP, width: width + 2 * GROUP_PAD, height: height + GROUP_TOP + GROUP_PAD }
    }

    function detachMembers(groups, ids) {
      return groups.flatMap(group => {
        const nodeIds = group.nodeIds.filter(id => !ids.has(id))
        if (nodeIds.length < 2) return []
        return nodeIds.length === group.nodeIds.length ? [group] : [{ ...group, nodeIds }]
      })
    }

    function arrangeSelection(board, selectedIds, sizes, groupId, t) {
      const cards = board.nodes.filter(node => selectedIds.has(node.id) && node.request !== 'upscale')
      if (cards.length < 2) return board
      const ids = new Set(cards.map(node => node.id))
      const groups = board.groups ?? []
      const existing = groups.find(group => group.nodeIds.length === ids.size && group.nodeIds.every(id => ids.has(id)))
      // Keep the original rows, including short rows and indented branches.
      // Compare against the row's first top edge so small offsets cannot chain.
      const rows = []
      const byX = []
      let row
      for (const card of cards.sort((a, b) => a.y - b.y || a.x - b.x)) {
        const { width, height } = cardSize(card, sizes)
        if (!row || card.y - row.top > Math.min(row.firstHeight, height) / 2 ||
            row.cards.some(({ card: other }) => card.y !== other.y && Math.abs(card.x - other.x) <= COLUMN_TOLERANCE)) {
          row = { top: card.y, firstHeight: height, cards: [] }
          rows.push(row)
        }
        const item = { card, width, height, row }
        row.cards.push(item)
        byX.push(item)
      }

      // Aligned left edges move together. The widest preceding card in any
      // affected row sets the gap, so a missing cell never shifts a branch left.
      byX.sort((a, b) => a.card.x - b.card.x)
      const positions = new Map()
      let columnLeft = -Infinity
      for (let i = 0; i < byX.length;) {
        const first = byX[i].card.x
        const column = new Map()
        let nextX
        while (i < byX.length && byX[i].card.x - first <= COLUMN_TOLERANCE && !column.has(byX[i].row)) {
          const item = byX[i++]
          column.set(item.row, item)
          if (item.row.nextX !== undefined) nextX = Math.max(nextX ?? -Infinity, item.row.nextX)
        }
        // Distinct columns must stay distinct when the user tidies the group again.
        columnLeft = Math.max(columnLeft + COLUMN_TOLERANCE + 1, nextX ?? first)
        for (const item of column.values()) {
          item.x = columnLeft
          item.row.nextX = columnLeft + item.width + GROUP_GAP
        }
      }

      // Only cards above the occupied spans of this row can push it down.
      // Check every earlier row because a tall card may span several short rows.
      const placed = []
      let y = rows[0].top
      for (const row of rows) {
        for (const { x, width } of row.cards) {
          for (const above of placed) {
            if (x < above.right + GROUP_GAP && x + width + GROUP_GAP > above.x) {
              y = Math.max(y, above.bottom + GROUP_GAP)
            }
          }
        }
        for (const { card, x, width, height } of row.cards) {
          positions.set(card.id, { x, y })
          placed.push({ x, right: x + width, bottom: y + height })
        }
        // Keep disjoint branches in separate rows on the next grouping pass.
        row.cards.sort((a, b) => a.x - b.x)
        y += Math.floor(row.cards[0].height / 2) + 1
      }
      const nodes = board.nodes.map(node => positions.has(node.id) ? { ...node, ...positions.get(node.id) } : node)
      if (existing) return { ...board, nodes }
      const names = new Set(groups.map(group => group.name))
      let n = 1
      while (n <= groups.length && names.has(t('group.name', { n }))) n++
      const group = { id: groupId, name: t('group.name', { n }), nodeIds: [...ids] }
      return { ...board, nodes, groups: [...detachMembers(groups, ids), group] }
    }

    function pasteSelection(clip, view, stage, sizes) {
      const ids = new Map(clip.nodes.map(node => [node.id, newId(node.kind)]))
      const step = Math.round(32 / view.k)
      let dx = clip.offset.x + step
      let dy = clip.offset.y + step
      // Bring the group back into view if the user panned away after copying.
      const { minX, minY, width, height } = nodeBounds(clip.nodes, sizes)
      const x = (minX + dx) * view.k + view.x
      const y = (minY + dy) * view.k + view.y
      if (x < -32 || y < 0 || x > stage.width - 48 || y > stage.height - 48) {
        dx = Math.round((Math.max(16, (stage.width - width * view.k) / 2) - view.x) / view.k - minX)
        dy = Math.round((Math.max(16, (stage.height - height * view.k) / 2) - view.y) / view.k - minY)
      }
      clip.offset = { x: dx, y: dy }
      const { nodes, edges } = structuredClone({ nodes: clip.nodes, edges: clip.edges })
      return {
        nodes: nodes.map(node => ({
          ...node, id: ids.get(node.id), x: node.x + dx, y: node.y + dy, status: 'ready', error: '',
        })),
        edges: edges.map(edge => ({ ...edge, id: newId('edge'), from: ids.get(edge.from), to: ids.get(edge.to) })),
        groups: clip.groups.map(group => ({ ...group, id: newId('group'), nodeIds: group.nodeIds.map(id => ids.get(id)) })),
      }
    }

    function isEditor(target) {
      return target?.isContentEditable || !!target?.closest?.('input, textarea, select, [contenteditable="true"]')
    }

    function handleGroupKey(event, selectedIds, arrange) {
      if (event.defaultPrevented || isEditor(event.target) || event.nativeEvent?.isComposing || selectedIds.size < 2) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'g') return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) arrange()
    }

    function canRightDrag(event) {
      if (event.button !== 2 || event.target.closest('.icv-addmenu, .icv-minimap, .icv-refpop')) return false
      return !isEditor(event.target) || !!event.target.closest('.icv-group-head input:not(:focus)')
    }

    function canvasMenuItems(t, source, groupId, selectionSize) {
      const items = [
        { id: 'text', icon: 'text', label: t('menu.text'), group: 'node' },
        { id: 'merge', icon: 'merge', label: t('menu.merge'), group: 'node' },
        { id: 'image', icon: 'imagePlus', label: t('menu.image'), group: 'node' },
        { id: 'video', icon: 'video', label: t('menu.video'), group: 'node' },
        { id: 'whiteboard', icon: 'pen', label: t('menu.whiteboard'), group: 'node' },
        { id: 'file', icon: 'file', label: t('menu.file'), group: 'material' },
        { id: 'upload', icon: 'upload', label: t('menu.upload'), group: 'material' },
      ]
      if (source) return items.filter(item => acceptsLink(source, item.id))
      if (groupId) items.unshift({ id: 'ungroup', icon: 'expand', label: t('group.ungroup'), group: 'action' })
      else if (selectionSize > 1) items.unshift({ id: 'group', icon: 'layout', label: t('group.create'), group: 'action' })
      return items
    }

    function menuEnterItem(filtered, query) {
      const first = filtered[0]
      if (first?.group === 'action' && !query.trim()) return undefined
      return first?.id
    }

    function togglesSelection(event) {
      return event.ctrlKey || event.metaKey || event.shiftKey
    }

    /* ------------------------------------------------------------------ *
     * Styles
     * ------------------------------------------------------------------ */

    const HEADER_BUTTON_CSS = `
.icv-header-btn{display:inline-flex;flex:none;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:28px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.icv-header-btn:hover,.icv-header-btn:focus-visible{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover)}
.icv-header-btn svg{flex:none}
`

    const CSS = `
.icv-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;position:relative}
.icv-bar{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);flex:none;flex-wrap:nowrap;min-width:0}
.icv-brand{display:inline-flex;align-items:flex-start;gap:5px;flex:none}
.icv-bar-logo-wrap{display:inline-flex;align-items:flex-start;flex:none;line-height:0}
.icv-bar-logo{display:block;width:24px;height:24px;max-width:none;flex:none;user-select:none}
.icv-bar-logo-dark{display:none}
body[data-ds-dark-theme] .icv-bar-logo-light{display:none}
body[data-ds-dark-theme] .icv-bar-logo-dark{display:block}
.icv-vip-wrap{position:relative;display:inline-flex;align-items:flex-start;flex:none}
.icv-vip-btn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin:0;padding:0;border:1px solid #c9961f;border-radius:5px;background:transparent;line-height:1;cursor:pointer;box-sizing:border-box;flex:none}
.icv-vip-btn:hover{filter:brightness(1.06)}
.icv-vip-btn:focus-visible{outline:2px solid #e5ad2c;outline-offset:2px}
.icv-vip-ink{display:inline-block;font-family:"PingFang SC","苹方-简","Microsoft YaHei",sans-serif;font-weight:700;color:#c9961f;letter-spacing:.02em;line-height:1}
.icv-vip-word{font-size:8px;line-height:1;letter-spacing:0;white-space:nowrap}
.icv-vip-toast{position:fixed;left:50%;top:94px;z-index:160;pointer-events:none;transform:translateX(-50%);animation:icvVipToastIn .32s cubic-bezier(.2,.8,.2,1);white-space:nowrap}
.icv-vip-toast-text{font-size:25px;line-height:1.35;letter-spacing:.035em}
@keyframes icvVipToastIn{from{opacity:0;transform:translate(-50%,-10px) scale(.96)}to{opacity:1;transform:translate(-50%,0) scale(1)}}
.icv-vip-menu{position:absolute;top:calc(100% + 10px);left:-8px;z-index:120;padding:1.5px;border-radius:10px;background:#c9961f;box-shadow:0 8px 20px rgba(0,0,0,.16)}
.icv-vip-menu-inner{min-width:220px;padding:11px 14px;border-radius:8.5px;background:var(--dsw-alias-bg-overlay);display:flex;flex-direction:column;gap:10px}
.icv-vip-menu-row{display:flex;align-items:center;gap:8px;white-space:nowrap}
.icv-vip-menu-text{font-size:13px;line-height:1.2}
.icv-vip-lock{display:block;flex:none}
.icv-vip-modal{width:min(380px,92vw)}
.icv-vip-field{display:flex;flex-direction:column;gap:8px}
.icv-vip-label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.icv-vip-shell{padding:1px;border-radius:7px;background:linear-gradient(135deg,#6d4301 0%,#f4ca54 16%,#fff8cf 30%,#c58a0b 47%,#ffdf74 63%,#fff3ae 78%,#936007 100%);box-shadow:0 0 0 1px rgba(84,51,0,.32),0 4px 14px rgba(204,142,16,.2)}
.icv-vip-shell:focus-within{box-shadow:0 0 0 1px rgba(84,51,0,.4),0 4px 14px rgba(204,142,16,.26)}
.icv-vip-input{width:100%;height:38px;padding:0 12px;border:0;border-radius:6px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;outline:none;box-sizing:border-box}
.icv-vip-input::placeholder{color:var(--dsw-alias-label-secondary);opacity:.75}
.icv-vip-confirm{display:inline-flex;align-items:center;justify-content:center;width:46px;height:28px;padding:0;border:0;border-radius:7px;background:transparent;cursor:pointer;flex:none;line-height:0;box-shadow:0 3px 7px rgba(103,65,0,.2)}
.icv-vip-confirm:hover{filter:brightness(1.05)}
.icv-vip-confirm:active{transform:translateY(1px);box-shadow:0 2px 4px rgba(103,65,0,.2)}
.icv-vip-confirm:disabled{opacity:.55;cursor:default;transform:none}
.icv-vip-confirm:focus-visible{outline:2px solid #c38a13;outline-offset:2px}
.icv-tabs-wrap{display:flex;align-items:center;gap:2px;flex:1 1 auto;min-width:0;margin-left:2px}
.icv-tabs{display:flex;align-items:center;gap:2px;flex:0 1 auto;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}
.icv-tabs::-webkit-scrollbar{display:none}
.icv-tab{display:inline-flex;align-items:center;gap:5px;height:28px;box-sizing:border-box;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;padding:0 5px 0 10px;max-width:200px;cursor:grab;user-select:none;flex:none;white-space:nowrap}
.icv-tab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}
.icv-tab[aria-selected="true"]{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1);font-weight:600}
.icv-tab[data-dragging="true"]{opacity:.5}
.icv-tab-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.icv-tab-input{height:22px;width:110px;max-width:150px;padding:0 5px;border:1px solid var(--dsw-alias-brand-primary);border-radius:4px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none;box-sizing:border-box}
.icv-tab-close{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:0;border-radius:4px;background:transparent;color:inherit;opacity:.62;cursor:pointer;flex:none}
.icv-tab-close:hover{opacity:1;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.icv-tab-add{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;margin:0;padding:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.icv-tab-add:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.icv-spacer{flex:1}
.icv-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.icv-btn:hover{border-color:var(--dsw-alias-border-l2)}
.icv-btn:disabled{opacity:.5;cursor:default}
.icv-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff}
body[data-ds-dark-theme] .icv-btn-primary{color:var(--dsw-static-neutral-bluish-1000,#141414)}
.icv-btn-primary:hover{filter:brightness(1.06)}
.icv-btn-ghost{background:transparent;border-color:transparent}
.icv-btn-ghost:hover{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l1)}
.icv-btn-danger{color:var(--dsw-alias-state-error-primary)}
.icv-btn-primary.icv-btn-danger{background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-brand-text,#fff)}
.icv-crash{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:9999;display:flex;flex-direction:column;gap:10px;max-width:min(420px,90vw);padding:16px 18px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);box-shadow:0 8px 32px rgba(0,0,0,.28)}
.icv-crash-title{font-size:13px;font-weight:600;color:var(--dsw-alias-state-error-primary)}
.icv-crash-body{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);word-break:break-word}
.icv-notice{display:flex;align-items:center;gap:8px;padding:6px 10px;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}
.icv-update{color:var(--dsw-alias-state-success-primary)}
.icv-update-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-error-primary,#e5484d);box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1);flex:none}
.icv-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.icv-icon-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.icv-bar-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.icv-bar-icon:hover{background:transparent;color:var(--dsw-alias-label-primary)}
.icv-bar-icon:disabled{opacity:.5;cursor:default}
.icv-bar-icon:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.icv-chip{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:999px;font-size:11px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);white-space:nowrap}
.icv-chip-ok{color:var(--dsw-alias-state-success-primary)}
.icv-chip-warn{color:var(--dsw-alias-state-warn-primary)}
.icv-chip-error{color:var(--dsw-alias-state-error-primary)}
.icv-chip-btn{font:inherit;font-size:11px;cursor:pointer}
.icv-balance-chip{font-variant-numeric:tabular-nums}
.icv-chip-btn:hover{border-color:var(--dsw-alias-border-l2);filter:brightness(1.04)}
.icv-chip-btn:disabled{opacity:.6;cursor:default}
.icv-settings-status{display:inline-flex;align-items:center;gap:6px;margin-right:8px;flex:none}
.icv-provider-status{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);font-size:12px;font-weight:600;white-space:nowrap;box-sizing:border-box}
.icv-provider-status.is-ok{color:var(--dsw-alias-state-success-primary)}
.icv-provider-status.is-error{color:var(--dsw-alias-state-error-primary)}
.icv-status-dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}
.icv-price-eye{width:24px;height:24px}
.icv-input-wrap{position:relative}
.icv-input-wrap .icv-input{padding-right:36px}
.icv-input:disabled{opacity:.65;cursor:not-allowed}
.icv-input-lock{position:absolute;right:4px;top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.icv-input-lock:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.icv-top-wrap{position:relative;display:inline-flex;align-items:center;flex:none}
.icv-top-menu{position:absolute;top:calc(100% + 6px);right:0;z-index:130;min-width:124px;padding:4px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);box-shadow:0 12px 30px rgba(0,0,0,.25);display:flex;flex-direction:column;gap:2px}
.icv-top-menu-item{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:left;cursor:pointer;white-space:nowrap}
.icv-top-menu-item:hover{background:var(--dsw-alias-bg-layer-2)}
.icv-version-chip.icv-version-gold{color:#c9961f;border-color:rgba(201,150,31,.55)}
.icv-zoom-chip{cursor:pointer;user-select:none}
.icv-tip{position:fixed;z-index:9999;left:0;top:0;pointer-events:none;padding:4px 8px;border-radius:6px;background:#1f2430;color:#fff;font-size:12px;line-height:1.4;white-space:nowrap;border:1px solid rgba(255,255,255,.08);box-shadow:0 6px 18px rgba(0,0,0,.28)}
body[data-ds-dark-theme] .icv-tip{background:#2b3445;border-color:rgba(255,255,255,.14)}
.icv-select.icv-select-model-vip{color:#c9961f}
.icv-stage{position:relative;flex:1;min-height:0;overflow:hidden;touch-action:none;cursor:grab;background-color:var(--dsw-alias-bg-base);
  background-image:radial-gradient(var(--dsw-alias-border-l1) 1px, transparent 1px);background-size:24px 24px}
.icv-stage[data-panning="true"]{cursor:grabbing}
.icv-stage:has(input:focus,textarea:focus,select:focus,[contenteditable]:focus) .icv-hint{display:none}
.icv-stage[data-linking="true"]{cursor:crosshair}
.icv-world{position:absolute;left:0;top:0;width:0;height:0;transform-origin:0 0}
.icv-group{position:absolute;box-sizing:border-box;border-radius:18px;border:1px solid color-mix(in srgb,var(--icv-group-color) 38%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--icv-group-color) 7%,transparent)}
.icv-group[data-selected="true"]{border-color:var(--icv-group-color);background:color-mix(in srgb,var(--icv-group-color) 11%,transparent)}
.icv-group-head{display:flex;align-items:center;gap:8px;height:42px;padding:0 14px 0 20px;pointer-events:auto;cursor:grab;user-select:none;color:var(--dsw-alias-label-secondary)}
.icv-group-head:active{cursor:grabbing}
.icv-group-head .icv-node-head-title{font-size:14px;max-width:min(360px,55%);width:fit-content;field-sizing:content;min-width:72px}
.icv-group-head .icv-btn{margin-left:auto;color:var(--dsw-alias-label-secondary)}
.icv-group-colors{display:flex;align-items:center;gap:4px}
.icv-group-color{width:15px;height:15px;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:50%;cursor:pointer}
.icv-group-color-default{background:var(--dsw-alias-brand-primary)}
.icv-group-color[aria-pressed="true"]{outline:2px solid var(--dsw-alias-label-primary);outline-offset:1px}
.icv-edges{position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible;pointer-events:none}
.icv-edge{fill:none;stroke:var(--dsw-alias-border-l2);stroke-width:1.6}
.icv-edge-flow,.icv-edge-flow-glow{fill:none;stroke-linecap:round;pointer-events:none;stroke-dasharray:38 160;animation:icvEdgeFlow .9s linear infinite}
.icv-edge-flow{stroke:#ffcf5a;stroke-width:2.2}
.icv-edge-flow-glow{stroke:#f0b429;stroke-width:6;opacity:.42;filter:blur(2.2px)}
@keyframes icvEdgeFlow{0%{stroke-dashoffset:38}62%{stroke-dashoffset:-100}100%{stroke-dashoffset:-100}}
.icv-edge-active{stroke:var(--dsw-alias-brand-primary);stroke-width:2;stroke-dasharray:6 4}
.icv-edge-hit{fill:none;stroke:transparent;stroke-width:16;pointer-events:stroke;cursor:pointer}
.icv-edges g:hover .icv-edge{stroke:var(--dsw-alias-brand-primary);stroke-width:2.5}
.icv-node{position:absolute;display:flex;flex-direction:column;border-radius:12px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);box-shadow:0 6px 22px rgba(0,0,0,.16);cursor:default;box-sizing:border-box}
.icv-node[data-selected="true"]{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary),0 8px 26px rgba(0,0,0,.2)}
.icv-node:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.icv-node-head{display:flex;align-items:center;gap:4px;padding:4px 4px 3px 8px;font-size:11px;color:var(--dsw-alias-label-secondary);border-bottom:1px solid var(--dsw-alias-border-l1);cursor:grab;user-select:none;background:var(--dsw-alias-bg-layer-2);border-radius:11px 11px 0 0;min-height:${String(HEAD_HEIGHT)}px;box-sizing:border-box}
/*
 * The close button lives in the card's top-right corner and the space above it
 * equals the space to its right.
 *
 * It used to be pushed in to the second column ("移动到这里"), which left the
 * card's corner empty and made the two gaps read as different sizes. It now
 * sits at the far edge (margin-left:auto) and the header is 3px tall above it.
 *
 * Why the odd numbers: the card's 1px border sits outside the header, so 4px of
 * real space is above a 20px button; the same padding on the right would give
 * one more pixel, so the wrapper stops 1px short of the padding edge. The
 * wrapper must also be exactly the button's size — the icon button's own 22px
 * default would leak 2px around it and undo the measurement. Measured in a
 * browser harness, not guessed. Only the button moves: the card keeps its full
 * width and the picture still spans edge to edge.
 */
.icv-node-head .icv-node-head-close{display:flex;width:20px;height:20px;flex:none;padding:0;margin-left:auto;margin-right:-1px}
.icv-node-head .icv-node-head-close .icv-icon-btn{width:20px;height:20px}
.icv-node-head-title{display:block;min-width:60px;max-width:220px;flex:0 1 auto;margin:-3px -2px;padding:2px 5px;font:inherit;font-size:11px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary);border:1px solid transparent;border-radius:5px;background:transparent;cursor:text;text-overflow:ellipsis}
.icv-node-head span.icv-node-head-title{cursor:inherit;white-space:nowrap;overflow:hidden}
.icv-node-head-title:hover{border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.icv-node-head-title:focus{outline:none;cursor:text;border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-1);max-width:260px}
.icv-history-pager{display:inline-flex;align-items:center;gap:1px;height:20px;padding:0 2px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);flex:none}
.icv-history-btn{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.icv-history-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}
.icv-history-btn:disabled{opacity:.35;cursor:default}
.icv-history-pager .icv-history-count{min-width:24px;text-align:center;font-size:11px;line-height:1;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
.icv-node-head:active{cursor:grabbing}
.icv-node-kind{display:inline-flex;align-items:center;gap:5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.icv-node-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary);flex:none}
.icv-node-body{display:flex;flex-direction:column;min-height:0}
.icv-video-wrap{position:relative;background:var(--dsw-alias-bg-layer-2)}
.icv-video{display:block;width:100%;max-height:480px;background:#000;object-fit:contain}
.icv-thumb{display:block;width:100%;object-fit:contain;background:var(--dsw-alias-bg-layer-2);cursor:default}
.icv-thumb-wrap{position:relative;cursor:default;background:var(--dsw-alias-bg-layer-2)}
.icv-thumb-action{position:absolute;right:8px;bottom:8px;z-index:3;display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.28)}
.icv-thumb-action:hover{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff}
.icv-thumb-action[data-busy="true"]{cursor:default;opacity:.92}
.icv-thumb-action[data-busy="true"]:hover{background:var(--dsw-alias-bg-overlay);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.icv-thumb-action .icv-spin{width:11px;height:11px;border-width:1.5px}
body[data-ds-dark-theme] .icv-thumb-action:hover{color:var(--dsw-static-neutral-bluish-1000,#141414)}
.icv-thumb-zoom{position:absolute;right:8px;top:8px;z-index:3;display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;box-sizing:border-box;line-height:0;overflow:visible;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);cursor:zoom-in;box-shadow:0 2px 8px rgba(0,0,0,.28);opacity:.9}
.icv-thumb-zoom:hover{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff;opacity:1}
body[data-ds-dark-theme] .icv-thumb-zoom:hover{color:var(--dsw-static-neutral-bluish-1000,#141414)}
.icv-thumb-wrap[data-empty="true"]{min-height:170px}
.icv-thumb-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;color:var(--dsw-alias-label-secondary);font-size:11px;text-align:center;padding:22px 14px;line-height:1.6}
.icv-thumb-empty svg{opacity:.55}
.icv-template{position:absolute;left:0;right:0;bottom:0;padding:10px 12px;display:flex;flex-direction:column;gap:6px;background:linear-gradient(to top, var(--dsw-alias-bg-layer-2) 55%, transparent);pointer-events:none}
.icv-template-label{font-size:11px;color:var(--dsw-alias-label-secondary)}
.icv-template-row{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-primary);pointer-events:auto;cursor:pointer;background:none;border:0;padding:3px 0;font:inherit;text-align:left}
.icv-template-row:hover{color:var(--dsw-alias-brand-primary)}
.icv-prompt{width:100%;box-sizing:border-box;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1.55;padding:9px 34px 9px 9px;resize:none;min-height:64px;max-height:220px;outline:none}
.icv-prompt::placeholder{color:var(--dsw-alias-label-secondary)}
.icv-prompt-wrap{position:relative;border-bottom:1px solid var(--dsw-alias-border-l1)}
.icv-prompt-expand{position:absolute;top:6px;right:6px;width:22px;height:22px;border:0;border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.icv-prompt-expand:hover{color:var(--dsw-alias-brand-primary)}
.icv-controls{display:flex;align-items:center;gap:5px;padding:7px 9px;flex-wrap:wrap;border-bottom:1px solid var(--dsw-alias-border-l1)}
.icv-select{height:26px;padding:0 4px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;max-width:120px;min-width:0}
.icv-select-model{max-width:300px}
.icv-controls-label{flex:none;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-secondary)}
.icv-busy-elapsed{font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.icv-annotate{width:auto;max-width:min(1100px,95vw);display:flex;flex-direction:column}
.icv-annotate-stage{position:relative;display:flex;align-items:center;justify-content:center;background:#181818;border-radius:6px;overflow:hidden;margin:10px 12px;min-height:200px}
.icv-annotate-fit{position:relative;display:inline-block;line-height:0;max-width:100%}
.icv-annotate-img{display:block;max-width:100%;max-height:62vh;user-select:none;-webkit-user-drag:none}
.icv-annotate-layer{position:absolute;inset:0;width:100%;height:100%;cursor:crosshair;touch-action:none}
.icv-annotate-layer[data-tool="eraser"]{cursor:cell}
.icv-annotate-layer[data-selected="true"]{cursor:move}
.icv-annotate-sel{position:absolute;pointer-events:none;border:1.5px dashed var(--dsw-alias-brand-primary);border-radius:3px;box-shadow:0 0 0 1px rgba(255,255,255,.55)}
.icv-annotate-handle{position:absolute;width:14px;height:14px;border-radius:50%;border:2px solid var(--dsw-alias-brand-primary);background:#fff;pointer-events:auto;touch-action:none;box-shadow:0 1px 4px rgba(0,0,0,.32);box-sizing:border-box}
.icv-annotate-handle-scale{right:-8px;bottom:-8px;cursor:nwse-resize}
.icv-annotate-handle-rotate{left:50%;top:-26px;margin-left:-7px;cursor:grab}
.icv-annotate-handle-rotate:after{content:"";position:absolute;left:5px;top:11px;width:1px;height:12px;background:var(--dsw-alias-brand-primary)}
.icv-annotate-bar{display:flex;align-items:center;gap:6px;padding:8px 12px;flex-wrap:wrap;border-top:1px solid var(--dsw-alias-border-l1)}
.icv-annotate-typing{display:flex;align-items:center;gap:6px;padding:8px 12px;flex-wrap:wrap;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.icv-annotate-tool{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}
.icv-annotate-tool:hover{background:var(--dsw-alias-bg-layer-2)}
.icv-annotate-tool[data-active="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff}
body[data-ds-dark-theme] .icv-annotate-tool[data-active="true"]{color:var(--dsw-static-neutral-bluish-1000,#141414)}
.icv-annotate-sep{width:1px;height:18px;background:var(--dsw-alias-border-l1);margin:0 3px}
.icv-annotate-color{width:20px;height:20px;border-radius:50%;border:2px solid var(--dsw-alias-border-l1);cursor:pointer;padding:0}
.icv-annotate-color[data-active="true"]{border-color:var(--dsw-alias-brand-primary);transform:scale(1.15)}
.icv-annotate-size{width:90px;accent-color:var(--dsw-alias-brand-primary)}
.icv-annotate-size-num{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;min-width:22px;color:var(--dsw-alias-label-secondary)}
.icv-annotate-hint{font-size:11px;color:var(--dsw-alias-label-secondary)}

.icv-node-foot{display:flex;align-items:center;gap:4px;padding:5px 9px;flex-wrap:wrap}
.icv-video-mode-hint{padding:0 9px 7px;font-size:10.5px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.icv-video-mode-hint[data-error="true"]{color:var(--dsw-alias-state-error-primary)}
.icv-image-details-toggle-wrap{display:flex;justify-content:flex-start;padding:2px 8px 8px}
.icv-image-details-toggle{display:inline-flex;align-items:center;gap:3px;height:22px;padding:0 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:10.5px;cursor:pointer}
.icv-image-details-toggle:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.icv-image-details-arrow{font-size:11px;line-height:1}
.icv-refs{display:flex;align-items:center;gap:4px;padding:0 9px 7px;flex-wrap:wrap}
.icv-ref{position:relative;width:34px;height:34px;border-radius:6px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}
.icv-ref img,.icv-ref video{width:100%;height:100%;object-fit:cover;display:block}
.icv-ref-x{position:absolute;top:0;right:0;width:14px;height:14px;border:0;border-radius:0 0 0 6px;background:rgba(0,0,0,.6);color:#fff;font-size:10px;line-height:14px;text-align:center;padding:0;cursor:pointer}
.icv-text{width:100%;box-sizing:border-box;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;font:inherit;font-size:12.5px;line-height:1.7;padding:10px 9px;resize:vertical;min-height:120px;outline:none}
.icv-text::placeholder{color:var(--dsw-alias-label-secondary)}
.icv-node[data-kind="text"]{background:var(--dsw-alias-bg-layer-1)}
.icv-node[data-kind="text"] .icv-node-head{border-bottom:0}
.icv-node[data-kind="text"] .icv-text{min-height:132px}
.icv-text-caption{padding:7px 10px 0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.5}
.icv-linked{margin:6px 9px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}
.icv-linked .icv-text{display:block;min-height:48px;max-height:180px;padding:4px 10px 8px;border:0}
.icv-node[data-kind="merge"] .icv-text{border:0}
.icv-node:is([data-kind="text"],[data-kind="file"],[data-kind="merge"]) .icv-port{border-color:var(--dsw-alias-brand-primary)}
.icv-port-hidden{display:none !important}
.icv-thumb-wrap:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.icv-history{padding:0 9px 8px;display:flex;flex-direction:column;gap:5px}
.icv-history-head{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.icv-history-count{font-variant-numeric:tabular-nums}
.icv-history-strip{display:flex;gap:5px;overflow-x:auto;padding-bottom:2px;scrollbar-width:thin}
.icv-history-thumb{position:relative;flex:none;width:46px;height:46px;border-radius:6px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);cursor:pointer;padding:0}
.icv-history-thumb img{width:100%;height:100%;object-fit:cover;display:block;pointer-events:none}
.icv-history-thumb[data-active="true"]{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary)}
.icv-history-thumb:hover{border-color:var(--dsw-alias-border-l2)}
.icv-history-x{position:absolute;top:0;right:0;width:14px;height:14px;border:0;border-radius:0 0 0 6px;background:rgba(0,0,0,.62);color:#fff;font-size:10px;line-height:14px;padding:0;cursor:pointer;opacity:0;transition:opacity .12s}
.icv-history-thumb:hover .icv-history-x{opacity:1}
.icv-node-error{padding:6px 8px;font-size:11px;line-height:1.5;color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-2);border-top:1px solid var(--dsw-alias-border-l1);word-break:break-word;max-height:92px;overflow:auto}
.icv-busy{display:flex;align-items:center;justify-content:center;gap:8px;height:120px;color:var(--dsw-alias-label-secondary);font-size:12px;background:var(--dsw-alias-bg-layer-2)}
/* An upscale keeps the source picture on screen, blurred, with the spinner on it. */
.icv-thumb-upscaling{filter:blur(3px) brightness(.78) saturate(.9);transform:scale(1.02);pointer-events:none}
.icv-upscale-veil{position:absolute;inset:0;z-index:2;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:var(--dsw-alias-label-primary);font-size:12px;background:rgba(0,0,0,.28);pointer-events:none;text-align:center;padding:0 16px}
.icv-upscale-veil-label{display:inline-flex;align-items:center;gap:8px;padding:5px 12px;border-radius:999px;background:var(--dsw-alias-bg-overlay);box-shadow:0 4px 14px rgba(0,0,0,.32);font-weight:600}
.icv-upscale-veil-elapsed{font-size:11px;font-weight:400;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.icv-spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:icv-spin .8s linear infinite;flex:none}
@keyframes icv-spin{to{transform:rotate(360deg)}}
.icv-port{position:absolute;width:11px;height:11px;border-radius:50%;background:var(--dsw-alias-bg-layer-1);border:2px solid var(--dsw-alias-border-l2);cursor:crosshair;z-index:4}
.icv-port:hover{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary)}
.icv-port-out{right:-6px;top:50%;transform:translateY(-50%)}
.icv-port-in{left:-6px;top:50%;transform:translateY(-50%);cursor:default}
.icv-group-port{right:-7px;top:50%;transform:translateY(-50%);width:13px;height:13px;border-color:var(--dsw-alias-brand-primary);cursor:crosshair;z-index:6}
.icv-resize{position:absolute;right:0;bottom:0;width:16px;height:16px;cursor:nwse-resize;background:linear-gradient(135deg, transparent 0 50%, var(--dsw-alias-border-l2) 50% 100%);border-bottom-right-radius:11px;opacity:.75}
.icv-resize:hover{opacity:1;background:linear-gradient(135deg, transparent 0 50%, var(--dsw-alias-brand-primary) 50% 100%)}
.icv-whiteboard{display:flex;flex-direction:column;min-height:0}
.icv-wb-tools{display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:5px 7px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary)}
.icv-wb-brush{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 7px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:#fff;color:#1f2937;font:inherit;font-size:11px;cursor:pointer}
.icv-wb-brush[data-active="true"]{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary)}
.icv-wb-brush:disabled{opacity:.45;cursor:default}
.icv-wb-sample{display:block;width:14px;height:14px;border-radius:50%;flex:none}
.icv-wb-png{font-size:10px;font-weight:700;letter-spacing:.03em}
.icv-wb-range{width:56px;height:18px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.icv-wb-color{width:26px;height:22px;padding:1px;border:1px solid var(--dsw-alias-border-l1);border-radius:5px;background:var(--dsw-alias-bg-layer-2);cursor:pointer}
.icv-wb-stage{position:relative;overflow:hidden}
.icv-wb-side{position:absolute;left:8px;top:8px;z-index:4;display:flex;flex-direction:column;align-items:center;gap:6px;padding:6px 4px;border-radius:16px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);box-shadow:0 2px 8px rgba(0,0,0,.25)}
.icv-wb-range-v{writing-mode:vertical-lr;direction:rtl;width:22px;height:100px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.icv-wb-color-dot{width:24px;height:24px;padding:0;border:2px solid var(--dsw-alias-bg-layer-1);border-radius:50%;background:var(--dsw-alias-bg-layer-2);cursor:pointer;box-sizing:border-box;appearance:none;-webkit-appearance:none;overflow:hidden}
.icv-wb-canvas{display:block;width:100%;height:auto;aspect-ratio:7 / 5;background:#fff;cursor:crosshair;touch-action:none;user-select:none}
.icv-wb-typebar{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);flex-wrap:wrap}
.icv-wb-typeinput{flex:1 1 180px;min-width:120px;height:26px;font-size:12px}
.icv-wb-sel{position:absolute;pointer-events:none;border:1.5px dashed var(--dsw-alias-brand-primary);border-radius:4px;box-shadow:0 0 0 1px rgba(255,255,255,.55);z-index:4}
.icv-wb-marquee{position:absolute;pointer-events:none;border:1px dashed var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);z-index:3}
.icv-wb-handle{position:absolute;width:16px;height:16px;border-radius:50%;border:2px solid var(--dsw-alias-brand-primary);background:#fff;pointer-events:auto;touch-action:none;box-shadow:0 1px 4px rgba(0,0,0,.32);box-sizing:border-box}
.icv-wb-handle-scale{right:-9px;bottom:-9px;cursor:nwse-resize}
.icv-wb-handle-rotate{left:50%;top:-28px;margin-left:-8px;cursor:grab}
.icv-wb-handle-rotate:after{content:"";position:absolute;left:6px;top:13px;width:1px;height:14px;background:var(--dsw-alias-brand-primary)}
.icv-minimap{position:absolute;right:12px;bottom:12px;width:168px;height:112px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);opacity:.94;overflow:hidden;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.14)}
.icv-marquee{position:absolute;z-index:8;pointer-events:none;border:1px solid var(--dsw-alias-brand-primary);background:color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent);border-radius:2px}
.icv-minimap-node{position:absolute;border-radius:2px;background:var(--dsw-alias-border-l2)}
.icv-minimap-view{position:absolute;border:1px solid var(--dsw-alias-brand-primary);border-radius:2px;background:transparent}
.icv-hint{position:absolute;left:12px;bottom:12px;max-width:calc(100% - 216px);font-size:11px;color:var(--dsw-alias-label-secondary);pointer-events:none;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:3px 8px;opacity:.9}
.icv-empty{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center;padding:24px;pointer-events:none}
.icv-empty h3{margin:0;font-size:15px}
.icv-empty p{margin:0;max-width:440px;font-size:12px;line-height:1.75;color:var(--dsw-alias-label-secondary)}
.icv-lib{width:min(880px,94vw);max-height:86vh;display:flex;flex-direction:column}
.icv-lib-body{flex:1;min-height:0;overflow:auto;padding:12px}
.icv-lib-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:8px}
.icv-lib-item{padding:0;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-layer-2);cursor:pointer;aspect-ratio:1}
.icv-lib-item img{width:100%;height:100%;object-fit:cover;display:block}
.icv-lib-item[data-active="true"]{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}
.icv-lib-item{position:relative;outline-offset:-2px}
.icv-lib-item:focus-visible{outline:2px solid var(--dsw-alias-brand-primary)}
.icv-lib-menu{position:fixed;z-index:120;min-width:170px;padding:4px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1);box-shadow:0 10px 30px rgba(0,0,0,.22);display:flex;flex-direction:column;gap:1px}
.icv-lib-menu-item{display:flex;align-items:center;gap:8px;width:100%;padding:7px 9px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:left;cursor:pointer}
.icv-lib-menu-item:hover{background:var(--dsw-alias-bg-layer-2)}
.icv-lib-menu-danger{color:var(--dsw-alias-state-error-primary)}
.icv-lib-note{padding:24px 8px;text-align:center;font-size:12px;color:var(--dsw-alias-label-secondary)}
.icv-lib-error{color:var(--dsw-alias-state-error-primary)}
.icv-lib-hint{font-size:11px;color:var(--dsw-alias-label-secondary)}
.icv-overlay{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.62)}
.icv-modal{display:flex;flex-direction:column;max-width:min(1040px,94vw);max-height:92vh;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 18px 60px rgba(0,0,0,.45);overflow:hidden}
.icv-modal-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:13px;font-weight:600;flex:none}
.icv-modal-body{display:flex;flex-direction:column;min-height:0;overflow:auto;padding:14px;gap:12px}
.icv-modal-foot{display:flex;align-items:center;gap:8px;padding:10px 14px;border-top:1px solid var(--dsw-alias-border-l1);flex-wrap:wrap;flex:none}
.icv-field{display:flex;flex-direction:column;gap:4px;font-size:12px;min-width:220px}
.icv-field label{color:var(--dsw-alias-label-secondary);font-size:11px}
.icv-input{height:28px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:inherit;font:inherit;font-size:12px;box-sizing:border-box;width:100%}
.icv-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.icv-crop-stage{position:relative;align-self:center;line-height:0;user-select:none;touch-action:none}
.icv-crop-stage img{display:block;max-width:min(880px,86vw);max-height:64vh;pointer-events:none}
.icv-crop-shade{position:absolute;background:rgba(0,0,0,.55);pointer-events:none}
.icv-crop-rect{position:absolute;border:1px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.45);cursor:move;touch-action:none;box-sizing:border-box}
.icv-crop-handle{position:absolute;width:12px;height:12px;border-radius:2px;background:#fff;border:1px solid rgba(0,0,0,.4);box-sizing:border-box}
.icv-crop-grid{position:absolute;inset:0;pointer-events:none;background-image:linear-gradient(to right, rgba(255,255,255,.32) 1px, transparent 1px),linear-gradient(to bottom, rgba(255,255,255,.32) 1px, transparent 1px);background-size:33.333% 33.333%}
.icv-lightbox-float{position:fixed;z-index:85;box-sizing:border-box;display:flex;flex-direction:column;width:min(1040px,calc(100vw - 24px));max-height:92vh;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 18px 60px rgba(0,0,0,.45);overflow:hidden}
.icv-lightbox-head{cursor:move;user-select:none}
.icv-lightbox-view{position:relative;display:flex;align-items:center;justify-content:center;overflow:hidden;background:rgba(0,0,0,.28);width:100%;flex:1;min-height:0;touch-action:none;cursor:zoom-in}
.icv-lightbox-view[data-zoomed="true"]{cursor:grab}
.icv-lightbox-view[data-dragging="true"]{cursor:grabbing}
.icv-lightbox-img{display:block;max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;transform-origin:center center;transition:transform .06s linear;will-change:transform;pointer-events:none;user-select:none}
.icv-lightbox-view[data-dragging="true"] .icv-lightbox-img{transition:none}
.icv-lightbox-resize{position:absolute;width:16px;height:16px;z-index:6;opacity:.65}
.icv-lightbox-resize:hover{opacity:1}
.icv-lightbox-resize-nw{left:0;top:0;cursor:nwse-resize;background:linear-gradient(135deg,var(--dsw-alias-brand-primary) 0 28%,transparent 28%)}
.icv-lightbox-resize-ne{right:0;top:0;cursor:nesw-resize;background:linear-gradient(225deg,var(--dsw-alias-brand-primary) 0 28%,transparent 28%)}
.icv-lightbox-resize-sw{left:0;bottom:0;cursor:nesw-resize;background:linear-gradient(45deg,var(--dsw-alias-brand-primary) 0 28%,transparent 28%)}
.icv-lightbox-resize-se{right:0;bottom:0;cursor:nwse-resize;background:linear-gradient(315deg,var(--dsw-alias-brand-primary) 0 28%,transparent 28%)}
.icv-lightbox-resize-n{left:16px;right:16px;top:0;height:6px;width:auto;cursor:ns-resize;background:transparent}
.icv-lightbox-resize-s{left:16px;right:16px;bottom:0;height:6px;width:auto;cursor:ns-resize;background:transparent}
.icv-lightbox-resize-e{top:16px;bottom:16px;right:0;width:6px;height:auto;cursor:ew-resize;background:transparent}
.icv-lightbox-resize-w{top:16px;bottom:16px;left:0;width:6px;height:auto;cursor:ew-resize;background:transparent}
.icv-lightbox-zoom-side{position:absolute;right:22px;top:50%;transform:translateY(-50%);width:24px;height:190px;z-index:2;cursor:pointer;touch-action:none;outline:none}
.icv-lightbox-zoom-line{position:absolute;left:50%;top:0;bottom:0;width:2px;margin-left:-1px;border-radius:1px;background:var(--dsw-alias-border-l2);opacity:.9;pointer-events:none}
.icv-lightbox-zoom-knob{position:absolute;left:50%;width:12px;height:12px;margin-left:-6px;margin-top:-6px;border-radius:50%;background:var(--dsw-alias-brand-primary);pointer-events:none}
.icv-lightbox-zoom-side:focus-visible .icv-lightbox-zoom-knob{box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary) 35%,transparent)}
.icv-dual-exit{position:fixed;left:50%;bottom:24px;z-index:130;display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:600;cursor:pointer;box-shadow:0 4px 18px rgba(0,0,0,.35);transform:translateX(-50%);white-space:nowrap}
.icv-dual-exit:hover{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.icv-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.icv-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary)}
/*
 * The picture size tucked under the footer icons, not pushed to the far right.
 *
 * It used to sit against the right edge, which left a card-wide stretch of
 * empty bar between the buttons and the numbers; the number read as a caption
 * of the whole bar instead of of the picture. A 2px left margin keeps it from
 * touching the last icon, and the gap stays white space rather than a crowd.
 *
 * A line-height of 1 makes the box exactly as tall as the glyphs, so the
 * footer's own align-items:center lands the number on the icons' middle
 * instead of on a taller default line box.
 */
.icv-dims{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1;color:var(--dsw-alias-label-secondary);white-space:nowrap;margin-left:2px}
.icv-type{white-space:pre-wrap;font-size:12px;line-height:1.6}
.icv-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.icv-ctxmenu{position:fixed;z-index:90;min-width:196px;padding:5px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);box-shadow:0 16px 44px rgba(0,0,0,.4);display:flex;flex-direction:column;gap:1px}
.icv-ctxmenu-item{display:flex;align-items:center;gap:9px;width:100%;padding:8px 10px;border:0;border-radius:7px;background:none;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer;text-align:left}
.icv-ctxmenu-item:hover,.icv-ctxmenu-item:focus-visible{background:var(--dsw-alias-bg-layer-2);outline:none}
.icv-ctxmenu-danger{color:var(--dsw-alias-state-error-primary)}
.icv-ctxmenu-hint{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary)}
.icv-ctxmenu-sep{height:1px;margin:4px 6px;background:var(--dsw-alias-border-l1)}
.icv-addmenu{position:absolute;z-index:70;box-sizing:border-box;width:min(318px,100% - 16px);border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);box-shadow:0 16px 44px rgba(0,0,0,.34);padding:8px;display:flex;flex-direction:column;gap:2px;max-height:min(70vh,520px,100% - 16px);overflow:auto}
.icv-addmenu>*{flex:none}
.icv-addmenu-head{display:flex;align-items:center;justify-content:space-between;padding:4px 6px 8px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.icv-addmenu-search{display:flex;align-items:center;gap:6px;padding:0 6px}
.icv-addmenu-item{display:flex;align-items:center;gap:10px;width:100%;padding:9px 10px;border:0;border-radius:8px;background:none;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;text-align:left}
.icv-addmenu-item:hover,.icv-addmenu-item:focus-visible{background:var(--dsw-alias-bg-layer-2);outline:none}
.icv-addmenu-sep{height:1px;margin:6px 4px;background:var(--dsw-alias-border-l1)}
.icv-addmenu-group{padding:4px 6px 2px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.icv-addmenu-empty{padding:10px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.icv-refpop{position:absolute;z-index:70;width:min(320px,80vw);max-height:240px;overflow:auto;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);box-shadow:0 14px 36px rgba(0,0,0,.3);padding:5px;display:flex;flex-direction:column;gap:1px}
.icv-refpop-item{display:flex;align-items:center;gap:8px;width:100%;padding:6px;border:0;border-radius:7px;background:none;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;text-align:left}
.icv-refpop-item:hover{background:var(--dsw-alias-bg-layer-2)}
.icv-refpop-thumb{width:30px;height:30px;border-radius:5px;object-fit:cover;flex:none;background:var(--dsw-alias-bg-layer-2)}
.icv-refpop-sub{font-size:11px;color:var(--dsw-alias-label-secondary)}
.icv-expanded{width:min(760px,94vw)}
.icv-expanded .icv-prompt{min-height:220px;max-height:52vh;font-size:14px;line-height:1.7;padding:14px}
.icv-expanded .icv-controls{padding:10px 14px}
.icv-wb-max{width:min(1200px,96vw);max-width:96vw}
.icv-folder-state{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.icv-folder-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
`

    /* ------------------------------------------------------------------ *
     * Icons and small controls
     * ------------------------------------------------------------------ */

    const ICONS = {
      upload: 'M12 16V4m0 0 4 4m-4-4-4 4M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2',
      spark: 'M12 3v4m0 10v4M3 12h4m10 0h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18',
      fit: 'M4 9V5a1 1 0 0 1 1-1h4M20 9V5a1 1 0 0 0-1-1h-4M4 15v4a1 1 0 0 0 1 1h4M20 15v4a1 1 0 0 1-1 1h-4',
      save: 'M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6',
      export: 'M12 4v11m0 0 4-4m-4 4-4-4M4 18v1a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-1',
      gear: 'M12 15.4a3.4 3.4 0 1 0 0-6.8 3.4 3.4 0 0 0 0 6.8zM19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2 2 2 0 1 1-4 0 1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15a2 2 0 1 1 0-4 1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 4.6a2 2 0 1 1 4 0 1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 21 11a2 2 0 1 1 0 4z',
      crop: 'M6 3v13a2 2 0 0 0 2 2h13M3 6h13a2 2 0 0 1 2 2v13',
      image: 'M4 5h16v14H4zM4 15l4-4 4 4 3-3 5 5',
      video: 'M4 6h12v12H4zM16 10l4-2v8l-4-2z',
      close: 'M6 6l12 12M18 6 6 18',
      link: 'M10 13a4 4 0 0 0 5.7 0l2.3-2.3a4 4 0 0 0-5.7-5.7L11 6.3M14 11a4 4 0 0 0-5.7 0L6 13.3a4 4 0 0 0 5.7 5.7l1.3-1.3',
      chevronLeft: 'M15 6l-6 6 6 6',
      chevronRight: 'M9 6l6 6-6 6',
      arrowRight: 'M4 12h15m0 0-5-5m5 5-5 5',
      import: 'M12 15V4m0 0 4 4m-4-4-4 4M4 18v1a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-1',
      text: 'M5 6h14M5 6v2M19 6v2M12 6v13M9 19h6',
      file: 'M14 3H5v18h14V8l-5-5v5h5M9 12h6M9 16h6',
      folder: 'M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
      merge: 'M3 5h3c4 0 4 7 8 7h7M3 19h3c4 0 4-7 8-7M17 8l4 4-4 4',
      plus: 'M12 5v14M5 12h14',
      search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.6-3.6',
      expand: 'M4 9V5a1 1 0 0 1 1-1h4M20 9V5a1 1 0 0 0-1-1h-4M4 15v4a1 1 0 0 0 1 1h4M20 15v4a1 1 0 0 1-1 1h-4',
      sparkleImage: 'M4 5h16v14H4zM4 15l4-4 4 4 3-3 5 5M18 3l.8 1.7L21 5.5l-2.2.8L18 8l-.8-1.7L15 5.5l2.2-.8z',
      imagePlus: 'M4 5h12v9H4zM4 11l3-3 3 3 2.5-2.5L16 12M18 15v6M15 18h6',
      palette: 'M12 3a9 9 0 1 0 0 18h1.6a1.8 1.8 0 0 0 1.3-3.1 1.8 1.8 0 0 1 1.3-3.1H19a2 2 0 0 0 2-2A9 9 0 0 0 12 3zM8 9h.01M12 7h.01M16 9h.01M7.5 13.5h.01',
      upscale: 'M9 15L15 9M15 9H10.2M15 9v4.8M4 4h16v16H4z',
      layout: 'M4 4h16v16H4zM4 10h16M10 10v10',
      dual: 'M4 4h16v16H4zM12 4v16',
      key: 'M14.5 9.5a4 4 0 1 0-3.9 5H12l1.5 1.5L15 14.5l1 1L17.5 14l1-1-2.6-2.6a4 4 0 0 0-1.4-.9z',
      check: 'M4 12.5 9 17.5 20 6.5',
      copy: 'M9 9h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM6 15H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v1',
      zoomIn: 'M11 5v12M5 11h12M20 20l-4.3-4.3',
      zoomOut: 'M5 11h12M20 20l-4.3-4.3',
      history: 'M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 8v4l3 2',
      sun: 'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM12 2v2.5M12 19.5V22M4.2 4.2 6 6M18 18l1.8 1.8M2 12h2.5M19.5 12H22M4.2 19.8 6 18M18 6l1.8-1.8',
      moon: 'M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z',
      refresh: 'M20 12a8 8 0 1 1-2.4-5.7M20 3v4.8h-4.8',
      lock: 'M6 10V7a6 6 0 0 1 12 0v3M5 10h14v10H5zM12 14v2',
      unlock: 'M6 10V7a6 6 0 0 1 11.3-2.8M5 10h14v10H5zM12 14v2',
      eye: 'M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6zM12 9.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2z',
      eyeOff: 'M3 3l18 18M10.6 10.6a2.6 2.6 0 0 0 3.8 3.8M9.9 4.3A10.9 10.9 0 0 1 12 4c6 0 9.5 8 9.5 8a19.4 19.4 0 0 1-3 4.4M6.6 6.6C3.7 8.4 2.5 12 2.5 12s3.5 8 9.5 8c1.5 0 2.8-.4 4-1',
      collapseLeft: 'M15 5l-7 7 7 7M4 4v16',
      collapseRight: 'M9 5l7 7-7 7M20 4v16',
      pen: 'M4 20l4-1 9-9a2.1 2.1 0 0 0-3-3l-9 9-1 4zM14.5 6.5l3 3',
      arrow: 'M5 19 19 5M19 5h-6M19 5v6',
      square: 'M4 5h16v14H4z',
      eraser: 'm7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21M22 21H7M5 11l9 9',
      triangle: 'M12 4 21 20H3z',
      ellipse: 'M12 5a9 7 0 1 0 0 14 9 7 0 0 0 0-14z',
      dashed: 'M4 12h4M10 12h4M16 12h4',
      undo: 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5',
      pngExport: 'M12 4v12M7 9l5-5 5 5M4 20h16',
      grid: 'M4 4h16v16H4zM9.3 4v16M14.6 4v16M4 9.3h16M4 14.6h16',
      pointer: 'M5 3l14 8-6 1.5L10 20z',
    }

    function HeaderLogo({ t }) {
      return h(
        'span',
        { className: 'icv-bar-logo-wrap' },
        h('img', {
          className: 'icv-bar-logo icv-bar-logo-light',
          src: LOGO_SQUARE_LIGHT,
          alt: t('panel.title'),
          'data-tip': t('panel.title'),
          draggable: false,
        }),
        h('img', {
          className: 'icv-bar-logo icv-bar-logo-dark',
          src: LOGO_SQUARE_DARK,
          alt: t('panel.title'),
          'data-tip': t('panel.title'),
          draggable: false,
        }),
      )
    }

    function Icon({ name, size }) {
      const edge = typeof size === 'number' ? size : 15
      return h(
        'svg',
        {
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          style: { flex: 'none' },
        },
        h('path', { d: ICONS[name] ?? ICONS.spark }),
      )
    }

    function Button({ children, primary, ghost, danger, icon, title, onClick, disabled, small }) {
      const classes = ['icv-btn']
      if (primary) classes.push('icv-btn-primary')
      if (ghost) classes.push('icv-btn-ghost')
      if (danger) classes.push('icv-btn-danger')
      return h(
        'button',
        {
          type: 'button',
          className: classes.join(' '),
          onClick,
          disabled,
          title,
          style: small ? { height: '24px', padding: '0 8px', fontSize: '11px' } : undefined,
        },
        icon === undefined ? null : h(Icon, { name: icon }),
        children === undefined || children === null ? null : h('span', null, children),
      )
    }

    const GROUP_COLOR_CHOICES = ['', '#ef4444', '#f59e0b', '#22c55e', '#14b8a6', '#3b82f6', '#8b5cf6', '#ec4899']

    function GroupFrame({ group, bounds, selected, onSelect, onMove, onRename, onUngroup, onColor, onLinkStart, stageRef, t }) {
      const [draft, setDraft] = useState(null)
      const cancelled = useRef(false)
      return h('div', {
        className: 'icv-group', style: { ...bounds, '--icv-group-color': group.color || 'var(--dsw-alias-brand-primary)' }, 'data-selected': selected, 'data-group-id': group.id,
      }, h('div', {
        className: 'icv-group-head', title: t('group.move'),
        onPointerDown: event => {
          if (event.button === 0 && !event.target.closest('input,button')) onMove(event, group.nodeIds)
        },
      },
      h(Icon, { name: 'layout', size: 16 }),
      h('input', {
        className: 'icv-node-head-title', value: draft ?? group.name, maxLength: 60,
        title: t('group.rename'), 'aria-label': t('group.rename'), spellCheck: false,
        onFocus: event => {
          cancelled.current = false
          onSelect(group.nodeIds)
          event.currentTarget.select()
        },
        onChange: event => setDraft(event.target.value),
        onKeyDown: event => {
          event.stopPropagation()
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Escape' || event.key === 'Enter') {
            event.preventDefault()
            cancelled.current = event.key === 'Escape'
            stageRef.current?.focus({ preventScroll: true })
          }
        },
        onBlur: event => {
          const name = event.currentTarget.value.trim()
          if (!cancelled.current && name && name !== group.name) onRename(group.id, name)
          setDraft(null)
        },
      }),
      h('span', { className: 'icv-chip' }, group.nodeIds.length),
      selected
        ? h(
            'div',
            { className: 'icv-group-colors', role: 'group', 'aria-label': t('group.color'), onPointerDown: event => event.stopPropagation() },
            GROUP_COLOR_CHOICES.map(color => h('button', {
              key: color || 'default',
              type: 'button',
              className: `icv-group-color${color ? '' : ' icv-group-color-default'}`,
              style: color ? { background: color } : undefined,
              'aria-pressed': (group.color || '') === color,
              'aria-label': color ? `${t('group.color')} ${color}` : t('group.colorDefault'),
              title: color ? `${t('group.color')} ${color}` : t('group.colorDefault'),
              onClick: () => onColor(group.id, color),
            })),
          )
        : null,
      h(Button, { ghost: true, small: true, onClick: () => onUngroup(group.id) }, t('group.ungroup')),
      ),
      h('div', {
        className: 'icv-port icv-group-port',
        'data-group-port': group.id,
        title: t('group.link'),
        'aria-label': t('group.link'),
        onPointerDown: (event) => onLinkStart?.(event, group, bounds),
      }),
      )
    }

    function IconButton({ name, title, onClick, disabled }) {
      return h(
        'button',
        { type: 'button', className: 'icv-icon-btn', 'data-tip': title, 'aria-label': title, onClick, disabled },
        h(Icon, { name }),
      )
    }

    function BarIconButton({ name, title, onClick, disabled }) {
      return h(
        'button',
        { type: 'button', className: 'icv-bar-icon', 'data-tip': title, 'aria-label': title, onClick, disabled },
        h(Icon, { name }),
      )
    }

    /**
     * Fast Chinese tooltips.
     *
     * Native `title` tooltips wait ~1s before showing, which makes the
     * icon-only toolbar feel unlabeled. Any element with `data-tip` (or a
     * plain `title`) gets the same text in a small floating bubble after 40ms.
     * A temporary removal of `title` suppresses the browser's own tooltip.
     */
    function FastTooltip() {
      const [tip, setTip] = useState(null)
      const nodeRef = useRef(null)
      useEffect(() => {
        let timer = null
        let hovered = null
        let active = null
        const cancel = () => {
          if (timer !== null) {
            clearTimeout(timer)
            timer = null
          }
        }
        const restore = () => {
          if (active !== null) {
            const saved = active.getAttribute('data-tip-title')
            if (saved !== null) {
              active.removeAttribute('data-tip-title')
              if (!active.hasAttribute('title')) active.setAttribute('title', saved)
            }
            active = null
          }
        }
        const hide = () => {
          cancel()
          restore()
          setTip(null)
        }
        const show = (target) => {
          const text = target.getAttribute('data-tip') || target.getAttribute('title') || ''
          if (text.trim() === '') return
          if (target.hasAttribute('title')) {
            target.setAttribute('data-tip-title', target.getAttribute('title'))
            target.removeAttribute('title')
          }
          active = target
          const rect = target.getBoundingClientRect()
          setTip({ text, left: rect.left + rect.width / 2, below: rect.bottom + 7, above: rect.top - 7 })
        }
        const find = (event) => {
          const target = event.target
          if (target === null || typeof target.closest !== 'function') return null
          return target.closest('[data-tip], [title]')
        }
        const onOver = (event) => {
          const target = find(event)
          if (target === null || target === hovered) return
          if (event.type === 'focusin' && typeof target.matches === 'function' && target.matches('input, textarea, select, [contenteditable="true"]')) return
          hide()
          hovered = target
          timer = setTimeout(() => {
            timer = null
            if (hovered === target) show(target)
          }, 40)
        }
        const onOut = (event) => {
          if (hovered === null) return
          const next = event.relatedTarget
          if (next !== null && typeof hovered.contains === 'function' && hovered.contains(next)) return
          hovered = null
          hide()
        }
        document.addEventListener('pointerover', onOver, true)
        document.addEventListener('pointerout', onOut, true)
        document.addEventListener('focusin', onOver, true)
        document.addEventListener('focusout', onOut, true)
        document.addEventListener('pointerdown', hide, true)
        window.addEventListener('scroll', hide, true)
        window.addEventListener('blur', hide)
        return () => {
          if (timer !== null) clearTimeout(timer)
          restore()
          document.removeEventListener('pointerover', onOver, true)
          document.removeEventListener('pointerout', onOut, true)
          document.removeEventListener('focusin', onOver, true)
          document.removeEventListener('focusout', onOut, true)
          document.removeEventListener('pointerdown', hide, true)
          window.removeEventListener('scroll', hide, true)
          window.removeEventListener('blur', hide)
        }
      }, [])
      React.useLayoutEffect(() => {
        if (tip === null) return
        const node = nodeRef.current
        if (node === null) return
        const box = node.getBoundingClientRect()
        const half = box.width / 2
        const left = Math.max(6 + half, Math.min(window.innerWidth - 6 - half, tip.left))
        let top = tip.below
        if (top + box.height > window.innerHeight - 6) top = Math.max(6, tip.above - box.height)
        node.style.left = `${String(Math.round(left - half))}px`
        node.style.top = `${String(Math.round(top))}px`
      }, [tip])
      if (tip === null) return null
      const node = h('div', { ref: nodeRef, className: 'icv-tip', role: 'tooltip' }, tip.text)
      return typeof ReactDOM?.createPortal === 'function' ? ReactDOM.createPortal(node, document.body) : node
    }

    function GoldLockIcon({ open, label }) {
      const gold = '#c9961f'
      const shackle = open
        ? 'M13 9V6.2a3.2 3.2 0 0 1 6.1-1.5'
        : 'M6.5 9V6.1a4.4 4.4 0 0 1 8.8 0V9'
      return h(
        'svg',
        {
          className: 'icv-vip-lock',
          width: 18,
          height: 17,
          viewBox: '0 0 22 20',
          role: 'img',
          'aria-label': label,
          'data-lock': open ? 'unlocked' : 'locked',
        },
        h('title', null, label),
        h('path', { d: shackle, fill: 'none', stroke: gold, strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('rect', { x: 4, y: 8.8, width: 14, height: 9.4, rx: 2, fill: 'none', stroke: gold, strokeWidth: 1.9 }),
        h('circle', { cx: 11, cy: 13.2, r: 1.3, fill: gold }),
      )
    }

    function VipConfirmButton({ label, onClick, disabled }) {
      return h(
        'button',
        {
          type: 'button',
          className: 'icv-vip-confirm',
          title: label,
          'aria-label': label,
          'data-vip-confirm': 'true',
          disabled,
          onClick,
        },
        h(
          'svg',
          { width: 46, height: 28, viewBox: '0 0 46 28', 'aria-hidden': true, focusable: 'false', style: { display: 'block' } },
          h(
            'defs',
            null,
            h(
              'mask',
              { id: 'icvVipConfirmCut', x: '0', y: '0', width: '46', height: '28', maskUnits: 'userSpaceOnUse' },
              h('rect', { width: 46, height: 28, fill: '#ffffff' }),
              h(
                'text',
                {
                  x: 23,
                  y: 17.4,
                  textAnchor: 'middle',
                  fill: '#000000',
                  fontFamily: '"PingFang SC", "苹方-简", "Microsoft YaHei", sans-serif',
                  fontSize: 13.5,
                  fontWeight: 700,
                  letterSpacing: '.3',
                },
                label,
              ),
            ),
          ),
          h(
            'g',
            { mask: 'url(#icvVipConfirmCut)' },
            h('rect', { x: 0, y: 3, width: 46, height: 25, rx: 7, fill: '#8e5904' }),
            h('rect', { x: 0, y: 0, width: 46, height: 25, rx: 7, fill: '#d7a01c' }),
            h('rect', { x: 0.5, y: 0.5, width: 45, height: 24, rx: 6.5, fill: 'none', stroke: '#ffe6a5', strokeOpacity: '.5', strokeWidth: 1 }),
          ),
        ),
      )
    }

    /**
     * A dialog on top of the page.
     *
     * Owns Escape, focus and the Tab loop. `escape` lets the caller stand down
     * for one keypress while something inside the dialog is itself handling
     * Escape — a text box being edited, for instance — so the key cancels the
     * small thing first and only closes the dialog when nothing else claims it.
     */
    function Overlay({ label, onClose, children, escape }) {
      const panelRef = useRef(null)
      const previousFocus = useRef(null)
      const escapeRef = useRef(escape)
      escapeRef.current = escape
      useEffect(() => {
        previousFocus.current = document.activeElement
        const node = panelRef.current
        // Focus the dialog itself so the first Tab lands inside it and Escape
        // reaches the handler below regardless of what had focus before.
        node?.focus?.()
        const onKey = (event) => {
          if (event.key === 'Escape') {
            if (typeof escapeRef.current === 'function' && escapeRef.current()) return
            event.stopPropagation()
            onClose()
            return
          }
          if (event.key !== 'Tab' || node === null) return
          const focusable = node.querySelectorAll(
            'button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])',
          )
          if (focusable.length === 0) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          // Keep Tab inside the dialog instead of walking the board behind it.
          if (event.shiftKey && (document.activeElement === first || document.activeElement === node)) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        window.addEventListener('keydown', onKey, true)
        return () => {
          window.removeEventListener('keydown', onKey, true)
          previousFocus.current?.focus?.()
        }
      }, [onClose])
      const node = h(
        'div',
        {
          className: 'icv-overlay',
          role: 'dialog',
          'aria-modal': true,
          'aria-label': label,
          ref: panelRef,
          tabIndex: -1,
          onPointerDown: (event) => {
            if (event.target === event.currentTarget) onClose()
          },
        },
        children,
      )
      // A fixed overlay inside the panel would be clipped by the panel's own
      // stacking context, so lift it to the document body when that is possible.
      return typeof ReactDOM?.createPortal === 'function' ? ReactDOM.createPortal(node, document.body) : node
    }

    /* ------------------------------------------------------------------ *
     * Lightbox
     * ------------------------------------------------------------------ */

    const LIGHTBOX_MIN_ZOOM = 0.5
    const LIGHTBOX_MAX_ZOOM = 12

    /**
     * Full-size picture viewer.
     *
     * A generated image is often inspected for detail, so the wheel zooms in
     * around the pointer instead of scrolling the page: whatever is under the
     * cursor stays under the cursor. Once zoomed in, dragging pans the picture,
     * and a double click fits it back to the window.
     */
    function AssetLibrary({ t, onClose, onInsert, onPreview, onNotice }) {
      const [assets, setAssets] = useState(null)
      const [error, setError] = useState('')
      /** Ids of the pictures currently selected; empty means nothing is picked. */
      const [picked, setPicked] = useState([])
      /** Right-click menu: { x, y, id } for the picture it targets. */
      const [menu, setMenu] = useState(null)
      const [deleting, setDeleting] = useState(false)

      const load = useCallback(async () => {
        try {
          const answer = await requestJson('/assets', { method: 'GET' }, 20_000)
          setAssets(Array.isArray(answer?.assets) ? answer.assets : [])
          setError('')
        } catch (caught) {
          setError(errText(caught))
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      /* Escape closes the menu first, then the dialog. */
      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          if (menu !== null) {
            setMenu(null)
            return
          }
          onClose()
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [menu, onClose])

      /* A click anywhere else dismisses the context menu. */
      useEffect(() => {
        if (menu === null) return undefined
        const dismiss = () => setMenu(null)
        window.addEventListener('pointerdown', dismiss, true)
        return () => window.removeEventListener('pointerdown', dismiss, true)
      }, [menu])

      const formatDate = (ms) => {
        try {
          return new Date(ms).toLocaleString()
        } catch {
          return ''
        }
      }


      /**
       * Toggle one picture in the selection.
       *
       * Shift extends the range from the last anchor, which is what a grid of
       * thumbnails is usually expected to do; Ctrl/Cmd toggles a single item.
       */
      const toggle = (event, id, index) => {
        if (event.shiftKey && picked.length > 0) {
          const anchor = assets.findIndex((entry) => entry.id === picked[picked.length - 1])
          const from = Math.min(anchor, index)
          const to = Math.max(anchor, index)
          const range = (assets ?? []).slice(from, to + 1).map((entry) => entry.id)
          setPicked((current) => Array.from(new Set([...current, ...range])))
          return
        }
        const plain = !event.ctrlKey && !event.metaKey
        setPicked((current) => {
          if (plain && current.length === 1 && current[0] === id) return []
          if (plain) return [id]
          return current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]
        })
      }

      const selectedAssets = () => (assets ?? []).filter((entry) => picked.includes(entry.id))

      /**
       * Save the selection.
       *
       * Each file is fetched and saved separately; browsers throttle a burst of
       * downloads, so they are spaced by a short delay rather than fired at once.
       */
      const downloadSelected = async (list) => {
        const targets = list ?? selectedAssets()
        try {
          for (let index = 0; index < targets.length; index += 1) {
            await downloadAsset(targets[index].id)
            if (index < targets.length - 1) await new Promise((resolve) => setTimeout(resolve, 350))
          }
          onNotice?.(`${t('library.savedBatch')} ${String(targets.length)}`)
        } catch (caught) {
          onNotice?.(`${t('library.saveFailed')}：${errText(caught)}`)
        }
      }

      /* Delete with an explicit id list, so the menu can act on one picture
         without first having to change what "selected" means. */
      const deleteSelectedWith = async (ids) => {
        setDeleting(true)
        try {
          const answer = await requestJson('/assets/delete', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ids }),
          }, 60_000)
          setPicked([])
          await load()
          onNotice?.(`${t('library.deleted')} ${String(answer?.removed ?? ids.length)}`)
        } catch (caught) {
          onNotice?.(`${t('library.deleteFailed')}：${errText(caught)}`)
        } finally {
          setDeleting(false)
        }
      }

      const deleteSelected = () => {
        if (picked.length === 0) return Promise.resolve()
        return deleteSelectedWith(picked)
      }

      const menuItems = (asset) => {
        const one = [asset]
        return [
          {
            key: 'preview',
            label: t('action.preview'),
            icon: 'image',
            run: () => onPreview(asset),
          },
          {
            key: 'download',
            label: t('action.download'),
            icon: 'save',
            run: () => void downloadSelected(one),
          },
          {
            key: 'copy',
            label: t('action.copy'),
            icon: 'copy',
            run: () => {
              void copyAssetImage(asset.id).then((outcome) =>
                onNotice?.(outcome === 'copied' ? t('notice.copied') : t('notice.copyFailed')),
              )
            },
          },
          ...(window.GeasyHost === undefined ? [{
            key: 'copyLink',
            label: t('action.copyLink'),
            icon: 'link',
            run: () => {
              void copyAssetAddress(asset.id).then((ok) =>
                onNotice?.(ok ? t('notice.copied') : t('notice.copyFailed')),
              )
            },
          }] : []),
          {
            key: 'insert',
            label: t('library.insert'),
            icon: 'plus',
            run: () => {
              onInsert(asset)
              onClose()
            },
          },
          {
            key: 'delete',
            label: t('action.delete'),
            icon: 'trash',
            danger: true,
            run: () => {
              setPicked([asset.id])
              void deleteSelectedWith([asset.id])
            },
          },
        ]
      }

      const body =
        error !== ''
          ? h('div', { className: 'icv-lib-note icv-lib-error' }, error)
          : assets === null
            ? h('div', { className: 'icv-lib-note' }, t('status.loading'))
            : assets.length === 0
              ? h('div', { className: 'icv-lib-note' }, t('library.empty'))
              : h(
                  'div',
                  { className: 'icv-lib-grid' },
                  ...assets.map((asset, index) =>
                    h(
                      'div',
                      {
                        key: asset.id,
                        className: 'icv-lib-item',
                        'data-active': picked.includes(asset.id) ? 'true' : 'false',
                        title: `${formatDate(asset.at)} · ${String(Math.round(asset.bytes / 1024))} KB`,
                        role: 'option',
                        tabIndex: 0,
                        'aria-selected': picked.includes(asset.id) ? 'true' : 'false',
                        onClick: (event) => toggle(event, asset.id, index),
                        onDoubleClick: () => onPreview(asset),
                        onContextMenu: (event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          // Keep the menu inside the window.
                          setMenu({
                            id: asset.id,
                            x: Math.min(event.clientX, window.innerWidth - 200),
                            y: Math.min(event.clientY, window.innerHeight - 220),
                          })
                        },
                      },
                      h('img', { src: asset.url, alt: '', draggable: false, loading: 'lazy' }),
                    ),
                  ),
                )

      const target = menu === null ? undefined : (assets ?? []).find((entry) => entry.id === menu.id)

      return h(
        'div',
        { className: 'icv-overlay', role: 'dialog', 'aria-modal': true, 'aria-label': t('library.title') },
        h(
          'div',
          { className: 'icv-modal icv-lib' },
          h(
            'div',
            { className: 'icv-modal-head' },
            h(Icon, { name: 'image' }),
            h('span', null, t('library.title')),
            assets === null ? null : h('span', { className: 'icv-chip' }, `${String(assets.length)}`),
            picked.length === 0 ? null : h('span', { className: 'icv-chip icv-chip-ok' }, `${t('library.picked')} ${String(picked.length)}`),
            h('div', { className: 'icv-spacer' }),
            h(IconButton, { name: 'close', title: t('action.close'), onClick: onClose }),
          ),
          h('div', { className: 'icv-lib-body' }, body),
          h(
            'div',
            { className: 'icv-modal-foot' },
            h('span', { className: 'icv-lib-hint' }, t('library.hint')),
            h(IconButton, {
              name: 'folder',
              title: t('library.openFolder'),
              onClick: () => {
                void window.GeasyFiles?.revealDirectory?.().catch((caught) => {
                  onNotice?.(`${t('library.openFolderFailed')}：${errText(caught)}`)
                })
              },
            }),
            h('div', { className: 'icv-spacer' }),
            h(Button, { ghost: true, disabled: picked.length === 0 || deleting, onClick: () => void downloadSelected() }, t('library.saveBatch')),
            h(Button, { ghost: true, danger: true, disabled: picked.length === 0 || deleting, onClick: () => void deleteSelected() }, t('library.delete')),
            h(Button, { ghost: true, disabled: picked.length !== 1, onClick: () => {
              const asset = (assets ?? []).find((entry) => entry.id === picked[0])
              if (asset !== undefined) onPreview(asset)
            } }, t('action.preview')),
            h(
              Button,
              {
                primary: true,
                disabled: picked.length !== 1,
                onClick: () => {
                  const asset = (assets ?? []).find((entry) => entry.id === picked[0])
                  if (asset !== undefined) {
                    onInsert(asset)
                    onClose()
                  }
                },
              },
              t('library.insert'),
            ),
          ),
        ),
        menu === null || target === undefined
          ? null
          : h(
              'div',
              { className: 'icv-lib-menu', style: { left: `${String(menu.x)}px`, top: `${String(menu.y)}px` }, onPointerDown: (event) => event.stopPropagation() },
              ...menuItems(target).map((item) =>
                h(
                  'button',
                  {
                    key: item.key,
                    type: 'button',
                    className: `icv-lib-menu-item${item.danger === true ? ' icv-lib-menu-danger' : ''}`,
                    onClick: () => {
                      setMenu(null)
                      item.run()
                    },
                  },
                  h(Icon, { name: item.icon, size: 13 }),
                  h('span', null, item.label),
                ),
              ),
            ),
      )
    }
    function dualPreviewRect(slot, areaRef) {
      const raw = areaRef?.current?.getBoundingClientRect?.()
      const area = raw !== undefined && raw !== null && raw.width > 0 && raw.height > 0
        ? { left: raw.left, top: raw.top, width: raw.width, height: raw.height }
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
      const half = Math.floor(area.width / 2)
      return slot === 'left'
        ? { x: area.left, y: area.top, w: half, h: area.height }
        : { x: area.left + half, y: area.top, w: area.width - half, h: area.height }
    }

    function Lightbox({ item, offsetIndex = 0, t, onClose, onCrop, onGrid, onAnnotate, onNotice, onDual, onExitDual, dualActive = false, dualAreaRef, previewCount = 1, splitToken = 0, dualSlot = null }) {
      const first = item
      const viewportRef = useRef(null)
      const [zoom, setZoom] = useState(1)
      const [offset, setOffset] = useState({ x: 0, y: 0 })
      const [dragging, setDragging] = useState(false)
      const viewRef = useRef({ zoom: 1, offset: { x: 0, y: 0 } })
      viewRef.current = { zoom, offset }
      const [menu, setMenu] = useState(null)
      const [maximized, setMaximized] = useState(false)
      const [arrangedSlot, setArrangedSlot] = useState(null)
      const lastSplitToken = useRef(Number(splitToken) || 0)
      const beforeDualRect = useRef(null)
      const [rect, setRect] = useState(() => {
        const w = Math.min(1040, window.innerWidth - 24)
        const h = Math.min(760, window.innerHeight - 80)
        const step = ((Number(offsetIndex) || 0) % 8) * 24
        return {
          x: Math.min(Math.max(12, Math.round((window.innerWidth - w) / 2) + step), Math.max(0, window.innerWidth - 120)),
          y: Math.min(64 + step, Math.max(0, window.innerHeight - 80)),
          w,
          h,
        }
      })

      useEffect(() => {
        if (splitToken === lastSplitToken.current) return
        lastSplitToken.current = splitToken
        if (dualSlot === null) return
        beforeDualRect.current = rect
        setMaximized(false)
        setArrangedSlot(dualSlot)
        setRect(dualPreviewRect(dualSlot, dualAreaRef))
      }, [splitToken, dualSlot, dualAreaRef])

      useEffect(() => {
        if (dualActive || arrangedSlot === null) return
        setArrangedSlot(null)
        if (beforeDualRect.current !== null) {
          setRect(beforeDualRect.current)
          beforeDualRect.current = null
        }
      }, [dualActive, arrangedSlot])

      useEffect(() => {
        if (arrangedSlot === null) return undefined
        const onWindowResize = () => setRect(dualPreviewRect(arrangedSlot, dualAreaRef))
        window.addEventListener('resize', onWindowResize)
        return () => window.removeEventListener('resize', onWindowResize)
      }, [arrangedSlot, dualAreaRef])

      useEffect(() => {
        if (previewCount !== 2 && arrangedSlot !== null) setArrangedSlot(null)
      }, [previewCount, arrangedSlot])

      const reset = () => {
        setZoom(1)
        setOffset({ x: 0, y: 0 })
      }

      const setZoomFromPointer = (element, clientY) => {
        const box = element.getBoundingClientRect()
        if (box.height <= 0) return
        const ratio = clamp((box.bottom - clientY) / box.height, 0, 1)
        const percent = LIGHTBOX_MIN_ZOOM * 100 + ratio * (LIGHTBOX_MAX_ZOOM - LIGHTBOX_MIN_ZOOM) * 100
        setZoom(clamp(Math.round(percent) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM))
      }

      const beginZoomDrag = (event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const element = event.currentTarget
        if (typeof element.setPointerCapture === 'function') element.setPointerCapture(event.pointerId)
        setZoomFromPointer(element, event.clientY)
      }

      const moveZoomDrag = (event) => {
        const element = event.currentTarget
        if (typeof element.hasPointerCapture !== 'function' || !element.hasPointerCapture(event.pointerId)) return
        event.preventDefault()
        event.stopPropagation()
        setZoomFromPointer(element, event.clientY)
      }

      const endZoomDrag = (event) => {
        const element = event.currentTarget
        if (typeof element.releasePointerCapture === 'function' && typeof element.hasPointerCapture === 'function' && element.hasPointerCapture(event.pointerId)) {
          element.releasePointerCapture(event.pointerId)
        }
      }

      const onZoomKey = (event) => {
        const percent = Math.round(zoom * 100)
        const step = event.shiftKey ? 10 : 2
        let next = null
        if (event.key === 'ArrowUp' || event.key === 'ArrowRight') next = percent + step
        else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') next = percent - step
        else if (event.key === 'PageUp') next = percent + 10
        else if (event.key === 'PageDown') next = percent - 10
        else if (event.key === 'Home') next = Math.round(LIGHTBOX_MIN_ZOOM * 100)
        else if (event.key === 'End') next = Math.round(LIGHTBOX_MAX_ZOOM * 100)
        if (next === null) return
        event.preventDefault()
        event.stopPropagation()
        setZoom(clamp(Math.round(next) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM))
      }

      const beginWindowDrag = (event) => {
        if (maximized || event.button !== 0 || event.target.closest?.('button, input, a')) return
        event.preventDefault()
        event.stopPropagation()
        if (arrangedSlot !== null) onExitDual?.()
        setArrangedSlot(null)
        const startX = event.clientX
        const startY = event.clientY
        const origin = rect
        const move = (moveEvent) => {
          setRect((current) => ({
            ...current,
            x: Math.max(0, Math.min(window.innerWidth - 60, origin.x + moveEvent.clientX - startX)),
            y: Math.max(0, Math.min(window.innerHeight - 40, origin.y + moveEvent.clientY - startY)),
          }))
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
      }

      const beginResize = (event, direction) => {
        if (maximized || event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        if (arrangedSlot !== null) onExitDual?.()
        setArrangedSlot(null)
        const startX = event.clientX
        const startY = event.clientY
        const origin = rect
        const east = direction.includes('e')
        const west = direction.includes('w')
        const south = direction.includes('s')
        const north = direction.includes('n')
        const move = (moveEvent) => {
          const dx = moveEvent.clientX - startX
          const dy = moveEvent.clientY - startY
          let left = origin.x
          let top = origin.y
          let right = origin.x + origin.w
          let bottom = origin.y + origin.h
          if (west) left = clamp(origin.x + dx, 0, right - 320)
          if (east) right = clamp(right + dx, left + 320, window.innerWidth)
          if (north) top = clamp(origin.y + dy, 0, bottom - 240)
          if (south) bottom = clamp(bottom + dy, top + 240, window.innerHeight)
          setRect({ x: left, y: top, w: right - left, h: bottom - top })
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
      }

      useEffect(() => {
        const viewport = viewportRef.current
        if (viewport === null) return
        const onWheel = (event) => {
          event.preventDefault()
          const pinch = event.ctrlKey || event.metaKey
          const wheelUnit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
          const dx = event.deltaX * wheelUnit
          const dy = event.deltaY * wheelUnit
          // Two-finger trackpad swipes pan the picture on Macs, and on any
          // platform when the wheel event clearly comes from a touch surface
          // (pixel mode with horizontal movement or small vertical steps).
          // Pinch (ctrl/meta wheel) and a classic mouse wheel keep zooming.
          if (!pinch && (IS_MAC_PLATFORM || (event.deltaMode === 0 && (event.deltaX !== 0 || Math.abs(event.deltaY) < 40)))) {
            if (dx === 0 && dy === 0) return
            setOffset((current) => ({ x: current.x - dx, y: current.y - dy }))
            return
          }
          const box = viewport.getBoundingClientRect()
          const px = event.clientX - box.left
          const py = event.clientY - box.top
          const current = viewRef.current
          const factor = Math.exp(-event.deltaY * (pinch ? 0.01 : 0.0018))
          const next = clamp(current.zoom * factor, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM)
          if (Math.abs(next - current.zoom) < 1e-4) return
          const ratio = next / current.zoom
          const offsetX = (current.offset.x - (px - box.width / 2)) * ratio + (px - box.width / 2)
          const offsetY = (current.offset.y - (py - box.height / 2)) * ratio + (py - box.height / 2)
          setZoom(next)
          setOffset({ x: offsetX, y: offsetY })
        }
        viewport.addEventListener('wheel', onWheel, { passive: false })
        return () => viewport.removeEventListener('wheel', onWheel)
      }, [])

      useEffect(() => {
        if (menu === null) return
        const onPointer = (event) => {
          if (event.target?.closest?.('.icv-lightbox-menu')) return
          setMenu(null)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') setMenu(null)
        }
        window.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('keydown', onKey, true)
        return () => {
          window.removeEventListener('pointerdown', onPointer, true)
          window.removeEventListener('keydown', onKey, true)
        }
      }, [menu])

      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape' || isEditor(event.target)) return
          if (menu !== null) {
            setMenu(null)
            return
          }
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [menu, onClose])

      const beginPan = (event) => {
        if (event.button !== 0 || zoom <= 1) return
        event.preventDefault()
        event.stopPropagation()
        const startX = event.clientX
        const startY = event.clientY
        const origin = offset
        setDragging(true)
        const move = (moveEvent) => {
          setOffset({ x: origin.x + (moveEvent.clientX - startX), y: origin.y + (moveEvent.clientY - startY) })
        }
        const up = () => {
          setDragging(false)
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const download = async () => {
        try {
          await downloadAsset(first.assetId)
        } catch (caught) {
          console.warn('[Geasy canvas] 保存图片失败：', caught)
        }
      }

      const copyImage = async () => {
        const outcome = await copyAssetImage(first.assetId)
        onNotice?.(outcome === 'copied' ? t('notice.copied') : t('notice.copyFailed'))
      }

      const zoomPercent = Math.round(zoom * 100)
      const zoomRatio = clamp((zoom - LIGHTBOX_MIN_ZOOM) / (LIGHTBOX_MAX_ZOOM - LIGHTBOX_MIN_ZOOM), 0, 1)
      const previewZoomHint = t(IS_MAC_PLATFORM ? 'preview.zoomHintMac' : 'preview.zoomHint')

      return h(
        'div',
        {
          className: 'icv-lightbox-float',
          'data-maximized': maximized ? 'true' : 'false',
          role: 'dialog',
          'aria-label': t('action.preview'),
          style: maximized
            ? { left: 0, top: 0, width: '100vw', height: '100vh', maxHeight: '100vh', borderRadius: 0 }
            : {
                left: `${String(rect.x)}px`,
                top: `${String(rect.y)}px`,
                width: `${String(rect.w)}px`,
                height: `${String(rect.h)}px`,
                maxHeight: '100vh',
                ...(arrangedSlot === null ? {} : { borderRadius: 0 }),
              },
          onPointerDown: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { className: 'icv-modal-head icv-lightbox-head', onPointerDown: beginWindowDrag },
          h(Icon, { name: 'image' }),
          h('span', null, t('action.preview')),
          h('div', { className: 'icv-spacer' }),
          h('span', { className: 'icv-mono' }, `${String(first.width ?? '?')} × ${String(first.height ?? '?')}`),
          h(IconButton, {
            name: maximized ? 'collapseRight' : 'expand',
            title: maximized ? t('preview.restore') : t('preview.maximize'),
            onClick: () => {
              if (arrangedSlot !== null) onExitDual?.()
              setArrangedSlot(null)
              setMaximized((value) => !value)
            },
          }),
          h(IconButton, { name: 'close', title: t('action.close'), onClick: onClose }),
        ),
        h(
          'div',
          {
            ref: viewportRef,
            className: 'icv-lightbox-view',
            'data-zoomed': zoom > 1 ? 'true' : 'false',
            'data-dragging': dragging ? 'true' : 'false',
            onPointerDown: beginPan,
            onDoubleClick: reset,
            onContextMenu: (event) => {
              event.preventDefault()
              event.stopPropagation()
              setMenu({ x: Math.min(event.clientX, window.innerWidth - 214), y: Math.min(event.clientY, window.innerHeight - 60) })
            },
            title: previewZoomHint,
          },
          h('img', {
            className: 'icv-lightbox-img',
            src: assetUrl(first.assetId),
            alt: '',
            draggable: false,
            style: { transform: `translate(${String(offset.x)}px, ${String(offset.y)}px) scale(${String(zoom)})` },
          }),
          h(
            'div',
            {
              className: 'icv-lightbox-zoom-side',
              role: 'slider',
              tabIndex: 0,
              'aria-label': t('preview.zoom'),
              'aria-orientation': 'vertical',
              'aria-valuemin': String(Math.round(LIGHTBOX_MIN_ZOOM * 100)),
              'aria-valuemax': String(Math.round(LIGHTBOX_MAX_ZOOM * 100)),
              'aria-valuenow': zoomPercent,
              'aria-valuetext': `${String(zoomPercent)}%`,
              title: t('preview.zoomSliderHint'),
              onPointerDown: beginZoomDrag,
              onPointerMove: moveZoomDrag,
              onPointerUp: endZoomDrag,
              onPointerCancel: endZoomDrag,
              onDoubleClick: (event) => event.stopPropagation(),
              onKeyDown: onZoomKey,
            },
            h('span', { className: 'icv-lightbox-zoom-line', 'aria-hidden': true }),
            h('span', {
              className: 'icv-lightbox-zoom-knob',
              'aria-hidden': true,
              style: { top: `${String((1 - zoomRatio) * 100)}%` },
            }),
          ),
        ),
        h(
          'div',
          { className: 'icv-modal-foot' },
          h(Button, { icon: 'save', onClick: () => void download() }, t('action.download')),
          h(Button, { icon: 'crop', onClick: () => onCrop(first) }, t('action.crop')),
          h(Button, { icon: 'grid', onClick: () => onGrid(first) }, t('grid.title')),
          h(Button, { icon: 'pen', onClick: () => onAnnotate(first) }, t('annotate.title')),
          h(Button, {
            icon: 'dual',
            disabled: previewCount !== 2,
            title: previewCount === 2
              ? (arrangedSlot !== null ? t('preview.exitDual') : t('preview.dual'))
              : t('preview.dualNeedsTwo'),
            onClick: arrangedSlot !== null ? onExitDual : onDual,
          }, arrangedSlot !== null ? t('preview.exitDual') : t('preview.dual')),
          h('div', { className: 'icv-spacer' }),
          h('span', { className: 'icv-mono' }, previewZoomHint),
          h('span', { className: 'icv-mono' }, first.assetId ?? ''),
        ),
        maximized ? null : [
          h('div', { key: 'n', className: 'icv-lightbox-resize icv-lightbox-resize-n', title: t('preview.resize'), onPointerDown: (event) => beginResize(event, 'n') }),
          h('div', { key: 'e', className: 'icv-lightbox-resize icv-lightbox-resize-e', title: t('preview.resize'), onPointerDown: (event) => beginResize(event, 'e') }),
          h('div', { key: 's', className: 'icv-lightbox-resize icv-lightbox-resize-s', title: t('preview.resize'), onPointerDown: (event) => beginResize(event, 's') }),
          h('div', { key: 'w', className: 'icv-lightbox-resize icv-lightbox-resize-w', title: t('preview.resize'), onPointerDown: (event) => beginResize(event, 'w') }),
          h('div', { key: 'nw', className: 'icv-lightbox-resize icv-lightbox-resize-nw', title: t('preview.resize'), onPointerDown: (event) => beginResize(event, 'nw') }),
          h('div', { key: 'ne', className: 'icv-lightbox-resize icv-lightbox-resize-ne', title: t('preview.resize'), onPointerDown: (event) => beginResize(event, 'ne') }),
          h('div', { key: 'sw', className: 'icv-lightbox-resize icv-lightbox-resize-sw', title: t('preview.resize'), onPointerDown: (event) => beginResize(event, 'sw') }),
          h('div', { key: 'se', className: 'icv-lightbox-resize icv-lightbox-resize-se', title: t('preview.resize'), onPointerDown: (event) => beginResize(event, 'se') }),
        ],
        menu === null
          ? null
          : h(
              'div',
              {
                className: 'icv-ctxmenu icv-lightbox-menu',
                style: { left: `${String(menu.x)}px`, top: `${String(menu.y)}px` },
                role: 'menu',
                'aria-label': t('action.download'),
                onPointerDown: (event) => event.stopPropagation(),
                onContextMenu: (event) => event.preventDefault(),
              },
              h(
                'button',
                {
                  type: 'button',
                  role: 'menuitem',
                  className: 'icv-ctxmenu-item',
                  onClick: () => {
                    setMenu(null)
                    void download()
                  },
                },
                h(Icon, { name: 'save', size: 14 }),
                h('span', { style: { flex: 1 } }, t('action.download')),
              ),
              h(
                'button',
                {
                  type: 'button',
                  role: 'menuitem',
                  className: 'icv-ctxmenu-item',
                  onClick: () => {
                    setMenu(null)
                    void copyImage()
                  },
                },
                h(Icon, { name: 'copy', size: 14 }),
                h('span', { style: { flex: 1 } }, t('action.copy')),
              ),
            ),
      )
    }
    /* ------------------------------------------------------------------ *
     * Annotation
     * ------------------------------------------------------------------ */

    /** How close a click has to land, in normalised units, to count as a hit. */
    const HIT_SLACK = 0.03

    /** Distance from a point to one segment, in normalised units. */
    function distanceToSegment(point, a, b) {
      const dx = b.x - a.x
      const dy = b.y - a.y
      const lengthSquared = dx * dx + dy * dy
      const t = lengthSquared === 0 ? 0 : clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared, 0, 1)
      return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy))
    }

    /** Shortest distance from a normalised point to a stroke's polyline. */
    function distanceToStroke(point, stroke) {
      const points = stroke?.points ?? []
      if (points.length === 0) return Number.POSITIVE_INFINITY
      if (points.length === 1) return Math.hypot(point.x - points[0].x, point.y - points[0].y)
      let best = Number.POSITIVE_INFINITY
      for (let index = 0; index < points.length - 1; index += 1) {
        const distance = distanceToSegment(point, points[index], points[index + 1])
        if (distance < best) best = distance
      }
      return best
    }

    /**
     * Label size in image pixels.
     *
     * The stroke width is deliberately thin (a 6 on a 1000px picture is 6px),
     * which suits a line but would make a label unreadable, so labels use their
     * own scale off the same slider.
     */
    function labelFont(item, width) {
      const scale = Number.isFinite(item?.scale) && item.scale > 0 ? clamp(item.scale, 0.2, 8) : 1
      return Math.max(8, Math.round((item.size * width) / 220 * scale))
    }

    /** Size, centre and angle of one label in image pixels. */
    function labelMetrics(item, width, height) {
      const font = labelFont(item, width)
      const boxWidth = Math.max(font * 0.8, String(item.text ?? '').length * font * 0.62)
      const boxHeight = font * 1.3
      const x = item.x * width
      const y = item.y * (Number.isFinite(height) ? height : width)
      const cx = x + boxWidth / 2
      const cy = y + boxHeight / 2
      const rotation = Number.isFinite(item?.rotation) ? item.rotation : 0
      return { font, x, y, w: boxWidth, h: boxHeight, cx, cy, angle: (rotation * Math.PI) / 180, rotation }
    }

    /**
     * Bounding box of a label in image pixels, for hit testing.
     *
     * X scales with the width and Y with the height, matching drawLabel: a
     * picture that is not square would otherwise put the clickable box
     * somewhere other than the text.
     */
    function labelBox(item, width, height) {
      const m = labelMetrics(item, width, height)
      const cos = Math.cos(m.angle)
      const sin = Math.sin(m.angle)
      const corners = [
        [m.x, m.y],
        [m.x + m.w, m.y],
        [m.x + m.w, m.y + m.h],
        [m.x, m.y + m.h],
      ].map(([px, py]) => [m.cx + (px - m.cx) * cos - (py - m.cy) * sin, m.cy + (px - m.cx) * sin + (py - m.cy) * cos])
      const xs = corners.map(([px]) => px)
      const ys = corners.map(([, py]) => py)
      const minX = Math.min(...xs)
      const minY = Math.min(...ys)
      return { x: minX, y: minY, w: Math.max(...xs) - minX, h: Math.max(...ys) - minY }
    }

    /** Paint one stroke onto a 2D context. */
    function drawStroke(ctx, stroke, width, height) {
      const points = Array.isArray(stroke?.points) ? stroke.points : []
      if (points.length === 0) return
      const lineWidth = Math.max(1, (stroke.size / 1000) * width)
      ctx.save()
      ctx.strokeStyle = stroke.color
      ctx.fillStyle = stroke.color
      ctx.lineWidth = lineWidth
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      const at = (point) => [point.x * width, point.y * height]

      if (stroke.tool === 'square') {
        const first = at(points[0])
        const last = at(points[points.length - 1])
        ctx.strokeRect(first[0], first[1], last[0] - first[0], last[1] - first[1])
      } else if (stroke.tool === 'arrow') {
        const first = at(points[0])
        const last = at(points[points.length - 1])
        const head = Math.max(8, lineWidth * 3.4)
        const angle = Math.atan2(last[1] - first[1], last[0] - first[0])
        ctx.beginPath()
        ctx.moveTo(first[0], first[1])
        ctx.lineTo(last[0], last[1])
        ctx.stroke()
        // Arrow head as a filled triangle; the angle is applied by hand so the
        // same code works in every direction from -PI to PI.
        ctx.beginPath()
        ctx.moveTo(last[0], last[1])
        ctx.lineTo(last[0] - head * Math.cos(angle - Math.PI / 7), last[1] - head * Math.sin(angle - Math.PI / 7))
        ctx.lineTo(last[0] - head * Math.cos(angle + Math.PI / 7), last[1] - head * Math.sin(angle + Math.PI / 7))
        ctx.closePath()
        ctx.fill()
      } else {
        ctx.beginPath()
        points.forEach((point, index) => {
          const [x, y] = at(point)
          if (index === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        })
        if (points.length === 1) {
          const [x, y] = at(points[0])
          ctx.arc(x, y, lineWidth / 2, 0, Math.PI * 2)
          ctx.fill()
        } else {
          ctx.stroke()
        }
      }
      ctx.restore()
    }

    /**
     * Paint one label.
     *
     * A dark halo keeps the text readable over both sky and soil, and the
     * colours are the same six the toolbar offers.
     */
    function drawLabel(ctx, item, width, height) {
      const text = String(item.text ?? '')
      if (text === '') return
      const m = labelMetrics(item, width, height)
      const font = m.font
      ctx.save()
      ctx.translate(m.cx, m.cy)
      ctx.rotate(m.angle)
      ctx.translate(-m.cx, -m.cy)
      ctx.font = `600 ${String(font)}px system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif`
      ctx.textBaseline = 'top'
      ctx.lineJoin = 'round'
      ctx.lineWidth = Math.max(2, font / 7)
      ctx.strokeStyle = 'rgba(0,0,0,.55)'
      ctx.strokeText(text, m.x, m.y)
      ctx.fillStyle = item.color
      ctx.fillText(text, m.x, m.y)
      ctx.restore()
    }

    /** One annotated thing: either a stroke or a label. */
    function drawItem(ctx, item, width, height) {
      if (item === null || item === undefined) return
      if (item.kind === 'text') drawLabel(ctx, item, width, height)
      else drawStroke(ctx, item, width, height)
    }

    /**
     * True when the point lands on the item.
     *
     * A box is an outline, not the diagonal between its two corners, so its
     * four edges are tested — otherwise clicking the visible line missed it and
     * only the invisible diagonal could be picked up.
     */
    function hitsItem(point, item, width, height) {
      if (item.kind === 'text') {
        const m = labelMetrics(item, width, height)
        const x = point.x * width
        const y = point.y * height
        const cos = Math.cos(-m.angle)
        const sin = Math.sin(-m.angle)
        const dx = x - m.cx
        const dy = y - m.cy
        const lx = m.cx + dx * cos - dy * sin
        const ly = m.cy + dx * sin + dy * cos
        return lx >= m.x - 4 && lx <= m.x + m.w + 4 && ly >= m.y - 4 && ly <= m.y + m.h + 4
      }
      if (item.tool === 'square') {
        const points = Array.isArray(item.points) ? item.points : []
        if (points.length === 0) return false
        const first = points[0]
        const last = points[points.length - 1]
        const corners = [
          { x: first.x, y: first.y },
          { x: last.x, y: first.y },
          { x: last.x, y: last.y },
          { x: first.x, y: last.y },
        ]
        for (let index = 0; index < corners.length; index += 1) {
          if (distanceToSegment(point, corners[index], corners[(index + 1) % corners.length]) <= HIT_SLACK) return true
        }
        return false
      }
      return distanceToStroke(point, item) <= HIT_SLACK
    }

    /**
     * Extent of an item in normalised coordinates.
     *
     * Used for the selection outline and to stop a drag at the picture's edge,
     * so a shape keeps its proportions instead of squashing against the border.
     */
    function itemExtent(item, width, height) {
      if (item.kind === 'text') {
        const box = labelBox(item, width, height)
        return {
          left: item.x,
          top: item.y,
          right: item.x + box.w / Math.max(1, width),
          bottom: item.y + box.h / Math.max(1, height),
        }
      }
      const points = Array.isArray(item.points) ? item.points : []
      if (points.length === 0) return { left: 0, top: 0, right: 0, bottom: 0 }
      let left = 1
      let top = 1
      let right = 0
      let bottom = 0
      for (const point of points) {
        if (point.x < left) left = point.x
        if (point.x > right) right = point.x
        if (point.y < top) top = point.y
        if (point.y > bottom) bottom = point.y
      }
      return { left, top, right, bottom }
    }

    /**
     * Move an item by a delta, clamped so it stays on the picture.
     *
     * The whole shape is shifted by one limited offset rather than each point
     * being clamped on its own, which would deform it at the edges.
     */
    function shiftItem(item, dx, dy, width, height) {
      const extent = itemExtent(item, width, height)
      const moveX = clamp(dx, -extent.left, 1 - extent.right)
      const moveY = clamp(dy, -extent.top, 1 - extent.bottom)
      if (item.kind === 'text') return { ...item, x: item.x + moveX, y: item.y + moveY }
      return { ...item, points: item.points.map((point) => ({ x: point.x + moveX, y: point.y + moveY })) }
    }

    /**
     * Draw on a picture and hand the result back as a new picture.
     *
     * Everything here is an operation until Done: items live in React state and
     * the overlay is repainted from that list every time it changes, so Undo and
     * Clear always have something real to act on. Done composites the picture
     * with the item list into a fresh PNG and gives it to the caller, which puts
     * it on the board as another card — the source picture keeps its pixels.
     *
     * Picking and moving: with a tool active, clicking a mark of that same kind
     * picks it up instead of drawing over it, and dragging moves it. Clicking
     * the same mark again lets go; clicking the active tool again leaves edit
     * mode. Text marks open their editor on a double click.
     */
    function Annotator({ t, node, onClose, onDone }) {
      const imageRef = useRef(null)
      const canvasRef = useRef(null)
      const inputRef = useRef(null)
      const [tool, setTool] = useState('pen')
      const [color, setColor] = useState('#ff3b30')
      const [size, setSize] = useState(6)
      const [items, setItems] = useState([])
      const [draft, setDraft] = useState(null)
      /** The mark the user has picked; null means nothing is armed for moving. */
      const [selected, setSelected] = useState(null)
      /**
       * The label being typed.
       *
       * Kept out of `items` so an empty box never enters the drawing, and so
       * Escape can throw away an edit without touching what was there before.
       */
      const [typing, setTyping] = useState(null)
      const [ready, setReady] = useState(false)
      const [saving, setSaving] = useState(false)
      const [error, setError] = useState('')
      /**
       * The in-flight stroke, mirrored into a ref.
       *
       * Pointerup can arrive before React re-renders with the new draft. A
       * handler that trusts the state variable closes over the previous value —
       * usually `null` — and drops the stroke, which is exactly how the picture
       * showed marks that the item list never received: Undo and Clear then had
       * nothing to act on, and Done baked whatever the canvas happened to hold.
       */
      const draftRef = useRef(null)
      /** The mark being dragged, with the geometry it had when the drag began. */
      const dragRef = useRef(null)
      /** Mirrors for the pointer handlers, which must not read stale state. */
      const itemsRef = useRef(items)
      itemsRef.current = items
      const selectedRef = useRef(selected)
      selectedRef.current = selected
      const typingRef = useRef(typing)
      typingRef.current = typing

      /** Focus the text box as soon as it appears. */
      useEffect(() => {
        if (typing !== null && inputRef.current !== null) inputRef.current.focus()
      }, [typing])

      /** Repaint the overlay from the item list. */
      useEffect(() => {
        const canvas = canvasRef.current
        const image = imageRef.current
        if (canvas === null || image === null) return
        const width = image.naturalWidth
        const height = image.naturalHeight
        if (width === 0 || height === 0) return
        if (canvas.width !== width) canvas.width = width
        if (canvas.height !== height) canvas.height = height
        const ctx = canvas.getContext('2d')
        if (ctx === null) return
        ctx.clearRect(0, 0, width, height)
        for (const item of items) {
          // The label being edited is previewed from the input instead, so its
          // committed text does not sit under the new text while typing.
          if (typing !== null && typing.id === item.id) continue
          drawItem(ctx, item, width, height)
        }
        if (draft !== null) drawItem(ctx, draft, width, height)
        // Live preview: what is in the box is what the picture will get.
        if (typing !== null && typing.value !== '') {
          drawLabel(
            ctx,
            {
              kind: 'text', text: typing.value, x: typing.x, y: typing.y,
              color: typing.color, size: typing.size, scale: typing.scale, rotation: typing.rotation,
            },
            width,
            height,
          )
        }
      }, [items, draft, typing, ready])

      /**
       * Catch a picture that finished loading before React attached onLoad.
       *
       * A cached asset completes between the element being created and the
       * handler being wired, and in that case `load` never fires again: Done
       * would stay disabled on an image that is plainly visible.
       */
      useEffect(() => {
        const image = imageRef.current
        if (image === null) return
        if (image.complete && image.naturalWidth > 0) setReady(true)
      }, [])

      /** Delete/Backspace removes the picked mark; Ctrl+Z undoes the last mark. */
      useEffect(() => {
        const onKey = (event) => {
          const target = event.target
          const typing =
            target instanceof HTMLElement &&
            (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
          if (typing || typingRef.current !== null) return
          if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z') {
            event.preventDefault()
            event.stopPropagation()
            setSelected(null)
            setTyping(null)
            setItems((list) => list.slice(0, -1))
            return
          }
          if (selectedRef.current === null) return
          if (event.key !== 'Delete' && event.key !== 'Backspace') return
          event.preventDefault()
          event.stopPropagation()
          const id = selectedRef.current
          setSelected(null)
          setItems((list) => list.filter((entry) => entry.id !== id))
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [])

      /** Natural size of the picture, in image pixels. */
      const pictureSize = () => {
        const image = imageRef.current
        return { width: image?.naturalWidth ?? 0, height: image?.naturalHeight ?? 0 }
      }

      /** Pointer position as a normalised point inside the picture. */
      const pointOf = (event) => {
        const canvas = canvasRef.current
        if (canvas === null) return { x: 0, y: 0 }
        const rect = canvas.getBoundingClientRect()
        return {
          x: clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1),
          y: clamp((event.clientY - rect.top) / Math.max(1, rect.height), 0, 1),
        }
      }

      /**
       * The topmost mark of the given tool's own kind under the point.
       *
       * Kind-matched on purpose: the pen picks up pen strokes, the arrow tool
       * picks up arrows, and so on, so a tool never grabs something the user
       * was not aiming at.
       */
      const itemAt = (point, wantTool) => {
        const { width, height } = pictureSize()
        if (width === 0 || height === 0) return undefined
        for (let index = itemsRef.current.length - 1; index >= 0; index -= 1) {
          const item = itemsRef.current[index]
          const sameKind =
            wantTool === 'text'
              ? item.kind === 'text'
              : item.kind === 'stroke' && item.tool === wantTool
          if (sameKind && hitsItem(point, item, width, height)) return item
        }
        return undefined
      }

      const commitTyping = () => {
        const current = typing
        if (current === null) return
        setTyping(null)
        const value = current.value.trim()
        if (current.id === undefined) {
          if (value === '') return
          const id = newId('lbl')
          setItems((list) => [
            ...list,
            {
              kind: 'text', id, x: current.x, y: current.y, text: value,
              color: current.color, size: current.size, scale: current.scale ?? 1, rotation: current.rotation ?? 0,
            },
          ])
          // A fresh label is picked up straight away, so it can be nudged into
          // place without hunting for it again.
          setSelected(id)
          return
        }
        // Editing an existing label: an empty value deletes it.
        if (value === '') {
          setSelected((current2) => (current2 === current.id ? null : current2))
          setItems((list) => list.filter((entry) => entry.id !== current.id))
          return
        }
        setItems((list) => list.map((entry) => (entry.id === current.id ? { ...entry, text: value } : entry)))
      }

      const cancelTyping = () => {
        if (typing === null) return
        setTyping(null)
      }

      const begin = (event) => {
        event.preventDefault()
        event.stopPropagation()
        // A click on the picture while typing commits that label first.
        if (typingRef.current !== null) {
          commitTyping()
          return
        }
        const point = pointOf(event)
        const { width, height } = pictureSize()
        if (width === 0 || height === 0) return

        if (tool === 'eraser') {
          setSelected(null)
          setItems((list) => list.filter((entry) => !hitsItem(point, entry, width, height)))
          return
        }

        // An existing mark of this tool's own kind: pick it up rather than
        // drawing over it. A second click on the same mark lets go.
        const hit = itemAt(point, tool)
        if (hit !== undefined) {
          const wasSelected = selectedRef.current === hit.id
          setSelected(hit.id)
          dragRef.current = { id: hit.id, from: point, origin: hit, moved: false, wasSelected }
          return
        }

        // Empty space clears the selection, then the tool does its own job.
        if (selectedRef.current !== null) setSelected(null)

        if (tool === 'text') {
          setTyping({ x: point.x, y: point.y, value: '', color, size })
          return
        }

        const stroke = { kind: 'stroke', id: newId('str'), tool, color, size, points: [point] }
        draftRef.current = stroke
        setDraft(stroke)
      }

      const move = (event) => {
        const point = pointOf(event)

        const drag = dragRef.current
        if (drag !== null) {
          const dx = point.x - drag.from.x
          const dy = point.y - drag.from.y
          if (!drag.moved) {
            // A little slack, so a shaky click does not count as a drag.
            if (Math.abs(dx) < 0.004 && Math.abs(dy) < 0.004) return
            drag.moved = true
          }
          const { width, height } = pictureSize()
          const shifted = shiftItem(drag.origin, dx, dy, width, height)
          const id = drag.id
          setItems((list) => list.map((entry) => (entry.id === id ? shifted : entry)))
          return
        }

        const current = draftRef.current
        if (current === null) return
        current.points.push(point)
        setDraft({ ...current, points: current.points.slice() })
      }

      const end = () => {
        const drag = dragRef.current
        if (drag !== null) {
          dragRef.current = null
          // A click on an already picked mark releases it; a drag keeps it.
          if (!drag.moved && drag.wasSelected) setSelected(null)
          return
        }
        const current = draftRef.current
        if (current === null) return
        draftRef.current = null
        setDraft(null)
        setItems((list) => [...list, current])
      }

      /** Double click on a label opens its editor. */
      const openEditor = (event) => {
        if (tool !== 'text') return
        const point = pointOf(event)
        const hit = itemAt(point, 'text')
        if (hit === undefined) return
        event.preventDefault()
        event.stopPropagation()
        setSelected(hit.id)
        setTyping({
          id: hit.id, x: hit.x, y: hit.y, value: hit.text, color: hit.color, size: hit.size,
          scale: hit.scale ?? 1, rotation: hit.rotation ?? 0,
        })
      }

      /**
       * Drag the corner handle to scale a label, or the top handle to rotate it.
       * The text centre stays put while scaling. Both values are stored on the
       * text item, so the preview and the exported PNG use the same geometry.
       */
      const beginTextTransform = (event, mode) => {
        event.preventDefault()
        event.stopPropagation()
        const id = selectedRef.current
        if (id === null) return
        const item = itemsRef.current.find((entry) => entry.id === id)
        const { width, height } = pictureSize()
        if (item === undefined || item.kind !== 'text' || width === 0 || height === 0) return
        const origin = { ...item, scale: item.scale ?? 1, rotation: item.rotation ?? 0 }
        const m = labelMetrics(origin, width, height)
        const startPoint = pointOf(event)
        const startX = startPoint.x * width
        const startY = startPoint.y * height
        const startDistance = Math.max(1, Math.hypot(startX - m.cx, startY - m.cy))
        const startAngle = Math.atan2(startY - m.cy, startX - m.cx)
        const pointerId = event.pointerId

        const move = (moveEvent) => {
          if (moveEvent.pointerId !== pointerId) return
          moveEvent.preventDefault()
          const point = pointOf(moveEvent)
          const px = point.x * width
          const py = point.y * height
          if (mode === 'scale') {
            const factor = Math.hypot(px - m.cx, py - m.cy) / startDistance
            const scale = clamp((origin.scale ?? 1) * factor, 0.25, 8)
            const scaledFont = Math.max(8, Math.round((origin.size * width) / 220 * scale))
            const scaledW = Math.max(scaledFont * 0.8, String(origin.text ?? '').length * scaledFont * 0.62)
            const scaledH = scaledFont * 1.3
            setItems((list) => list.map((entry) => (
              entry.id === id
                ? { ...origin, scale, x: (m.cx - scaledW / 2) / width, y: (m.cy - scaledH / 2) / height }
                : entry
            )))
            return
          }
          const angle = Math.atan2(py - m.cy, px - m.cx)
          const degree = (angle - startAngle) * 180 / Math.PI + (origin.rotation ?? 0)
          const normalized = ((degree + 540) % 360) - 180
          setItems((list) => list.map((entry) => (
            entry.id === id ? { ...origin, rotation: Math.round(normalized * 10) / 10 } : entry
          )))
        }
        const up = (upEvent) => {
          if (upEvent.pointerId !== pointerId) return
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
      }

      /** Composite picture + marks into a PNG and hand it back. */
      const finish = async () => {
        const image = imageRef.current
        if (image === null || saving || items.length === 0) return
        setSaving(true)
        setError('')
        try {
          const output = document.createElement('canvas')
          output.width = image.naturalWidth
          output.height = image.naturalHeight
          const ctx = output.getContext('2d')
          if (ctx === null) throw new Error('canvas unavailable')
          ctx.drawImage(image, 0, 0)
          // Redrawn from the item list rather than copied from the on-screen
          // canvas: the export must not depend on how the preview happened to
          // be sized when Done was pressed.
          for (const item of items) drawItem(ctx, item, output.width, output.height)
          const blob = await new Promise((resolve) => output.toBlob(resolve, 'image/png'))
          if (blob === null) throw new Error('encode failed')
          await onDone(blob)
          onClose()
        } catch (caught) {
          // Keep the dialog open: the marks are still there, so the user can
          // press Done again instead of losing the work.
          setError(errText(caught))
        } finally {
          setSaving(false)
        }
      }

      /**
       * Arm a tool.
       *
       * Picking any tool leaves edit mode: the half-typed label is committed and
       * nothing stays picked. Pressing the tool that is already active is the
       * explicit "stop editing" gesture, and lands in the same place.
       */
      const chooseTool = (id) => {
        if (typing !== null) commitTyping()
        setSelected(null)
        setTool(id)
      }

      const tools = [
        { id: 'pen', icon: 'pen', label: t('annotate.pen') },
        { id: 'arrow', icon: 'arrow', label: t('annotate.arrow') },
        { id: 'square', icon: 'square', label: t('annotate.square') },
        { id: 'text', icon: 'text', label: t('annotate.text') },
        { id: 'eraser', icon: 'eraser', label: t('annotate.eraser') },
      ]
      const colors = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#ffffff', '#000000']

      const selectedItem = selected === null ? null : (items.find((entry) => entry.id === selected) ?? null)
      const setMarkSize = (value) => {
        const next = clamp(Math.round(Number(value) || 0), 2, 48)
        if (selectedRef.current !== null) {
          const id = selectedRef.current
          setItems((list) => list.map((entry) => (entry.id === id ? { ...entry, size: next } : entry)))
        }
        setSize(next)
      }

      useEffect(() => {
        const canvas = canvasRef.current
        if (canvas === null) return undefined
        const onWheel = (event) => {
          if (selectedRef.current === null) return
          event.preventDefault()
          const id = selectedRef.current
          const item = itemsRef.current.find((entry) => entry.id === id)
          if (item === undefined) return
          setItems((list) => list.map((entry) => (
            entry.id === id ? { ...entry, size: clamp((entry.size || 6) + (event.deltaY < 0 ? 1 : -1), 2, 48) } : entry
          )))
        }
        canvas.addEventListener('wheel', onWheel, { passive: false })
        return () => canvas.removeEventListener('wheel', onWheel)
      }, [])

      /** Where to draw the selection outline, in stage percentages. */
      const outline = (() => {
        if (selectedItem === null) return null
        const item = selectedItem
        if (item === undefined) return null
        const { width, height } = pictureSize()
        if (width === 0 || height === 0) return null
        const extent = itemExtent(item, width, height)
        // A few pixels of air so a hairline or a dot still shows a box.
        const padX = 5 / width
        const padY = 5 / height
        const left = clamp(extent.left - padX, 0, 1)
        const top = clamp(extent.top - padY, 0, 1)
        const right = clamp(extent.right + padX, 0, 1)
        const bottom = clamp(extent.bottom + padY, 0, 1)
        return {
          left: `${String(left * 100)}%`,
          top: `${String(top * 100)}%`,
          width: `${String(Math.max(0.4, (right - left) * 100))}%`,
          height: `${String(Math.max(0.4, (bottom - top) * 100))}%`,
          rotation: item.kind === 'text' ? (item.rotation ?? 0) : 0,
          isText: item.kind === 'text',
        }
      })()

      return h(
        Overlay,
        {
          label: t('annotate.title'),
          onClose,
          // Escape drops the selection or the half-typed label before it
          // reaches the dialog: only a second press closes the window.
          escape: () => {
            if (typing !== null) return true
            if (selected !== null) {
              setSelected(null)
              return true
            }
            return false
          },
        },
        h(
          'div',
          { className: 'icv-modal icv-annotate' },
          h(
            'div',
            { className: 'icv-modal-head' },
            h(Icon, { name: 'pen', size: 14 }),
            h('span', null, t('annotate.title')),
            items.length === 0 ? null : h('span', { className: 'icv-chip' }, `${String(items.length)}`),
            selected === null ? null : h('span', { className: 'icv-chip icv-chip-ok' }, t('annotate.moving')),
            h('div', { className: 'icv-spacer' }),
            error === '' ? null : h('span', { className: 'icv-chip icv-chip-error' }, error),
            h(IconButton, { name: 'close', title: t('action.close'), onClick: onClose }),
          ),
          h(
            'div',
            { className: 'icv-annotate-stage' },
            // The overlay has to be exactly as large as the picture, so both
            // layers share one shrink-to-fit box: a canvas stretched over the
            // whole stage would offset every mark by the letterbox margin.
            h(
              'div',
              { className: 'icv-annotate-fit' },
              h('img', {
                ref: imageRef,
                src: assetUrl(node.assetId),
                alt: '',
                draggable: false,
                onLoad: () => setReady(true),
                className: 'icv-annotate-img',
              }),
              h('canvas', {
                ref: canvasRef,
                className: 'icv-annotate-layer',
                'data-tool': tool,
                'data-selected': selected === null ? 'false' : 'true',
                onPointerDown: (event) => {
                  event.currentTarget.setPointerCapture?.(event.pointerId)
                  begin(event)
                },
                onPointerMove: move,
                onPointerUp: end,
                onPointerCancel: end,
                onDoubleClick: openEditor,
              }),
              // Selection chrome is HTML, not canvas: it must never end up in
              // the exported PNG.
              outline === null
                ? null
                : h(
                    'div',
                    {
                      className: 'icv-annotate-sel',
                      style: {
                        left: outline.left,
                        top: outline.top,
                        width: outline.width,
                        height: outline.height,
                        transform: outline.rotation !== 0 ? `rotate(${String(outline.rotation)}deg)` : undefined,
                        transformOrigin: 'center center',
                      },
                    },
                    outline.isText
                      ? h('span', {
                          className: 'icv-annotate-handle icv-annotate-handle-scale',
                          title: t('annotate.scale'),
                          'aria-label': t('annotate.scale'),
                          onPointerDown: (event) => beginTextTransform(event, 'scale'),
                        })
                      : null,
                    outline.isText
                      ? h('span', {
                          className: 'icv-annotate-handle icv-annotate-handle-rotate',
                          title: t('annotate.rotate'),
                          'aria-label': t('annotate.rotate'),
                          onPointerDown: (event) => beginTextTransform(event, 'rotate'),
                        })
                      : null,
                  ),
            ),
          ),
          typing === null
            ? null
            : h(
                'div',
                { className: 'icv-annotate-typing' },
                h(Icon, { name: 'text', size: 13 }),
                h('input', {
                  ref: inputRef,
                  type: 'text',
                  className: 'icv-input',
                  style: { height: '26px', fontSize: '12px', flex: '1 1 240px', minWidth: '160px' },
                  value: typing.value,
                  placeholder: t('annotate.textPlaceholder'),
                  onChange: (event) =>
                    setTyping((current) => (current === null ? current : { ...current, value: event.target.value })),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      commitTyping()
                    } else if (event.key === 'Escape') {
                      // The dialog's own Escape handler stands down while this
                      // box is open, so the key cancels the label only.
                      event.preventDefault()
                      event.stopPropagation()
                      cancelTyping()
                    }
                  },
                }),
                h(
                  Button,
                  { small: true, primary: true, disabled: typing.value.trim() === '', onClick: commitTyping },
                  t('action.apply'),
                ),
                h(Button, { small: true, ghost: true, onClick: cancelTyping }, t('action.cancel')),
              ),
          h(
            'div',
            { className: 'icv-annotate-bar' },
            ...tools.map((entry) =>
              h(
                'button',
                {
                  key: entry.id,
                  type: 'button',
                  className: 'icv-annotate-tool',
                  'data-active': tool === entry.id ? 'true' : 'false',
                  title: entry.label,
                  onClick: () => chooseTool(entry.id),
                },
                h(Icon, { name: entry.icon, size: 14 }),
                h('span', null, entry.label),
              ),
            ),
            h('span', { className: 'icv-annotate-sep' }),
            ...colors.map((value) =>
              h('button', {
                key: value,
                type: 'button',
                className: 'icv-annotate-color',
                'data-active': color === value ? 'true' : 'false',
                style: { background: value },
                title: value,
                onClick: () => setColor(value),
              }),
            ),
            h('input', {
              type: 'range',
              min: '2',
              max: '48',
              value: String(selectedItem === null ? size : selectedItem.size),
              className: 'icv-annotate-size',
              title: t('annotate.sizeWheel'),
              onChange: (event) => setMarkSize(event.target.value),
              onWheel: (event) => {
                event.preventDefault()
                setMarkSize((selectedItem === null ? size : selectedItem.size) + (event.deltaY < 0 ? 1 : -1))
              },
            }),
            h('span', { className: 'icv-annotate-size-num' }, String(selectedItem === null ? size : selectedItem.size)),
          ),
          h(
            'div',
            { className: 'icv-modal-foot' },
            h('span', { className: 'icv-annotate-hint' }, saving ? t('status.saving') : t('annotate.hint')),
            h('div', { className: 'icv-spacer' }),
            h(
              Button,
              {
                ghost: true,
                disabled: items.length === 0 || saving,
                onClick: () => {
                  setSelected(null)
                  setTyping(null)
                  setItems((current) => current.slice(0, -1))
                },
              },
              t('annotate.undo'),
            ),
            h(
              Button,
              {
                ghost: true,
                disabled: items.length === 0 || saving,
                onClick: () => {
                  setSelected(null)
                  setTyping(null)
                  setItems([])
                },
              },
              t('annotate.clear'),
            ),
            h(
              Button,
              { icon: 'check', primary: true, disabled: saving || !ready || items.length === 0, onClick: () => void finish() },
              t('annotate.done'),
            ),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Cropper
     * ------------------------------------------------------------------ */

    const CROP_RATIOS = [
      { id: 'free', value: 0 },
      { id: '1:1', value: 1 },
      { id: '4:3', value: 4 / 3 },
      { id: '3:4', value: 3 / 4 },
      { id: '16:9', value: 16 / 9 },
      { id: '9:16', value: 9 / 16 },
      { id: '3:2', value: 3 / 2 },
      { id: '2:3', value: 2 / 3 },
      { id: '2:1', value: 2 },
      { id: '1:2', value: 1 / 2 },
      { id: '21:9', value: 21 / 9 },
    ]

    function Cropper({ node, t, onClose, onApply }) {
      const imgRef = useRef(null)
      const [box, setBox] = useState({ width: 0, height: 0 })
      const [rect, setRect] = useState({ x: 0, y: 0, w: 0, h: 0 })
      const [ratio, setRatio] = useState(0)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const rectRef = useRef(rect)
      rectRef.current = rect
      const boxRef = useRef(box)
      boxRef.current = box

      useEffect(() => {
        const image = imgRef.current
        if (image === null) return
        const apply = () => {
          const width = image.clientWidth
          const height = image.clientHeight
          if (width === 0 || height === 0) return
          setBox({ width, height })
          setRect({ x: 0, y: 0, w: width, h: height })
        }
        if (image.complete) apply()
        else image.addEventListener('load', apply, { once: true })
        const observer = new ResizeObserver(apply)
        observer.observe(image)
        return () => observer.disconnect()
      }, [node.assetId])

      const settle = (next, bounds, locked) => {
        const min = 16
        let w = clamp(next.w, min, bounds.width)
        let h = clamp(next.h, min, bounds.height)
        if (locked > 0) {
          if (w / h > locked) w = h * locked
          else h = w / locked
          if (w > bounds.width) {
            w = bounds.width
            h = w / locked
          }
          if (h > bounds.height) {
            h = bounds.height
            w = h * locked
          }
        }
        const x = clamp(next.x, 0, Math.max(0, bounds.width - w))
        const y = clamp(next.y, 0, Math.max(0, bounds.height - h))
        return { x, y, w, h }
      }

      const beginDrag = (event, mode) => {
        event.preventDefault()
        event.stopPropagation()
        const bounds = boxRef.current
        const start = rectRef.current
        const startX = event.clientX
        const startY = event.clientY
        const locked = ratio
        const move = (moveEvent) => {
          const dx = moveEvent.clientX - startX
          const dy = moveEvent.clientY - startY
          const next = { ...start }
          if (mode === 'move') {
            next.x = start.x + dx
            next.y = start.y + dy
          } else {
            if (mode.includes('e')) next.w = start.w + dx
            if (mode.includes('s')) next.h = start.h + dy
            if (mode.includes('w')) {
              next.w = start.w - dx
              next.x = start.x + dx
            }
            if (mode.includes('n')) {
              next.h = start.h - dy
              next.y = start.y + dy
            }
            if (locked > 0) {
              // Corner handles change both edges, so drive the ratio from
              // whichever axis actually moved rather than from a single edge.
              if (mode.includes('e') || mode.includes('w')) {
                next.h = next.w / locked
                if (mode.includes('n')) next.y = start.y + (start.h - next.h)
              } else {
                next.w = next.h * locked
                if (mode.includes('w')) next.x = start.x + (start.w - next.w)
              }
            }
          }
          setRect(settle(next, bounds, locked))
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const chooseRatio = (value) => {
        setRatio(value)
        const bounds = boxRef.current
        if (value === 0) {
          setRect(settle(rectRef.current, bounds, 0))
          return
        }
        let w = bounds.width
        let h = w / value
        if (h > bounds.height) {
          h = bounds.height
          w = h * value
        }
        setRect({ x: (bounds.width - w) / 2, y: (bounds.height - h) / 2, w, h })
      }

      const apply = async () => {
        setBusy(true)
        setError('')
        try {
          const image = imgRef.current
          const bounds = boxRef.current
          if (image === null || bounds.width === 0) throw new Error('图片尚未加载')
          const current = rectRef.current
          const scaleX = image.naturalWidth / bounds.width
          const scaleY = image.naturalHeight / bounds.height
          const sx = Math.round(current.x * scaleX)
          const sy = Math.round(current.y * scaleY)
          const sw = Math.max(1, Math.round(current.w * scaleX))
          const sh = Math.max(1, Math.round(current.h * scaleY))
          const canvas = document.createElement('canvas')
          canvas.width = sw
          canvas.height = sh
          const context = canvas.getContext('2d')
          if (context === null) throw new Error('浏览器不支持 canvas 2d')
          context.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh)
          const blob = await new Promise((resolve, reject) => {
            canvas.toBlob((value) => (value === null ? reject(new Error('裁切结果为空')) : resolve(value)), 'image/png')
          })
          await onApply(blob)
          onClose()
        } catch (caught) {
          setError(errText(caught))
        } finally {
          setBusy(false)
        }
      }

      const handles = [
        ['nw', { left: -6, top: -6, cursor: 'nwse-resize' }],
        ['n', { left: 'calc(50% - 6px)', top: -6, cursor: 'ns-resize' }],
        ['ne', { right: -6, top: -6, cursor: 'nesw-resize' }],
        ['e', { right: -6, top: 'calc(50% - 6px)', cursor: 'ew-resize' }],
        ['se', { right: -6, bottom: -6, cursor: 'nwse-resize' }],
        ['s', { left: 'calc(50% - 6px)', bottom: -6, cursor: 'ns-resize' }],
        ['sw', { left: -6, bottom: -6, cursor: 'nesw-resize' }],
        ['w', { left: -6, top: 'calc(50% - 6px)', cursor: 'ew-resize' }],
      ]

      const naturalWidth = imgRef.current?.naturalWidth ?? 0
      const naturalHeight = imgRef.current?.naturalHeight ?? 0
      const outputWidth = box.width === 0 ? 0 : Math.round((rect.w / box.width) * naturalWidth)
      const outputHeight = box.height === 0 ? 0 : Math.round((rect.h / box.height) * naturalHeight)

      const shades = [
        { left: 0, top: 0, width: '100%', height: rect.y },
        { left: 0, top: rect.y + rect.h, width: '100%', height: Math.max(0, box.height - rect.y - rect.h) },
        { left: 0, top: rect.y, width: rect.x, height: rect.h },
        { left: rect.x + rect.w, top: rect.y, width: Math.max(0, box.width - rect.x - rect.w), height: rect.h },
      ]

      return h(
        Overlay,
        { label: t('crop.title'), onClose },
        h(
          'div',
          { className: 'icv-modal' },
          h(
            'div',
            { className: 'icv-modal-head' },
            h(Icon, { name: 'crop' }),
            h('span', null, t('crop.title')),
            h('div', { className: 'icv-spacer' }),
            error === '' ? null : h('span', { className: 'icv-chip icv-chip-error' }, error),
          ),
          h(
            'div',
            { className: 'icv-modal-body' },
            h(
              'div',
              { className: 'icv-row' },
              h('span', { className: 'icv-mono' }, t('crop.ratio')),
              ...CROP_RATIOS.map((entry) =>
                h(
                  'button',
                  {
                    key: entry.id,
                    type: 'button',
                    className: `icv-btn${ratio === entry.value ? ' icv-btn-primary' : ' icv-btn-ghost'}`,
                    style: { height: '24px', padding: '0 8px', fontSize: '11px' },
                    onClick: () => chooseRatio(entry.value),
                  },
                  entry.label ?? (entry.id === 'free' ? t('crop.free') : entry.id),
                ),
              ),
            ),
            h(
              'div',
              { className: 'icv-crop-stage' },
              h('img', { ref: imgRef, src: assetUrl(node.assetId), alt: '', draggable: false }),
              ...shades.map((style, index) => h('div', { key: `s${String(index)}`, className: 'icv-crop-shade', style })),
              h(
                'div',
                {
                  className: 'icv-crop-rect',
                  style: { left: rect.x, top: rect.y, width: rect.w, height: rect.h },
                  onPointerDown: (event) => beginDrag(event, 'move'),
                },
                h('div', { className: 'icv-crop-grid' }),
                ...handles.map(([mode, style]) =>
                  h('div', {
                    key: mode,
                    className: 'icv-crop-handle',
                    style,
                    onPointerDown: (event) => beginDrag(event, mode),
                  }),
                ),
              ),
            ),
          ),
          h(
            'div',
            { className: 'icv-modal-foot' },
            h('span', { className: 'icv-mono' }, `${t('crop.size')} ${String(outputWidth)} × ${String(outputHeight)} px`),
            h('div', { className: 'icv-spacer' }),
            h(Button, { ghost: true, onClick: () => chooseRatio(0) }, t('crop.reset')),
            h(Button, { ghost: true, onClick: onClose }, t('action.cancel')),
            h(
              Button,
              { primary: true, icon: 'crop', onClick: apply, disabled: busy || box.width === 0 },
              busy ? t('status.saving') : t('crop.apply'),
            ),
          ),
        ),
      )
    }

    function VipDialog({ t, onClose, onUnlocked }) {
      const [password, setPassword] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const inputRef = useRef(null)

      useEffect(() => {
        const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
        return () => window.clearTimeout(timer)
      }, [])

      const submit = async () => {
        if (busy) return
        if (password.trim() === '') {
          setError(t('vip.empty'))
          inputRef.current?.focus()
          return
        }
        setBusy(true)
        setError('')
        try {
          const answer = await requestJson('/vip', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password }),
          })
          if (answer?.unlocked === true) {
            setPassword('')
            onUnlocked()
            return
          }
          setError(t('vip.wrong'))
          inputRef.current?.focus()
          inputRef.current?.select?.()
        } catch (caught) {
          setError(errText(caught))
        } finally {
          setBusy(false)
        }
      }

      return h(
        Overlay,
        { label: t('vip.title'), onClose },
        h(
          'div',
          { className: 'icv-modal icv-vip-modal' },
          h(
            'div',
            { className: 'icv-modal-head' },
            h('span', { className: 'icv-vip-ink', style: { fontSize: '18px', lineHeight: 1.2 } }, 'VIP'),
            h('div', { className: 'icv-spacer' }),
            h(IconButton, { name: 'close', title: t('action.close'), onClick: onClose }),
          ),
          h(
            'div',
            { className: 'icv-modal-body' },
            h(
              'div',
              { className: 'icv-vip-field' },
              h('label', { htmlFor: 'icv-vip-password', className: 'icv-vip-label' }, t('vip.passwordLabel')),
              h(
                'div',
                { className: 'icv-vip-shell' },
                h('input', {
                  ref: inputRef,
                  id: 'icv-vip-password',
                  className: 'icv-vip-input',
                  type: 'password',
                  value: password,
                  placeholder: t('vip.placeholder'),
                  autoComplete: 'off',
                  autoCapitalize: 'off',
                  autoCorrect: 'off',
                  spellCheck: false,
                  disabled: busy,
                  onChange: (event) => {
                    setPassword(event.target.value)
                    if (error !== '') setError('')
                  },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void submit()
                    }
                  },
                }),
              ),
              error === '' ? null : h('span', { className: 'icv-chip icv-chip-error', role: 'alert' }, error),
            ),
          ),
          h(
            'div',
            { className: 'icv-modal-foot' },
            h('div', { className: 'icv-spacer' }),
            h(Button, { ghost: true, onClick: onClose }, t('action.cancel')),
            h(VipConfirmButton, { label: t('vip.confirm'), disabled: busy, onClick: () => void submit() }),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Settings
     * ------------------------------------------------------------------ */

﻿    function SettingsDialog({ settings, t, onClose, onSaved, showPrices, onTogglePrices }) {
      const [baseUrl, setBaseUrl] = useState(settings.baseUrl ?? '')
      const [baseUrlUnlocked, setBaseUrlUnlocked] = useState(false)
      const [apiKey, setApiKey] = useState('')
      const [generationQuality, setGenerationQuality] = useState(
        RESOLUTIONS.includes(settings.generationQuality) ? settings.generationQuality : DEFAULT_GENERATION_QUALITY,
      )
      const [busy, setBusy] = useState(false)
      const [message, setMessage] = useState('')
      const [error, setError] = useState('')
      const [folderError, setFolderError] = useState('')
      const [folderBusy, setFolderBusy] = useState(false)
      const [folderName, setFolderName] = useState(() =>
        window.GeasyFiles !== undefined ? window.GeasyFiles.state().name : '',
      )

      useEffect(() => {
        if (window.GeasyFiles === undefined) return undefined
        return window.GeasyFiles.subscribe((next) => setFolderName(next.name || ''))
      }, [])

      const put = async (body, closeAfter = false) => {
        setBusy(true)
        setError('')
        setMessage('')
        try {
          const next = await requestJson('/settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          setApiKey('')
          onSaved(next)
          if (closeAfter) {
            onClose()
          } else {
            setMessage(t('settings.saved'))
          }
        } catch (caught) {
          setError(errText(caught))
        } finally {
          setBusy(false)
        }
      }

      const chooseFolder = async () => {
        setFolderError('')
        setFolderBusy(true)
        try {
          await window.GeasyFiles.pickDirectory()
          await window.GeasyDB.requestPersistence()
        } catch (caught) {
          if (caught?.name !== 'AbortError') setFolderError(errText(caught))
        } finally {
          setFolderBusy(false)
        }
      }

      return h(
        Overlay,
        { label: t('settings.title'), onClose },
        h(
          'div',
          { className: 'icv-modal', style: { width: 'min(480px, 94vw)' } },
          h(
            'div',
            { className: 'icv-modal-head' },
            h(Icon, { name: 'gear' }),
            h('span', null, t('settings.title')),
            h('div', { className: 'icv-spacer' }),
            h(
              'div',
              { className: 'icv-settings-status' },
              h(
                'span',
                {
                  className: `icv-provider-status ${settings.hasKey ? 'is-ok' : 'is-error'}`,
                  title: settings.hasKey ? t('label.keyConfigured') : t('label.keyMissing'),
                  'data-provider-status': settings.hasKey ? 'ok' : 'error',
                },
                settings.hasKey ? h('span', { className: 'icv-provider-name' }, settings.providerName || 'API') : null,
                h('span', { className: 'icv-status-dot', 'aria-hidden': true }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'icv-icon-btn icv-price-eye',
                  title: showPrices ? t('settings.hidePrices') : t('settings.showPrices'),
                  'aria-label': showPrices ? t('settings.hidePrices') : t('settings.showPrices'),
                  'aria-pressed': showPrices,
                  'data-prices-visible': showPrices ? 'true' : 'false',
                  onClick: () => onTogglePrices?.(),
                },
                h(Icon, { name: showPrices ? 'eye' : 'eyeOff' }),
              ),
            ),
            h(IconButton, { name: 'close', title: t('action.close'), onClick: onClose }),
          ),
          h(
            'div',
            { className: 'icv-modal-body' },
            h(
              'div',
              { className: 'icv-field' },
              h('label', { htmlFor: 'icv-base-url' }, t('label.baseUrl')),
              h(
                'div',
                { className: 'icv-input-wrap' },
                h('input', {
                  id: 'icv-base-url',
                  className: 'icv-input',
                  value: baseUrl,
                  spellCheck: false,
                  disabled: !baseUrlUnlocked,
                  'data-base-url-locked': baseUrlUnlocked ? 'false' : 'true',
                  onChange: (event) => setBaseUrl(event.target.value),
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'icv-input-lock',
                    title: baseUrlUnlocked ? t('settings.lockBaseUrl') : t('settings.unlockBaseUrl'),
                    'aria-label': baseUrlUnlocked ? t('settings.lockBaseUrl') : t('settings.unlockBaseUrl'),
                    'aria-pressed': baseUrlUnlocked,
                    onClick: () => setBaseUrlUnlocked((unlocked) => !unlocked),
                  },
                  h(Icon, { name: baseUrlUnlocked ? 'unlock' : 'lock' }),
                ),
              ),
            ),
            h(
              'div',
              { className: 'icv-field' },
              h('label', { htmlFor: 'icv-api-key' }, t('label.apiKey')),
              h('input', {
                id: 'icv-api-key',
                className: 'icv-input',
                type: 'password',
                value: apiKey,
                placeholder: settings.hasKey ? (settings.keyMask ?? '') : '',
                autoComplete: 'off',
                onChange: (event) => setApiKey(event.target.value),
              }),
            ),
            h(
              'div',
              { className: 'icv-field' },
              h('label', { htmlFor: 'icv-generation-quality' }, t('label.generationQuality')),
              h(
                'select',
                {
                  id: 'icv-generation-quality',
                  className: 'icv-select',
                  style: { maxWidth: '100%' },
                  value: generationQuality,
                  onChange: (event) => setGenerationQuality(event.target.value),
                },
                ...RESOLUTIONS.map((tier) => h('option', { key: tier, value: tier }, tier)),
              ),
            ),
            h(
              'div',
              { className: 'icv-field' },
              h('label', null, t('settings.folderTitle')),
              h(Button, {
                ghost: true,
                disabled: folderBusy,
                onClick: () => void chooseFolder(),
                title: folderName || '',
              }, folderName ? `${t('settings.folderChoose')}（${folderName}）` : t('settings.folderChoose')),
              folderError === '' ? null : h('span', { className: 'icv-chip icv-chip-error' }, folderError),
            ),
          ),
          h(
            'div',
            { className: 'icv-modal-foot' },
            h(Button, {
              ghost: true,
              onClick: () => window.GeasyShowGuide?.(),
            }, t('settings.guide')),
            h(Button, {
              ghost: true,
              danger: true,
              onClick: () => put({ baseUrl, clearKey: true, apiKey: '' }),
              disabled: busy || !settings.hasKey,
            }, t('settings.clearKey')),
            h('div', { className: 'icv-spacer' }),
            message === '' ? null : h('span', { className: 'icv-chip icv-chip-ok' }, message),
            error === '' ? null : h('span', { className: 'icv-chip icv-chip-error' }, error),
            h(Button, { ghost: true, onClick: onClose }, t('action.cancel')),
            h(
              Button,
              {
                primary: true,
                icon: 'save',
                disabled: busy,
                onClick: () => {
                  const body = { baseUrl, generationQuality }
                  if (apiKey.trim() !== '') body.apiKey = apiKey.trim()
                  void put(body, true)
                },
              },
              busy ? t('status.saving') : t('settings.save'),
            ),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Asset actions
     * ------------------------------------------------------------------ */

    /**
     * Save one stored picture for the user.
     *
     * With a chosen local directory GeasyFiles writes there directly; otherwise
     * the browser's normal download is used. A directory that disappeared falls
     * back to a browser download rather than losing the save.
     */
    async function downloadAsset(assetId) {
      const response = await fetch(assetUrl(assetId))
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const blob = await response.blob()
      if (window.GeasyFiles !== undefined) {
        try {
          return await window.GeasyFiles.saveBlob(assetId, blob, { interactive: true })
        } catch (error) {
          console.warn('[Geasy canvas] 写入所选目录失败，改用浏览器下载：', error)
          window.GeasyFiles.browserDownload(assetId, blob)
          return { mode: 'download', name: assetId, warned: true }
        }
      }
      const anchor = document.createElement('a')
      anchor.href = URL.createObjectURL(blob)
      anchor.download = assetId
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(anchor.href), 4000)
      return { mode: 'download', name: assetId }
    }

    /**
     * Copy one stored picture to the clipboard, falling back to a download.
     *
     * Clipboard image writes need a secure context and user permission, so a
     * refusal downloads instead of silently doing nothing. Returns which one
     * happened, so the caller can say so.
     */
    async function copyAssetImage(assetId) {
      const source = assetUrl(assetId)
      try {
        const response = await fetch(source)
        const blob = await response.blob()
        const png = blob.type === 'image/png' ? blob : await convertToPng(blob)
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
        return 'copied'
      } catch {
        await downloadAsset(assetId)
        return 'downloaded'
      }
    }

    /** Copy the absolute URL of one stored asset. */
    async function copyAssetAddress(assetId) {
      try {
        await navigator.clipboard.writeText(new URL(assetUrl(assetId), window.location.origin).toString())
        return true
      } catch {
        return false
      }
    }

    /* ------------------------------------------------------------------ *
     * Image context menu
     * ------------------------------------------------------------------ */

    /**
     * The right-click menu on a finished picture.
     *
     * Fetches run against the content-addressed asset URL, so a menu action
     * never depends on the node still existing when it resolves.
     */
    function ImageMenu({ x, y, node, t, onClose, onPreview, onCrop, onGrid, onUpscale, onDelete, onNotice }) {
      const menuRef = useRef(null)
      const assetSrc = assetUrl(node.assetId)

      useEffect(() => {
        const onPointer = (event) => {
          if (menuRef.current !== null && !menuRef.current.contains(event.target)) onClose()
        }
        const onKey = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('pointerdown', onPointer, true)
          window.removeEventListener('keydown', onKey)
        }
      }, [onClose])

      const download = () => {
        onClose()
        void downloadAsset(node.assetId).catch((error) => onNotice(`${t('error.saveImage')}：${errText(error)}`))
      }

      /**
       * Copy the decoded pixels.
       *
       * Clipboard image writes need a secure context and user permission, so a
       * refusal falls back to downloading rather than silently doing nothing.
       */
      const copyImage = async () => {
        try {
          const response = await fetch(assetSrc)
          const blob = await response.blob()
          const png = blob.type === 'image/png' ? blob : await convertToPng(blob)
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
          onNotice(t('notice.copied'))
        } catch {
          onNotice(t('notice.copyFailed'))
          try {
            await downloadAsset(node.assetId)
          } catch {
            // The notice above already tells the user the copy failed.
          }
        }
        onClose()
      }

      const copyAddress = async () => {
        try {
          await navigator.clipboard.writeText(new URL(assetSrc, window.location.origin).toString())
          onNotice(t('notice.copied'))
        } catch {
          onNotice(t('notice.copyFailed'))
        }
        onClose()
      }

      const items = [
        { key: 'preview', label: t('action.preview'), icon: 'image', run: () => onPreview(node) },
        { key: 'download', label: t('action.download'), icon: 'save', run: download },
        { key: 'copyImage', label: t('action.copy'), icon: 'copy', run: copyImage },
        ...(window.GeasyHost === undefined ? [{ key: 'copyLink', label: t('action.copyLink'), icon: 'link', run: copyAddress }] : []),
        { key: 'crop', label: t('action.crop'), icon: 'crop', run: () => onCrop(node) },
        { key: 'grid', label: t('grid.title'), icon: 'grid', run: () => onGrid(node) },
        { key: 'upscale', label: t('upscale.title'), icon: 'upscale', run: () => onUpscale(node) },
        { key: 'delete', label: t('action.delete'), icon: 'close', danger: true, hint: 'Del', run: () => onDelete(node.id) },
      ]

      return h(
        'div',
        {
          ref: menuRef,
          className: 'icv-ctxmenu',
          style: { left: `${String(x)}px`, top: `${String(y)}px` },
          role: 'menu',
          'aria-label': t('action.preview'),
          onPointerDown: (event) => event.stopPropagation(),
          onContextMenu: (event) => event.preventDefault(),
        },
        ...items.map((item, index) =>
          h(
            'div',
            { key: item.key },
            item.key === 'delete' ? h('div', { className: 'icv-ctxmenu-sep' }) : null,
            h(
              'button',
              {
                type: 'button',
                role: 'menuitem',
                className: `icv-ctxmenu-item${item.danger ? ' icv-ctxmenu-danger' : ''}`,
                autoFocus: index === 0,
                onClick: () => {
                  item.run()
                  if (item.key !== 'copyImage' && item.key !== 'copyLink' && item.key !== 'download') onClose()
                },
              },
              h(Icon, { name: item.icon, size: 14 }),
              h('span', { style: { flex: 1 } }, item.label),
              item.hint === undefined ? null : h('span', { className: 'icv-ctxmenu-hint' }, item.hint),
            ),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Grid slicing
     * ------------------------------------------------------------------ */

    /**
     * The grid shapes offered when slicing a picture.
     *
     * Rows and columns rather than a pixel size: the tiles are cut on the
     * picture's own pixels, so a 1024x1024 board sliced 3x3 gives nine tiles of
     * roughly 341px and a 4x4 gives sixteen, without the user doing arithmetic.
     */
    const GRID_PRESETS = [
      { id: '2x2', rows: 2, cols: 2 },
      { id: '3x3', rows: 3, cols: 3 },
      { id: '4x4', rows: 4, cols: 4 },
      { id: '2x3', rows: 2, cols: 3 },
      { id: '3x2', rows: 3, cols: 2 },
      { id: '1x2', rows: 1, cols: 2 },
      { id: '2x1', rows: 2, cols: 1 },
    ]

    /**
     * The rectangles one picture is cut into.
     *
     * Edges are rounded rather than each tile being computed from a fixed size,
     * so the last row and column reach the true edge of the picture however
     * unevenly the pixels divide. Tiles are never zero-sized even on a picture
     * narrower than the grid, which keeps the canvas API happy.
     */
    function gridRects(width, height, rows, cols) {
      const safeRows = Math.max(1, Math.min(12, Math.round(rows)))
      const safeCols = Math.max(1, Math.min(12, Math.round(cols)))
      const rects = []
      for (let row = 0; row < safeRows; row += 1) {
        const top = Math.round((row * height) / safeRows)
        const bottom = Math.round(((row + 1) * height) / safeRows)
        for (let col = 0; col < safeCols; col += 1) {
          const left = Math.round((col * width) / safeCols)
          const right = Math.round(((col + 1) * width) / safeCols)
          rects.push({
            row,
            col,
            x: left,
            y: top,
            w: Math.max(1, right - left),
            h: Math.max(1, bottom - top),
          })
        }
      }
      return rects
    }

    /**
     * Cut a picture into grid tiles.
     *
     * Returns the tiles as PNG blobs plus the label each one should carry
     * ("图片 2-1" reads as row 2, column 1, the order a reader scans a grid).
     * One canvas is reused for every tile: allocating one per cut on a 4x4
     * would ask the browser for sixteen full-size buffers at once.
     */
    async function sliceIntoGrid(image, rows, cols) {
      const width = image?.naturalWidth ?? 0
      const height = image?.naturalHeight ?? 0
      if (width === 0 || height === 0) throw new Error('图片尚未加载')
      const rects = gridRects(width, height, rows, cols)
      const tiles = []
      for (const rect of rects) {
        const canvas = document.createElement('canvas')
        canvas.width = rect.w
        canvas.height = rect.h
        const ctx = canvas.getContext('2d')
        if (ctx === null) throw new Error('浏览器不支持 canvas 2d')
        ctx.drawImage(image, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h)
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
        if (blob === null) throw new Error('切片编码失败')
        tiles.push({ row: rect.row, col: rect.col, width: rect.w, height: rect.h, blob })
      }
      return tiles
    }

    /**
     * A short grid dialog: pick a shape, see how many tiles it makes.
     *
     * Kept separate from the crop dialog because slicing produces many cards
     * rather than replacing one, and the two intentions should not share a
     * control that looks the same but destroys different things.
     */
    function GridDialog({ node, t, onClose, onApply }) {
      const imageRef = useRef(null)
      const [preset, setPreset] = useState('3x3')
      const [rows, setRows] = useState(3)
      const [cols, setCols] = useState(3)
      const [custom, setCustom] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [size, setSize] = useState({ width: 0, height: 0 })

      useEffect(() => {
        const image = imageRef.current
        if (image === null) return
        const read = () => {
          // A picture that is already cached reports zero until it has decoded;
          // reading on the spot keeps the dialog usable either way.
          if (image.naturalWidth > 0) setSize({ width: image.naturalWidth, height: image.naturalHeight })
        }
        read()
        if (image.complete) return undefined
        image.addEventListener('load', read)
        return () => image.removeEventListener('load', read)
      }, [node.assetId, preset])

      const choose = (entry) => {
        setPreset(entry.id)
        setCustom(false)
        setRows(entry.rows)
        setCols(entry.cols)
      }

      const apply = async () => {
        const image = imageRef.current
        if (image === null || busy) return
        setBusy(true)
        setError('')
        try {
          const tiles = await sliceIntoGrid(image, rows, cols)
          await onApply(tiles, { rows, cols })
          onClose()
        } catch (caught) {
          setError(errText(caught))
        } finally {
          setBusy(false)
        }
      }

      const total = Math.max(1, rows) * Math.max(1, cols)

      return h(
        Overlay,
        { label: t('grid.title'), onClose },
        h(
          'div',
          { className: 'icv-modal' },
          h(
            'div',
            { className: 'icv-modal-head' },
            h(Icon, { name: 'grid', size: 14 }),
            h('span', null, t('grid.title')),
            h('div', { className: 'icv-spacer' }),
            error === '' ? null : h('span', { className: 'icv-chip icv-chip-error' }, error),
          ),
          h(
            'div',
            { className: 'icv-modal-body' },
            h(
              'div',
              { className: 'icv-crop-stage' },
              h('img', { ref: imageRef, src: assetUrl(node.assetId), alt: '', draggable: false }),
            ),
            h(
              'div',
              { className: 'icv-row' },
              h('span', { className: 'icv-mono' }, `${String(size.width)} × ${String(size.height)}`),
              h('span', { className: 'icv-spacer' }),
              h('span', { className: 'icv-mono' }, `${t('grid.tiles')} ${String(total)}`),
            ),
            h(
              'div',
              { className: 'icv-row' },
              ...GRID_PRESETS.map((entry) =>
                h(
                  'button',
                  {
                    key: entry.id,
                    type: 'button',
                    className: `icv-btn${!custom && preset === entry.id ? ' icv-btn-primary' : ' icv-btn-ghost'}`,
                    style: { height: '24px', padding: '0 8px', fontSize: '11px' },
                    onClick: () => choose(entry),
                  },
                  `${String(entry.rows)}×${String(entry.cols)}`,
                ),
              ),
            ),
            h(
              'div',
              { className: 'icv-row' },
              h('span', { className: 'icv-mono' }, t('grid.custom')),
              h('input', {
                type: 'number',
                min: '1',
                max: '8',
                value: String(rows),
                className: 'icv-input',
                style: { width: '64px', height: '24px' },
                onChange: (event) => {
                  setCustom(true)
                  setRows(clamp(Number(event.target.value) || 1, 1, 8))
                },
              }),
              h('span', { className: 'icv-mono' }, '×'),
              h('input', {
                type: 'number',
                min: '1',
                max: '8',
                value: String(cols),
                className: 'icv-input',
                style: { width: '64px', height: '24px' },
                onChange: (event) => {
                  setCustom(true)
                  setCols(clamp(Number(event.target.value) || 1, 1, 8))
                },
              }),
            ),
          ),
          h(
            'div',
            { className: 'icv-modal-foot' },
            h('span', { className: 'icv-mono' }, t('grid.note')),
            h('div', { className: 'icv-spacer' }),
            h(Button, { ghost: true, onClick: onClose }, t('action.cancel')),
            h(
              Button,
              { primary: true, icon: 'grid', onClick: apply, disabled: busy || size.width === 0 },
              busy ? t('status.saving') : t('grid.apply'),
            ),
          ),
        ),
      )
    }

    /** Re-encode any stored picture as PNG so the clipboard accepts it. */
    async function convertToPng(blob) {
      const url = URL.createObjectURL(blob)
      try {
        const image = await new Promise((resolve, reject) => {
          const probe = new Image()
          probe.onload = () => resolve(probe)
          probe.onerror = () => reject(new Error('decode failed'))
          probe.src = url
        })
        const canvas = document.createElement('canvas')
        canvas.width = image.naturalWidth
        canvas.height = image.naturalHeight
        const context = canvas.getContext('2d')
        context.drawImage(image, 0, 0)
        return await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
      } finally {
        URL.revokeObjectURL(url)
      }
    }

    /* ------------------------------------------------------------------ *
     * Upscale confirmation
     * ------------------------------------------------------------------ */

    /**
     * "This will cost about ¥0.38 — go ahead?"
     *
     * Upscaling spends money and creates a card, so it asks first. The wording
     * names the cost rather than the mechanics: that is the part a person
     * actually has to decide about.
     */
    function UpscaleDialog({ t, target, onCancel, onConfirm }) {
      return h(
        Overlay,
        { label: t('upscale.title'), onClose: onCancel },
        h(
          'div',
          { className: 'icv-modal', style: { width: 'min(420px, 92vw)' } },
          h(
            'div',
            { className: 'icv-modal-head' },
            h(Icon, { name: 'upscale', size: 14 }),
            h('span', null, t('upscale.title')),
          ),
          h(
            'div',
            { className: 'icv-modal-body' },
            h('p', { className: 'icv-type', style: { margin: 0 } }, t('upscale.confirm')),
          ),
          h(
            'div',
            { className: 'icv-modal-foot' },
            h('div', { className: 'icv-spacer' }),
            h(Button, { ghost: true, onClick: onCancel }, t('action.cancel')),
            h(Button, { primary: true, icon: 'upscale', onClick: onConfirm }, t('upscale.apply')),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Confirm
     * ------------------------------------------------------------------ */

    function ConfirmDialog({ title, body, t, onCancel, onConfirm }) {
      return h(
        Overlay,
        { label: title, onClose: onCancel },
        h(
          'div',
          { className: 'icv-modal', style: { width: 'min(400px, 92vw)' } },
          h('div', { className: 'icv-modal-head' }, h(Icon, { name: 'close' }), h('span', null, title)),
          h('div', { className: 'icv-modal-body' }, h('p', { className: 'icv-type', style: { margin: 0 } }, body)),
          h(
            'div',
            { className: 'icv-modal-foot' },
            h('div', { className: 'icv-spacer' }),
            h(Button, { ghost: true, onClick: onCancel }, t('action.cancel')),
            h(Button, { primary: true, danger: true, onClick: onConfirm }, t('action.delete')),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Canvas menu for adding nodes and managing groups
     * ------------------------------------------------------------------ */

    function AddNodeMenu({ x, y, t, source, groupId, selectionSize, onPick, onClose }) {
      const [query, setQuery] = useState('')
      const menuRef = useRef(null)
      const inputRef = useRef(null)

      const items = useMemo(
        () => canvasMenuItems(t, source, groupId, selectionSize),
        [t, source, groupId, selectionSize],
      )
      const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase()
        if (needle === '') return items
        return items.filter((item) => item.label.toLowerCase().includes(needle))
      }, [items, query])

      React.useLayoutEffect(() => {
        const menu = menuRef.current
        const stage = menu.parentElement
        const place = () => {
          menu.style.left = `${clamp(x, 8, Math.max(8, stage.clientWidth - menu.offsetWidth - 8))}px`
          menu.style.top = `${clamp(y, 8, Math.max(8, stage.clientHeight - menu.offsetHeight - 8))}px`
        }
        place()
        const observer = new ResizeObserver(place)
        observer.observe(stage)
        return () => observer.disconnect()
      }, [x, y, items])

      useEffect(() => {
        inputRef.current?.focus({ preventScroll: true })
        const onPointer = (event) => {
          if (menuRef.current !== null && !menuRef.current.contains(event.target)) onClose()
        }
        const onKey = (event) => {
          if (event.key === 'Escape') {
            menuRef.current?.parentElement?.focus({ preventScroll: true })
            onClose()
          }
        }
        // Capture so the stage's own pointer-down pan does not close first.
        window.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('pointerdown', onPointer, true)
          window.removeEventListener('keydown', onKey)
        }
      }, [onClose])

      const nodes = filtered.filter((item) => item.group === 'node')
      const material = filtered.filter((item) => item.group === 'material')
      const actions = filtered.filter((item) => item.group === 'action')
      const title = t(items[0]?.group === 'action' ? 'menu.canvas' : 'menu.title')

      const row = (item) =>
        h(
          'button',
          {
            type: 'button',
            key: item.id,
            className: 'icv-addmenu-item',
            onClick: () => onPick(item.id),
          },
          h(Icon, { name: item.icon, size: 17 }),
          h('span', null, item.label),
        )

      return h(
        'div',
        {
          ref: menuRef,
          className: 'icv-addmenu',
          role: 'menu',
          'aria-label': title,
          onPointerDown: (event) => event.stopPropagation(),
          onDoubleClick: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { className: 'icv-addmenu-head' },
          h('span', null, title),
          h('div', { className: 'icv-addmenu-search' }, h(Icon, { name: 'search', size: 14 })),
        ),
        h(
          'div',
          { className: 'icv-addmenu-search', style: { paddingBottom: '6px' } },
          h('input', {
            ref: inputRef,
            className: 'icv-input',
            value: query,
            placeholder: t('menu.search'),
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.nativeEvent.isComposing || event.key !== 'Enter') return
              event.preventDefault()
              const id = menuEnterItem(filtered, query)
              if (id) onPick(id)
            },
          }),
        ),
        ...actions.map(row),
        actions.length && nodes.length ? h('div', { className: 'icv-addmenu-sep' }) : null,
        nodes.length > 0 ? h('div', { className: 'icv-addmenu-group' }, t('action.addNode')) : null,
        ...nodes.map(row),
        material.length > 0 ? h('div', { className: 'icv-addmenu-sep' }) : null,
        material.length > 0 ? h('div', { className: 'icv-addmenu-group' }, t('menu.resources')) : null,
        ...material.map(row),
        filtered.length === 0 ? h('div', { className: 'icv-addmenu-empty' }, t('menu.none')) : null,
      )
    }

    /* ------------------------------------------------------------------ *
     * Reference picker (@ in the prompt)
     * ------------------------------------------------------------------ */

    function ReferencePicker({ candidates, t, onPick, onClose }) {
      const ref = useRef(null)
      useEffect(() => {
        const onPointer = (event) => {
          if (ref.current !== null && !ref.current.contains(event.target)) onClose()
        }
        const onKey = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('pointerdown', onPointer, true)
          window.removeEventListener('keydown', onKey)
        }
      }, [onClose])
      return h(
        'div',
        {
          ref,
          className: 'icv-refpop',
          style: { left: '8px', top: 'calc(100% - 4px)' },
          role: 'listbox',
          'aria-label': t('node.references'),
          onPointerDown: (event) => event.stopPropagation(),
        },
        candidates.length === 0
          ? h('div', { className: 'icv-addmenu-empty' }, t('menu.none'))
          : candidates.map((candidate) =>
              h(
                'button',
                {
                  type: 'button',
                  key: candidate.id,
                  className: 'icv-refpop-item',
                  onClick: () => onPick(candidate),
                },
                candidate.isText ? h(Icon, { name: candidate.kind, size: 18 }) : h('img', { className: 'icv-refpop-thumb', src: assetUrl(candidate.assetId), alt: '' }),
                h(
                  'span',
                  { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  candidate.label,
                  candidate.isText ? null : h('span', { className: 'icv-refpop-sub' }, ` · ${String(candidate.width ?? '')}×${String(candidate.height ?? '')}`),
                ),
              ),
            ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Prompt editor — the inline textarea and its expanded modal twin
     * ------------------------------------------------------------------ */

﻿    /** Controls for a video node: prompt, model, ratio, resolution and duration. */
    /** Controls for a video node: prompt, model, mode, ratio, resolution, duration and price. */
    function VideoEditor({ node, t, graph, options, references = [], onPatch, onGenerate, busy, showPrices }) {
      const models = Array.isArray(options) ? options : []
      const current = models.find((entry) => entry.value === node.model) ?? models[0] ?? null
      const currentValue = current?.value ?? (node.model ?? '')
      const choices = currentValue !== '' && !models.some((entry) => entry.value === currentValue)
        ? [...models, { value: currentValue, label: `${currentValue} · ${t('option.custom')}` }]
        : models
      const refs = Array.isArray(references) ? references : []
      const imageRefs = refs.filter((entry) => entry.isVideo !== true)
      const videoRefs = refs.filter((entry) => entry.isVideo === true)
      const [durations, setDurations] = useState({})
      const videoKey = videoRefs.map((entry) => `${entry.nodeId}:${entry.assetId}:${Number(entry.duration) || 0}`).join('|')

      useEffect(() => {
        let cancelled = false
        const known = {}
        const unknown = []
        for (const reference of videoRefs) {
          if (Number(reference.duration) > 0) known[reference.assetId] = Number(reference.duration)
          else unknown.push(reference)
        }
        setDurations(known)
        const cleanups = []
        for (const reference of unknown) {
          const video = document.createElement('video')
          const cleanup = () => {
            video.onloadedmetadata = null
            video.onerror = null
            video.removeAttribute('src')
            try { video.load() } catch { /* ignore */ }
          }
          const done = () => {
            if (!cancelled && Number.isFinite(video.duration) && video.duration > 0) {
              setDurations((currentDurations) => currentDurations[reference.assetId] ? currentDurations : { ...currentDurations, [reference.assetId]: video.duration })
            }
            cleanup()
          }
          video.preload = 'metadata'
          video.muted = true
          video.onloadedmetadata = done
          video.onerror = done
          video.src = assetUrl(reference.assetId)
          cleanups.push(cleanup)
        }
        return () => {
          cancelled = true
          for (const cleanup of cleanups) cleanup()
        }
      }, [videoKey])

      const seedance = current?.supportsVideoModes === true || /^seedance-/u.test(currentValue)
      const mode = seedance ? videoModeOf(node, refs) : null
      const frameMode = seedance && (mode === 'first_frame' || mode === 'first_last')
      const resolutions = current?.resolutions?.length ? current.resolutions : ['720p']
      const ratios = current?.ratios?.length ? current.ratios : ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3']
      const resolution = resolutions.includes(node.resolution) ? node.resolution : resolutions[0]
      const ratio = frameMode
        ? 'auto'
        : (node.ratio === 'auto' || ratios.includes(node.ratio)
            ? node.ratio
            : (ratios.includes('16:9') ? '16:9' : ratios[0]))
      const durationMin = current?.durationMin ?? 1
      const durationMax = current?.durationMax ?? 15
      const seconds = clamp(Number(node.seconds) || current?.defaultDuration || 5, durationMin, durationMax)
      const linked = graph.linked(node.id)

      let modeIssue = ''
      let modeHint = ''
      if (seedance) {
        modeHint = t(`videoMode.${mode}Hint`)
        const imageLimit = /^seedance-2[.-]5-/u.test(currentValue) ? 30 : 9
        if (mode === 'first_frame' && (imageRefs.length < 1 || videoRefs.length > 0)) modeIssue = t('videoMode.needOneImage')
        else if (mode === 'first_last' && (imageRefs.length < 2 || videoRefs.length > 0)) modeIssue = t('videoMode.needTwoImages')
        else if (mode === 'reference') {
          if (refs.length === 0) modeIssue = t('videoMode.needMedia')
          else if (videoRefs.length > 1) modeIssue = t('videoMode.oneVideo')
          else if (imageRefs.length > imageLimit) modeIssue = t('videoMode.tooManyImages', { n: String(imageLimit) })
          else if (videoRefs.length === 1 && !(durations[videoRefs[0].assetId] > 0)) modeIssue = t('videoMode.readingVideo')
        }
      }

      const pricedNode = {
        ...node,
        videoMode: seedance ? mode : node.videoMode,
        seconds,
        resolution,
        ratio,
      }
      const estimate = videoPriceFor(current, currentValue, pricedNode, refs, durations)
      const actionLabel = hasVideoTitle(node) ? t('action.regenerate') : t('action.generate')
      const buttonLabel = estimate !== null && modeIssue === ''
        ? `${estimate.label} ${actionLabel}`
        : actionLabel

      const changeModel = (event) => {
        const value = event.target.value
        const next = models.find((entry) => entry.value === value)
        const nextMode = next?.supportsVideoModes === true ? videoModeOf(node, refs) : undefined
        onPatch(node.id, {
          model: value,
          resolution: next?.resolutions?.[0] ?? '',
          ratio: nextMode === 'first_frame' || nextMode === 'first_last'
            ? 'auto'
            : (node.ratio === 'auto' || (next?.ratios ?? []).includes(node.ratio) ? node.ratio : '16:9'),
          seconds: clamp(Number(node.seconds) || 5, next?.durationMin ?? 1, next?.durationMax ?? 15),
          videoMode: nextMode,
        })
      }
      const changeMode = (event) => {
        const next = event.target.value
        onPatch(node.id, {
          videoMode: next,
          ...(next === 'first_frame' || next === 'first_last' ? { ratio: 'auto' } : {}),
        })
      }

      return h(
        'div',
        null,
        linked ? h('div', { className: 'icv-linked' },
          h('div', { className: 'icv-text-caption' }, t('text.linked', { n: graph.inputs(node.id).length })),
          h('textarea', { className: 'icv-text', readOnly: true, value: linked, rows: 2, 'aria-label': t('text.linked', { n: graph.inputs(node.id).length }), onKeyDown: (event) => event.stopPropagation() }),
        ) : null,
        h(
          'div',
          { className: 'icv-prompt-wrap' },
          h('textarea', {
            className: 'icv-prompt',
            value: node.prompt ?? '',
            placeholder: t('video.placeholder'),
            spellCheck: false,
            onChange: (event) => onPatch(node.id, { prompt: event.target.value }),
            onKeyDown: (event) => event.stopPropagation(),
          }),
        ),
        h(
          'div',
          { className: 'icv-controls' },
          h('span', { className: 'icv-node-dot', style: { background: 'var(--dsw-alias-label-secondary)' } }),
          h('span', { className: 'icv-controls-label' }, t('label.model')),
          models.length === 0
            ? h('span', { className: 'icv-chip icv-chip-warn' }, t('label.noModel'))
            : h(
                'select',
                {
                  className: 'icv-select icv-select-model',
                  value: currentValue,
                  'aria-label': t('label.model'),
                  title: current ? modelOptionLabel(current, showPrices) : currentValue,
                  onChange: changeModel,
                },
                ...choices.map((entry) => h('option', { key: entry.value, value: entry.value }, modelOptionLabel(entry, showPrices))),
              ),
          seedance
            ? h(
                'select',
                {
                  className: 'icv-select',
                  value: mode,
                  'aria-label': t('label.videoMode'),
                  title: modeHint,
                  onChange: changeMode,
                },
                ...VIDEO_MODES.map((value) => h('option', { key: value, value }, t(`videoMode.${value}`))),
              )
            : null,
          h(
            'select',
            {
              className: 'icv-select',
              value: ratio,
              disabled: frameMode,
              title: frameMode ? modeHint : undefined,
              'aria-label': t('label.ratio'),
              onChange: (event) => onPatch(node.id, { ratio: event.target.value }),
            },
            ...(ratios.includes('auto') ? [] : ['auto']).concat(ratios).map((value) =>
              h('option', { key: value, value }, value === 'auto' ? t('ratio.auto') : value),
            ),
          ),
          h(
            'select',
            {
              className: 'icv-select',
              value: resolution,
              'aria-label': t('label.resolution'),
              onChange: (event) => onPatch(node.id, { resolution: event.target.value }),
            },
            ...resolutions.map((value) => h('option', { key: value, value }, value)),
          ),
          h('span', { className: 'icv-controls-label' }, t('label.duration')),
          h(
            'select',
            {
              className: 'icv-select',
              value: String(seconds),
              'aria-label': t('label.duration'),
              onChange: (event) => onPatch(node.id, { seconds: Number(event.target.value) }),
            },
            ...Array.from({ length: durationMax - durationMin + 1 }, (_, index) => durationMin + index).map((value) =>
              h('option', { key: String(value), value: String(value) }, `${String(value)} 秒`),
            ),
          ),
        ),
        seedance
          ? h('div', { className: 'icv-video-mode-hint', 'data-error': modeIssue === '' ? 'false' : 'true' }, modeIssue === '' ? modeHint : modeIssue)
          : null,
        h(
          'div',
          { className: 'icv-node-foot' },
          h('div', { className: 'icv-spacer', style: { flex: 1 } }),
          busy ? h('span', { className: 'icv-chip icv-chip-warn' }, t('status.generating')) : null,
          h(
            'button',
            {
              type: 'button',
              className: 'icv-btn icv-btn-primary',
              disabled: busy || modeIssue !== '',
              title: modeIssue !== '' ? modeIssue : estimate === null ? actionLabel : `${estimate.label} · ${t('videoMode.priceHint')}`,
              onClick: () => onGenerate(node.id),
            },
            busy ? h('span', { className: 'icv-spin' }) : h(Icon, { name: 'spark', size: 14 }),
            h('span', null, busy ? t('status.generating') : buttonLabel),
          ),
        ),
      )
    }
    function hasVideoTitle(node) {
      return typeof node?.assetId === 'string' && node.assetId !== ''
    }

    function PromptEditor({ node, t, graph, expanded, candidates, onPatch, onReference, onExpand, onGenerate, onPickFragment, busy, hasImage, count, onCount, modelOptions, onOpenSettings, vipUnlocked, onVipRequired, showPrices }) {
      const inputCount = graph.inputs(node.id).length
      const linked = graph.linked(node.id)
      const areaRef = useRef(null)
      const [picking, setPicking] = useState(false)
      const parsed = { ratio: ratioOfNode(node), resolution: resolutionOfNode(node) }
      const modelId = typeof node.model === 'string' && node.model !== '' ? node.model : DEFAULT_MODEL
      const showThinking = modelId === 'gemini-nano-banana-3'
      const showBackground = modelId === 'gemini-nano-banana-3'
      const showQuality = hasQuality(modelId)
      const showComplexity = /^gpt-image-2\.6-/u.test(modelId)
      const tiers = supports4K(modelId) ? RESOLUTIONS : RESOLUTIONS.slice(0, 2)
      const resolution = resolutionForModel(node, modelId)
      const qualityOptions = /^gpt-image-2\.(?:5|6)-/u.test(modelId)
        ? ['low', 'medium', 'high', 'xhigh', 'max']
        : ['low', 'medium', 'high']

      const setPrompt = (value) => onPatch(node.id, { prompt: value })

      const chooseReference = (candidate) => {
        onReference(node.id, candidate)
        setPicking(false)
      }

      const onAreaChange = (event) => {
        const value = event.target.value
        setPrompt(value)
        // `@` opens the material list; it stays open until a pick or Escape.
        setPicking(/@\s*$/u.test(value))
      }

      return h(
        'div',
        { className: expanded ? 'icv-expanded-inner' : undefined },
        inputCount ? h('div', { className: 'icv-linked' },
          h('div', { className: 'icv-text-caption' }, t('text.linked', { n: inputCount })),
          linked === null ? h('div', { className: 'icv-node-error' }, t('text.invalid')) : h('textarea', {
            className: 'icv-text', readOnly: true, value: linked, rows: 3,
            placeholder: t('text.blank'), 'aria-label': t('text.linked', { n: inputCount }),
            onKeyDown: (event) => event.stopPropagation(),
          }),
        ) : null,
        h(
          'div',
          { className: 'icv-prompt-wrap' },
          h('textarea', {
            ref: areaRef,
            className: 'icv-prompt',
            value: node.prompt ?? '',
            placeholder: linked ? t('text.optional') : t('prompt.placeholder'),
            spellCheck: false,
            autoFocus: expanded,
            style: expanded ? { minHeight: '200px', maxHeight: '52vh', fontSize: '14px', padding: '14px' } : undefined,
            onChange: onAreaChange,
            onKeyDown: (event) => {
              event.stopPropagation()
              if (event.key === 'Escape' && picking) {
                setPicking(false)
              }
            },
          }),
          expanded
            ? null
            : h(
                'button',
                {
                  type: 'button',
                  className: 'icv-prompt-expand',
                  title: t('action.expand'),
                  'aria-label': t('action.expand'),
                  onClick: (event) => {
                    event.stopPropagation()
                    onExpand(node.id)
                  },
                },
                h(Icon, { name: 'expand', size: 13 }),
              ),
          picking
            ? h(ReferencePicker, {
                candidates,
                t,
                onPick: chooseReference,
                onClose: () => setPicking(false),
              })
            : null,
        ),
        h(
          'div',
          { className: 'icv-controls' },
          h('span', { className: 'icv-node-dot', style: { background: 'var(--dsw-alias-label-secondary)' } }),
          h('span', { className: 'icv-controls-label' }, t('label.model')),
          /**
           * Model picker.
           *
           * The Host knows which provider the configured key belongs to, so the
           * list arrives from `/settings` instead of being hard-coded here. An
           * empty list means no key yet: the control states that instead of
           * offering names that would fail upstream.
           */
          (() => {
            const options = Array.isArray(modelOptions) ? modelOptions : []
            if (options.length === 0) {
              return h(
                'button',
                {
                  type: 'button',
                  className: 'icv-chip icv-chip-warn',
                  style: { height: '26px', cursor: 'pointer' },
                  title: t('settings.keyHint'),
                  onClick: (event) => {
                    event.stopPropagation()
                    onOpenSettings?.()
                  },
                },
                t('label.noModel'),
              )
            }
            /*
             * A new card stores no model, and an empty string is not a missing
             * value to `??`, so the select used to fall back to whatever the
             * catalogue listed first — an unrelated model, silently. Empty now
             * means "the default", and the default is what the picker shows.
             */
            const current =
              typeof node.model === 'string' && node.model !== ''
                ? node.model
                : (options.find((entry) => entry.value === DEFAULT_MODEL)?.value ?? options[0]?.value ?? '')
            const choices = current !== '' && !options.some((entry) => entry.value === current)
              ? [...options, { value: current, label: `${current} · ${t('option.custom')}` }]
              : options
            const selected = choices.find((entry) => entry.value === current)
            const gold = current === VIP_MODEL
            return h(
              'select',
              {
                // The label now carries the price (`gpt-image-2.5-flare · $0.038/次`),
                // which the shared 120px cap would cut off mid-name.
                className: `icv-select icv-select-model${gold ? ' icv-select-model-vip' : ''}`,
                value: current,
                'aria-label': t('label.model'),
                title: selected ? modelOptionLabel(selected, showPrices) : current,
                onChange: (event) => {
                  const model = event.target.value
                  if (model === VIP_MODEL && !vipUnlocked) onVipRequired?.()
                  onPatch(node.id, model === 'gemini-nano-banana-3'
                    ? { model, resolution: '4K', thinking: 'high', background: 'opaque' }
                    : { model })
                },
              },
              ...choices.map((entry) => h('option', {
                key: entry.value,
                value: entry.value,
                style: entry.value === VIP_MODEL ? { color: '#c9961f' } : undefined,
              }, modelOptionLabel(entry, showPrices))),
            )
          })(),
          h(
            'select',
            {
              className: 'icv-select',
              value: parsed.ratio,
              'aria-label': t('label.ratio'),
              onChange: (event) => onPatch(node.id, { size: event.target.value }),
            },
            ...RATIO_OPTIONS.map((ratio) =>
              h('option', { key: ratio, value: ratio }, ratio === AUTO_RATIO ? t('ratio.auto') : ratio),
            ),
          ),
          h(
            'div',
            { className: 'icv-chip', style: { height: '26px', padding: '0 3px', gap: '2px' } },
            ...tiers.map((tier) =>
              h(
                'button',
                {
                  type: 'button',
                  key: tier,
                  className: `icv-btn${resolution === tier ? ' icv-btn-primary' : ' icv-btn-ghost'}`,
                  style: { height: '20px', padding: '0 6px', fontSize: '10px', border: 0 },
                  title: resolutionHint(modelId, parsed.ratio, tier, t),
                  onClick: () => onPatch(node.id, { resolution: tier }),
                },
                tier,
              ),
            ),
          ),
          showThinking
            ? h(
                'select',
                {
                  className: 'icv-select',
                  value: node.thinking ?? 'high',
                  'aria-label': t('thinking.label'),
                  title: t('thinking.label'),
                  onChange: (event) => onPatch(node.id, { thinking: event.target.value === '' ? undefined : event.target.value }),
                },
                h('option', { key: '', value: '' }, t('thinking.label')),
                ...[['minimal', t('thinking.minimal')], ['medium', t('option.medium')], ['high', t('option.high')]].map(([value, label]) =>
                  h('option', { key: value, value }, label),
                ),
              )
            : null,
          showBackground
            ? h(
                'select',
                {
                  className: 'icv-select',
                  value: typeof node.background === 'string' ? node.background : 'opaque',
                  'aria-label': t('label.background'),
                  title: t('label.background'),
                  onChange: (event) => onPatch(node.id, { background: event.target.value }),
                },
                h('option', { key: '', value: '' }, t('option.default')),
                ...[['transparent', t('background.transparent')], ['opaque', t('background.opaque')]].map(([value, label]) =>
                  h('option', { key: value, value }, label),
                ),
              )
            : null,
          showQuality
            ? h(
                'select',
                {
                  className: 'icv-select',
                  value: node.quality ?? '',
                  'aria-label': t('label.quality'),
                  title: t('label.quality'),
                  onChange: (event) => onPatch(node.id, { quality: event.target.value === '' ? undefined : event.target.value }),
                },
                h('option', { key: '', value: '' }, t('option.default')),
                ...qualityOptions.map((value) =>
                  h('option', { key: value, value }, t(`option.${value}`)),
                ),
              )
            : null,
          showComplexity
            ? h(
                'select',
                {
                  className: 'icv-select',
                  value: node.complexity ?? '',
                  'aria-label': t('label.complexity'),
                  title: t('label.complexity'),
                  onChange: (event) => onPatch(node.id, { complexity: event.target.value === '' ? undefined : event.target.value }),
                },
                h('option', { key: '', value: '' }, t('option.default')),
                ...['low', 'medium', 'high'].map((value) =>
                  h('option', { key: value, value }, t(`option.${value}`)),
                ),
              )
            : null,
        ),
        h(
          'div',
          { className: 'icv-node-foot' },
          /* One generate control only: the labelled button on the right already
           * carries the icon, so the icon-only twin on the left was a duplicate
           * that also made the bar look crowded. */
          h('div', { className: 'icv-spacer', style: { flex: 1 } }),
          busy
            ? h('span', { className: 'icv-chip icv-chip-warn' }, t('status.generating'))
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'icv-btn icv-btn-primary',
              disabled: busy,
              title: t('action.generate'),
              onClick: () => onGenerate(node.id),
            },
            busy ? h('span', { className: 'icv-spin' }) : h(Icon, { name: 'spark', size: 14 }),
            h('span', null, hasImage ? t('action.regenerate') : t('action.generate')),
          ),
          h(
            'select',
            {
              className: 'icv-select',
              value: String(count ?? 1),
              'aria-label': t('label.count'),
              style: { maxWidth: '54px' },
              onChange: (event) => onCount(node.id, Number(event.target.value)),
            },
            ...[1, 2, 3, 4].map((value) => h('option', { key: String(value), value: String(value) }, `×${String(value)}`)),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Expanded prompt modal
     * ------------------------------------------------------------------ */

    function PromptModal({ node, t, graph, candidates, onPatch, onReference, onClose, onGenerate, busy, modelOptions, onOpenSettings, vipUnlocked, onVipRequired, showPrices }) {
      // The inner editor swallows Escape to close its own @ picker, so the modal
      // listens in the capture phase and closes unless a picker is open.
      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          const picking = document.querySelector('.icv-refpop') !== null
          if (picking) return
          event.stopPropagation()
          onClose()
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [onClose])
      return h(
        'div',
        { className: 'icv-overlay', role: 'dialog', 'aria-modal': true, 'aria-label': t('action.expand') },
        h(
          'div',
          { className: 'icv-modal icv-expanded' },
          h(
            'div',
            { className: 'icv-modal-head' },
            h(Icon, { name: 'sparkleImage' }),
            h('span', null, `${t('node.image')} ${String((node.prompt ?? '').slice(0, 28))}`),
            h('div', { className: 'icv-spacer' }),
            h(IconButton, { name: 'close', title: t('action.close'), onClick: onClose }),
          ),
          h(
            'div',
            { className: 'icv-modal-body', style: { padding: 0, gap: 0 } },
            h(PromptEditor, {
              node,
              t,
              graph,
              expanded: true,
              candidates,
              onPatch,
              onReference,
              onExpand: () => {},
              onGenerate: (id) => {
                onGenerate(id)
                onClose()
              },
              busy,
              hasImage: Boolean(node.assetId),
              count: node.count,
              onCount: (id, value) => onPatch(id, { count: value }),
              modelOptions,
              onOpenSettings,
              vipUnlocked,
              onVipRequired,
              showPrices,
            }),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Node card
     * ------------------------------------------------------------------ */

    /**
     * The drawing surface and its brush bar inside a whiteboard card.
     *
     * A stroke keeps the brush, size and colour it was drawn with, so changing
     * the controls later never repaints earlier marks. Points are stored in the
     * fixed whiteboard coordinate space and only the canvas is scaled by CSS.
     */
﻿    function WhiteboardSurface({ node, t, titleText, onSelect, onPatch, onMaximize, active = true }) {
      const canvasRef = useRef(null)
      const inputRef = useRef(null)
      const drawingRef = useRef(null)
      const panRef = useRef(null)
      const interactionRef = useRef(null)
      const strokes = Array.isArray(node.strokes) ? node.strokes : EMPTY_STROKES
      const strokesRef = useRef(strokes)
      strokesRef.current = strokes
      const brush = whiteboardBrush(node.brush)
      const brushSize = whiteboardBrushSize(node.brushSize)
      const brushColor = whiteboardBrushColor(node.brushColor)
      const [view, setView] = useState({ k: 1, x: 0, y: 0 })
      const viewRef = useRef(view)
      viewRef.current = view
      const [selection, setSelection] = useState([])
      const selectionRef = useRef(selection)
      selectionRef.current = selection
      const [marquee, setMarquee] = useState(null)
      const [typing, setTyping] = useState(null)
      const typingRef = useRef(typing)
      typingRef.current = typing

      useEffect(() => {
        drawWhiteboard(canvasRef.current, strokes, view)
      }, [strokes, view])

      useEffect(() => {
        const ids = new Set(strokes.map((item) => item.id))
        setSelection((current) => {
          const next = current.filter((id) => ids.has(id))
          return next.length === current.length ? current : next
        })
      }, [strokes])

      useEffect(() => {
        if (typing !== null && inputRef.current !== null) inputRef.current.focus()
      }, [typing])

      const zoomAtView = (clientX, clientY, factor) => {
        const canvas = canvasRef.current
        if (canvas === null) return
        const rect = canvas.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return
        const sx = ((clientX - rect.left) / rect.width) * WHITEBOARD_WIDTH
        const sy = ((clientY - rect.top) / rect.height) * WHITEBOARD_HEIGHT
        setView((current) => {
          const k = clamp(current.k * factor, WHITEBOARD_MIN_ZOOM, WHITEBOARD_MAX_ZOOM)
          if (Math.abs(k - current.k) < 1e-6) return current
          return { k, x: sx - ((sx - current.x) / current.k) * k, y: sy - ((sy - current.y) / current.k) * k }
        })
      }

      useEffect(() => {
        const canvas = canvasRef.current
        if (canvas === null) return undefined
        const onWheel = (event) => {
          if (!active) return
          event.preventDefault()
          const pinch = event.ctrlKey || event.metaKey
          if (pinch) {
            zoomAtView(event.clientX, event.clientY, Math.exp(-event.deltaY * 0.01))
            return
          }
          const rect = canvas.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return
          const trackpadPan = IS_MAC_PLATFORM
            ? true
            : (event.deltaX !== 0 || (event.deltaMode === 0 && Math.abs(event.deltaY) < 40))
          if (trackpadPan) {
            if (event.deltaX === 0 && event.deltaY === 0) return
            const wheelUnit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
            const unitX = WHITEBOARD_WIDTH / rect.width
            const unitY = WHITEBOARD_HEIGHT / rect.height
            setView((current) => ({ ...current, x: current.x - event.deltaX * wheelUnit * unitX, y: current.y - event.deltaY * wheelUnit * unitY }))
            return
          }
          zoomAtView(event.clientX, event.clientY, Math.exp(-event.deltaY * 0.0015))
        }
        canvas.addEventListener('wheel', onWheel, { passive: false })
        return () => canvas.removeEventListener('wheel', onWheel)
      }, [active])

      // No clamp here: the board has no edges. The view is a window onto
      // unbounded world coordinates; panning and zooming simply move it.
      const boardPoint = (canvas, event) => {
        const rect = canvas.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return null
        const view = viewRef.current
        return {
          x: (((event.clientX - rect.left) / rect.width) * WHITEBOARD_WIDTH - view.x) / view.k,
          y: (((event.clientY - rect.top) / rect.height) * WHITEBOARD_HEIGHT - view.y) / view.k,
        }
      }

      const beginViewPan = (event) => {
        if (!active) return
        const canvas = canvasRef.current
        if (canvas === null) return
        const rect = canvas.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return
        event.preventDefault()
        event.stopPropagation()
        panRef.current = {
          pointerId: event.pointerId,
          lastX: event.clientX, lastY: event.clientY,
          unitX: WHITEBOARD_WIDTH / rect.width, unitY: WHITEBOARD_HEIGHT / rect.height,
        }
        try { canvas.setPointerCapture(event.pointerId) } catch { /* pointer capture is an optimisation */ }
      }

      const commitTyping = () => {
        const current = typingRef.current
        if (current === null) return
        setTyping(null)
        const value = current.value.trim()
        const list = strokesRef.current
        if (current.id === undefined) {
          if (value === '') return
          const id = newId('wbt')
          const next = [...list, {
            id, brush: 'text', x: current.x, y: current.y, text: value,
            color: current.color, size: current.size, rotation: 0,
          }]
          strokesRef.current = next
          onPatch(node.id, { strokes: next })
          setSelection([id])
          return
        }
        const next = value === ''
          ? list.filter((item) => item.id !== current.id)
          : list.map((item) => (item.id === current.id ? { ...item, text: value } : item))
        strokesRef.current = next
        onPatch(node.id, { strokes: next })
        if (value === '') setSelection([])
      }

      const beginTextTyping = (point, existing) => {
        if (existing !== undefined) {
          setSelection([existing.id])
          setTyping({
            id: existing.id, x: existing.x, y: existing.y, value: existing.text,
            color: existing.color, size: whiteboardTextSize(existing),
          })
          return
        }
        setSelection([])
        setTyping({ x: point.x, y: point.y, value: '', color: brushColor, size: WHITEBOARD_TEXT_DEFAULT_SIZE })
      }

      const beginStroke = (event) => {
        if (event.button === 1 || event.button === 2) {
          beginViewPan(event)
          return
        }
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        onSelect(node.id, event)
        if (togglesSelection(event) || drawingRef.current !== null) return
        const canvas = canvasRef.current
        if (canvas === null) return
        const point = boardPoint(canvas, event)
        if (point === null) return
        const card = canvas.closest('.icv-node')
        if (card !== null) card.focus({ preventScroll: true })
        try { canvas.setPointerCapture(event.pointerId) } catch { /* pointer capture is an optimisation */ }

        if (brush === 'select') {
          const tolerance = 10 / Math.max(0.2, viewRef.current.k)
          const hit = whiteboardItemAt(strokesRef.current, point, tolerance)
          if (hit === undefined) {
            setSelection([])
            interactionRef.current = { kind: 'marquee', pointerId: event.pointerId, start: point }
            setMarquee({ x: point.x, y: point.y, w: 0, h: 0 })
            return
          }
          const current = selectionRef.current
          const ids = current.includes(hit.id) ? current.slice() : [hit.id]
          setSelection(ids)
          interactionRef.current = {
            kind: 'move', pointerId: event.pointerId, start: point, ids,
            origin: strokesRef.current,
          }
          return
        }

        if (brush === 'text') {
          if (typingRef.current !== null) return
          const hit = whiteboardItemAt(strokesRef.current.filter((item) => item.brush === 'text'), point, 8 / Math.max(0.2, viewRef.current.k))
          beginTextTyping(point, hit)
          return
        }

        const stroke = { id: newId('wb'), brush, color: brushColor, size: brushSize, points: [point] }
        drawingRef.current = { pointerId: event.pointerId, stroke, last: point, shape: WHITEBOARD_SHAPE_KINDS.has(brush) }
        const ctx = canvas.getContext('2d')
        if (ctx === null) return
        const ratio = canvas.width / WHITEBOARD_WIDTH
        ctx.setTransform(ratio * view.k, 0, 0, ratio * view.k, ratio * view.x, ratio * view.y)
        drawWhiteboardStroke(ctx, stroke)
      }

      const moveStroke = (event) => {
        const pan = panRef.current
        if (pan !== null && pan.pointerId === event.pointerId) {
          event.preventDefault()
          event.stopPropagation()
          const dx = (event.clientX - pan.lastX) * pan.unitX
          const dy = (event.clientY - pan.lastY) * pan.unitY
          pan.lastX = event.clientX
          pan.lastY = event.clientY
          setView((current) => ({ ...current, x: current.x + dx, y: current.y + dy }))
          return
        }

        const interaction = interactionRef.current
        if (interaction !== null && interaction.pointerId === event.pointerId) {
          event.preventDefault()
          event.stopPropagation()
          const canvas = canvasRef.current
          if (canvas === null) return
          const point = boardPoint(canvas, event)
          if (point === null) return
          if (interaction.kind === 'marquee') {
            setMarquee({
              x: Math.min(interaction.start.x, point.x), y: Math.min(interaction.start.y, point.y),
              w: Math.abs(point.x - interaction.start.x), h: Math.abs(point.y - interaction.start.y),
            })
            return
          }
          if (interaction.kind === 'move') {
            const next = transformWhiteboardItems(interaction.origin, interaction.ids, {
              type: 'move', dx: point.x - interaction.start.x, dy: point.y - interaction.start.y,
            })
            strokesRef.current = next
            onPatch(node.id, { strokes: next })
          }
          return
        }

        const drawing = drawingRef.current
        if (drawing === null || drawing.pointerId !== event.pointerId) return
        event.preventDefault()
        event.stopPropagation()
        const canvas = canvasRef.current
        if (canvas === null) return
        const point = boardPoint(canvas, event)
        if (point === null) return
        const last = drawing.last
        if (Math.hypot(point.x - last.x, point.y - last.y) < 0.5) return
        if (drawing.shape) {
          drawing.stroke.points = [drawing.stroke.points[0], point]
          drawing.last = point
          drawWhiteboard(canvas, [...strokesRef.current, drawing.stroke], viewRef.current)
          return
        }
        const ctx = canvas.getContext('2d')
        if (ctx !== null) {
          const ratio = canvas.width / WHITEBOARD_WIDTH
          const v = viewRef.current
          ctx.setTransform(ratio * v.k, 0, 0, ratio * v.k, ratio * v.x, ratio * v.y)
          drawWhiteboardStroke(ctx, { ...drawing.stroke, points: [last, point] })
        }
        drawing.stroke.points.push(point)
        drawing.last = point
      }

      const endStroke = (event) => {
        const pan = panRef.current
        if (pan !== null && pan.pointerId === event.pointerId) {
          panRef.current = null
          event.preventDefault()
          event.stopPropagation()
          try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
          return
        }

        const interaction = interactionRef.current
        if (interaction !== null && interaction.pointerId === event.pointerId) {
          event.preventDefault()
          event.stopPropagation()
          interactionRef.current = null
          try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
          if (interaction.kind === 'marquee') {
            const canvas = canvasRef.current
            const point = canvas === null ? null : boardPoint(canvas, event)
            if (point !== null) {
              const rect = {
                x: Math.min(interaction.start.x, point.x), y: Math.min(interaction.start.y, point.y),
                w: Math.abs(point.x - interaction.start.x), h: Math.abs(point.y - interaction.start.y),
              }
              if (rect.w > 1 || rect.h > 1) {
                const ids = strokesRef.current.filter((item) => {
                  const box = whiteboardItemBounds(item)
                  return box !== null && box.x <= rect.x + rect.w && box.x + box.w >= rect.x
                    && box.y <= rect.y + rect.h && box.y + box.h >= rect.y
                }).map((item) => item.id)
                setSelection(ids)
              }
            }
            setMarquee(null)
          }
          return
        }

        const drawing = drawingRef.current
        if (drawing === null || drawing.pointerId !== event.pointerId) return
        event.preventDefault()
        event.stopPropagation()
        drawingRef.current = null
        try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
        if (drawing.shape) {
          const start = drawing.stroke.points[0]
          const end = drawing.stroke.points[drawing.stroke.points.length - 1]
          if (drawing.stroke.points.length < 2 || Math.hypot(end.x - start.x, end.y - start.y) < 3) {
            drawWhiteboard(canvasRef.current, strokesRef.current, viewRef.current)
            return
          }
        }
        const next = [...strokesRef.current, drawing.stroke]
        strokesRef.current = next
        onPatch(node.id, { strokes: next })
      }

      /** Drag a corner to scale, or the top dot to rotate, the selected marks. */
      const beginTransform = (event, mode) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const ids = selectionRef.current.slice()
        const origin = strokesRef.current
        if (ids.length === 0) return
        const bounds = whiteboardBoundsOfItems(origin.filter((item) => ids.includes(item.id)))
        const canvas = canvasRef.current
        if (bounds === null || canvas === null) return
        const point = boardPoint(canvas, event)
        if (point === null) return
        const centre = { x: bounds.cx, y: bounds.cy }
        const startDistance = Math.max(0.01, Math.hypot(point.x - centre.x, point.y - centre.y))
        const startAngle = Math.atan2(point.y - centre.y, point.x - centre.x)
        let lastAngle = startAngle
        let turned = 0
        const pointerId = event.pointerId
        const move = (moveEvent) => {
          if (moveEvent.pointerId !== pointerId) return
          moveEvent.preventDefault()
          const at = boardPoint(canvas, moveEvent)
          if (at === null) return
          let change
          if (mode === 'scale') {
            const factor = clamp(Math.hypot(at.x - centre.x, at.y - centre.y) / startDistance, 0.1, 20)
            change = { type: 'scale', factor }
          } else {
            const angle = Math.atan2(at.y - centre.y, at.x - centre.x)
            let step = angle - lastAngle
            while (step > Math.PI) step -= Math.PI * 2
            while (step < -Math.PI) step += Math.PI * 2
            turned += step
            lastAngle = angle
            change = { type: 'rotate', delta: (turned * 180) / Math.PI }
          }
          const next = transformWhiteboardItems(origin, ids, change)
          strokesRef.current = next
          onPatch(node.id, { strokes: next })
        }
        const up = (upEvent) => {
          if (upEvent.pointerId !== pointerId) return
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
      }

      const editTextAt = (event) => {
        if (typingRef.current !== null) return
        const canvas = canvasRef.current
        if (canvas === null) return
        const point = boardPoint(canvas, event)
        if (point === null) return
        const hit = whiteboardItemAt(strokesRef.current.filter((item) => item.brush === 'text'), point, 8 / Math.max(0.2, viewRef.current.k))
        if (hit === undefined) return
        event.preventDefault()
        event.stopPropagation()
        beginTextTyping(point, hit)
      }

      /** Step back the last mark. */
      const undoStroke = () => {
        if (strokesRef.current.length === 0) return
        const next = strokesRef.current.slice(0, -1)
        strokesRef.current = next
        onPatch(node.id, { strokes: next })
      }

      /** Save the current whiteboard view (white background) as a PNG. */
      const exportPng = () => {
        const canvas = canvasRef.current
        if (canvas === null) return
        const name = String(titleText ?? '').trim().replace(/[\\/:*?"<>|]+/gu, '_') || t('node.whiteboard')
        if (window.GeasyFiles !== undefined && typeof canvas.toBlob === 'function') {
          canvas.toBlob((blob) => {
            if (blob === null) return
            void window.GeasyFiles.saveBlob(`${name}.png`, blob, { interactive: true }).catch((error) => {
              console.warn('[Geasy canvas] 保存白板 PNG 失败：', error)
            })
          }, 'image/png')
          return
        }
        const anchor = document.createElement('a')
        anchor.href = canvas.toDataURL('image/png')
        anchor.download = `${name}.png`
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
      }

      const chooseBrush = (value) => {
        setTyping(null)
        setSelection([])
        onPatch(node.id, { brush: value })
      }

      const shapeTools = [
        ['eraser', t('whiteboard.eraser')],
        ['rect', t('whiteboard.rect')],
        ['triangle', t('whiteboard.triangle')],
        ['ellipse', t('whiteboard.ellipse')],
        ['arrow', t('whiteboard.arrow')],
        ['dashed', t('whiteboard.dashed')],
        ['text', t('whiteboard.text')],
      ]

      const selectedSet = new Set(selection)
      const selectedBounds = whiteboardBoundsOfItems(strokes.filter((item) => selectedSet.has(item.id)))
      const boxStyle = (box) => ({
        left: `${String(((box.x * view.k + view.x) / WHITEBOARD_WIDTH) * 100)}%`,
        top: `${String(((box.y * view.k + view.y) / WHITEBOARD_HEIGHT) * 100)}%`,
        width: `${String(((box.w * view.k) / WHITEBOARD_WIDTH) * 100)}%`,
        height: `${String(((box.h * view.k) / WHITEBOARD_HEIGHT) * 100)}%`,
      })

      return h(
        'div',
        { className: 'icv-whiteboard' },
        h(
          'div',
          {
            className: 'icv-wb-tools',
            onPointerDown: (event) => {
              event.stopPropagation()
              onSelect(node.id, event)
            },
          },
          h(
            'button',
            {
              type: 'button',
              className: 'icv-wb-brush',
              'data-active': brush === 'select' ? 'true' : 'false',
              'aria-pressed': brush === 'select',
              'aria-label': t('whiteboard.select'),
              title: t('whiteboard.select'),
              onClick: () => chooseBrush('select'),
            },
            h(Icon, { name: 'pointer', size: 15 }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'icv-wb-brush',
              'data-active': brush === 'solid' ? 'true' : 'false',
              'aria-pressed': brush === 'solid',
              'aria-label': t('whiteboard.solid'),
              title: t('whiteboard.solid'),
              onClick: () => chooseBrush('solid'),
            },
            h('span', { className: 'icv-wb-sample', style: { background: brushColor } }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'icv-wb-brush',
              'data-active': brush === 'soft' ? 'true' : 'false',
              'aria-pressed': brush === 'soft',
              'aria-label': t('whiteboard.soft'),
              title: t('whiteboard.soft'),
              onClick: () => chooseBrush('soft'),
            },
            h('span', {
              className: 'icv-wb-sample',
              style: { background: `radial-gradient(circle, ${brushColor} 0%, ${brushColor} 45%, transparent 78%)` },
            }),
          ),
          ...shapeTools.map(([value, label]) =>
            h(
              'button',
              {
                key: value,
                type: 'button',
                className: 'icv-wb-brush',
                'data-active': brush === value ? 'true' : 'false',
                'aria-pressed': brush === value,
                'aria-label': label,
                title: label,
                onClick: () => chooseBrush(value),
              },
              h(Icon, { name: value === 'rect' ? 'square' : value, size: 15 }),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'icv-wb-brush',
              title: t('whiteboard.undo'),
              'aria-label': t('whiteboard.undo'),
              disabled: strokes.length === 0,
              onClick: undoStroke,
            },
            h(Icon, { name: 'undo', size: 15 }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'icv-wb-brush',
              title: t('whiteboard.exportPng'),
              'aria-label': t('whiteboard.exportPng'),
              onClick: exportPng,
            },
            h(Icon, { name: 'pngExport', size: 15 }),
            h('span', { className: 'icv-wb-png' }, 'PNG'),
          ),
          onMaximize
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'icv-wb-brush',
                  title: t('whiteboard.maximize'),
                  'aria-label': t('whiteboard.maximize'),
                  onClick: onMaximize,
                },
                h(Icon, { name: 'expand', size: 15 }),
              )
            : null,
        ),
        typing === null
          ? null
          : h(
              'div',
              { className: 'icv-wb-typebar' },
              h('input', {
                ref: inputRef,
                type: 'text',
                className: 'icv-input icv-wb-typeinput',
                value: typing.value,
                placeholder: t('whiteboard.textPlaceholder'),
                autoFocus: true,
                onChange: (event) => setTyping((current) => (current === null ? current : { ...current, value: event.target.value })),
                onKeyDown: (event) => {
                  event.stopPropagation()
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commitTyping()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    setTyping(null)
                  }
                },
              }),
              h(Button, { primary: true, small: true, disabled: typing.value.trim() === '', onClick: commitTyping }, t('action.apply')),
              h(Button, { ghost: true, small: true, onClick: () => setTyping(null) }, t('action.cancel')),
            ),
        h(
          'div',
          { className: 'icv-wb-stage' },
          h('canvas', {
            ref: canvasRef,
            className: 'icv-wb-canvas',
            'data-wb-active': active ? 'true' : 'false',
            width: WHITEBOARD_WIDTH * 2,
            height: WHITEBOARD_HEIGHT * 2,
            'aria-label': t('node.whiteboard'),
            onPointerDown: beginStroke,
            onPointerMove: moveStroke,
            onPointerUp: endStroke,
            onPointerCancel: endStroke,
            onDoubleClick: editTextAt,
            onContextMenu: (event) => event.preventDefault(),
          }),
          selectedBounds === null
            ? null
            : h(
                'div',
                { className: 'icv-wb-sel', style: boxStyle(selectedBounds) },
                h('span', {
                  className: 'icv-wb-handle icv-wb-handle-scale',
                  title: t('whiteboard.scale'),
                  'aria-label': t('whiteboard.scale'),
                  onPointerDown: (event) => beginTransform(event, 'scale'),
                }),
                h('span', {
                  className: 'icv-wb-handle icv-wb-handle-rotate',
                  title: t('whiteboard.rotate'),
                  'aria-label': t('whiteboard.rotate'),
                  onPointerDown: (event) => beginTransform(event, 'rotate'),
                }),
              ),
          marquee === null
            ? null
            : h('div', { className: 'icv-wb-marquee', style: boxStyle(marquee) }),
          h(
            'div',
            { className: 'icv-wb-side' },
            h('input', {
              type: 'color',
              className: 'icv-wb-color icv-wb-color-dot',
              value: brushColor,
              style: { background: brushColor },
              'aria-label': t('whiteboard.color'),
              title: t('whiteboard.color'),
              onChange: (event) => onPatch(node.id, { brushColor: whiteboardBrushColor(event.target.value) }),
            }),
            h('input', {
              type: 'range',
              className: 'icv-wb-range icv-wb-range-v',
              min: String(WHITEBOARD_MIN_BRUSH),
              max: String(WHITEBOARD_MAX_BRUSH),
              step: '1',
              value: String(brushSize),
              'aria-label': t('whiteboard.size'),
              title: t('whiteboard.size'),
              onChange: (event) => onPatch(node.id, { brushSize: whiteboardBrushSize(Number(event.target.value)) }),
            }),
          ),
        ),
      )
    }

    /** The whole whiteboard in a large dialog, for room to draw. */
    function WhiteboardMaxModal({ node, t, titleText, onSelect, onPatch, onClose }) {
      const shownTitle = titleText || [node.headTitle, node.title].find((name) => typeof name === 'string' && name.trim()) || t('node.whiteboard')
      return h(
        Overlay,
        { label: t('whiteboard.maximize'), onClose },
        h(
          'div',
          { className: 'icv-modal icv-wb-max' },
          h(
            'div',
            { className: 'icv-modal-head' },
            h(Icon, { name: 'pen' }),
            h('span', null, shownTitle),
            h('div', { className: 'icv-spacer' }),
            h(IconButton, { name: 'close', title: t('action.close'), onClick: onClose }),
          ),
          h(
            'div',
            { className: 'icv-modal-body', style: { padding: 0, gap: 0 } },
            h(WhiteboardSurface, { node, t, titleText: shownTitle, onSelect, onPatch, active: true }),
          ),
        ),
      )
    }

    /**
     * One card on the board.
     *
     * Text, file and merge cards output prose. Image and material cards output pictures.
     */
    function NodeCard(props) {
      const { node, t, selected, references } = props
      const cardRef = useRef(null)
      const isText = isTextSource(node)
      const merging = node.kind === 'merge'
      const isWhiteboard = node.kind === 'whiteboard'
      const isVideo = node.kind === 'video'
      const width = node.baseWidth ?? (isText ? TEXT_WIDTH : IMAGE_WIDTH)
      const busy = node.status === 'busy'
      /** An upscale of this picture is running somewhere else. */
      const upscaling = props.upscaling === true
      /**
       * How long this card has been generating, in whole seconds. The timer only
       * runs while the card is busy, so idle cards schedule nothing.
       */
      const elapsedSeconds = useElapsedSeconds(busy)
      /** Seconds since this card's upscale started, so a slow wait is legible. */
      const upscaleSeconds = useElapsedSeconds(upscaling)
      const hasImage = typeof node.assetId === 'string' && node.assetId !== ''
      /** A pure material node: an uploaded or dropped picture with no prompt. */
      const isAsset = isText ? false : node.kind === 'asset'
      const historyList = Array.isArray(node.history) ? node.history : []
      const historyIndex = {
        total: historyList.length,
        index: hasImage ? Math.max(0, historyList.indexOf(node.assetId)) : -1,
      }
      const ratio = hasImage && node.width > 0 && node.height > 0 ? node.height / node.width : 0.68
      const imageHeight = hasImage ? clamp(width * ratio, 120, width * 1.6) : 0
      const linkable = isText || hasImage

      useEffect(() => {
        const element = cardRef.current
        if (element === null) return
        const report = () => props.registerSize(node.id, { width: element.offsetWidth, height: element.offsetHeight })
        report()
        const observer = new ResizeObserver(report)
        observer.observe(element)
        return () => observer.disconnect()
      }, [node.id, props.registerSize, width, busy, hasImage, isAsset])

      const [editingTitle, setEditingTitle] = useState(false)
      const [detailsOpen, setDetailsOpen] = useState(false)
      const defaultTitle = isText ? node.fileName || t(`menu.${node.kind}`)
        : isWhiteboard ? `${t('node.whiteboard')} ${props.ordinal}`
          : isVideo ? `${t('node.video')} ${props.ordinal}`
            : `${t(isAsset ? 'node.asset' : 'node.image')} ${props.ordinal}`
      const titleText = [node.headTitle, node.title].find(name => typeof name === 'string' && name.trim()) || defaultTitle

      const beginTitleEdit = event => {
        event.stopPropagation()
        if (event.button === 0 && !togglesSelection(event)) setEditingTitle(true)
      }
      const onTitleKey = event => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
        event.preventDefault()
        if (event.key === 'Escape') event.currentTarget.value = titleText
        cardRef.current.focus({ preventScroll: true })
      }
      const finishTitleEdit = event => {
        const name = event.currentTarget.value.trim()
        setEditingTitle(false)
        if (name && name !== titleText.trim()) props.onPatch(node.id, { title: name, headTitle: name })
      }

      const onCardDown = (event) => {
        if (event.button !== 0) return
        if (event.target.closest('button,input,select,a,textarea')) {
          props.onSelect(node.id, event)
          return
        }
        props.onMoveStart(event, node)
      }
      /** The only control on a picture that opens the enlarged view. */
      const zoomButton = hasImage
        ? h(
            'button',
            {
              type: 'button',
              className: 'icv-thumb-zoom',
              title: t('action.zoomImage'),
              'aria-label': t('action.zoomImage'),
              onClick: (event) => {
                event.stopPropagation()
                props.onPreview(node)
              },
            },
            h(Icon, { name: 'search', size: 16 }),
          )
        : null

      const head = h(
        'div',
        {
          className: 'icv-node-head',
        },
        h(Icon, { name: isText ? node.kind : isWhiteboard ? 'pen' : isVideo ? 'video' : isAsset ? 'image' : 'sparkleImage', size: 13 }),
        editingTitle
          ? h('input', {
              className: 'icv-node-head-title', defaultValue: titleText, maxLength: 60,
              autoFocus: true, spellCheck: false, 'aria-label': t('node.title'),
              onFocus: event => event.currentTarget.select(),
              onPointerDown: event => event.stopPropagation(),
              onKeyDown: onTitleKey, onBlur: finishTitleEdit,
            })
          : h('span', {
              className: 'icv-node-head-title', title: `${titleText} · ${t('node.titleHint')}`,
              onDoubleClick: beginTitleEdit,
            }, titleText),
        busy ? h('span', { className: 'icv-chip icv-chip-warn' }, t('status.generating')) : null,
        !busy && node.status === 'error' ? h('span', { className: 'icv-chip icv-chip-error' }, t('status.failed')) : null,
        historyIndex.total > 1
          ? h(
              'div',
              { className: 'icv-history-pager', role: 'group', 'aria-label': `${t('action.prev')} / ${t('action.next')}` },
              h('button', {
                type: 'button',
                className: 'icv-history-btn',
                'data-tip': t('action.prev'),
                'aria-label': t('action.prev'),
                disabled: historyIndex.index <= 0,
                onClick: () => props.onHistory(node.id, -1),
              }, h(Icon, { name: 'chevronLeft', size: 12 })),
              h('span', { className: 'icv-history-count' }, `${String(historyIndex.index + 1)}/${String(historyIndex.total)}`),
              h('button', {
                type: 'button',
                className: 'icv-history-btn',
                'data-tip': t('action.next'),
                'aria-label': t('action.next'),
                disabled: historyIndex.index >= historyIndex.total - 1,
                onClick: () => props.onHistory(node.id, 1),
              }, h(Icon, { name: 'chevronRight', size: 12 })),
            )
          : null,
        h('div', { className: 'icv-node-head-close' }, h(IconButton, {
          name: 'close',
          title: t('action.delete'),
          onClick: () => props.onRequestDelete(node.id),
        })),
      )

      /* ----- text node ----- */

      if (isText) {
        const value = merging ? props.graph.output(node.id) : node.text ?? ''
        const inputCount = props.graph.inputs(node.id).length
        return h(
          'div',
          {
            ref: cardRef,
            className: 'icv-node',
            'data-node-id': node.id,
            'data-kind': node.kind,
            'data-selected': selected ? 'true' : 'false',
            tabIndex: 0,
            role: 'group',
            'aria-label': `${titleText} ${(value ?? '').slice(0, 40)}`,
            style: { left: node.x, top: node.y, width },
            onPointerDown: onCardDown,
            onFocus: () => props.onSelect(node.id),
            onKeyDown: (event) => props.onArrows(event, node),
          },
          head,
          h(
            'div',
            { className: 'icv-node-body' },
            merging ? h('div', { className: 'icv-text-caption' }, t('merge.inputs', { n: inputCount })) : null,
            value === null ? h('div', { className: 'icv-node-error' }, t('text.invalid')) : null,
            h('textarea', {
              className: 'icv-text',
              'aria-label': titleText,
              value: value ?? '',
              readOnly: merging,
              placeholder: value === null ? '' : merging ? t(inputCount ? 'text.blank' : 'merge.hint') : t('node.textPlaceholder'),
              spellCheck: false,
              onChange: merging ? undefined : (event) => props.onPatch(node.id, { text: event.target.value }),
              onKeyDown: (event) => event.stopPropagation(),
            }),
          ),
          h('div', {
            className: 'icv-port icv-port-out',
            title: t('text.output'),
            onPointerDown: (event) => props.onLinkStart(event, node),
          }),
          merging ? h('div', { className: 'icv-port icv-port-in', title: t('merge.hint') }) : null,
          h('div', { className: 'icv-resize', onPointerDown: (event) => props.onResize(event, node) }),
        )
      }

      /* ----- whiteboard node ----- */

      if (isWhiteboard) {
        return h(
          'div',
          {
            ref: cardRef,
            className: 'icv-node',
            'data-node-id': node.id,
            'data-kind': 'whiteboard',
            'data-selected': selected ? 'true' : 'false',
            tabIndex: 0,
            role: 'group',
            'aria-label': titleText,
            style: { left: node.x, top: node.y, width },
            onPointerDown: onCardDown,
            onFocus: () => props.onSelect(node.id),
            onKeyDown: (event) => props.onArrows(event, node),
          },
          head,
          h(WhiteboardSurface, { node, t, titleText, active: selected, onSelect: props.onSelect, onPatch: props.onPatch, onMaximize: () => props.onMaximizeWhiteboard(node.id) }),
          h('div', {
            className: 'icv-port icv-port-out',
            title: t('whiteboard.output'),
            onPointerDown: (event) => props.onLinkStart(event, node),
          }),
          h('div', { className: 'icv-port icv-port-in', title: t('whiteboard.input') }),
          h('div', { className: 'icv-resize', onPointerDown: (event) => props.onResize(event, node) }),
        )
      }

      /* ----- video node ----- */

      if (isVideo) {
        return h(
          'div',
          {
            ref: cardRef,
            className: 'icv-node',
            'data-node-id': node.id,
            'data-kind': 'video',
            'data-selected': selected ? 'true' : 'false',
            tabIndex: 0,
            role: 'group',
            'aria-label': titleText,
            style: { left: node.x, top: node.y, width },
            onPointerDown: onCardDown,
            onFocus: () => props.onSelect(node.id),
            onKeyDown: (event) => props.onArrows(event, node),
          },
          head,
          h(
            'div',
            { className: 'icv-node-body' },
            h(
              'div',
              { className: 'icv-video-wrap', 'data-empty': hasImage ? 'false' : 'true' },
              busy
                ? h(
                    'div',
                    { className: 'icv-busy' },
                    h('span', { className: 'icv-spin' }),
                    h('span', null, t('status.generating')),
                    h('span', { className: 'icv-busy-elapsed' }, `${String(elapsedSeconds)}s`),
                  )
                : hasImage
                  ? h('video', {
                      className: 'icv-video',
                      src: assetUrl(node.assetId),
                      controls: true,
                      preload: 'metadata',
                      draggable: false,
                      style: { width: '100%', display: 'block' },
                    })
                  : h(
                      'div',
                      { className: 'icv-thumb-empty' },
                      h(Icon, { name: 'video', size: 34 }),
                      h('div', null, t('video.placeholder')),
                    ),
            ),
            references.length > 0
              ? h(
                  'div',
                  { className: 'icv-refs' },
                  ...references.map((reference) =>
                    h(
                      'div',
                      { key: reference.nodeId, className: 'icv-ref', title: reference.label },
                      reference.isVideo
                        ? h('video', { src: assetUrl(reference.assetId), muted: true, preload: 'metadata', playsInline: true })
                        : h('img', { src: assetUrl(reference.assetId), alt: '' }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'icv-ref-x',
                          title: t('action.removeReference'),
                          onClick: () => props.onDetachReference(reference.nodeId, node.id),
                        },
                        '×',
                      ),
                    ),
                  ),
                )
              : null,
            h(VideoEditor, {
              node,
              t,
              graph: props.graph,
              options: props.videoModelOptions,
              references,
              onPatch: props.onPatch,
              onGenerate: props.onGenerate,
              busy,
              showPrices: props.showPrices,
            }),
            node.error ? h('div', { className: 'icv-node-error' }, node.error) : null,
          ),
          h('div', {
            className: 'icv-port icv-port-out',
            title: t('whiteboard.output'),
            style: linkable ? undefined : { display: 'none' },
            onPointerDown: (event) => props.onLinkStart(event, node),
          }),
          h('div', { className: 'icv-port icv-port-in', title: t('label.references') }),
          h('div', { className: 'icv-resize', onPointerDown: (event) => props.onResize(event, node) }),
        )
      }

      /* ----- material node (uploaded picture, no prompt or generation tools) ----- */

      if (isAsset) {
        return h(
          'div',
          {
            ref: cardRef,
            className: 'icv-node',
            'data-node-id': node.id,
            'data-kind': 'asset',
            'data-selected': selected ? 'true' : 'false',
            tabIndex: 0,
            role: 'group',
            'aria-label': titleText,
            style: { left: node.x, top: node.y, width },
            onPointerDown: onCardDown,
            onFocus: () => props.onSelect(node.id),
            onKeyDown: (event) => props.onArrows(event, node),
          },
          head,
          h(
            'div',
            { className: 'icv-node-body' },
            h(
              'div',
              {
                className: 'icv-thumb-wrap',
                'data-empty': hasImage ? 'false' : 'true',
                onContextMenu: (event) => {
                  if (!hasImage) return
                  event.preventDefault()
                  event.stopPropagation()
                  props.onImageMenu(event, node)
                },
              },
              hasImage
                ? h('img', {
                    className: upscaling ? 'icv-thumb icv-thumb-upscaling' : 'icv-thumb',
                    src: assetUrl(node.assetId),
                    alt: '',
                    draggable: false,
                    style: { height: `${String(Math.round(imageHeight))}px` },
                  })
                : h('div', { className: 'icv-thumb-empty' }, h(Icon, { name: 'image', size: 34 })),
              zoomButton,
              /**
               * While the provider works, the picture blurs in place.
               *
               * The result card appears only when it is ready, so before that
               * there was nothing on screen saying the request was understood.
               * The veil is the answer: same picture, out of focus, spinner on
               * top. The line to the result is drawn once the job lands.
               */
              upscaling && !busy
                ? h(
                    'div',
                    { className: 'icv-upscale-veil', role: 'status', 'aria-live': 'polite' },
                    h(
                      'div',
                      { className: 'icv-upscale-veil-label' },
                      h('span', { className: 'icv-spin' }),
                      h('span', null, t('upscale.running')),
                      h('span', { className: 'icv-upscale-veil-elapsed' }, `${String(upscaleSeconds)}s`),
                    ),
                    h('span', { className: 'icv-upscale-veil-elapsed' }, t('upscale.compiling')),
                  )
                : null,
              /**
               * The upscale button is deliberately not drawn here.
               *
               * A material card already carries it in the footer below; two
               * entry points for one action just made the picture look busy.
               * While a request runs the answer is the blur on the picture.
               */
              null,
            ),
          ),
          h(
            'div',
            { className: 'icv-node-foot', style: { borderTop: '1px solid var(--dsw-alias-border-l1)' } },
            h(IconButton, { name: 'crop', title: t('action.crop'), onClick: () => props.onCrop(node) }),
            h(IconButton, { name: 'upscale', title: t('upscale.title'), onClick: () => props.onUpscale(node) }),
            /* Sits beside the icons — the user reads the size as a caption of
               the picture, not as a label pinned to the far right. */
            h(
              'span',
              { className: 'icv-dims' },
              `${String(Math.round(node.width ?? 0))} × ${String(Math.round(node.height ?? 0))}`,
            ),
          ),
          h('div', {
            className: 'icv-port icv-port-out',
            title: t('whiteboard.output'),
            style: linkable ? undefined : { display: 'none' },
            onPointerDown: (event) => props.onLinkStart(event, node),
          }),
          h('div', { className: 'icv-port icv-port-in icv-port-hidden', title: t('label.references') }),
          h('div', { className: 'icv-resize', onPointerDown: (event) => props.onResize(event, node) }),
        )
      }

      /* ----- image node ----- */

      const candidates = props.candidates ?? []

      return h(
        'div',
        {
          ref: cardRef,
          className: 'icv-node',
          'data-node-id': node.id,
          'data-kind': 'image',
          'data-selected': selected ? 'true' : 'false',
          tabIndex: 0,
          role: 'group',
          'aria-label': titleText,
          style: { left: node.x, top: node.y, width },
          onPointerDown: onCardDown,
          onFocus: () => props.onSelect(node.id),
          onKeyDown: (event) => props.onArrows(event, node),
        },
        head,
        h(
          'div',
          { className: 'icv-node-body' },
          /* The picture, or the placeholder LibTV draws before one exists. */
          h(
            'div',
            {
              className: 'icv-thumb-wrap',
              'data-empty': hasImage ? 'false' : 'true',
              onContextMenu: (event) => {
                if (!hasImage) return
                event.preventDefault()
                event.stopPropagation()
                props.onImageMenu(event, node)
              },
            },
            busy
              ? h(
                  'div',
                  { className: 'icv-busy' },
                  h('span', { className: 'icv-spin' }),
                  h('span', null, t('status.generating')),
                  /**
                   * Elapsed seconds.
                   *
                   * A slow model can take over a minute (measured: 75s for a
                   * mid-tier one). Without a moving number the card looks frozen
                   * and the user cancels a request that was going to succeed.
                   */
                  h('span', { className: 'icv-busy-elapsed' }, `${String(elapsedSeconds)}s`),
                )
              : hasImage
                ? h('img', {
                    className: upscaling ? 'icv-thumb icv-thumb-upscaling' : 'icv-thumb',
                    src: assetUrl(node.assetId),
                    alt: '',
                    draggable: false,
                    style: { height: `${String(Math.round(imageHeight))}px` },
                  })
                : h(
                    'div',
                    { className: 'icv-thumb-empty' },
                    h(Icon, { name: 'image', size: 34 }),
                    props.graph.inputs(node.id).length ? null : h('div', null, t('prompt.placeholder')),
                  ),
            zoomButton,
            /* Blur while the provider works, the same as a material card. */
            upscaling && !busy
              ? h(
                  'div',
                  { className: 'icv-upscale-veil', role: 'status', 'aria-live': 'polite' },
                  h(
                    'div',
                    { className: 'icv-upscale-veil-label' },
                    h('span', { className: 'icv-spin' }),
                    h('span', null, t('upscale.running')),
                    h('span', { className: 'icv-upscale-veil-elapsed' }, `${String(upscaleSeconds)}s`),
                  ),
                  h('span', { className: 'icv-upscale-veil-elapsed' }, t('upscale.compiling')),
                )
              : null,
            /* The card stays empty until there is a result to show. */
            null,
          ),
          (!hasImage || detailsOpen) && references.length > 0
            ? h(
                'div',
                { className: 'icv-refs' },
                ...references.map((reference) =>
                  h(
                    'div',
                    { key: reference.nodeId, className: 'icv-ref', title: reference.label },
                    reference.isVideo
                      ? h('video', { src: assetUrl(reference.assetId), muted: true, preload: 'metadata', playsInline: true })
                      : h('img', { src: assetUrl(reference.assetId), alt: '' }),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'icv-ref-x',
                        title: t('action.removeReference'),
                        onClick: () => props.onDetachReference(reference.nodeId, node.id),
                      },
                      '×',
                    ),
                  ),
                ),
              )
            : null,
          !hasImage || detailsOpen ? h(PromptEditor, {
            node,
            t,
            graph: props.graph,
            expanded: false,
            candidates,
            busy,
            hasImage,
            count: node.count,
            onPatch: props.onPatch,
            onReference: props.onReference,
            onExpand: props.onExpand,
            onGenerate: props.onGenerate,
            onCount: (id, value) => props.onPatch(id, { count: value }),
            modelOptions: props.modelOptions,
            onOpenSettings: props.onOpenSettings,
            vipUnlocked: props.vipUnlocked,
            onVipRequired: props.onVipRequired,
            showPrices: props.showPrices,
          }) : null,
          node.error ? h('div', { className: 'icv-node-error' }, node.error) : null,
          hasImage && detailsOpen
            ? h(
                'div',
                { className: 'icv-node-foot', style: { borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                h(IconButton, { name: 'image', title: t('action.preview'), onClick: () => props.onPreview(node) }),
                h(IconButton, { name: 'crop', title: t('action.crop'), onClick: () => props.onCrop(node) }),
                h(IconButton, { name: 'upscale', title: t('upscale.title'), onClick: () => props.onUpscale(node) }),
                h('div', { className: 'icv-spacer', style: { flex: 1 } }),
              )
            : null,
          hasImage
            ? h(
                'div',
                { className: 'icv-image-details-toggle-wrap' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'icv-image-details-toggle',
                    'aria-expanded': detailsOpen,
                    title: detailsOpen ? t('node.detailsHide') : t('node.detailsShow'),
                    onClick: () => setDetailsOpen((value) => !value),
                  },
                  h('span', { className: 'icv-image-details-arrow', 'aria-hidden': 'true' }, detailsOpen ? '▴' : '▾'),
                  h('span', null, detailsOpen ? t('node.detailsHide') : t('node.detailsShow')),
                ),
              )
            : null,
        ),
        h('div', {
          className: 'icv-port icv-port-out',
          title: t('whiteboard.output'),
          style: linkable ? undefined : { display: 'none' },
          onPointerDown: (event) => props.onLinkStart(event, node),
        }),
        h('div', { className: 'icv-port icv-port-in', title: t('text.input') }),
        h('div', { className: 'icv-resize', onPointerDown: (event) => props.onResize(event, node) }),
      )
    }


    /* ------------------------------------------------------------------ *
     * Timing
     * ------------------------------------------------------------------ */

    /**
     * Whole seconds since `active` became true, reset each time it turns on.
     *
     * Returns 0 while inactive. A one-second tick is enough for a progress hint
     * and cheap; the interval is cleared as soon as the work ends.
     */
    function useElapsedSeconds(active) {
      const [seconds, setSeconds] = useState(0)
      useEffect(() => {
        if (!active) {
          setSeconds(0)
          return undefined
        }
        const startedAt = Date.now()
        setSeconds(0)
        const timer = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000)
        return () => clearInterval(timer)
      }, [active])
      return seconds
    }

    /* ------------------------------------------------------------------ *
     * Crash guard
     * ------------------------------------------------------------------ */

    /**
     * Keeps one broken subtree from taking the whole panel down.
     *
     * A React error thrown while rendering a node unwinds the entire tree, so a
     * bug in one card or one dialog used to leave a blank page with no way back
     * — the user could not even close the dialog. This boundary reports the
     * failure in place and offers a reset, leaving the board itself alive.
     */
    class CrashGuard extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error) {
        // Kept as a console line rather than a toast: the panel already shows the
        // message, and the console keeps the stack for whoever debugs it.
        console.error('image-canvas: subtree crashed', error)
      }

      render() {
        const error = this.state.error
        if (error === null) return this.props.children
        const t = this.props.t
        return h(
          'div',
          { className: 'icv-crash', role: 'alert' },
          h('div', { className: 'icv-crash-title' }, t('crash.title')),
          h('div', { className: 'icv-crash-body' }, String(error?.message ?? error)),
          h(
            Button,
            {
              onClick: () => {
                this.setState({ error: null })
                this.props.onReset?.()
              },
            },
            t('crash.reset'),
          ),
        )
      }
    }

    /* ------------------------------------------------------------------ *
     * The board
     * ------------------------------------------------------------------ */

    function CanvasWorkspace(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const [canvases, setCanvases] = useState(null)
      const [activeId, setActiveId] = useState('')
      const [loadError, setLoadError] = useState('')

      useEffect(() => {
        let cancelled = false
        void (async () => {
          try {
            const answer = await requestJson('/canvases', { method: 'GET' }, 30_000)
            const list = Array.isArray(answer?.canvases)
              ? answer.canvases.filter((canvas) => typeof canvas?.id === 'string' && typeof canvas?.name === 'string')
              : []
            if (list.length === 0) throw new Error(t('canvas.loadFailed'))
            if (cancelled) return
            let saved = ''
            try {
              saved = localStorage.getItem('geasy-canvas-active') ?? ''
            } catch {
              // Storage may be blocked; the first canvas is still usable.
            }
            const first = list.some((canvas) => canvas.id === saved) ? saved : list[0].id
            setCanvases(list)
            setActiveId(first)
          } catch (caught) {
            if (!cancelled) setLoadError(errText(caught))
          }
        })()
        return () => {
          cancelled = true
        }
      }, [])

      const selectCanvas = useCallback((id) => {
        setActiveId(id)
        try {
          localStorage.setItem('geasy-canvas-active', id)
        } catch {
          // The tab still switches for this page lifetime.
        }
      }, [])

      const createCanvas = useCallback(async () => {
        const answer = await requestJson('/canvases', { method: 'POST' }, 30_000)
        if (answer?.canvas?.id === undefined || !Array.isArray(answer.canvases)) throw new Error(t('canvas.loadFailed'))
        setCanvases(answer.canvases)
        selectCanvas(answer.canvas.id)
        return answer.canvas
      }, [selectCanvas, t])

      const reorderCanvas = useCallback(async (sourceId, targetId) => {
        if (sourceId === targetId || canvases === null) return
        const from = canvases.findIndex((canvas) => canvas.id === sourceId)
        const to = canvases.findIndex((canvas) => canvas.id === targetId)
        if (from < 0 || to < 0) return
        const next = canvases.slice()
        const [moved] = next.splice(from, 1)
        next.splice(to, 0, moved)
        setCanvases(next)
        try {
          const answer = await requestJson('/canvases/order', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ order: next.map((canvas) => canvas.id) }),
          }, 30_000)
          if (Array.isArray(answer?.canvases)) setCanvases(answer.canvases)
        } catch (caught) {
          setCanvases(canvases)
          throw caught
        }
      }, [canvases])

      const renameCanvas = useCallback(async (id, name) => {
        if (canvases === null) return
        const trimmed = typeof name === 'string' ? name.trim() : ''
        const current = canvases.find((canvas) => canvas.id === id)
        if (trimmed === '' || current === undefined || current.name === trimmed) return
        const next = canvases.map((canvas) => (canvas.id === id ? { ...canvas, name: trimmed } : canvas))
        setCanvases(next)
        try {
          const answer = await requestJson(`/canvases/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: trimmed }),
          }, 30_000)
          if (Array.isArray(answer?.canvases)) setCanvases(answer.canvases)
        } catch (caught) {
          setCanvases(canvases)
          throw caught
        }
      }, [canvases])

      const closeCanvas = useCallback(async (id) => {
        if (canvases === null) return
        const index = canvases.findIndex((canvas) => canvas.id === id)
        if (index < 0) return
        if (canvases.length === 1) {
          closedCanvasIds.add(id)
          let created
          try {
            const pending = activeCanvasFlushes.get(id)
            if (pending !== undefined) await Promise.all([...pending].map((task) => task.catch(() => undefined)))
            const answer = await requestJson('/canvases', { method: 'POST' }, 30_000)
            created = answer?.canvas
            if (created?.id === undefined) throw new Error(t('canvas.loadFailed'))
            await requestJson(`/canvases/${encodeURIComponent(id)}`, { method: 'DELETE' }, 30_000)
            await window.GeasyFiles?.forgetCanvasFile?.(id)
            selectCanvas(created.id)
            setCanvases([created])
          } catch (caught) {
            closedCanvasIds.delete(id)
            if (created?.id !== undefined) {
              try {
                const answer = await requestJson('/canvases', { method: 'GET' }, 30_000)
                if (Array.isArray(answer?.canvases)) setCanvases(answer.canvases)
              } catch {
                // Keep the visible canvas usable; the list refreshes next load.
              }
            }
            throw caught
          }
          return
        }
        const next = canvases.filter((canvas) => canvas.id !== id)
        closedCanvasIds.add(id)
        setCanvases(next)
        if (activeId === id) {
          const replacement = next[Math.min(index, next.length - 1)] ?? next[0]
          selectCanvas(replacement.id)
        }
        try {
          const pending = activeCanvasFlushes.get(id)
          if (pending !== undefined) await Promise.all([...pending].map((task) => task.catch(() => undefined)))
          await requestJson(`/canvases/${encodeURIComponent(id)}`, { method: 'DELETE' }, 30_000)
          await window.GeasyFiles?.forgetCanvasFile?.(id)
        } catch (caught) {
          closedCanvasIds.delete(id)
          setCanvases(canvases)
          throw caught
        }
      }, [activeId, canvases, selectCanvas, t])

      if (canvases === null) {
        return h(
          'div',
          { className: 'icv-root' },
          h('style', null, CSS),
          h('div', { className: 'icv-bar' }, h(HeaderLogo, { t })),
          h(
            'div',
            { style: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' } },
            loadError === ''
              ? [h('span', { key: 'spin', className: 'icv-spin' }), h('span', { key: 'label' }, t('canvas.loading'))]
              : h('span', { className: 'icv-chip icv-chip-error' }, `${t('canvas.loadFailed')}：${loadError}`),
          ),
        )
      }

      const active = canvases.find((canvas) => canvas.id === activeId) ?? canvases[0]
      return h(CanvasPanel, {
        ...props,
        key: active.id,
        canvasId: active.id,
        canvasName: active.name,
        canvases,
        onSelectCanvas: selectCanvas,
        onCreateCanvas: createCanvas,
        onReorderCanvas: reorderCanvas,
        onCloseCanvas: closeCanvas,
        onRenameCanvas: renameCanvas,
      })
    }

    function CanvasPanel(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const canvasId = typeof props.canvasId === 'string' && props.canvasId !== '' ? props.canvasId : 'default'
      const canvasName = typeof props.canvasName === 'string' && props.canvasName !== '' ? props.canvasName : '画布 1'
      const statePath = `/state?canvas=${encodeURIComponent(canvasId)}`
      const canvases = Array.isArray(props.canvases) && props.canvases.length > 0
        ? props.canvases
        : [{ id: canvasId, name: canvasName }]
      const onSelectCanvas = props.onSelectCanvas
      const onCreateCanvas = props.onCreateCanvas
      const onReorderCanvas = props.onReorderCanvas
      const onCloseCanvas = props.onCloseCanvas
      const onRenameCanvas = props.onRenameCanvas
      const [draggedCanvasId, setDraggedCanvasId] = useState(null)
      const [editingCanvasId, setEditingCanvasId] = useState(null)
      const [canvasNameDraft, setCanvasNameDraft] = useState('')
      const cancelCanvasRenameRef = useRef(false)
      const tabSelectTimer = useRef(null)
      useEffect(() => () => {
        if (tabSelectTimer.current !== null) clearTimeout(tabSelectTimer.current)
      }, [])
        /** Theme bridge built in apply; absent only if the plugin ran without one. */
        const themeBridge = props.theme
        const readDomMode = () =>
          typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') ? 'dark' : 'light'
        const [themeMode, setThemeMode] = useState(readDomMode)
        const themeReady = themeBridge !== undefined && themeBridge.available()
        const toggleTheme = useCallback(() => {
          themeBridge?.write(themeMode === 'dark' ? 'light' : 'dark')
          // DSH writes the attribute itself, so re-read on the next tick.
          window.setTimeout(() => setThemeMode(readDomMode()), 0)
        }, [themeBridge, themeMode])
      const stageRef = useRef(null)
      const fileRef = useRef(null)
      const rootRef = useRef(null)
      const instanceRef = useRef(null)
      if (instanceRef.current === null) instanceRef.current = `canvas-${Math.random().toString(36).slice(2)}`
      useEffect(() => {
        canvasPanelCount += 1
        return () => {
          canvasPanelCount -= 1
        }
      }, [])
      const [doc, setDoc] = useState({ nodes: [], edges: [], groups: [], view: { x: 60, y: 60, k: 1 } })
      const [settings, setSettings] = useState(null)
      const [balance, setBalance] = useState(null)
      const balanceBusyRef = useRef(false)
      const wasBusyRef = useRef(false)
      const refreshBalance = useCallback(async () => {
        if (balanceBusyRef.current) return
        balanceBusyRef.current = true
        try {
          const next = await requestJson('/balance', { method: 'GET' }, 20_000)
          setBalance({ ...next, at: Date.now() })
        } catch (caught) {
          setBalance({ ok: false, provider: '', balance: null, unit: '', error: errText(caught), at: Date.now() })
        } finally {
          balanceBusyRef.current = false
        }
      }, [])
      useEffect(() => {
        if (settings === null || !settings.hasKey) {
          setBalance(null)
          return undefined
        }
        void refreshBalance()
        const timer = setInterval(() => void refreshBalance(), 60_000)
        return () => clearInterval(timer)
      }, [settings?.hasKey, settings?.baseUrl, refreshBalance])
      const lastModelsRef = useRef(null)
      if (lastModelsRef.current === null) lastModelsRef.current = readLastModels()
      const [loaded, setLoaded] = useState(false)
      const [loadError, setLoadError] = useState('')
      const [notice, setNotice] = useState('')
      const [saveState, setSaveState] = useState('idle')
      const [saveError, setSaveError] = useState('')
      const [folderReady, setFolderReady] = useState(false)
      const folderReadyRef = useRef(false)
      const folderWriteRef = useRef(Promise.resolve())
      const [canvasFile, setCanvasFile] = useState(() =>
        window.GeasyFiles?.canvasState?.(canvasId) ?? { selected: false, name: '', permission: 'none' },
      )
      const usesDefaultFolder = canvasId === 'default' && !canvasFile.selected
      const localTargetReady = usesDefaultFolder
        ? folderReady
        : canvasFile.selected && canvasFile.permission === 'granted'
      const initialAutoSaveRef = useRef(false)
      const [selectedIds, setSelectedIds] = useState(() => new Set())
      /**
       * One card, or a set of them.
       *
       * Everything that acts on "the selection" reads these two: `selected` is
       * whichever card the detail UI follows (history rail, delete prompt) and
       * `selectedIds` is the full set a marquee produced.
       */
      const selected = selectedIds.size === 1 ? [...selectedIds][0] : null
      /**
       * Change the selection.
       *
       * Called with a bare id it replaces the selection; the optional event lets
       * Ctrl/Cmd and Shift toggle one card in or out of it, the way a file
       * manager does. A set replaces it outright, which is what a marquee wants.
       */
      const setSelected = useCallback((value, event) => {
        setSelectedIds((current) => {
          const additive = event && togglesSelection(event)
          const next = typeof value === 'function' ? value(current.size === 1 ? [...current][0] : null) : value
          if (next === null || next === undefined) return current.size === 0 ? current : new Set()
          if (Array.isArray(next)) return new Set(next)
          if (next instanceof Set) return next
          if (additive) {
            const copy = new Set(current)
            if (copy.has(next)) copy.delete(next)
            else copy.add(next)
            return copy
          }
          return current.size === 1 && [...current][0] === next ? current : new Set([next])
        })
      }, [])
      /** The marquee rectangle in stage coordinates, while one is being dragged. */
      const [marquee, setMarquee] = useState(null)
      const [preview, setPreview] = useState(null)
      const [previewSplitToken, setPreviewSplitToken] = useState(0)
      const [previewDualActive, setPreviewDualActive] = useState(false)
      const openPreview = useCallback((entry) => {
        if (entry === null || entry === undefined) return
        const item = entry.assetId ? entry : { ...entry, assetId: entry.id }
        if (!item.assetId) return
        const panel = { ...item, _previewId: newId('pv') }
        setPreview((current) => current === null ? [panel] : [...current, panel])
      }, [])
      const closePreview = useCallback((id) => {
        setPreview((current) => current === null ? current : current.filter((panel) => panel._previewId !== id))
      }, [])
      const arrangeDualPreview = useCallback(() => {
        if (preview === null || preview.length !== 2) {
          setPreviewDualActive(false)
          setNotice(t('preview.dualNeedsTwo'))
          return
        }
        setPreviewDualActive(true)
        setPreviewSplitToken((current) => current + 1)
      }, [preview, t])
      const exitDualPreview = useCallback(() => setPreviewDualActive(false), [])
      useEffect(() => {
        if (previewDualActive && (preview === null || preview.length !== 2)) setPreviewDualActive(false)
      }, [preview, previewDualActive])
      const [cropTarget, setCropTarget] = useState(null)
      /** The picture being sliced into a grid; null closes the dialog. */
      const [gridTarget, setGridTarget] = useState(null)
      /** The card waiting on "spend ¥0.38?" before upscaling; null closes it. */
      const [upscaleTarget, setUpscaleTarget] = useState(null)
      /**
       * Cards with an upscale in flight.
       *
       * The request itself is invisible by design, which left the board looking
       * frozen for the half minute the provider takes. These ids let the source
       * picture show that something is happening.
       */
      const [upscalingIds, setUpscalingIds] = useState(() => new Set())
      /** Forget that a request is in flight; a no-op when it already ended. */
      const clearUpscaling = useCallback((id) => {
        setUpscalingIds((current) => {
          if (!current.has(id)) return current
          const next = new Set(current)
          next.delete(id)
          return next
        })
      }, [])
      /** The picture being annotated; null closes the editor. */
      const [annotateTarget, setAnnotateTarget] = useState(null)
      const [expandedNode, setExpandedNode] = useState(null)
      const [whiteboardMaximized, setWhiteboardMaximized] = useState(null)
      const [addMenu, setAddMenu] = useState(null)
      const [imageMenu, setImageMenu] = useState(null)
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [vipUnlocked, setVipUnlocked] = useState(false)
      const [vipOpen, setVipOpen] = useState(false)
      const [vipMenuOpen, setVipMenuOpen] = useState(false)
      const [vipToast, setVipToast] = useState(false)
      const vipWrapRef = useRef(null)
      useEffect(() => {
        if (!vipMenuOpen) return undefined
        const onPointer = (event) => {
          if (vipWrapRef.current !== null && !vipWrapRef.current.contains(event.target)) setVipMenuOpen(false)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') setVipMenuOpen(false)
        }
        window.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('keydown', onKey, true)
        return () => {
          window.removeEventListener('pointerdown', onPointer, true)
          window.removeEventListener('keydown', onKey, true)
        }
      }, [vipMenuOpen])
      useEffect(() => {
        if (!vipToast) return undefined
        const timer = window.setTimeout(() => setVipToast(false), 3200)
        return () => window.clearTimeout(timer)
      }, [vipToast])
      const [showPrices, setShowPrices] = useState(() => {
        try {
          return window.localStorage.getItem(SHOW_PRICES_STORAGE_KEY) !== '0'
        } catch {
          return true
        }
      })
      const togglePrices = useCallback(() => {
        setShowPrices((current) => {
          const next = !current
          try {
            window.localStorage.setItem(SHOW_PRICES_STORAGE_KEY, next ? '1' : '0')
          } catch {
            // The switch still works for this session if storage is blocked.
          }
          return next
        })
      }, [])
      const [versionMenuOpen, setVersionMenuOpen] = useState(false)
      const [versionGold, setVersionGold] = useState(() => {
        try {
          return window.localStorage.getItem(UPDATED_VERSION_STORAGE_KEY) === window.GEASY_VERSION
        } catch {
          return false
        }
      })
      const [transferMenuOpen, setTransferMenuOpen] = useState(false)
      const versionWrapRef = useRef(null)
      const transferWrapRef = useRef(null)
      useEffect(() => {
        if (!versionMenuOpen) return undefined
        const onPointer = (event) => {
          if (versionWrapRef.current !== null && !versionWrapRef.current.contains(event.target)) setVersionMenuOpen(false)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') setVersionMenuOpen(false)
        }
        window.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('keydown', onKey, true)
        return () => {
          window.removeEventListener('pointerdown', onPointer, true)
          window.removeEventListener('keydown', onKey, true)
        }
      }, [versionMenuOpen])
      useEffect(() => {
        if (!transferMenuOpen) return undefined
        const onPointer = (event) => {
          if (transferWrapRef.current !== null && !transferWrapRef.current.contains(event.target)) setTransferMenuOpen(false)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') setTransferMenuOpen(false)
        }
        window.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('keydown', onKey, true)
        return () => {
          window.removeEventListener('pointerdown', onPointer, true)
          window.removeEventListener('keydown', onKey, true)
        }
      }, [transferMenuOpen])
      /** The left history rail is open until the user folds it away. */
      /** The asset library: pictures that outlive the card that made them. */
      const [libraryOpen, setLibraryOpen] = useState(false)
      const [pendingDelete, setPendingDelete] = useState(null)
      const [panning, setPanning] = useState(false)
      const panRef = useRef(null)
      const [link, setLink] = useState(null)
      const [sizes, setSizes] = useState({})
      /** Mirror for the pointer handlers, which must not read stale sizes. */
      const sizesRef = useRef(sizes)
      sizesRef.current = sizes
      const [stageBox, setStageBox] = useState({ width: 0, height: 0 })
      /**
       * Result of the update check.
       *
       * DSH's own updater reads npm, so a build shipped as a GitHub Release
       * would never hear about a new version. This panel asks the Host instead
       * and shows a banner; the state is `null` until the first answer.
       */
      const [update, setUpdate] = useState(() =>
        typeof window.GEASY_VERSION === 'string' && window.GEASY_VERSION !== ''
          ? { ok: true, current: window.GEASY_VERSION, latest: window.GEASY_VERSION, newer: false, notes: '', page: '', source: 'local' }
          : null,
      )
      const [updateBusy, setUpdateBusy] = useState(false)
      // The DSH plugin reports its installed version from the Host rather than
      // window.GEASY_VERSION. Once the matching release is installed, mark the
      // version chip gold as the web edition does.
      useEffect(() => {
        const current = typeof update?.current === 'string' ? update.current.replace(/^v/u, '') : ''
        if (current === '') return
        try {
          const marker = window.localStorage.getItem(UPDATED_VERSION_STORAGE_KEY)
          if (marker !== null && marker.replace(/^v/u, '') === current) {
            setVersionGold(true)
            window.localStorage.removeItem(UPDATED_VERSION_STORAGE_KEY)
          }
        } catch {
          // A blocked storage backend simply leaves the chip in its normal colour.
        }
      }, [update?.current])
      // The "already latest" answer needs no acknowledgement; it clears itself.
      useEffect(() => {
        const message = t('update.latestNow')
        if (notice !== message || updateBusy) return undefined
        const timer = setTimeout(() => {
          setNotice((current) => (current === message ? '' : current))
        }, 5000)
        return () => clearTimeout(timer)
      }, [notice, updateBusy, t])

      const docRef = useRef(doc)
      docRef.current = doc
      const saveTimer = useRef(null)
      const saveSeq = useRef(0)
      const savedSeq = useRef(0)
      const loadedOk = useRef(false)
      const importRef = useRef(null)
      const focusRequest = useRef(null)
      /** Where a file picked from "Upload" should land on the board. */
      const uploadOrigin = useRef(null)
      function pickFiles(point, textOnly = false) {
        if (!fileRef.current) return
        uploadOrigin.current = point
        fileRef.current.accept = textOnly ? TEXT_ACCEPT : UPLOAD_ACCEPT
        fileRef.current.click()
      }

      const modalOpen =
        cropTarget !== null || gridTarget !== null || upscaleTarget !== null || annotateTarget !== null || expandedNode !== null || whiteboardMaximized !== null || settingsOpen || libraryOpen || pendingDelete !== null || imageMenu !== null

      /**
       * The document as it should be stored.
       *
       * `busy` is kept: a generation now runs on the Host, so a saved card that
       * says busy is telling the truth — reopening the board resumes watching
       * that job. An error message is still page-local, since it describes a
       * failed attempt that will not be retried by itself; it is stored as
       * `ready` so the card comes back usable rather than stuck red.
       */
      const serializable = useCallback((value) => ({
        ...value,
        nodes: value.nodes.map((node) => {
          if (node.status === 'error') {
            const { status, error, ...rest } = node
            return { ...rest, status: 'ready' }
          }
          if (node.status === 'busy') return { ...node, error: '' }
          const { status, error, ...rest } = node
          return rest
        }),
      }), [])

      const nodesById = useMemo(() => {
        const map = new Map()
        for (const node of doc.nodes) map.set(node.id, node)
        return map
      }, [doc.nodes])
      const graph = useMemo(() => textGraph(nodesById, doc.edges), [nodesById, doc.edges])

      const registerSize = useCallback((id, size) => {
        setSizes((current) => {
          const previous = current[id]
          if (previous !== undefined && previous.width === size.width && previous.height === size.height) return current
          return { ...current, [id]: size }
        })
      }, [])

      /* ----- persistence ----- */

      /**
       * Send the current document to the Host.
       *
       * Saves are sequenced and never overlap: a slower older PUT must not land
       * after a newer one and resurrect a deleted card.
       */
      const flush = useCallback(() => {
        if (!loadedOk.current || closedCanvasIds.has(canvasId)) return Promise.resolve()
        const task = (async () => {
        const seq = saveSeq.current + 1
        saveSeq.current = seq
        const board = serializable(docRef.current)
        setSaveState('saving')
        try {
          await requestJson(statePath, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(board),
          })
        } catch (caught) {
          if (seq !== saveSeq.current) return
          setSaveState('error')
          setSaveError(errText(caught))
          return
        }
        if (seq < savedSeq.current) return
        savedSeq.current = seq
        const payload = {
          ...board,
          format: 'dsh-image-canvas-autosave',
          version: 1,
          savedAt: new Date().toISOString(),
        }
        const write = folderWriteRef.current.then(async () => {
          if (seq !== saveSeq.current) return { mode: 'stale' }
          const files = window.GeasyFiles
          if (files === undefined) return { mode: 'unsaved', error: '' }
          const fileState = files.canvasState?.(canvasId)
          if (canvasId === 'default' && !fileState?.selected) {
            if (!folderReadyRef.current) return { mode: 'unsaved', error: '' }
            try {
              await files.saveDocument(AUTOSAVE_FILE, JSON.stringify(payload, null, 2))
              return { mode: 'saved' }
            } catch (caught) {
              const mode = caught?.code === 'no-directory' || caught?.code === 'no-permission' ? 'unsaved' : 'error'
              return { mode, error: errText(caught) }
            }
          }
          try {
            const outcome = await files.saveCanvasDocument(canvasId, JSON.stringify(payload, null, 2))
            if (outcome?.mode === 'file') return { mode: 'saved' }
            if (outcome?.mode === 'none') return { mode: 'unsaved', error: '' }
            return { mode: 'error', error: outcome?.error ?? '' }
          } catch (caught) {
            return { mode: 'error', error: errText(caught) }
          }
        })
        folderWriteRef.current = write.then(() => undefined)
        const outcome = await write
        if (outcome.mode === 'stale' || seq !== saveSeq.current) return
        if (outcome.mode === 'saved') {
          setSaveState('saved')
          setSaveError('')
        } else if (outcome.mode === 'unsaved') {
          setSaveState('unsaved')
          setSaveError(outcome.error ?? '')
        } else {
          setSaveState('error')
          setSaveError(outcome.error)
        }
        })()
        let pendingSet = activeCanvasFlushes.get(canvasId)
        if (pendingSet === undefined) {
          pendingSet = new Set()
          activeCanvasFlushes.set(canvasId, pendingSet)
        }
        pendingSet.add(task)
        const clear = () => {
          pendingSet.delete(task)
          if (pendingSet.size === 0 && activeCanvasFlushes.get(canvasId) === pendingSet) {
            activeCanvasFlushes.delete(canvasId)
          }
        }
        task.then(clear, clear)
        return task
      }, [canvasId, serializable, statePath])

      const saveNow = useCallback(async () => {
        if (!loadedOk.current) return
        const files = window.GeasyFiles
        if (files === undefined) {
          setNotice(t('status.saveFailed'))
          return
        }
        const fileState = files.canvasState?.(canvasId)
        const useFolderDirectly = canvasId === 'default' && !fileState?.selected && folderReadyRef.current
        if (!useFolderDirectly) {
          try {
            await files.authorizeCanvasFile(canvasId, `${canvasName}.json`)
          } catch (caught) {
            if (caught?.name !== 'AbortError') setNotice(`${t('canvas.saveLocationFailed')}：${errText(caught)}`)
            return
          }
        }
        initialAutoSaveRef.current = true
        if (saveTimer.current !== null) {
          clearTimeout(saveTimer.current)
          saveTimer.current = null
        }
        await flush()
      }, [canvasId, canvasName, flush, t])

      const scheduleSave = useCallback(() => {
        if (!loadedOk.current) return
        setSaveState('saving')
        if (saveTimer.current !== null) clearTimeout(saveTimer.current)
        saveTimer.current = setTimeout(() => {
          saveTimer.current = null
          void flush()
        }, 650)
      }, [flush])

      useEffect(() => {
        if (window.GeasyFiles === undefined) return undefined
        return window.GeasyFiles.subscribe((next) => {
          const ready = next?.selected === true && next?.permission === 'granted'
          folderReadyRef.current = ready
          setFolderReady(ready)
        })
      }, [])

      useEffect(() => {
        const files = window.GeasyFiles
        if (files?.subscribeCanvas === undefined) return undefined
        return files.subscribeCanvas(canvasId, setCanvasFile)
      }, [canvasId])

      useEffect(() => {
        if (!loaded || !localTargetReady || initialAutoSaveRef.current) return
        initialAutoSaveRef.current = true
        scheduleSave()
      }, [loaded, localTargetReady, scheduleSave])

      /**
       * On the way out, flush instead of dropping the pending save.
       *
       * The debounce is 650ms, so leaving the panel right after starting a
       * generation used to cancel the write that recorded `busy` — the board
       * came back thinking the card was idle, and the job that finished on the
       * Host had no one to collect it. Saving synchronously here is the fix.
       */
      useEffect(() => () => {
        if (saveTimer.current !== null) {
          clearTimeout(saveTimer.current)
          saveTimer.current = null
          void flush()
        }
      }, [flush])

      useEffect(() => {
        let cancelled = false
        void (async () => {
          let board
          try {
            board = await requestJson(statePath, { method: 'GET' })
          } catch (caught) {
            // Without the stored board the canvas must stay read-only: showing an
            // empty board and then autosaving it would overwrite the real one.
            if (!cancelled) {
              setLoadError(errText(caught))
              setLoaded(true)
            }
            return
          }
          if (cancelled) return
          setDoc({
            ...migrateBoard(board),
            view: board.view ?? { x: 60, y: 60, k: 1 },
          })
          loadedOk.current = true
          setLoaded(true)
          try {
            setSettings(await requestJson('/settings', { method: 'GET' }))
          } catch {
            setSettings({ baseUrl: '', model: '', generationQuality: '2K', defaultSize: '', hasKey: false, keyMask: '', models: [], videoModels: [] })
          }
          try {
            const vip = await requestJson('/vip', { method: 'GET' })
            if (!cancelled) setVipUnlocked(vip?.unlocked === true)
          } catch {
            // A failed status check leaves the VIP gate locked.
          }
        })()
        return () => {
          cancelled = true
        }
      }, [statePath])

      useEffect(() => {
        let cancelled = false

        /**
         * Ask the Host about newer releases.
         *
         * Runs once when the panel mounts and then hourly. The Host caches the
         * answer for six hours, so this is cheap; a failure stays silent here
         * because a network hiccup is not something the user must act on.
         */
        const check = async () => {
          try {
            const answer = await requestJson('/update-check', { method: 'GET' })
            if (!cancelled && answer?.ok === true) setUpdate(answer)
          } catch {
            // A failed check is not a user-facing error; keep the last answer.
          }
          if (!cancelled) void window.GeasyUpdater?.check?.()
        }

        void check()
        const timer = setInterval(() => void check(), 60 * 60 * 1000)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [])

      const applyUpdate = useCallback(async () => {
        if (updateBusy) return
        setVersionMenuOpen(false)
        setUpdateBusy(true)
        try {
          const answer = await requestJson('/update-check?force=1', { method: 'GET' })
          if (answer?.ok === true) setUpdate(answer)
          if (answer?.ok !== true || answer.newer !== true) {
            setNotice(t('update.latestNow'))
            return
          }
          const targetVersion = String(answer.latest ?? '')
          try {
            if (targetVersion !== '') window.localStorage.setItem(UPDATED_VERSION_STORAGE_KEY, targetVersion)
          } catch {
            // The update can still proceed without the success marker.
          }
          if (answer.source === 'share' && typeof answer.page === 'string' && answer.page !== '') {
            window.location.assign(answer.page)
            return
          }
          if (window.GeasyUpdater?.applyUpdate !== undefined) {
            const applied = await window.GeasyUpdater.applyUpdate()
            if (applied !== true) throw new Error(t('update.failed'))
            return
          }
          // In DSH the plugin is installed from a GitHub Release tarball; DSH
          // owns installation. Open that release so the user can download it.
          if (typeof answer.page === 'string' && answer.page !== '') {
            window.open(answer.page, '_blank', 'noopener,noreferrer')
            return
          }
          window.location.reload()
        } catch (caught) {
          try {
            window.localStorage.removeItem(UPDATED_VERSION_STORAGE_KEY)
          } catch {
            // Ignore a storage failure while reporting the update error.
          }
          setNotice(`${t('update.failed')}：${errText(caught)}`)
        } finally {
          setUpdateBusy(false)
        }
      }, [t, updateBusy])

      useEffect(() => {
        const stage = stageRef.current
        if (stage === null) return
        const measure = () => {
          const width = stage.clientWidth
          const height = stage.clientHeight
          setStageBox((current) => (current.width === width && current.height === height ? current : { width, height }))
        }
        const observer = new ResizeObserver(measure)
        observer.observe(stage)
        measure()
        return () => observer.disconnect()
      }, [loaded])

      /* ----- document mutations ----- */

      const arrangeGroup = useCallback(() => {
        const groupId = newId('group')
        const measured = sizesRef.current
        setDoc(current => arrangeSelection(current, selectedIds, measured, groupId, t))
        scheduleSave()
      }, [selectedIds, scheduleSave, t])

      const renameGroup = (id, name) => {
        setDoc(current => ({ ...current, groups: current.groups.map(group => group.id === id ? { ...group, name } : group) }))
        scheduleSave()
      }

      const setGroupColor = (id, color) => {
        setDoc(current => ({ ...current, groups: current.groups.map(group => group.id === id ? { ...group, color } : group) }))
        scheduleSave()
      }

      const ungroup = id => {
        setDoc(current => ({ ...current, groups: current.groups.filter(group => group.id !== id) }))
        setSelected(null)
        stageRef.current?.focus({ preventScroll: true })
        scheduleSave()
      }

      const patchNode = useCallback(
        (id, patch) => {
          if (patch && typeof patch.model === 'string' && patch.model !== '') {
            const node = docRef.current.nodes.find((entry) => entry.id === id)
            if (node?.kind === 'image' || node?.kind === 'video') {
              lastModelsRef.current = { ...lastModelsRef.current, [node.kind]: patch.model }
              try {
                window.localStorage.setItem(LAST_MODEL_STORAGE_KEY, JSON.stringify(lastModelsRef.current))
              } catch {
                // Model memory is a convenience; the current session still has it.
              }
            }
          }
          setDoc((current) => ({ ...current, nodes: current.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)) }))
          scheduleSave()
        },
        [scheduleSave],
      )

      const addNode = useCallback(
        (node) => {
          setDoc((current) => ({ ...current, nodes: [...current.nodes, node] }))
          scheduleSave()
          return node
        },
        [scheduleSave],
      )

      /** Remove several cards and every edge that touched them. */
      const removeNodes = useCallback(
        (ids) => {
          const drop = new Set(ids)
          if (drop.size === 0) return
          setDoc((current) => ({
            ...current,
            nodes: current.nodes.filter((node) => !drop.has(node.id)),
            edges: current.edges.filter((edge) => !drop.has(edge.from) && !drop.has(edge.to)),
            groups: detachMembers(current.groups, drop),
          }))
          setSelectedIds((current) => {
            const next = new Set([...current].filter((id) => !drop.has(id)))
            return next.size === current.size ? current : next
          })
          scheduleSave()
        },
        [scheduleSave],
      )

      const removeNode = useCallback(
        (id) => {
          removeNodes([id])
        },
        [removeNodes],
      )

      const addEdge = useCallback(
        (from, to) => {
          if (from === to) return
          setDoc((current) => {
            if (current.edges.some((edge) => edge.from === from && edge.to === to)) return current
            return { ...current, edges: [...current.edges, { id: newId('edge'), from, to }] }
          })
          scheduleSave()
        },
        [scheduleSave],
      )

      const removeEdge = useCallback(
        (from, to) => {
          setDoc((current) => ({ ...current, edges: current.edges.filter((edge) => !(edge.from === from && edge.to === to)) }))
          scheduleSave()
        },
        [scheduleSave],
      )

      /* ----- coordinates ----- */

      const toWorld = useCallback((clientX, clientY) => {
        const stage = stageRef.current
        const view = docRef.current.view
        if (stage === null) return { x: 60, y: 60 }
        const rect = stage.getBoundingClientRect()
        return { x: (clientX - rect.left - view.x) / view.k, y: (clientY - rect.top - view.y) / view.k }
      }, [])

      const toWorldFromCentre = useCallback(() => {
        const stage = stageRef.current
        if (stage === null) return { x: 60, y: 60 }
        const rect = stage.getBoundingClientRect()
        return toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2)
      }, [toWorld])

      /* ----- zoom ----- */

      useEffect(() => {
        const stage = stageRef.current
        if (stage === null) return
        let settle = null
        const onWheel = (event) => {
          // Wheel zoom is a canvas gesture and works wherever the pointer is,
          // including over a card (selected or not). Only a popup menu that
          // scrolls itself keeps the wheel.
          if (event.target !== stage && event.target.closest?.('.icv-addmenu, .icv-refpop') !== null) return
          if (event.target !== stage && event.target.closest?.('.icv-wb-canvas[data-wb-active="true"]') !== null) return
          // Typing areas keep their native wheel scrolling instead of zooming
          // the board underneath them.
          if (event.target !== stage && event.target.closest?.('textarea, [contenteditable="true"], input[type="text"], input[type="search"], input:not([type])') !== null) return
          event.preventDefault()
          const pinch = event.ctrlKey || event.metaKey
          // Mac trackpad: a two-finger swipe (up/down/left/right) arrives as a
          // pixel-mode wheel event. Pan in both axes so vertical movement means
          // moving the board, not zooming. Zoom is reserved for pinch (ctrlKey
          // wheel) or Cmd/Ctrl + mouse wheel. Non-Mac wheel zoom and the old
          // horizontal-swipe pan remain unchanged.
          if (IS_MAC_PLATFORM && !pinch) {
            const wheelUnit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
            const dx = event.deltaX * wheelUnit
            const dy = event.deltaY * wheelUnit
            if (dx === 0 && dy === 0) return
            setDoc((current) => ({
              ...current,
              view: { ...current.view, x: current.view.x - dx, y: current.view.y - dy },
            }))
            if (settle !== null) clearTimeout(settle)
            settle = setTimeout(() => {
              settle = null
              scheduleSave()
            }, 500)
            return
          }
          // Trackpads on other platforms: a two-finger swipe arrives as a
          // pixel-mode wheel event with horizontal movement or small vertical
          // steps. Pan both axes; a classic mouse wheel keeps zooming here.
          if (!pinch && event.deltaMode === 0 && (event.deltaX !== 0 || Math.abs(event.deltaY) < 40)) {
            if (event.deltaX === 0 && event.deltaY === 0) return
            setDoc((current) => ({ ...current, view: { ...current.view, x: current.view.x - event.deltaX, y: current.view.y - event.deltaY } }))
            if (settle !== null) clearTimeout(settle)
            settle = setTimeout(() => {
              settle = null
              scheduleSave()
            }, 500)
            return
          }
          const rect = stage.getBoundingClientRect()
          const px = event.clientX - rect.left
          const py = event.clientY - rect.top
          setDoc((current) => {
            const view = current.view
            const factor = Math.exp(-event.deltaY * (IS_MAC_PLATFORM && pinch ? 0.01 : 0.0015))
            const k = clamp(view.k * factor, MIN_ZOOM, MAX_ZOOM)
            if (Math.abs(k - view.k) < 1e-6) return current
            const worldX = (px - view.x) / view.k
            const worldY = (py - view.y) / view.k
            return { ...current, view: { k, x: px - worldX * k, y: py - worldY * k } }
          })
          // The viewport is part of the document, so it has to be stored too.
          if (settle !== null) clearTimeout(settle)
          settle = setTimeout(() => {
            settle = null
            scheduleSave()
          }, 500)
        }
        stage.addEventListener('wheel', onWheel, { passive: false })
        return () => {
          if (settle !== null) clearTimeout(settle)
          stage.removeEventListener('wheel', onWheel)
        }
      }, [loaded, scheduleSave])

      /* ----- pan and marquee ----- */

      const openImageMenu = (event, node) => {
        setSelected(node.id)
        setImageMenu({
          node,
          x: Math.min(event.clientX, window.innerWidth - 210),
          y: Math.min(event.clientY, window.innerHeight - 260),
        })
      }

      const openCanvasMenu = (event, options = {}) => {
        const rect = stageRef.current.getBoundingClientRect()
        setAddMenu({
          x: event.clientX - rect.left, y: event.clientY - rect.top,
          world: toWorld(event.clientX, event.clientY), ...options,
        })
      }

      const nodeIdAtClientPoint = (clientX, clientY) => {
        let targetId = nodeIdAtPoint(clientX, clientY)
        if (targetId !== null) return targetId
        try {
          const element = typeof document.elementFromPoint === 'function'
            ? document.elementFromPoint(clientX, clientY)
            : null
          targetId = element?.closest?.('[data-node-id]')?.getAttribute('data-node-id') ?? null
        } catch {
          targetId = null
        }
        return targetId
      }

      const multiSelectedCardTarget = (event) => {
        if (selectedIds.size <= 1) return false
        if (event.target.closest?.('.icv-addmenu, .icv-minimap, .icv-refpop')) return false
        const cardId = event.target.closest?.('[data-node-id]')?.dataset.nodeId
        return typeof cardId === 'string' && selectedIds.has(cardId)
      }

      // Remember the original target before pointer capture redirects release to the stage.
      const beginPan = (event) => {
        if (panRef.current) return
        const forceGroupMenu = event.button === 2 && multiSelectedCardTarget(event)
        if (event.target.closest?.('.icv-wb-canvas[data-wb-active="true"]') !== null && !forceGroupMenu) return
        const right = canRightDrag(event) || forceGroupMenu
        const blank = event.target === event.currentTarget || event.target.matches?.('.icv-group')
        if (!right && (!blank || (event.button !== 0 && event.button !== 1))) return
        const startX = event.clientX
        const startY = event.clientY
        const stage = event.currentTarget
        const view = docRef.current.view
        if (right || event.button === 1 || event.shiftKey) {
          event.preventDefault()
          event.stopPropagation()
          const thumb = right && event.target.closest('.icv-thumb-wrap[data-empty="false"]')
          const cardId = right && event.target.closest('[data-node-id]')?.dataset.nodeId
          const imageId = thumb ? cardId : null
          const selectedCard = cardId && selectedIds.size > 1 && selectedIds.has(cardId)
          let groupId = right ? event.target.closest('[data-group-id]')?.dataset.groupId : undefined
          // Cards sit above the frame. A partial selection can form a new group,
          // while a click on a whole group should target that group directly.
          if (cardId && !thumb) {
            const owner = docRef.current.groups?.find(group => group.nodeIds.includes(cardId))
            if (owner && (!selectedCard || (owner.nodeIds.length === selectedIds.size &&
                owner.nodeIds.every(id => selectedIds.has(id))))) groupId = owner.id
          }
          const canvasMenu = right && (blank || !!groupId || selectedCard)
          panRef.current = { id: event.pointerId, startX, startY, view, imageId, canvasMenu, groupId, moved: false }
          stage.setPointerCapture(event.pointerId)
          return
        }

        // Marquee: remember where it began in screen space and track the box.
        event.preventDefault()
        stage.focus({ preventScroll: true })
        const rect = stage.getBoundingClientRect()
        const origin = { x: startX - rect.left, y: startY - rect.top }
        setMarquee({ x: origin.x, y: origin.y, w: 0, h: 0 })
        let live = { x: origin.x, y: origin.y, w: 0, h: 0 }
        const move = (moveEvent) => {
          const x = moveEvent.clientX - rect.left
          const y = moveEvent.clientY - rect.top
          live = {
            x: Math.min(origin.x, x),
            y: Math.min(origin.y, y),
            w: Math.abs(x - origin.x),
            h: Math.abs(y - origin.y),
          }
          setMarquee(live)
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          setMarquee(null)
          // A click without movement is just a click: it clears the selection.
          if (live.w < 3 && live.h < 3) {
            setSelectedIds(new Set())
            return
          }
          // Convert the screen box into board space and keep every card it
          // touches.
          const toWorldPoint = (sx, sy) => ({
            x: (sx - view.x) / view.k,
            y: (sy - view.y) / view.k,
          })
          const a = toWorldPoint(live.x, live.y)
          const b = toWorldPoint(live.x + live.w, live.y + live.h)
          const hit = new Set()
          for (const node of docRef.current.nodes) {
            if (node.request === 'upscale') continue
            const size = sizesRef.current[node.id] ?? { width: node.baseWidth ?? IMAGE_WIDTH, height: 200 }
            const right = node.x + size.width
            const bottom = node.y + size.height
            // Overlap, not containment: sweeping across a row of cards is the
            // common gesture and should take all of them.
            if (node.x < b.x && right > a.x && node.y < b.y && bottom > a.y) hit.add(node.id)
          }
          setSelectedIds(hit)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const movePan = (event) => {
        const pan = panRef.current
        if (!pan || pan.id !== event.pointerId) return
        const dx = event.clientX - pan.startX
        const dy = event.clientY - pan.startY
        if (!pan.moved) {
          if (Math.hypot(dx, dy) < 3) return
          pan.moved = true
          stageRef.current?.focus({ preventScroll: true })
          setPanning(true)
        }
        setDoc(current => ({ ...current, view: { ...pan.view, x: pan.view.x + dx, y: pan.view.y + dy } }))
      }

      const endPan = (event) => {
        const pan = panRef.current
        if (!pan || pan.id !== event.pointerId) return
        panRef.current = null
        if (pan.moved) {
          setPanning(false)
          scheduleSave()
        } else if (event.type === 'pointerup' && pan.canvasMenu) {
          openCanvasMenu(event, { groupId: pan.groupId, contextMenu: true })
        } else if (event.type === 'pointerup' && pan.imageId) {
          const node = nodesById.get(pan.imageId)
          if (node?.assetId) openImageMenu(event, node)
        }
      }

      /* ----- node gestures ----- */

      const beginMove = (event, node) => {
        event.stopPropagation()
        // Native focus on a card would replace the group just selected by a modifier click.
        if (togglesSelection(event)) {
          event.preventDefault()
          stageRef.current?.focus({ preventScroll: true })
          setSelected(node.id, event)
          return
        }
        // Dragging a card that is part of a marquee moves the whole group; drag
        // one that is not and only it moves. That is what the picked set means.
        const group = selectedIds.has(node.id) && selectedIds.size > 1 ? [...selectedIds] : [node.id]
        if (group.length > 1) {
          event.preventDefault()
          stageRef.current?.focus({ preventScroll: true })
        } else setSelected(node.id)
        dragMembers(event, group, node.id)
      }

      const beginGroupMove = (event, ids) => {
        event.preventDefault()
        event.stopPropagation()
        stageRef.current?.focus({ preventScroll: true })
        setSelected(ids)
        dragMembers(event, ids)
      }

      const dragMembers = (event, group, clickedId) => {
        const startX = event.clientX
        const startY = event.clientY
        const fromTitle = event.target?.matches?.('span.icv-node-head-title')
        let moved = false
        const origins = new Map()
        for (const id of group) {
          const entry = nodesById.get(id)
          if (entry !== undefined) origins.set(id, { x: entry.x, y: entry.y })
        }
        const zoom = docRef.current.view.k
        const move = (moveEvent) => {
          if (moveEvent.pointerId !== event.pointerId) return
          if (!moved && fromTitle && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 3) return
          const dx = (moveEvent.clientX - startX) / zoom
          const dy = (moveEvent.clientY - startY) / zoom
          if (!moved && !dx && !dy) return
          moved = true
          setDoc((current) => ({
            ...current,
            nodes: current.nodes.map((entry) => {
              const origin = origins.get(entry.id)
              if (origin === undefined) return entry
              return { ...entry, x: Math.round(origin.x + dx), y: Math.round(origin.y + dy) }
            }),
          }))
        }
        const up = (upEvent) => {
          if (upEvent.pointerId !== event.pointerId) return
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
          if (!moved && group.length > 1 && clickedId !== undefined) setSelected(clickedId)
          if (moved) scheduleSave()
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
      }

      const beginResize = (event, node) => {
        event.stopPropagation()
        event.preventDefault()
        const startX = event.clientX
        const startWidth = node.baseWidth ?? IMAGE_WIDTH
        const zoom = docRef.current.view.k
        const move = (moveEvent) => {
          const width = clamp(startWidth + (moveEvent.clientX - startX) / zoom, NODE_MIN_WIDTH, NODE_MAX_WIDTH)
          setDoc((current) => ({
            ...current,
            nodes: current.nodes.map((entry) => (entry.id === node.id ? { ...entry, baseWidth: Math.round(width) } : entry)),
          }))
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          scheduleSave()
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const connectGroupToNode = (groupId, targetId, targetNode) => {
        const current = docRef.current
        const group = current.groups.find((entry) => entry.id === groupId)
        const target = targetNode ?? current.nodes.find((entry) => entry.id === targetId)
        if (group === undefined || target === undefined) return 0
        if (group.nodeIds.includes(targetId)) {
          setNotice(t('group.linkInside'))
          return 0
        }
        if (!['image', 'video', 'whiteboard'].includes(target.kind)) {
          setNotice(t('text.target'))
          return 0
        }
        const picked = groupReferenceSources(group, current.nodes)
        const sources = [...picked.images, ...picked.videos]
        if (sources.length === 0) {
          setNotice(t('group.noMedia'))
          return 0
        }
        const already = new Set(current.edges.filter((edge) => edge.to === targetId).map((edge) => edge.from))
        const pending = sources.filter((source) =>
          source.id !== targetId && !already.has(source.id) && acceptsLink(source, target.kind),
        )
        if (pending.length === 0) {
          setNotice(t('group.alreadyLinked'))
          return 0
        }
        for (const source of pending) addEdge(source.id, targetId)
        setNotice(`${t('group.linked', { n: String(pending.length) })}${picked.clipped ? ` · ${t('group.linkLimit')}` : ''}`)
        return pending.length
      }

      /** Pull a reference line off a card, or a group of image/video cards. */
      const beginLink = (event, node) => {
        event.stopPropagation()
        event.preventDefault()
        if (event.button !== 0 || (!isTextSource(node) && node.kind !== 'whiteboard' && !node.assetId)) return
        const sourceHeight = sizesRef.current[node.id]?.height
        const startX = node.x + (node.baseWidth ?? IMAGE_WIDTH)
        const startY = node.y + (typeof sourceHeight === 'number' ? sourceHeight / 2 : DOT_TOP)
        setLink({
          from: node.id,
          startX,
          startY,
          x: startX,
          y: startY,
        })
        const move = (moveEvent) => {
          const point = toWorld(moveEvent.clientX, moveEvent.clientY)
          setLink((current) => (current === null ? null : { ...current, x: point.x, y: point.y }))
        }
        const up = (upEvent) => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          setLink(null)
          const targetId = nodeIdAtClientPoint(upEvent.clientX, upEvent.clientY)
          if (typeof targetId === 'string') {
            const target = docRef.current.nodes.find((entry) => entry.id === targetId)
            if (targetId === node.id) return
            if (!acceptsLink(node, target?.kind)) setNotice(t('text.target'))
            else if (target.kind === 'merge' && graph.wouldCycle(node.id, targetId)) setNotice(t('text.cycle'))
            else addEdge(node.id, targetId)
            return
          }
          // Empty space: offer to make the card it should connect to.
          if (stageRef.current) openCanvasMenu(upEvent, { from: node.id })
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const beginGroupLink = (event, group, bounds) => {
        if (event.button !== 0) return
        event.stopPropagation()
        event.preventDefault()
        const current = docRef.current
        const liveGroup = current.groups.find((entry) => entry.id === group.id) ?? group
        const picked = groupReferenceSources(liveGroup, current.nodes)
        if (picked.images.length + picked.videos.length === 0) {
          setNotice(t('group.noMedia'))
          return
        }
        const startX = bounds.left + bounds.width
        const startY = bounds.top + bounds.height / 2
        setLink({ fromGroupId: liveGroup.id, startX, startY, x: startX, y: startY })
        const move = (moveEvent) => {
          const point = toWorld(moveEvent.clientX, moveEvent.clientY)
          setLink((self) => (self === null ? null : { ...self, x: point.x, y: point.y }))
        }
        const up = (upEvent) => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          setLink(null)
          const targetId = nodeIdAtClientPoint(upEvent.clientX, upEvent.clientY)
          if (typeof targetId === 'string') {
            connectGroupToNode(liveGroup.id, targetId)
            return
          }
          if (stageRef.current) openCanvasMenu(upEvent, { fromGroup: liveGroup.id })
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      /* ----- assets ----- */

      const uploadBlob = useCallback(async (blob, type) => {
        if (window.GeasyHost !== undefined) {
          return await window.GeasyHost.request('/assets', {
            method: 'POST',
            headers: { 'content-type': type || blob.type || 'application/octet-stream' },
            body: blob,
          })
        }
        const response = await fetch(`${API}/assets`, {
          method: 'POST',
          headers: { 'content-type': type || blob.type || 'application/octet-stream' },
          body: blob,
        })
        const text = await response.text()
        let payload
        try {
          payload = JSON.parse(text)
        } catch {
          throw new Error(`HTTP ${String(response.status)}`)
        }
        if (!response.ok) throw new Error(payload.error ?? `HTTP ${String(response.status)}`)
        void window.GeasyFiles?.mirrorAsset?.(payload.id, blob)
        return payload
      }, [])

      const uploadFiles = useCallback(
        async (files, at) => {
          const origin = at ?? toWorldFromCentre()
          let index = 0
          for (const file of files) {
            if (file.size > UPLOAD_MAX_BYTES) {
              setNotice(`${t('error.upload')}：${file.name} ${t('error.tooLarge')}`)
              continue
            }
            try {
              if (!file.type.startsWith('image/')) {
                const text = await readTextFile(file, t)
                addNode({
                  id: newId('file'), kind: 'file', fileName: file.name, text,
                  x: Math.round(origin.x + index * 40), y: Math.round(origin.y + index * 40),
                  baseWidth: TEXT_WIDTH, status: 'ready',
                })
                index += 1
                continue
              }
              const asset = await uploadBlob(file, file.type)
              // A dropped or pasted file is material, not a prompt: it gets the
              // plain picture node with no generation controls.
              addNode({
                id: newId('ast'),
                kind: 'asset',
                x: Math.round(origin.x + index * 40),
                y: Math.round(origin.y + index * 40),
                baseWidth: IMAGE_WIDTH,
                assetId: asset.id,
                width: asset.width,
                height: asset.height,
                history: [asset.id],
                status: 'ready',
              })
            } catch (caught) {
              setNotice(`${t('error.upload')}：${errText(caught)}`)
            }
            index += 1
          }
        },
        [addNode, t, toWorldFromCentre, uploadBlob],
      )

      /** Repoint a node at another stored asset and adopt its real size. */
      const applyAsset = useCallback(
        async (nodeId, assetId) => {
          const size = await measureAsset(assetId)
          const node = docRef.current.nodes.find((entry) => entry.id === nodeId)
          const history = Array.isArray(node?.history) ? [...node.history] : []
          if (!history.includes(assetId)) history.push(assetId)
          patchNode(nodeId, {
            assetId,
            width: size.width || node?.width || 0,
            height: size.height || node?.height || 0,
            history,
            status: 'ready',
            error: '',
          })
        },
        [patchNode],
      )

      /* ----- generation ----- */

      /** Jobs already applied, so a poll that races itself cannot apply twice. */
      const appliedJobs = useRef(new Set())
      /** The repeating poll; created lazily and cleared on unmount. */
      const pollTimer = useRef(null)
      const pollBusy = useRef(false)

      /**
       * Apply one finished job to its card.
       *
       * Everything is read from the *current* document: the card may have been
       * moved, re-prompted or even deleted while the picture was being made.
       */
      const applyJob = useCallback(
        (job) => {
          const node = docRef.current.nodes.find((entry) => entry.id === job.nodeId)
          /**
           * A failed upscale leaves nothing behind.
           *
           * Its card is a hidden placeholder, so there is nowhere sensible to
           * show an error and nothing for the user to retry on — say what
           * happened in the notice bar, take the placeholder away and lift the
           * blur off the source picture.
           *
           * Either side of the pair identifies the other: the job carries the
           * placeholder's `nodeId` to `applyJob`, and the placeholder carries
           * `requestFrom`. When the placeholder is already gone, the job is
           * looked up in the live document, which still knows its source.
           */
          const dropPlaceholder = (message) => {
            if (node?.request === 'upscale' || job.kind === 'upscale') {
              const sourceId = node?.requestFrom ?? docRef.current.nodes.find((entry) => entry.id === job.nodeId)?.requestFrom
              if (typeof sourceId === 'string') clearUpscaling(sourceId)
              if (node !== undefined) removeNode(job.nodeId)
              /**
               * A card that never reached React still has to leave the stored
               * copy. `removeNode` cannot do it through a re-render, and a save
               * queued before the removal may still be carrying the card — so
               * the removal is written straight away.
               */
              if (node === undefined) scheduleSave()
              setNotice(message)
              return true
            }
            return false
          }
          if (job.status === 'error') {
            if (dropPlaceholder(`${t('upscale.failed')}：${job.error ?? ''}`)) return
            if (node === undefined) return
            patchNode(job.nodeId, { status: 'error', error: `${t('error.generate')}：${job.error ?? ''}` })
            return
          }
          const images = Array.isArray(job.images) ? job.images : []
          const first = images[0]
          if (first === undefined) {
            if (dropPlaceholder(t('upscale.failed'))) return
            if (node === undefined) return
            patchNode(job.nodeId, { status: 'error', error: t('error.generate') })
            return
          }
          // An upscale is not a generation of the card that asked for it: that
          // card was only the request's placeholder. The result becomes a plain
          // picture card — the same kind an upload makes, with a picture and no
          // prompt — and the placeholder is removed.
          if (job.kind === 'upscale') {
            const anchor = node ?? { x: 0, y: 0, baseWidth: IMAGE_WIDTH }
            /**
             * The source is linked the moment the picture exists.
             *
             * Nothing is drawn before that: while the request runs there is no
             * card and no line, only the source picture blurred in place. A
             * line to nothing on the board would read as a broken result, so
             * the card and its edge land together.
             */
            const from = node?.requestFrom
            const hasSource = typeof from === 'string' && docRef.current.nodes.some((entry) => entry.id === from)
            const placedAt = hasSource
              ? docRef.current.nodes.find((entry) => entry.id === from)
              : anchor
            const created = addNode({
              id: newId('ast'),
              kind: 'asset',
              x: Math.round(placedAt.x + (placedAt.baseWidth ?? IMAGE_WIDTH) + 120),
              y: Math.round(placedAt.y),
              baseWidth: IMAGE_WIDTH,
              assetId: first.id,
              width: first.width,
              height: first.height,
              history: [first.id],
              status: 'ready',
              title: `${t('upscale.title')} · ${String(first.width)}×${String(first.height)}`,
            })
            if (hasSource) addEdge(from, created.id)
            if (node !== undefined) removeNode(job.nodeId)
            if (node?.requestFrom !== undefined) clearUpscaling(node.requestFrom)
            setSelectedIds(new Set([created.id]))
            scheduleSave()
            return
          }
          if (node === undefined) return
          // Append against the current card, not a snapshot: a second run must
          // extend the history and anything added meanwhile must survive.
          setDoc((current) => ({
            ...current,
            nodes: current.nodes.map((entry) => {
              if (entry.id !== job.nodeId) return entry
              const base = Array.isArray(entry.history) ? entry.history : []
              const history = base
                .concat(images.map((image) => image.id))
                .filter((id, index, all) => all.indexOf(id) === index)
              return {
                ...entry,
                status: 'ready',
                assetId: first.id,
                width: first.width,
                height: first.height,
                ...(job.kind === 'video' && Number(first.duration) > 0 ? { duration: Number(first.duration) } : {}),
                history,
                error: '',
              }
            }),
          }))
          // Extra results of one batch become their own cards to the right, so a
          // four-image generation is visible instead of hidden behind a history.
          const textInputs = docRef.current.edges.filter((edge) => edge.to === job.nodeId &&
            isTextSource(docRef.current.nodes.find((entry) => entry.id === edge.from)))
          images.slice(1).forEach((image, index) => {
            const copy = addNode({
              id: newId('img'),
              kind: 'image',
              x: node.x + (node.baseWidth ?? IMAGE_WIDTH) + 90,
              y: node.y + index * 260,
              baseWidth: IMAGE_WIDTH,
              prompt: node.prompt ?? '',
              model: node.model ?? DEFAULT_MODEL,
              size: node.size ?? '',
              resolution: node.resolution,
              thinking: node.thinking,
              background: node.background,
              quality: node.quality,
              complexity: node.complexity,
              count: 1,
              assetId: image.id,
              width: image.width,
              height: image.height,
              history: [image.id],
              status: 'ready',
            })
            for (const edge of textInputs) addEdge(edge.from, copy.id)
          })
          scheduleSave()
        },
        [addEdge, addNode, clearUpscaling, patchNode, removeNode, scheduleSave, setNotice, t],
      )

      /**
       * Ask the Host what has finished and apply it.
       *
       * Cheap enough to run on a timer: one small GET, and a card only changes
       * when a job actually settles. Returns how many jobs are still running so
       * the caller can decide whether another look is worth it.
       */
      const pollJobs = useCallback(async () => {
        /**
         * -1 means "a poll is already in flight, I do not know".
         *
         * Returning 0 here used to claim the Host had nothing running, and the
         * caller stops its timer on 0 — so one slow request silently ended the
         * polling for good and a finished picture was never collected.
         */
        if (pollBusy.current) return -1
        pollBusy.current = true
        try {
          const payload = await requestJson('/jobs', { method: 'GET' }, 20_000)
          const jobs = Array.isArray(payload.jobs) ? payload.jobs : []
          const settled = jobs.filter((job) => job.status !== 'running')
          const finished = settled.filter((job) => !appliedJobs.current.has(job.id))
          if (finished.length > 0) {
            for (const job of finished) {
              appliedJobs.current.add(job.id)
              applyJob(job)
              for (const image of Array.isArray(job.images) ? job.images : []) {
                if (typeof image?.id === 'string') void mirrorHostAsset(image.id)
              }
            }
            // Tell the Host they landed, so they are not applied a second time
            // by another page or after a reload.
            await requestJson('/jobs/ack', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ids: finished.map((job) => job.id) }),
            }, 15_000).catch(() => {})
          }
          // A card marked busy with no job behind it would spin forever — that
          // is exactly what a lost page left behind before jobs existed. Only
          // cards no known job claims are cleared: one that a job just settled
          // has already been rewritten above and must not be touched again.
          const known = new Set(jobs.map((job) => job.nodeId))
          setDoc((current) => {
            const stale = current.nodes.filter((entry) => entry.status === 'busy' && !known.has(entry.id))
            if (stale.length === 0) return current
            const ids = new Set(stale.map((entry) => entry.id))
            return {
              ...current,
              nodes: current.nodes.map((entry) => (ids.has(entry.id) ? { ...entry, status: 'ready' } : entry)),
            }
          })
          return jobs.filter((job) => job.status === 'running').length
        } catch {
          // A failed poll is not worth a banner: the next tick tries again.
          return 0
        } finally {
          pollBusy.current = false
        }
      }, [applyJob])

      /**
       * Watch the Host for finished work.
       *
       * Runs once on load — that is how a page that was closed mid-run finds
       * the picture that finished while it was away — and then keeps checking
       * every two seconds while anything is still outstanding.
       *
       * "Outstanding" is deliberately not just "a card on this board says busy":
       * the pending work lives on the Host, and a card whose busy flag was never
       * written (the panel was closed inside the save debounce) must still get
       * its result. So the first check decides, and the answer drives the timer.
       */
      const busyOnBoard = doc.nodes.some((entry) => entry.status === 'busy')
      useEffect(() => {
        if (pollTimer.current !== null) {
          clearInterval(pollTimer.current)
          pollTimer.current = null
        }
        if (!loaded) return undefined
        let alive = true
        let idleChecks = 0
        const tick = async () => {
          const running = await pollJobs()
          if (!alive) return
          /**
           * Standing down is deliberately conservative.
           *
           * Only an explicit zero counts as idle, and it takes two quiet
           * answers in a row. A single wrong reading here used to end the watch
           * for good — which is how a picture that had already finished on the
           * Host never reached the board.
           */
          if (running === 0) idleChecks += 1
          else idleChecks = 0
          if (idleChecks >= 2 && pollTimer.current !== null) {
            clearInterval(pollTimer.current)
            pollTimer.current = null
            return
          }
          if (pollTimer.current === null) {
            pollTimer.current = setInterval(() => void tick(), 2000)
          }
        }
        void tick()
        return () => {
          alive = false
          if (pollTimer.current !== null) clearInterval(pollTimer.current)
          pollTimer.current = null
        }
      }, [busyOnBoard, loaded, pollJobs])

      useEffect(() => {
        if (wasBusyRef.current && !busyOnBoard) void refreshBalance()
        wasBusyRef.current = busyOnBoard
      }, [busyOnBoard, refreshBalance])


      /**
       * Run one image node.
       *
       * Incoming edges supply what the request needs: image node edges become
       * reference images, text node edges become prompt context, the way a style
       * or character note visually sitting on the line into a node would read.
       *
       * The request only *starts* the work: the Host keeps running it and
       * records the outcome in a job, which `pollJobs` picks up. That is what
       * makes leaving the canvas safe — navigating away closes this page, but
       * the picture finishes on the Host and is applied when the board returns.
       */
      const generate = useCallback(
        async (nodeId) => {
          const node = docRef.current.nodes.find((entry) => entry.id === nodeId)
          if (node?.kind === 'video') {
            const videoPrompt = imagePrompt(node, graph)
            if (!videoPrompt) {
              patchNode(nodeId, { status: 'error', error: t(videoPrompt === null ? 'text.invalid' : 'prompt.empty') })
              return
            }
            const videoReferences = docRef.current.edges
              .filter((edge) => edge.to === nodeId)
              .map((edge) => nodesById.get(edge.from))
              .filter((entry) => !isTextSource(entry) && typeof entry?.assetId === 'string')
              .map((entry) => ({
                assetId: entry.assetId,
                isVideo: entry.kind === 'video',
                duration: Number(entry.duration) || 0,
              }))
            const videoModel = node.model || DEFAULT_VIDEO_MODEL
            const videoMode = /^seedance-/u.test(videoModel) ? videoModeOf(node, videoReferences) : undefined
            patchNode(nodeId, { status: 'busy', error: '' })
            try {
              await requestJson(
                '/jobs',
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    kind: 'video',
                    nodeId,
                    prompt: videoPrompt,
                    model: videoModel,
                    resolution: node.resolution ?? '',
                    aspect_ratio: node.ratio ?? '16:9',
                    seconds: Number(node.seconds) || 5,
                    videoMode,
                    references: videoReferences.map((entry) => ({
                      assetId: entry.assetId,
                      media: entry.isVideo ? 'video' : 'image',
                      duration: entry.duration,
                    })),
                  }),
                },
                30_000,
              )
              void pollJobs()
            } catch (caught) {
              patchNode(nodeId, { status: 'error', error: `${t('error.generate')}：${errText(caught)}` })
            }
            return
          }
          if (node?.kind !== 'image') return
          const modelId = typeof node.model === 'string' && node.model !== '' ? node.model : DEFAULT_MODEL
          if (modelId === VIP_MODEL && !vipUnlocked) {
            patchNode(nodeId, { status: 'error', error: t('vip.required') })
            setNotice(t('vip.required'))
            return
          }
          const prompt = imagePrompt(node, graph)
          if (!prompt) {
            patchNode(nodeId, { status: 'error', error: t(prompt === null ? 'text.invalid' : 'prompt.empty') })
            return
          }
          const references = docRef.current.edges
            .filter((edge) => edge.to === nodeId)
            .map((edge) => nodesById.get(edge.from))
            .filter((entry) => !isTextSource(entry) && entry?.kind !== 'video' && typeof entry?.assetId === 'string')
            .map((entry) => entry.assetId)
          const byPair = usesRatioPair(modelId)
          patchNode(nodeId, { status: 'busy', error: '' })
          try {
            await requestJson(
              '/jobs',
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  nodeId,
                  prompt,
                  model: node.model ?? '',
                  size: byPair
                    ? ratioOfNode(node)
                    : pixelSize(ratioOfNode(node), resolutionForModel(node, modelId)),
                  resolution: byPair ? resolutionForModel(node, modelId) : '',
                  thinking: modelId === 'gemini-nano-banana-3' ? (node.thinking ?? 'high') : '',
                  background: modelId === 'gemini-nano-banana-3' ? (typeof node.background === 'string' ? node.background : 'opaque') : '',
                  quality: hasQuality(modelId) ? (node.quality ?? '') : '',
                  complexity: /^gpt-image-2\.6-/u.test(modelId) ? (node.complexity ?? '') : '',
                  n: node.count ?? 1,
                  references,
                }),
              },
              // Starting a job is quick; the slow part runs on the Host.
              30_000,
            )
            // The node stays busy until the job reports back.
            void pollJobs()
          } catch (caught) {
            patchNode(nodeId, { status: 'error', error: `${t('error.generate')}：${errText(caught)}` })
          }
        },
        [graph, nodesById, patchNode, pollJobs, t, vipUnlocked],
      )

      /* ----- node factories ----- */

      /** A blank image node at a board position. */
      const makeImageNode = useCallback(
        (point) => {
          // A new card starts on the configured default model (which may be a
          // custom model name), not on an empty value the picker would guess at.
          const preferred = lastModelsRef.current.image || (typeof settings?.model === 'string' && settings.model !== '' ? settings.model : DEFAULT_MODEL)
          const model = !vipUnlocked && preferred === VIP_MODEL ? DEFAULT_MODEL : preferred
          const nano = model === 'gemini-nano-banana-3'
          return {
            id: newId('img'),
            kind: 'image',
            x: Math.round(point.x),
            y: Math.round(point.y),
            baseWidth: IMAGE_WIDTH,
            prompt: '',
            model,
            size: DEFAULT_RATIO,
            resolution: nano
              ? '4K'
              : (RESOLUTIONS.includes(settings?.generationQuality) ? settings.generationQuality : DEFAULT_GENERATION_QUALITY),
            ...(nano ? { thinking: 'high', background: 'opaque' } : {}),
            count: 1,
            status: 'ready',
            history: [],
          }
        },
        [settings, vipUnlocked],
      )

      const addImageNode = useCallback(
        (point) => {
          const node = makeImageNode(point)
          addNode(node)
          setSelected(node.id)
          return node
        },
        [addNode, makeImageNode],
      )

      /** A blank video node: text/image-to-video with the 65535 video models. */
      const makeVideoNode = useCallback(
        (point) => {
          const videoModels = Array.isArray(settings?.videoModels) ? settings.videoModels : []
          const first = videoModels.find((entry) => entry.value === lastModelsRef.current.video) ?? videoModels[0]
          return {
            id: newId('vid'),
            kind: 'video',
            x: Math.round(point.x),
            y: Math.round(point.y),
            baseWidth: IMAGE_WIDTH,
            prompt: '',
            model: first?.value ?? DEFAULT_VIDEO_MODEL,
            resolution: first?.resolutions?.[0] ?? '720p',
            ratio: '16:9',
            seconds: first?.defaultDuration ?? 5,
            videoMode: first?.supportsVideoModes === true ? 'text' : undefined,
            status: 'ready',
            history: [],
          }
        },
        [settings],
      )

      const addVideoNode = useCallback(
        (point) => {
          const node = makeVideoNode(point)
          addNode(node)
          setSelected(node.id)
          return node
        },
        [addNode, makeVideoNode],
      )

      const addWhiteboardNode = useCallback(
        (point) => {
          const node = {
            id: newId('wb'),
            kind: 'whiteboard',
            x: Math.round(point.x),
            y: Math.round(point.y),
            baseWidth: WHITEBOARD_WIDTH,
            brush: 'solid',
            brushSize: WHITEBOARD_DEFAULT_BRUSH,
            brushColor: WHITEBOARD_DEFAULT_COLOR,
            strokes: [],
            status: 'ready',
          }
          addNode(node)
          setSelected(node.id)
          return node
        },
        [addNode],
      )

      const addTextNode = useCallback(
        (point, kind) => {
          const node = {
            id: newId(kind),
            kind,
            x: Math.round(point.x),
            y: Math.round(point.y),
            baseWidth: TEXT_WIDTH,
            text: kind === 'text' ? '' : undefined,
            status: 'ready',
          }
          addNode(node)
          setSelected(node.id)
          return node
        },
        [addNode],
      )

      /**
       * Put a stored picture back on the board as a new card.
       *
       * Used by the asset library: the picture already exists in the store, so
       * this only adds a node pointing at it — nothing is downloaded or
       * re-encoded.
       */
      const insertLibraryAsset = useCallback(
        (asset) => {
          // Land it where the viewport is pointing, like a new card.
          const point = toWorldFromCentre()
          const node = {
            id: newId('img'),
            kind: 'asset',
            x: Math.round(point.x),
            y: Math.round(point.y),
            baseWidth: IMAGE_WIDTH,
            assetId: asset.id,
            history: [asset.id],
            width: 0,
            height: 0,
            status: 'ready',
            prompt: '',
          }
          addNode(node)
          setSelected(node.id)
          void measureAsset(asset.id).then((size) => {
            if (size.width > 0 && size.height > 0) {
              patchNode(node.id, { width: size.width, height: size.height })
            }
          })
        },
        [addNode, patchNode, toWorldFromCentre],
      )

      /** Reference candidates for the @ picker: every other node holding an image or prose. */
      const candidatesOf = useCallback(
        (nodeId) =>
          docRef.current.nodes
            .filter((entry) => entry.id !== nodeId)
            .map((entry, index) => ({
              id: entry.id,
              assetId: entry.assetId,
              width: entry.width,
              height: entry.height,
              label:
                isTextSource(entry)
                  ? `${entry.fileName ?? t(`menu.${entry.kind}`)} · ${graph.output(entry.id)?.slice(0, 18) || '…'}`
                  : `${t('node.image')} ${String(index + 1)}`,
              kind: entry.kind,
              isText: isTextSource(entry),
              text: graph.output(entry.id),
            }))
            .filter((entry) => entry.isText ? Boolean(entry.text) : typeof entry.assetId === 'string'),
        [graph, t],
      )

      /** Attach a picked candidate: an image becomes an edge, text is quoted in. */
      const attachReference = useCallback(
        (nodeId, candidate) => {
          const node = docRef.current.nodes.find((entry) => entry.id === nodeId)
          // The typed "@" was only the trigger; drop it once the pick lands.
          const current = (node?.prompt ?? '').replace(/@\s*$/u, '')
          if (candidate.isText) {
            const quote = candidate.text.trim()
            const separator = current.trim() === '' || /[\s\n，。]$/u.test(current) ? '' : '\n'
            patchNode(nodeId, { prompt: `${current}${separator}${quote}` })
            return
          }
          if (current !== (node?.prompt ?? '')) patchNode(nodeId, { prompt: current })
          addEdge(candidate.id, nodeId)
        },
        [addEdge, patchNode],
      )

      const historyOf = useCallback((node) => {
        const list = Array.isArray(node.history) && node.history.length > 0 ? node.history : node.assetId ? [node.assetId] : []
        const index = node.assetId === undefined ? -1 : list.indexOf(node.assetId)
        return { total: list.length, index: index < 0 ? list.length - 1 : index, list }
      }, [])

      const stepHistory = useCallback(
        (nodeId, delta) => {
          const node = docRef.current.nodes.find((entry) => entry.id === nodeId)
          if (node === undefined) return
          const { list, index } = historyOf(node)
          const next = list[index + delta]
          if (typeof next === 'string') void applyAsset(nodeId, next)
        },
        [applyAsset, historyOf],
      )

      /* ----- board-level actions ----- */

      const fitView = useCallback(() => {
        const stage = stageRef.current
        if (stage === null) return
        const nodes = docRef.current.nodes
        const rect = stage.getBoundingClientRect()
        if (nodes.length === 0) {
          setDoc((current) => ({ ...current, view: { x: 60, y: 60, k: 1 } }))
          return
        }
        const bounds = nodeBounds(nodes, sizes, 240)
        const grouped = docRef.current.groups.length > 0
        const minX = bounds.minX - (grouped ? GROUP_PAD : 0)
        const minY = bounds.minY - (grouped ? GROUP_TOP : 0)
        const width = bounds.width + (grouped ? 2 * GROUP_PAD : 0)
        const height = bounds.height + (grouped ? GROUP_TOP + GROUP_PAD : 0)
        const padding = 56
        const k = clamp(Math.min((rect.width - padding * 2) / width, (rect.height - padding * 2) / height), MIN_ZOOM, 1.15)
        setDoc((current) => ({
          ...current,
          view: { k, x: (rect.width - width * k) / 2 - minX * k, y: (rect.height - height * k) / 2 - minY * k },
        }))
      }, [sizes])

      /** Double-clicking a card zooms the view to that card and centres it. */
      const focusNode = useCallback((nodeId) => {
        const stage = stageRef.current
        if (stage === null) return
        const node = docRef.current.nodes.find((entry) => entry.id === nodeId)
        if (node === undefined) return
        const size = sizesRef.current[nodeId] ?? { width: node.baseWidth ?? IMAGE_WIDTH, height: 240 }
        const rect = stage.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0 || size.width <= 0 || size.height <= 0) return
        const padding = 56
        const fit = Math.min((rect.width - padding * 2) / size.width, (rect.height - padding * 2) / size.height)
        const k = clamp(Math.max(docRef.current.view.k, fit), MIN_ZOOM, MAX_ZOOM)
        setDoc((current) => ({
          ...current,
          view: {
            k,
            x: rect.width / 2 - (node.x + size.width / 2) * k,
            y: rect.height / 2 - (node.y + size.height / 2) * k,
          },
        }))
        scheduleSave()
      }, [scheduleSave])

      const exportBoard = useCallback(async () => {
        try {
          const snapshot = serializable(docRef.current)
          const ids = new Set()
          for (const node of snapshot.nodes) {
            if (typeof node.assetId === 'string' && node.assetId !== '') ids.add(node.assetId)
            for (const id of Array.isArray(node.history) ? node.history : []) {
              if (typeof id === 'string' && id !== '') ids.add(id)
            }
          }
          const assets = {}
          for (const id of ids) {
            try {
              const response = await fetch(assetUrl(id))
              if (!response.ok) continue
              assets[id] = await blobToDataUrl(await response.blob())
            } catch { /* One unreadable picture does not block the rest of the export. */ }
          }
          const exported = { ...snapshot, format: 'dsh-image-canvas-export', version: 1, exportedAt: new Date().toISOString(), assets }
          const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = `image-canvas-${new Date().toISOString().slice(0, 10)}.json`
          anchor.click()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
          setNotice(t('notice.exported', { n: String(ids.size) }))
        } catch (caught) {
          setNotice(`${t('error.export')}：${errText(caught)}`)
        }
      }, [serializable, t])

      /** Put an exported board file back on the canvas, restoring its embedded pictures first. */
      const importBoard = useCallback(
        async (file) => {
          try {
            const text = await file.text()
            const parsed = JSON.parse(text)
            if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.nodes)) {
              throw new Error(t('error.importShape'))
            }
            const embedded = parsed.assets !== null && typeof parsed.assets === 'object' && !Array.isArray(parsed.assets)
              ? parsed.assets
              : {}
            const renamed = new Map()
            for (const [id, dataUrl] of Object.entries(embedded)) {
              if (typeof dataUrl !== 'string') continue
              const blob = dataUrlToBlob(dataUrl)
              if (blob === null) continue
              try {
                const asset = await uploadBlob(blob, blob.type)
                if (asset?.id) renamed.set(id, asset.id)
              } catch { /* One unreadable picture does not block the rest of the import. */ }
            }
            const next = migrateBoard(parsed)
            const nodes = renamed.size === 0
              ? next.nodes
              : next.nodes.map((node) => ({
                  ...node,
                  assetId: typeof node.assetId === 'string' ? (renamed.get(node.assetId) ?? node.assetId) : node.assetId,
                  history: Array.isArray(node.history) ? node.history.map((id) => renamed.get(id) ?? id) : node.history,
                }))
            setDoc({
              ...next,
              nodes,
              view: parsed.view ?? { x: 60, y: 60, k: 1 },
            })
            setSelected(null)
            setNotice('')
            scheduleSave()
          } catch (caught) {
            setNotice(`${t('error.import')}：${errText(caught)}`)
          }
        },
        [scheduleSave, t, uploadBlob],
      )

      /* ----- reload ----- */

      /**
       * Pull the board back from the Host and catch up on anything it finished.
       *
       * Two situations need this and neither had a way out before: work that
       * finished while the window was away (a slow upscale can take five
       * minutes, and a closed panel collects it only on its next mount), and a
       * page that started reading the Host before another page wrote to it.
       *
       * Whatever is on screen is written first, so a pending edit is not lost,
       * and only the document is replaced — the camera, the selection and any
       * open dialog stay where the user put them.
       */
      const [refreshing, setRefreshing] = useState(false)
      const refreshBoard = useCallback(async () => {
        if (refreshing) return
        setRefreshing(true)
        try {
          if (loadedOk.current) await flush()
          const board = await requestJson(statePath, { method: 'GET' }, 30_000)
          const { nodes, edges, groups } = migrateBoard(board)
          setDoc((current) => ({ ...current, nodes, edges, groups }))
          // A selection pointing at a card that is gone must not linger.
          setSelectedIds((current) => {
            const alive = new Set(nodes.map((node) => node.id))
            const kept = new Set([...current].filter((id) => alive.has(id)))
            return kept.size === current.size ? current : kept
          })
          // A job may have finished since this page last looked.
          void pollJobs()
          setNotice(t('notice.refreshed'))
        } catch (caught) {
          setNotice(`${t('action.refreshFailed')}：${errText(caught)}`)
        } finally {
          setRefreshing(false)
        }
      }, [flush, pollJobs, refreshing, statePath, t])

      /* ----- crop ----- */

      /**
       * Put a derived picture on the board as its own card.
       *
       * Draft of the source card, offset to the right so the two are visibly a
       * pair — the source keeps its pixels and its history untouched, which is
       * what the annotation editor promises. Opening the preview from the
       * library has no source card at all, so the copy simply lands where the
       * viewport is looking.
       */
      const addDerivedNode = useCallback(
        (asset, source, extra) => {
          const point =
            source === undefined || source === null
              ? toWorldFromCentre()
              : { x: source.x + (source.baseWidth ?? IMAGE_WIDTH) + 120, y: source.y }
          const node = {
            id: newId('img'),
            kind: 'asset',
            x: Math.round(point.x),
            y: Math.round(point.y),
            baseWidth: IMAGE_WIDTH,
            assetId: asset.id,
            history: [asset.id],
            width: asset.width || 0,
            height: asset.height || 0,
            status: 'ready',
            error: '',
            prompt: '',
            ...extra,
          }
          addNode(node)
          setSelected(node.id)
          return node
        },
        [addNode, toWorldFromCentre],
      )

      /**
       * Annotate: always a new card.
       *
       * The editor's contract is that drawing is an operation on a copy, so the
       * result never overwrites the card it came from. A reference edge is
       * drawn back to the source, which keeps the two visibly related on the
       * board the way a manual "use as reference" would.
       */
      const applyAnnotation = useCallback(
        async (blob, source) => {
          const asset = await uploadBlob(blob, 'image/png')
          const live = docRef.current.nodes.some((entry) => entry.id === source.id)
          const created = addDerivedNode(asset, live ? source : undefined)
          if (live) addEdge(source.id, created.id)
        },
        [addDerivedNode, addEdge, uploadBlob],
      )

      /**
       * Crop: replaces the picture on the card it came from.
       *
       * Cropping is a way to trim an existing card, so the trimmed version
       * becoming current — with the old one kept in the history — is what the
       * dialog has always done. Opened from the library there is no card to
       * patch, and the copy gets one of its own rather than vanishing.
       */
      const applyCrop = useCallback(
        async (blob, target) => {
          const asset = await uploadBlob(blob, 'image/png')
          const live = docRef.current.nodes.some((entry) => entry.id === target.id)
          if (!live) {
            addDerivedNode(asset, undefined)
            return
          }
          const history = Array.isArray(target.history) ? [...target.history] : []
          if (!history.includes(asset.id)) history.push(asset.id)
          patchNode(target.id, {
            assetId: asset.id,
            width: asset.width || target.width || 0,
            height: asset.height || target.height || 0,
            status: 'ready',
            error: '',
            history,
          })
        },
        [addDerivedNode, patchNode, uploadBlob],
      )

      /**
       * Slice a card into a grid of new cards.
       *
       * Every tile is stored and placed as a card of its own, in the same
       * reading order the grid was cut in, and each one is linked back to the
       * picture it came from — the same relationship "use as reference" makes,
       * so a sliced board reads as "this came from that" without extra wiring.
       * The source is never modified: slicing is a way to fan a picture out,
       * not to trim it.
       */
      const applyGrid = useCallback(
        async (tiles, source, meta) => {
          const live = docRef.current.nodes.some((entry) => entry.id === source.id)
          const origin = live
            ? { x: source.x + (source.baseWidth ?? IMAGE_WIDTH) + 120, y: source.y }
            : toWorldFromCentre()
          const cols = Math.max(1, meta?.cols ?? 1)
          const gutterX = 24
          const gutterY = 24
          const tileWidth = 200
          const created = []
          for (let index = 0; index < tiles.length; index += 1) {
            const tile = tiles[index]
            const asset = await uploadBlob(tile.blob, 'image/png')
            const col = index % cols
            const row = Math.floor(index / cols)
            const node = addDerivedNode(
              asset,
              undefined,
              {
                x: Math.round(origin.x + col * (tileWidth + gutterX)),
                y: Math.round(origin.y + row * (tileWidth + 120 + gutterY)),
                baseWidth: tileWidth,
                title: `${t('node.image')} ${String(tile.row + 1)}-${String(tile.col + 1)}`,
              },
            )
            if (live) addEdge(source.id, node.id)
            created.push(node.id)
          }
          setSelectedIds(new Set(created))
          if (created.length > 0) setNotice(t('grid.done', { n: String(created.length) }))
          return created
        },
        [addDerivedNode, addEdge, t, toWorldFromCentre, uploadBlob],
      )

      /**
       * Upscale a card into a new card, then generate it.
       *
       * Nothing is drawn while it runs: no second card and no line. The source
       * picture blurs in place instead, and the result card plus its edge to
       * the source land together when the job reports back — a line drawn to a
       * card that does not exist yet only made the board look unfinished. The
       * size follows the source's own aspect ratio: only the longest edge is
       * pinned.
       */
      const runUpscale = useCallback(
        async (source) => {
          const size = upscaleSize(source.width, source.height)
          const live = docRef.current.nodes.some((entry) => entry.id === source.id)
          const point = live
            ? { x: source.x + (source.baseWidth ?? IMAGE_WIDTH) + 120, y: source.y }
            : toWorldFromCentre()
          /**
           * A placeholder card carries the request.
           *
           * Upscaling needs a card for the job to report against, but the person
           * asked for a picture, not another prompt box — so this one is hidden
           * from view by being marked as a request and is replaced by a plain
           * picture card the moment the result lands. It is not linked to the
           * source: the edge is added with the result.
           */
          const placeholder = addNode({
            id: newId('img'),
            kind: 'image',
            x: Math.round(point.x),
            y: Math.round(point.y),
            baseWidth: source.baseWidth ?? IMAGE_WIDTH,
            prompt: UPSCALE_PROMPT,
            model: UPSCALE_MODEL,
            size: `${String(size.width)}x${String(size.height)}`,
            count: 1,
            status: 'ready',
            history: [],
            request: 'upscale',
            /** Which card is being upscaled, so its blur can be lifted. */
            requestFrom: source.id,
          })
          scheduleSave()
          // `generate` reads the document, so the card has to be in it first.
          // Writing it into the ref here — rather than waiting for the next
          // render — makes that true immediately and keeps the call synchronous,
          // which matters because this runs on the user's click.
          docRef.current = {
            ...docRef.current,
            nodes: [...docRef.current.nodes, placeholder],
          }
          patchNode(placeholder.id, { status: 'busy' })
          /* The document above bypassed React, so the debounced save would
             still carry the version without the placeholder. Write it now. */
          scheduleSave()
          // Tracked by the source card: that is the one still on screen, so that
          // is the one that can show something is happening.
          setUpscalingIds((current) => new Set(current).add(source.id))
          try {
            await requestJson(
              '/jobs',
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  kind: 'upscale',
                  nodeId: placeholder.id,
                  prompt: UPSCALE_PROMPT,
                  model: UPSCALE_MODEL,
                  size: `${String(size.width)}x${String(size.height)}`,
                  n: 1,
                  references: typeof source.assetId === 'string' ? [source.assetId] : [],
                }),
              },
              30_000,
            )
            void pollJobs()
          } catch (caught) {
            removeNode(placeholder.id)
            clearUpscaling(source.id)
            setNotice(`${t('upscale.failed')}：${errText(caught)}`)
          }
          return placeholder
        },
        [addNode, patchNode, pollJobs, removeNode, scheduleSave, t, toWorldFromCentre],
      )

      /* ----- keyboard ----- */

      useEffect(() => {
        const onKey = (event) => {
          const target = event.target
          const typing =
            target instanceof HTMLElement &&
            (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
          if (typing) return
          // A dialog owns the keyboard while it is open: Delete must not stack a
          // confirmation on top of it, and Escape there closes the dialog only.
          if (modalOpen || addMenu) return
          if ((event.key === 'Delete' || event.key === 'Backspace') && selectedIds.size > 0) {
            event.preventDefault()
            // One card asks the usual "are you sure"; a marquee of several is
            // already a deliberate sweep, so it is removed in one go.
            if (selectedIds.size === 1) {
              setPendingDelete([...selectedIds][0])
              return
            }
            removeNodes([...selectedIds])
            return
          }
          if (event.key === 'Escape') {
            setSelected(null)
            return
          }
          if ((event.ctrlKey || event.metaKey) && event.key === '0') {
            event.preventDefault()
            fitView()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [fitView, modalOpen, addMenu, removeNodes, selectedIds])

      /* ----- native clipboard, including Cmd/Ctrl+C and Cmd/Ctrl+V ----- */

      const [copiedCount, setCopiedCount] = useState(0)
      useEffect(() => {
        if (!copiedCount) return
        const timer = setTimeout(() => setCopiedCount(0), 1800)
        return () => clearTimeout(timer)
      }, [copiedCount])

      useEffect(() => {
        if (modalOpen || addMenu || !loadedOk.current) return
        const ownsClipboard = (event) => {
          const root = rootRef.current
          if (!root || event.defaultPrevented || !event.clipboardData) return false
          const target = event.composedPath?.()[0] ?? event.target
          const active = document.activeElement
          if (isEditor(target) || isEditor(active)) return false
          const idle = target === document || target === document.body || target === document.documentElement
          if (!idle) return root.contains(target)
          if (active && active !== document.body && active !== document.documentElement) return root.contains(active)
          return lastCanvasPanel === instanceRef.current || (event.type === 'paste' && canvasPanelCount === 1)
        }
        const onCopy = (event) => {
          if (!selectedIds.size || !ownsClipboard(event) || window.getSelection()?.isCollapsed === false) return
          const clip = copySelection(docRef.current, selectedIds)
          if (!clip) return
          event.clipboardData.setData(NODE_CLIP, clip.token)
          event.preventDefault()
          nodeClipboard = clip
          setCopiedCount(clip.nodes.length)
        }
        const onPaste = (event) => {
          if (!ownsClipboard(event)) return
          const data = event.clipboardData
          if (data.files.length) {
            event.preventDefault()
            void uploadFiles(Array.from(data.files), toWorldFromCentre())
            return
          }
          if (!nodeClipboard || data.getData(NODE_CLIP) !== nodeClipboard.token) return
          event.preventDefault()
          const copies = pasteSelection(nodeClipboard, docRef.current.view, stageBox, sizesRef.current)
          setDoc(current => ({
            ...current, nodes: [...current.nodes, ...copies.nodes], edges: [...current.edges, ...copies.edges],
            groups: [...(current.groups ?? []), ...copies.groups],
          }))
          stageRef.current?.focus({ preventScroll: true })
          setSelectedIds(new Set(copies.nodes.map(node => node.id)))
          setCopiedCount(0)
          scheduleSave()
        }
        window.addEventListener('copy', onCopy)
        window.addEventListener('paste', onPaste)
        return () => {
          window.removeEventListener('copy', onCopy)
          window.removeEventListener('paste', onPaste)
        }
      }, [modalOpen, addMenu, loaded, selectedIds, stageBox, scheduleSave, toWorldFromCentre, uploadFiles])

      /* ----- geometry ----- */

      /** Reference images already lined into one image node. */
      const referencesOf = useCallback(
        (nodeId) =>
          doc.edges
            .filter((edge) => edge.to === nodeId)
            .map((edge) => {
              const node = nodesById.get(edge.from)
              if (node === undefined || isTextSource(node) || node.assetId === undefined) return null
              const ordinal = docRef.current.nodes.findIndex((entry) => entry.id === node.id) + 1
              return {
                nodeId: edge.from,
                assetId: node.assetId,
                isVideo: node.kind === 'video',
                width: Number(node.width) || 0,
                height: Number(node.height) || 0,
                duration: Number(node.duration) || 0,
                label: `${t(node.kind === 'video' ? 'node.video' : 'node.image')} ${String(ordinal)}`,
              }
            })
            .filter((entry) => entry !== null),
        [doc.edges, nodesById, t],
      )

      const edgePath = useCallback(
        (from, to) => {
          const source = nodesById.get(from)
          const target = nodesById.get(to)
          if (source === undefined || target === undefined) return ''
          const ax = source.x + (source.baseWidth ?? IMAGE_WIDTH)
          const sourceSize = sizes[from]
          const targetSize = sizes[to]
          const ay = source.y + (typeof sourceSize?.height === 'number' ? sourceSize.height / 2 : DOT_TOP)
          const bx = target.x
          const by = target.y + (typeof targetSize?.height === 'number' ? targetSize.height / 2 : DOT_TOP)
          const curve = Math.max(46, Math.abs(bx - ax) * 0.45)
          return `M ${ax} ${ay} C ${ax + curve} ${ay}, ${bx - curve} ${by}, ${bx} ${by}`
        },
        [nodesById, sizes],
      )

      const linkPath = useMemo(() => {
        if (link === null || typeof link.startX !== 'number' || typeof link.startY !== 'number') return ''
        const ax = link.startX
        const ay = link.startY
        const curve = Math.max(46, Math.abs(link.x - ax) * 0.45)
        return `M ${ax} ${ay} C ${ax + curve} ${ay}, ${link.x - curve} ${link.y}, ${link.x} ${link.y}`
      }, [link])

      const minimap = useMemo(() => {
        const nodes = doc.nodes
        if (nodes.length === 0) return null
        const { minX, minY, width, height } = nodeBounds(nodes, sizes)
        return { minX, minY, width, height, scale: Math.min(156 / width, 100 / height) }
      }, [doc.nodes, sizes])

      const view = doc.view
      const zoomLabel = `${String(Math.round(view.k * 100))}%`
      const saveStatus = localTargetReady ? saveState : 'unsaved'
      const providerLabel = settings?.providerName || 'API'
      const balanceValue = balance?.ok === true && typeof balance.balance === 'number' ? balance.balance : null
      const balanceText = balanceValue === null
        ? (settings === null || !settings.hasKey ? '' : balance?.ok === false ? t('balance.unavailable') : t('balance.loading'))
        : `${balance.unit && balance.unit !== 'USD' ? `${balance.unit} ` : '$'}${balanceValue.toFixed(2)}`
      const balanceTip = settings === null || !settings.hasKey
        ? t('balance.noKeyTip', { name: providerLabel })
        : balanceValue !== null
          ? t('balance.tip', { name: providerLabel, amount: balanceText })
          : balance?.ok === false
            ? t('balance.errorTip', { name: providerLabel, error: balance.error || t('balance.unavailable') })
            : t('balance.loadingTip', { name: providerLabel })
      const clearPendingTabSelect = () => {
        if (tabSelectTimer.current !== null) {
          clearTimeout(tabSelectTimer.current)
          tabSelectTimer.current = null
        }
      }
      const selectCanvasFromTab = (event, canvas) => {
        if (canvas.id === canvasId) return
        clearPendingTabSelect()
        const onTitle = event.target?.closest?.('.icv-tab-title') !== null
        if (!onTitle) {
          onSelectCanvas?.(canvas.id)
          return
        }
        tabSelectTimer.current = setTimeout(() => {
          tabSelectTimer.current = null
          onSelectCanvas?.(canvas.id)
        }, 250)
      }
      const createCanvasFromTab = () => {
        if (typeof onCreateCanvas !== 'function') return
        void onCreateCanvas().catch((caught) => setNotice(`${t('canvas.loadFailed')}：${errText(caught)}`))
      }
      const beginRenameCanvas = (canvas) => {
        clearPendingTabSelect()
        cancelCanvasRenameRef.current = false
        setDraggedCanvasId(null)
        setEditingCanvasId(canvas.id)
        setCanvasNameDraft(canvas.name)
      }
      const finishRenameCanvas = (canvasId, commit) => {
        if (editingCanvasId !== canvasId) return
        const name = canvasNameDraft.trim()
        const original = canvases.find((canvas) => canvas.id === canvasId)?.name
        setEditingCanvasId(null)
        setCanvasNameDraft('')
        if (commit && name !== '' && name !== original && typeof onRenameCanvas === 'function') {
          void onRenameCanvas(canvasId, name).catch((caught) => setNotice(`${t('canvas.renameFailed')}：${errText(caught)}`))
        }
      }
      const closeCanvasFromTab = (id) => {
        clearPendingTabSelect()
        if (typeof onCloseCanvas !== 'function') return
        void onCloseCanvas(id).catch((caught) => setNotice(`${t('canvas.closeFailed')}：${errText(caught)}`))
      }
      const reorderCanvasFromTab = (sourceId, targetId) => {
        if (typeof onReorderCanvas !== 'function') return
        void onReorderCanvas(sourceId, targetId).catch((caught) => setNotice(`${t('canvas.reorderFailed')}：${errText(caught)}`))
      }
      const startTabDrag = (event, canvas) => {
        clearPendingTabSelect()
        setDraggedCanvasId(canvas.id)
        if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
          event.dataTransfer.effectAllowed = 'move'
          try {
            event.dataTransfer.setData('text/plain', canvas.id)
          } catch {
            // Some embedded browsers expose a read-only drag store.
          }
        }
      }
      const dragOverTab = (event, targetId) => {
        if (draggedCanvasId === null || draggedCanvasId === targetId) return
        event.preventDefault()
        if (event.dataTransfer !== null && event.dataTransfer !== undefined) event.dataTransfer.dropEffect = 'move'
      }
      const dropTab = (event, targetId) => {
        event.preventDefault()
        let sourceId = draggedCanvasId
        if (sourceId === null) {
          try {
            sourceId = event.dataTransfer?.getData('text/plain') || null
          } catch {
            sourceId = null
          }
        }
        setDraggedCanvasId(null)
        if (sourceId !== null && sourceId !== targetId) reorderCanvasFromTab(sourceId, targetId)
      }
      const mod = IS_MAC_PLATFORM ? '⌘' : 'Ctrl'
      const selectedGroup = doc.groups.find(group => group.nodeIds.length === selectedIds.size && group.nodeIds.every(id => selectedIds.has(id)))
      const hint = copiedCount ? t('panel.copied', { n: copiedCount, mod })
        : selectedGroup ? t('panel.group', { mod })
        : selectedIds.size > 1 ? t('panel.multi', { n: selectedIds.size, mod })
        : selectedIds.size ? t('panel.selection', { n: selectedIds.size, mod }) : t(IS_MAC_PLATFORM ? 'panel.hintMac' : 'panel.hint')

      /* ----- render ----- */

      if (!loaded) {
        return h(
          'div',
          { className: 'icv-root' },
          h('style', null, CSS),
          h('div', { className: 'icv-bar' }, h(HeaderLogo, { t })),
          h(
            'div',
            { style: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' } },
            h('span', { className: 'icv-spin' }),
            h('span', null, t('status.loading')),
          ),
        )
      }

      return h(
        'div',
        {
          className: 'icv-root',
          ref: rootRef,
          onKeyDown: event => {
            if (modalOpen || addMenu || marquee || link) return
            handleGroupKey(event, selectedIds, arrangeGroup)
            if (event.defaultPrevented || isEditor(event.target) || event.nativeEvent?.isComposing) return
            if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'z') return
            const onlyId = selectedIds.size === 1 ? [...selectedIds][0] : null
            const node = onlyId === null ? undefined : docRef.current.nodes.find((entry) => entry.id === onlyId)
            if (node?.kind !== 'whiteboard' || !Array.isArray(node.strokes) || node.strokes.length === 0) return
            event.preventDefault()
            event.stopPropagation()
            patchNode(node.id, { strokes: node.strokes.slice(0, -1) })
          },
          onPointerDownCapture: () => {
            lastCanvasPanel = instanceRef.current
          },
        },
        h('style', null, CSS),
        h(
          'div',
          { className: 'icv-bar' },
          h(
            'div',
            { className: 'icv-brand' },
            h(HeaderLogo, { t }),
            h(
              'div',
              { className: 'icv-vip-wrap', ref: vipWrapRef },
              h(
                'button',
                {
                  type: 'button',
                  className: 'icv-vip-btn',
                  'data-tip': vipUnlocked ? t('vip.unlocked') : t('vip.unlockHint'),
                  'aria-label': 'VIP',
                  'aria-haspopup': vipUnlocked ? 'dialog' : undefined,
                  'aria-expanded': vipUnlocked ? vipMenuOpen : undefined,
                  'data-vip-unlocked': vipUnlocked ? 'true' : 'false',
                  'data-vip-menu-open': vipMenuOpen ? 'true' : 'false',
                  onClick: () => {
                    if (vipUnlocked) setVipMenuOpen((open) => !open)
                    else setVipOpen(true)
                  },
                },
                h('span', { className: 'icv-vip-ink icv-vip-word' }, 'VIP'),
              ),
              vipUnlocked && vipMenuOpen
                ? h(
                    'div',
                    {
                      className: 'icv-vip-menu',
                      role: 'dialog',
                      'aria-label': t('vip.menuLabel'),
                      'data-vip-menu': 'true',
                    },
                    h(
                      'div',
                      { className: 'icv-vip-menu-inner' },
                      h(
                        'div',
                        { className: 'icv-vip-menu-row', 'data-vip-row': 'seedream' },
                        h('span', { className: 'icv-vip-ink icv-vip-menu-text' }, 'Seedream 5.5模型'),
                        h(GoldLockIcon, { open: true, label: t('vip.lockOpen') }),
                      ),
                      h(
                        'div',
                        { className: 'icv-vip-menu-row', 'data-vip-row': 'minimax' },
                        h('span', { className: 'icv-vip-ink icv-vip-menu-text' }, 'Minimax H3'),
                        h(GoldLockIcon, { open: false, label: t('vip.lockClosed') }),
                      ),
                    ),
                  )
                : null,
            ),
          ),
          h(BarIconButton, { name: 'gear', title: t('action.settings'), onClick: () => setSettingsOpen(true) }),
          /**
           * Pull the board and any finished work back from the Host.
           *
           * Work runs on the Host, so a picture can finish while this page is
           * open and nothing here would know. This is the way to look again.
           */
          h(BarIconButton, {
            name: 'refresh',
            title: refreshing ? t('status.refreshing') : t('action.refresh'),
            onClick: () => void refreshBoard(),
            disabled: refreshing || !loaded,
          }),
          h(
            'div',
            { className: 'icv-tabs-wrap' },
            h(
              'div',
              { className: 'icv-tabs', role: 'tablist', 'aria-label': t('canvas.tabs') },
            ...canvases.map((canvas) =>
              h(
                'div',
                {
                  key: canvas.id,
                  role: 'tab',
                  tabIndex: 0,
                  className: 'icv-tab',
                  'aria-selected': canvas.id === canvasId,
                  'aria-label': canvas.name,
                  'data-dragging': draggedCanvasId === canvas.id ? 'true' : undefined,
                  'data-tip': canvas.name,
                  draggable: editingCanvasId !== canvas.id,
                  onClick: (event) => selectCanvasFromTab(event, canvas),
                  onKeyDown: (event) => {
                    if (event.target !== event.currentTarget) return
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    onSelectCanvas?.(canvas.id)
                  },
                  onDragStart: (event) => startTabDrag(event, canvas),
                  onDragOver: (event) => dragOverTab(event, canvas.id),
                  onDrop: (event) => dropTab(event, canvas.id),
                  onDragEnd: () => setDraggedCanvasId(null),
                },
                editingCanvasId === canvas.id
                  ? h('input', {
                      className: 'icv-tab-input',
                      value: canvasNameDraft,
                      maxLength: 60,
                      autoFocus: true,
                      spellCheck: false,
                      'aria-label': t('canvas.rename'),
                      'data-tip': t('canvas.rename'),
                      onFocus: (event) => event.currentTarget.select(),
                      onPointerDown: (event) => event.stopPropagation(),
                      onClick: (event) => event.stopPropagation(),
                      onDoubleClick: (event) => event.stopPropagation(),
                      onChange: (event) => setCanvasNameDraft(event.target.value),
                      onBlur: () => {
                        if (cancelCanvasRenameRef.current) {
                          cancelCanvasRenameRef.current = false
                          setEditingCanvasId(null)
                          setCanvasNameDraft('')
                          return
                        }
                        finishRenameCanvas(canvas.id, true)
                      },
                      onKeyDown: (event) => {
                        event.stopPropagation()
                        if (event.nativeEvent.isComposing) return
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          event.currentTarget.blur()
                        } else if (event.key === 'Escape') {
                          event.preventDefault()
                          cancelCanvasRenameRef.current = true
                          event.currentTarget.blur()
                        }
                      },
                    })
                  : h('span', {
                      className: 'icv-tab-title',
                      'data-tip': t('canvas.rename'),
                      onDoubleClick: (event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        beginRenameCanvas(canvas)
                      },
                    }, canvas.name),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'icv-tab-close',
                    disabled: typeof onCloseCanvas !== 'function',
                    draggable: false,
                    'data-tip': t('canvas.close'),
                    'aria-label': `${t('canvas.close')} ${canvas.name}`,
                    onDragStart: (event) => event.stopPropagation(),
                    onClick: (event) => {
                      event.stopPropagation()
                      closeCanvasFromTab(canvas.id)
                    },
                  },
                  h(Icon, { name: 'close', size: 11 }),
                ),
              ),
            ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'icv-tab-add',
                'data-tip': t('canvas.new'),
                'aria-label': t('canvas.new'),
                disabled: typeof onCreateCanvas !== 'function',
                onClick: createCanvasFromTab,
              },
              h(Icon, { name: 'plus', size: 15 }),
            ),
          ),
          settings === null
            ? null
            : h('button', {
                type: 'button',
                className: 'icv-chip icv-chip-btn icv-balance-chip',
                'data-tip': balanceTip,
                onClick: () => void refreshBalance(),
              }, balanceText === '' ? providerLabel : `${providerLabel} · ${balanceText}`),
          saveStatus === 'saved'
            ? h('button', {
                type: 'button',
                className: 'icv-chip icv-chip-ok icv-chip-btn',
                'data-tip': t('status.savedHint'),
                onClick: () => void saveNow(),
              }, t('status.saved'))
            : null,
          saveStatus === 'saving' ? h('span', { className: 'icv-chip' }, t('status.saving')) : null,
          saveStatus === 'unsaved'
            ? h('button', {
                type: 'button',
                className: 'icv-chip icv-chip-error icv-chip-btn',
                'data-tip': t('status.unsavedHint'),
                onClick: () => void saveNow(),
              }, t('status.unsaved'))
            : null,
          saveStatus === 'error'
            ? h('button', {
                type: 'button',
                className: 'icv-chip icv-chip-error icv-chip-btn',
                'data-tip': saveError || t('status.saveRetry'),
                onClick: () => void saveNow(),
              }, t('status.saveFailed'))
            : null,
          settings !== null && !settings.hasKey
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'icv-chip icv-chip-warn',
                  'data-tip': t('status.noKeyHint'),
                  style: { cursor: 'pointer' },
                  onClick: () => setSettingsOpen(true),
                },
                t('status.noKey'),
              )
            : null,
          h('span', {
            className: 'icv-chip icv-zoom-chip',
            'data-tip': t('status.zoomHint'),
            onDoubleClick: fitView,
          }, zoomLabel),
          /**
           * Always-present version entry.
           *
           * The banner above only appears when a newer release exists, which
           * makes it impossible to tell "no update" from "the check is broken".
           * This chip states the installed version and checks on click, so the
           * feature is verifiable at any time.
           */
          h(
            'div',
            { className: 'icv-top-wrap', ref: versionWrapRef },
            h(
              'button',
              {
                type: 'button',
                className: `icv-chip icv-version-chip${versionGold ? ' icv-version-gold' : ''}`,
                style: { cursor: 'pointer' },
                'data-tip': t('update.update'),
                'aria-label': t('update.update'),
                'aria-haspopup': 'menu',
                'aria-expanded': versionMenuOpen,
                'data-version-gold': versionGold ? 'true' : 'false',
                'data-version-menu-open': versionMenuOpen ? 'true' : 'false',
                onClick: () => setVersionMenuOpen((open) => !open),
                disabled: updateBusy,
              },
              updateBusy
                ? t('update.checking')
                : update === null
                  ? t('update.checkHint')
                  : `v${String(update?.current ?? window.GEASY_VERSION ?? '')}`,
              update?.newer === true
                ? h('span', { className: 'icv-update-dot', 'aria-hidden': true })
                : null,
            ),
            versionMenuOpen
              ? h(
                  'div',
                  { className: 'icv-top-menu', role: 'menu', 'data-version-menu': 'true' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'icv-top-menu-item',
                      role: 'menuitem',
                      'data-update-action': 'update',
                      onClick: () => void applyUpdate(),
                    },
                    t('update.update'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'icv-top-menu-item',
                      role: 'menuitem',
                      'data-update-action': 'cancel',
                      onClick: () => setVersionMenuOpen(false),
                    },
                    t('action.cancel'),
                  ),
                )
              : null,
          ),
          h(
            'span',
            { className: 'icv-sr', role: 'status', 'aria-live': 'polite' },
            saveStatus === 'unsaved'
              ? t('status.unsaved')
              : saveStatus === 'error'
                ? t('status.saveFailed')
                : saveStatus === 'saving'
                  ? t('status.saving')
                  : saveStatus === 'saved' ? t('status.saved') : '',
          ),
          h(
            'div',
            { className: 'icv-top-wrap', ref: transferWrapRef },
            h(BarIconButton, {
              name: 'arrowRight',
              title: t('action.importExport'),
              onClick: () => setTransferMenuOpen((open) => !open),
            }),
            transferMenuOpen
              ? h(
                  'div',
                  { className: 'icv-top-menu', role: 'menu', 'data-transfer-menu': 'true' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'icv-top-menu-item',
                      role: 'menuitem',
                      onClick: () => {
                        setTransferMenuOpen(false)
                        importRef.current?.click()
                      },
                    },
                    h(Icon, { name: 'import' }),
                    h('span', null, t('action.import')),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'icv-top-menu-item',
                      role: 'menuitem',
                      onClick: () => {
                        setTransferMenuOpen(false)
                        void exportBoard()
                      },
                    },
                    h(Icon, { name: 'export' }),
                    h('span', null, t('action.export')),
                  ),
                )
              : null,
          ),
          h(BarIconButton, { name: 'history', title: t('library.title'), onClick: () => setLibraryOpen(true) }),
          themeReady
            ? h(BarIconButton, {
                name: themeMode === 'dark' ? 'moon' : 'sun',
                title: themeMode === 'dark' ? t('theme.toLight') : t('theme.toDark'),
                onClick: toggleTheme,
              })
            : null,
          h('input', {
            ref: importRef,
            type: 'file',
            accept: 'application/json,.json',
            style: { display: 'none' },
            onChange: (event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file !== undefined) void importBoard(file)
            },
          }),
          h('input', {
            ref: fileRef,
            type: 'file',
            accept: UPLOAD_ACCEPT,
            multiple: true,
            style: { display: 'none' },
            onChange: (event) => {
              const files = Array.from(event.target.files ?? [])
              event.target.value = ''
              const origin = uploadOrigin.current
              uploadOrigin.current = null
              if (files.length > 0) void uploadFiles(files, origin ?? toWorldFromCentre())
            },
          }),
        ),
        loadError === ''
          ? null
          : h(
              'div',
              { className: 'icv-notice', role: 'alert' },
              h(Icon, { name: 'close' }),
              h('span', null, `${t('error.readOnly')} ${loadError}`),
            ),
        notice === ''
          ? null
          : h(
              'div',
              { className: 'icv-notice', role: 'alert' },
              h('span', { style: { flex: 1 } }, notice),
              notice === t('update.latestNow')
                ? null
                : h(Button, { ghost: true, onClick: () => setNotice('') }, t('action.dismiss')),
            ),
        h(
          'div',
          {
            className: 'icv-stage',
            ref: stageRef,
            tabIndex: -1,
            'data-panning': panning ? 'true' : 'false',
            'data-linking': link === null ? 'false' : 'true',
            onPointerDownCapture: beginPan,
            onPointerMove: movePan,
            onPointerUp: endPan,
            onPointerCancel: endPan,
            onLostPointerCapture: endPan,
            onContextMenuCapture: (event) => {
              if (!canRightDrag(event) && !multiSelectedCardTarget(event)) return
              event.preventDefault()
              event.stopPropagation()
            },
            onDragOver: (event) => event.preventDefault(),
            onDrop: (event) => {
              event.preventDefault()
              const files = Array.from(event.dataTransfer?.files ?? [])
              if (files.length > 0) void uploadFiles(files, toWorld(event.clientX, event.clientY))
            },
            onDoubleClick: (event) => {
              if (event.target === event.currentTarget || event.target.matches('.icv-group')) {
                openCanvasMenu(event)
                return
              }
              if (event.target.closest('button,input,textarea,select,a,label')) return
              const card = event.target.closest('[data-node-id]')
              if (card !== null) {
                event.preventDefault()
                focusNode(card.getAttribute('data-node-id'))
              }
            },
          },
          h(
            'div',
            {
              className: 'icv-world',
              style: { transform: `translate(${String(view.x)}px, ${String(view.y)}px) scale(${String(view.k)})` },
            },
            doc.groups.map((group, index) => h(GroupFrame, {
              key: group.id,
              group: group.name ? group : { ...group, name: t('group.name', { n: index + 1 }) },
              bounds: groupBounds(group, nodesById, sizes),
              selected: group.nodeIds.every(id => selectedIds.has(id)),
              onSelect: setSelected, onMove: beginGroupMove, onRename: renameGroup, onUngroup: ungroup, onColor: setGroupColor,
              onLinkStart: beginGroupLink, stageRef, t,
            })),
            h(
              'svg',
              { className: 'icv-edges' },
              doc.edges.map((edge) => {
                const d = edgePath(edge.from, edge.to)
                const generating = nodesById.get(edge.to)?.status === 'busy'
                return h(
                  'g',
                  { key: edge.id },
                  h('title', null, t('text.detach')),
                  h('path', { className: 'icv-edge', d }),
                  generating ? h('path', { className: 'icv-edge-flow-glow', d, pathLength: 100 }) : null,
                  generating ? h('path', { className: 'icv-edge-flow', d, pathLength: 100 }) : null,
                  h('path', {
                    className: 'icv-edge-hit',
                    d,
                    onPointerDown: (event) => event.stopPropagation(),
                    onClick: (event) => {
                      if (event.button === 0) removeEdge(edge.from, edge.to)
                    },
                  }),
                )
              }),
              link === null ? null : h('path', { className: 'icv-edge icv-edge-active', d: linkPath }),
            ),
            doc.nodes.map((node, index) =>
              /**
               * A request placeholder is bookkeeping, not a card.
               *
               * Upscaling needs somewhere for the Host's job to report against,
               * but the user asked for a picture, not another prompt box — so it
               * stays in the document and is deliberately never drawn.
               */
              node.request === 'upscale'
                ? null
                : h(
                CrashGuard,
                { t, key: node.id },
              h(NodeCard, {
                key: node.id,
                node,
                t,
                ordinal: index + 1,
                graph,
                selected: selectedIds.has(node.id),
                maxReferences: 4,
                candidates: node.kind === 'image' || node.kind === 'video' ? candidatesOf(node.id) : [],
                references: node.kind === 'image' || node.kind === 'video' ? referencesOf(node.id) : [],
                registerSize,
                onSelect: setSelected,
                onMoveStart: beginMove,
                onResize: beginResize,
                onLinkStart: beginLink,
                onPatch: patchNode,
                onGenerate: generate,
                onPreview: openPreview,
                onCrop: setCropTarget,
                onUpscale: (entry) => setUpscaleTarget(entry),
                /** True while this card's picture is being upscaled. */
                upscaling: upscalingIds.has(node.id),
                onRequestDelete: setPendingDelete,
                onDetachReference: removeEdge,
                onHistory: stepHistory,
                onExpand: setExpandedNode,
                onMaximizeWhiteboard: setWhiteboardMaximized,
                modelOptions: settings?.models ?? [],
                videoModelOptions: settings?.videoModels ?? [],
                onOpenSettings: () => setSettingsOpen(true),
                vipUnlocked,
                onVipRequired: () => setNotice(t('vip.required')),
                showPrices,
                onImageMenu: openImageMenu,
                onReference: attachReference,
                onArrows: (event, entry) => {
                  const step = event.shiftKey ? 10 : 1
                  const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
                  const delta = moves[event.key]
                  if (delta === undefined) return
                  event.preventDefault()
                  patchNode(entry.id, { x: entry.x + delta[0], y: entry.y + delta[1] })
                },
              }),
              ),
            ),
          ),
          addMenu === null
            ? null
            : h(AddNodeMenu, {
                x: addMenu.x,
                y: addMenu.y,
                source: typeof addMenu.fromGroup === 'string'
                  ? { kind: 'image', assetId: 'group' }
                  : nodesById.get(addMenu.from),
                groupId: addMenu.groupId,
                selectionSize: addMenu.contextMenu ? selectedIds.size : 0,
                t,
                onClose: () => setAddMenu(null),
                onPick: (kind) => {
                  const point = addMenu.world
                  // Pulled off a card's dot: whatever gets made here is the sink
                  // of that line, so link it as soon as it exists.
                  const from = addMenu.from
                  const fromGroup = addMenu.fromGroup
                  setAddMenu(null)
                  if (kind === 'ungroup') return ungroup(addMenu.groupId)
                  if (kind === 'group') {
                    stageRef.current?.focus({ preventScroll: true })
                    return arrangeGroup()
                  }
                  let created
                  if (kind === 'text' || kind === 'merge') created = addTextNode(point, kind)
                  else if (kind === 'image') created = addImageNode(point)
                  else if (kind === 'video') created = addVideoNode(point)
                  else if (kind === 'whiteboard') created = addWhiteboardNode(point)
                  else if (kind === 'upload' || kind === 'file') {
                    pickFiles(point, kind === 'file')
                    return
                  }
                  if (typeof fromGroup === 'string' && created !== undefined && created !== null) {
                    connectGroupToNode(fromGroup, created.id, created)
                  } else if (typeof from === 'string' && created !== undefined && created !== null) {
                    addEdge(from, created.id)
                  }
                },
              }),
          doc.nodes.length === 0
            ? h(
                'div',
                { className: 'icv-empty' },
                h('h3', null, t('empty.title')),
                h('p', null, t('empty.body')),
                h('p', null, t('empty.shortcut', { mod })),
              )
            : h('div', { className: 'icv-hint', role: 'status' }, hint),
          // The rubber-band box follows the pointer in stage space; it is HTML
          // so it never ends up in an export and costs no canvas repaint.
          marquee === null || marquee.w < 1 || marquee.h < 1
            ? null
            : h('div', {
                className: 'icv-marquee',
                style: { left: `${String(marquee.x)}px`, top: `${String(marquee.y)}px`, width: `${String(marquee.w)}px`, height: `${String(marquee.h)}px` },
              }),
          minimap === null
            ? null
            : h(
                'div',
                {
                  className: 'icv-minimap',
                  onPointerDown: (event) => {
                    event.stopPropagation()
                    if (event.button !== 0) return
                    const rect = event.currentTarget.getBoundingClientRect()
                    const worldX = minimap.minX + ((event.clientX - rect.left) / rect.width) * minimap.width
                    const worldY = minimap.minY + ((event.clientY - rect.top) / rect.height) * minimap.height
                    const stage = stageRef.current
                    if (stage === null) return
                    setDoc((current) => ({
                      ...current,
                      view: {
                        k: current.view.k,
                        x: stage.clientWidth / 2 - worldX * current.view.k,
                        y: stage.clientHeight / 2 - worldY * current.view.k,
                      },
                    }))
                  },
                },
                doc.nodes.filter((node) => node.request !== 'upscale').map((node) => {
                  const size = sizes[node.id] ?? { width: node.baseWidth ?? IMAGE_WIDTH, height: 200 }
                  return h('div', {
                    key: node.id,
                    className: 'icv-minimap-node',
                    style: {
                      left: `${String((node.x - minimap.minX) * minimap.scale)}px`,
                      top: `${String((node.y - minimap.minY) * minimap.scale)}px`,
                      width: `${String(Math.max(2, size.width * minimap.scale))}px`,
                      height: `${String(Math.max(2, size.height * minimap.scale))}px`,
                    },
                  })
                }),
                h('div', {
                  className: 'icv-minimap-view',
                  style: {
                    left: `${String((-view.x / view.k - minimap.minX) * minimap.scale)}px`,
                    top: `${String((-view.y / view.k - minimap.minY) * minimap.scale)}px`,
                    width: `${String((stageBox.width / view.k) * minimap.scale)}px`,
                    height: `${String((stageBox.height / view.k) * minimap.scale)}px`,
                  },
                }),
              ),
        ),
        preview === null
          ? null
          : preview.map((panel, index) => h(Lightbox, {
              key: panel._previewId,
              item: panel,
              offsetIndex: index,
              t,
              onNotice: setNotice,
              onDual: arrangeDualPreview,
              onExitDual: exitDualPreview,
              dualActive: previewDualActive,
              dualAreaRef: stageRef,
              previewCount: preview.length,
              splitToken: previewSplitToken,
              dualSlot: preview.length === 2 ? (index === 0 ? 'left' : 'right') : null,
              onClose: () => closePreview(panel._previewId),
              onCrop: (node) => {
                closePreview(panel._previewId)
                setCropTarget(node)
              },
              onGrid: (node) => {
                closePreview(panel._previewId)
                setGridTarget(node)
              },
              onAnnotate: (node) => {
                closePreview(panel._previewId)
                setAnnotateTarget(node)
              },
            })),
        previewDualActive
          ? h(
              'button',
              {
                type: 'button',
                className: 'icv-dual-exit',
                title: t('preview.exitDual'),
                'aria-label': t('preview.exitDual'),
                onPointerDown: (event) => event.stopPropagation(),
                onClick: exitDualPreview,
              },
              h(Icon, { name: 'dual', size: 14 }),
              h('span', null, t('preview.exitDual')),
            )
          : null,
        cropTarget === null
          ? null
          : h(Cropper, {
              node: cropTarget,
              t,
              onClose: () => setCropTarget(null),
              onApply: async (blob) => {
                await applyCrop(blob, cropTarget)
              },
            }),
        upscaleTarget === null
          ? null
          : h(UpscaleDialog, {
              t,
              target: upscaleSize(upscaleTarget.width, upscaleTarget.height),
              onCancel: () => setUpscaleTarget(null),
              onConfirm: () => {
                const source = upscaleTarget
                setUpscaleTarget(null)
                void runUpscale(source)
              },
            }),
        gridTarget === null
          ? null
          : h(GridDialog, {
              node: gridTarget,
              t,
              onClose: () => setGridTarget(null),
              onApply: async (tiles, meta) => {
                await applyGrid(tiles, gridTarget, meta)
              },
            }),
        annotateTarget === null
          ? null
          : h(Annotator, {
              node: annotateTarget,
              t,
              onClose: () => setAnnotateTarget(null),
              onDone: async (blob) => {
                await applyAnnotation(blob, annotateTarget)
              },
            }),
        libraryOpen
          ? h(
              CrashGuard,
              { t, onReset: () => setLibraryOpen(false) },
              h(AssetLibrary, {
                t,
                onClose: () => setLibraryOpen(false),
                onInsert: insertLibraryAsset,
                onPreview: (asset) => openPreview({ id: asset.id, assetId: asset.id }),
                onNotice: (message) => setNotice(message),
              }),
            )
          : null,
        vipToast
          ? h(
              'div',
              {
                className: 'icv-vip-toast',
                role: 'status',
                'aria-live': 'polite',
                'data-vip-toast': 'true',
              },
              h('span', { className: 'icv-vip-ink icv-vip-toast-text' }, t('vip.unlockedToast')),
            )
          : null,
        vipOpen
          ? h(VipDialog, {
              t,
              onClose: () => setVipOpen(false),
              onUnlocked: () => {
                setVipUnlocked(true)
                setVipOpen(false)
                setVipMenuOpen(false)
                setVipToast(true)
                setNotice((current) => (current === t('vip.required') ? '' : current))
              },
            })
          : null,
        settingsOpen && settings !== null
          ? h(SettingsDialog, {
              settings,
              t,
              onClose: () => setSettingsOpen(false),
              onSaved: (next) => {
                setSettings(next)
                void refreshBalance()
              },
              showPrices,
              onTogglePrices: togglePrices,
            })
          : null,
        expandedNode !== null && nodesById.has(expandedNode)
          ? h(
              CrashGuard,
              { t, key: `expand-${String(expandedNode)}`, onReset: () => setExpandedNode(null) },
              h(PromptModal, {
              node: nodesById.get(expandedNode),
              graph,
              t,
              candidates: candidatesOf(expandedNode),
              busy: nodesById.get(expandedNode)?.status === 'busy',
              onPatch: patchNode,
              onReference: attachReference,
              onGenerate: generate,
              onClose: () => setExpandedNode(null),
              modelOptions: settings?.models ?? [],
              onOpenSettings: () => setSettingsOpen(true),
              vipUnlocked,
              onVipRequired: () => setNotice(t('vip.required')),
              showPrices,
            }),
            )
          : null,
        whiteboardMaximized !== null && nodesById.has(whiteboardMaximized)
          ? h(
              CrashGuard,
              { t, key: `wbmax-${String(whiteboardMaximized)}`, onReset: () => setWhiteboardMaximized(null) },
              h(WhiteboardMaxModal, {
                node: nodesById.get(whiteboardMaximized),
                t,
                onSelect: setSelected,
                onPatch: patchNode,
                onClose: () => setWhiteboardMaximized(null),
              }),
            )
          : null,
        imageMenu === null
          ? null
          : h(ImageMenu, {
              x: imageMenu.x,
              y: imageMenu.y,
              node: imageMenu.node,
              t,
              onClose: () => setImageMenu(null),
              onPreview: (entry) => {
                setImageMenu(null)
                openPreview(entry)
              },
              onCrop: (entry) => {
                setImageMenu(null)
                setCropTarget(entry)
              },
              onGrid: (entry) => {
                setImageMenu(null)
                setGridTarget(entry)
              },
              onUpscale: (entry) => {
                setImageMenu(null)
                setUpscaleTarget(entry)
              },
              onDelete: (id) => {
                setImageMenu(null)
                setPendingDelete(id)
              },
              onNotice: (message) => setNotice(message),
            }),
        pendingDelete === null
          ? null
          : h(ConfirmDialog, {
              title: t('confirm.deleteTitle'),
              body: t('confirm.deleteBody'),
              t,
              onCancel: () => setPendingDelete(null),
              onConfirm: () => {
                removeNode(pendingDelete)
                setPendingDelete(null)
              },
            }),
        h(FastTooltip),
      )
    }

    /* ------------------------------------------------------------------ *
     * Sidebar icon
     * ------------------------------------------------------------------ */

    /* Plugin icon: the square PSD mark, theme-matched to the DSH surface. */
    function PanelIcon({ size, active }) {
      const edge = typeof size === 'number' ? size : 20
      return h(
        React.Fragment,
        null,
        h('style', null, '.icv-plugin-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;line-height:0}.icv-plugin-icon img{display:block;width:100%;height:100%;object-fit:contain}.icv-plugin-icon .icv-plugin-icon-dark{display:none}body[data-ds-dark-theme] .icv-plugin-icon .icv-plugin-icon-light{display:none}body[data-ds-dark-theme] .icv-plugin-icon .icv-plugin-icon-dark{display:block}'),
        h(
          'span',
          { className: 'icv-plugin-icon', 'aria-hidden': true, style: { width: edge, height: edge, opacity: active ? 1 : 0.72 } },
          h('img', { className: 'icv-plugin-icon-light', src: LOGO_SQUARE_LIGHT, alt: '', draggable: false }),
          h('img', { className: 'icv-plugin-icon-dark', src: LOGO_SQUARE_DARK, alt: '', draggable: false }),
        ),
      )
    }

    function HeaderCanvasButton({ label, onOpen }) {
      return h(
        React.Fragment,
        null,
        h('style', null, HEADER_BUTTON_CSS),
        h(
          'button',
          {
            type: 'button',
            className: 'icv-header-btn',
            'aria-label': label,
            title: label,
            onClick: onOpen,
          },
          h(PanelIcon, { size: 16, active: true }),
        ),
      )
    }

    return {
      // `locale` must be declared here: without it the Client runtime does not
      // resolve the service for this plugin and `ctx.get('locale')` is undefined
      // at apply time, which used to leave every label untranslated.
      inject: ['slots', 'locale'],
      apply(ctx) {
        if (window.GeasyFiles !== undefined) void window.GeasyFiles.init().catch(() => undefined)
        /**
         * Light/dark control.
         *
         * Never listed in `inject`: that array names client *packages* to load,
         * not service names, and a bare "theme" entry there makes the loader
         * look for a package that does not exist — the plugin then fails to
         * load and the panel is blank. Read lazily here instead.
         */
        const themeBridge = {
          available: () => {
            try {
              return ctx.get('theme') !== undefined
            } catch {
              return false
            }
          },
          read: () => {
            try {
              return document.body?.hasAttribute?.('data-ds-dark-theme') ? 'dark' : 'light'
            } catch {
              return 'light'
            }
          },
          write: (mode) => {
            try {
              ctx.get('theme')?.setTheme?.(mode)
            } catch {
              // A build without that theme id keeps its current look.
            }
          },
        }

        const locale = ctx.get('locale')
        if (locale !== undefined) {
          ctx.effect(() => locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'image-canvas: locale')
        }

        /**
         * Resolve one label.
         *
         * The locale service is preferred, but two failure modes must not reach
         * the screen as `action.generate` or as English in a Chinese UI:
         * the service may be absent, and a namespace key may be missing from
         * the active language. Both fall back to a dictionary chosen from the
         * document language, which DSH sets from the user's own setting.
         */
        const bound = locale === undefined ? undefined : locale.bind(NS)
        const documentIsChinese = () =>
          typeof document !== 'undefined' && String(document.documentElement.lang || '').toLowerCase().startsWith('zh')
        const t = (key, params) => {
          let template = bound === undefined ? undefined : bound(key, params)
          if (template === undefined || template === key) {
            const dict = documentIsChinese() ? DICT.zh : DICT.en
            template = dict[key] ?? DICT.en[key] ?? key
          }
          if (params === undefined) return template
          return template.replace(/\{(\w+)\}/g, (match, name) =>
            name in params ? String(params[name]) : match,
          )
        }

        ctx.effect(
          () =>
            ctx.slots.inject('main', () =>
              ctx.slots.register({ name: 'main', key: 'image-canvas', locale: NS }, (slotProps) =>
                h(CanvasWorkspace, { ...slotProps, t, theme: themeBridge }),
              ),
            ),
          'image-canvas: main panel',
        )

        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register(
                {
                  name: 'sidebar.panellist',
                  id: 'image-canvas',
                  order: 24,
                  locale: NS,
                  label: () => t('panel.title'),
                },
                PanelIcon,
              ),
            ),
          'image-canvas: sidebar entry',
        )

        /*
         * The right sidebar's "Start" page is a guide of entry cards, each one
         * opening a tab type. Registering a type here adds the canvas to that
         * guide as another door, without touching the existing sidebar entry.
         *
         * A page type is declared in two stages: the type itself with the kind
         * and guide entry, then its body in the keyed tab seat. The service is
         * optional on purpose: on a host without the right sidebar the canvas
         * keeps working in its main panel, so a missing service must not fail
         * the whole plugin.
         */
        if (typeof ctx.inject === 'function') {
          ctx.inject(['sidebarRightTabs', 'sidebarRight'], (inner) => {
            const tabs = inner.get('sidebarRightTabs')
            const sidebarRight = inner.get('sidebarRight')
            if (tabs === undefined || sidebarRight === undefined) return
            inner.effect(
              () =>
                tabs.register({
                  id: RIGHT_TAB_ID,
                  kind: RIGHT_TAB_KIND,
                  title: () => t('panel.title'),
                  guide: [
                    {
                      id: 'image-canvas',
                      order: 40,
                      title: () => t('panel.title'),
                      description: () => t('panel.guideDescription'),
                      icon: PanelIcon,
                    },
                  ],
                }),
              'image-canvas: right tab type',
            )
            inner.effect(
              () =>
                inner.slots.inject('sidebar.right.pane.tab', () =>
                  inner.slots.register(
                    { name: 'sidebar.right.pane.tab', key: RIGHT_TAB_ID, locale: NS },
                    (slotProps) => h(CanvasWorkspace, { ...slotProps, t, theme: themeBridge }),
                  ),
                ),
              'image-canvas: right tab body',
            )
            inner.effect(
              () =>
                inner.slots.inject('conversation.session.header.utilities', () =>
                  inner.slots.register(
                    { name: 'conversation.session.header.utilities', id: 'image-canvas', order: 10, locale: NS },
                    () =>
                      h(HeaderCanvasButton, {
                        label: t('panel.title'),
                        onOpen: () => sidebarRight.openTab(RIGHT_TAB_KIND),
                      }),
                  ),
                ),
              'image-canvas: header utility',
            )
          })
        }
      },
    }
  },
})
