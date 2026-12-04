/**
 * @local/dsh-conversation-pack — move a conversation between devices.
 *
 * A *pack* is one self-contained JSON document: the session's complete
 * committed event log, its title and lineage metadata, and (by default) the
 * bytes of every image and file the log references. Packing reads the log
 * through session query, so a live session is flushed first and the result is
 * the durable history rather than whatever the browser has loaded.
 *
 * Unpacking writes a *new* persisted session: it claims its own id, stores the
 * log through a persistence write handle, re-materializes attachments into the
 * local store, and attaches the session to the workspace that owns the target
 * directory. Nothing is merged into an existing session, so the importing side
 * can continue the conversation or branch from any point without disturbing
 * the original.
 *
 * The same operations serve three callers: agent tools, `/pack` and `/unpack`
 * commands, and the Settings page's authenticated Fetch routes.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Collection of base-layer services every desktop and web profile mounts. */
export const inject = ['tools', 'commands', 'connection']

/** Marker written into every pack file. */
const PACK_FORMAT = 'dsh-conversation-pack'
/** Highest pack layout this build writes and reads. */
const PACK_FORMAT_VERSION = 1
/** File suffix used by packs. */
const PACK_SUFFIX = '.dshpack.json'
/** Directory packs are written to when the caller names none. */
const DEFAULT_PACK_DIRECTORY = 'conversation-packs'
/** Upper bound on inlined attachment bytes in one pack. */
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
/** Upper bound on a pack file this build reads from disk. */
const MAX_PACK_FILE_BYTES = 64 * 1024 * 1024
/** Upper bound on an import body accepted over the browser route. */
const MAX_IMPORT_BODY_BYTES = 32 * 1024 * 1024
/** Upper bound on sessions offered by the Settings page. */
const MAX_LISTED_SESSIONS = 400
/** Authenticated browser routes owned by this plugin. */
const ROUTES = {
  sessions: '/api/conversation.pack.sessions',
  download: '/api/conversation.pack.download',
  import: '/api/conversation.pack.import',
}

/* ── small helpers ──────────────────────────────────────────────────────── */

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function describeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function clampInteger(value, fallback, min, max) {
  const parsed = Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, parsed))
}

/** Visit every object node of a JSON value, depth first. */
function walkObjects(value, visit) {
  if (Array.isArray(value)) {
    for (const item of value) walkObjects(item, visit)
    return
  }
  if (!isObject(value)) return
  visit(value)
  for (const key of Object.keys(value)) walkObjects(value[key], visit)
}

/** True for an `{ type: 'image' | 'file', attachment }` content block. */
function attachmentBlockOf(node) {
  if (!isObject(node)) return undefined
  if (node.type !== 'image' && node.type !== 'file') return undefined
  const attachment = node.attachment
  if (!isObject(attachment) || typeof attachment.attachmentId !== 'string') return undefined
  return { kind: node.type, attachment }
}

/** Deep clone one event, replacing every mapped attachment reference. */
function cloneWithAttachmentRefs(value, mapping) {
  if (Array.isArray(value)) return value.map((item) => cloneWithAttachmentRefs(item, mapping))
  if (!isObject(value)) return value
  const clone = {}
  for (const key of Object.keys(value)) clone[key] = cloneWithAttachmentRefs(value[key], mapping)
  const block = attachmentBlockOf(clone)
  if (block !== undefined) {
    const replacement = mapping.get(block.attachment.attachmentId)
    if (replacement !== undefined) clone.attachment = replacement
  }
  return clone
}

function textRender(lines) {
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Strip `undefined` values so a tool result is lossless JSON. */
function cleanJson(value) {
  if (Array.isArray(value)) return value.map((item) => cleanJson(item))
  if (isObject(value)) {
    const output = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) output[key] = cleanJson(entry)
    }
    return output
  }
  return value
}

function packSlug(title, sessionId) {
  const source = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48)
  if (source.length > 0) return source
  const id = String(sessionId ?? '').replace(/[^A-Za-z0-9]/gu, '')
  return id.length > 0 ? `session-${id.slice(-8)}` : 'conversation'
}

function fileStamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/gu, '-').slice(0, 19)
}

/* ── the session query helpers ──────────────────────────────────────────── */

function requireService(ctx, name, purpose) {
  const service = ctx.get(name)
  if (service === undefined) {
    throw new Error(`${purpose} needs the "${name}" service, which this profile does not mount.`)
  }
  return service
}

function liveSessionOf(ctx, agent) {
  if (!agent) return undefined
  return ctx.get('sessions')?.get(agent.id)
}

function workingDirectoryOf(ctx, agent) {
  const workingDirectory = ctx.get('workingDirectory')
  const session = liveSessionOf(ctx, agent)
  if (workingDirectory !== undefined && session !== undefined) {
    try {
      const directory = workingDirectory.get(session)
      if (typeof directory === 'string' && directory.length > 0) return directory
    } catch {
      // fall through to the deployment default
    }
  }
  return workingDirectory?.defaultDirectory
}

async function flushIfLive(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) return
  const live = sessions.get(sessionId)
  if (live === undefined) return
  try {
    await sessions.flush(live)
  } catch {
    // a failed flush still leaves the committed prefix readable
  }
}

/** The session-format version this build writes, derived from stored headers. */
async function currentFormatVersion(ctx, fallback) {
  const sessions = ctx.get('sessions')
  if (sessions !== undefined) {
    for (const live of sessions.list()) {
      const version = live?.header?.version
      if (Number.isInteger(version)) return version
    }
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence !== undefined) {
    try {
      for (const snapshot of await persistence.list()) {
        const version = snapshot?.header?.version
        if (Number.isInteger(version)) return version
      }
    } catch {
      // a listing failure falls back to the pack's own version
    }
  }
  if (Number.isInteger(fallback)) return fallback
  throw new Error('Could not determine this device\'s session format version.')
}

function countEvents(events) {
  let messages = 0
  let turns = 0
  let toolCalls = 0
  for (const event of events) {
    if (!isObject(event)) continue
    if (event.type === 'user/message' || event.type === 'assistant/message') messages += 1
    else if (event.type === 'tool/call') toolCalls += 1
    else if (event.type === 'turn/start') turns += 1
  }
  return { messages, turns, toolCalls }
}

/* ── pack building ──────────────────────────────────────────────────────── */

async function readAttachmentPayload(ctx, entry) {
  const attachments = requireService(ctx, 'attachments', 'Packing attachment bytes')
  if (entry.kind === 'image') {
    const stored = await attachments.readImage(entry.attachment)
    return {
      kind: 'image',
      mediaType: stored.ref.mediaType,
      name: stored.ref.name ?? entry.attachment.name,
      bytes: stored.data.length,
      data: Buffer.from(stored.data).toString('base64'),
    }
  }
  const chunks = []
  let total = 0
  for await (const chunk of attachments.readFileStream(entry.attachment)) {
    const bytes = Buffer.from(chunk)
    total += bytes.length
    if (total > MAX_ATTACHMENT_BYTES) {
      throw new Error(`the file "${entry.attachment.name}" is larger than the ${Math.round(MAX_ATTACHMENT_BYTES / 1048576)} MiB inline limit`)
    }
    chunks.push(bytes)
  }
  return {
    kind: 'file',
    name: entry.attachment.name,
    bytes: total,
    data: Buffer.concat(chunks).toString('base64'),
  }
}

async function collectAttachmentEntries(ctx, events, budget, warnings) {
  const unique = new Map()
  for (const event of events) {
    if (!isObject(event)) continue
    walkObjects(event.data, (node) => {
      const block = attachmentBlockOf(node)
      if (block === undefined) return
      const id = block.attachment.attachmentId
      if (unique.has(id)) return
      unique.set(id, { kind: block.kind, attachment: block.attachment })
    })
  }
  const attachments = {}
  let used = 0
  let skipped = 0
  for (const [id, entry] of unique) {
    let payload
    try {
      payload = await readAttachmentPayload(ctx, entry)
    } catch (error) {
      skipped += 1
      warnings.push(`Left out attachment "${entry.attachment.name ?? id}": ${describeError(error)}.`)
      continue
    }
    if (used + payload.bytes > budget) {
      skipped += 1
      warnings.push(
        `Left out attachment "${payload.name ?? id}" (${payload.bytes} bytes): the pack reached its ${Math.round(budget / 1048576)} MiB attachment budget.`,
      )
      continue
    }
    used += payload.bytes
    attachments[id] = payload
  }
  return { attachments, used, skipped }
}

/**
 * Build one pack document from a session's committed log.
 * @param ctx host context.
 * @param options session id, attachment policy, and the pack's own file path (for reporting).
 */
async function buildPackDocument(ctx, { sessionId, includeAttachments, attachmentBudget }) {
  const sessionQuery = requireService(ctx, 'sessionQuery', 'Packing a conversation')
  const warnings = []
  await flushIfLive(ctx, sessionId)
  let snapshot
  try {
    snapshot = await sessionQuery.readSession(sessionId)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
      throw new Error(`No session "${sessionId}" exists here.`)
    }
    throw new Error(`Could not read session "${sessionId}": ${describeError(error)}`)
  }
  const events = Array.isArray(snapshot.events) ? snapshot.events : []
  let title
  try {
    const snapshotTitle = await sessionQuery.readTitle(sessionId)
    title = typeof snapshotTitle?.title === 'string' ? snapshotTitle.title : undefined
  } catch {
    title = undefined
  }
  if (title === undefined) {
    for (const event of events) {
      if (event?.type === 'session/title' && typeof event.data?.title === 'string') title = event.data.title
    }
  }

  const budget = clampInteger(attachmentBudget, MAX_ATTACHMENT_BYTES, 0, MAX_ATTACHMENT_BYTES)
  const collected = includeAttachments
    ? await collectAttachmentEntries(ctx, events, budget, warnings)
    : { attachments: {}, used: 0, skipped: 0 }
  const counts = countEvents(events)
  const header = snapshot.session ?? {}

  const document = {
    format: PACK_FORMAT,
    version: PACK_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    session: {
      id: String(header.id ?? sessionId),
      title,
      createdAt: header.createdAt,
      cwd: header.cwd,
      formatVersion: header.version,
      isSeeded: header.isSeeded === true,
      inheritedEventCount: Number(snapshot.inheritedEventCount ?? 0),
      eventCount: events.length,
      messageCount: counts.messages,
      turnCount: counts.turns,
      toolCallCount: counts.toolCalls,
    },
    events,
    attachments: collected.attachments,
  }

  return {
    document,
    title,
    counts,
    attachments: Object.keys(collected.attachments).length,
    attachmentBytes: collected.used,
    skippedAttachments: collected.skipped,
    warnings,
  }
}

async function exportSession(ctx, { sessionId, agent, directory, filePath, includeAttachments, attachmentBudget }) {
  const built = await buildPackDocument(ctx, { sessionId, includeAttachments, attachmentBudget })
  const baseDirectory = directory ?? workingDirectoryOf(ctx, agent)
  if (typeof baseDirectory !== 'string' || baseDirectory.length === 0) {
    throw new Error('Packing a conversation needs a target directory: no working directory is available.')
  }
  const target = filePath
    ? path.resolve(baseDirectory, filePath)
    : path.join(
        path.resolve(baseDirectory, DEFAULT_PACK_DIRECTORY),
        `${packSlug(built.title, sessionId)}-${fileStamp()}${PACK_SUFFIX}`,
      )
  if (!target.toLowerCase().endsWith(PACK_SUFFIX)) {
    throw new Error(`A pack file must end with "${PACK_SUFFIX}".`)
  }
  await mkdir(path.dirname(target), { recursive: true })
  const text = JSON.stringify(built.document)
  await writeFile(target, text, 'utf8')
  return {
    ok: true,
    path: target,
    bytes: Buffer.byteLength(text, 'utf8'),
    sessionId: String(sessionId),
    title: built.title,
    events: built.document.events.length,
    messages: built.counts.messages,
    turns: built.counts.turns,
    attachments: built.attachments,
    attachmentBytes: built.attachmentBytes,
    warnings: built.warnings,
  }
}

/* ── pack parsing ───────────────────────────────────────────────────────── */

function parsePackText(text, source) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('The pack file is empty.')
  }
  let document
  try {
    document = JSON.parse(text)
  } catch (error) {
    throw new Error(`"${source ?? 'the pack file'}" is not a conversation pack: it is not valid JSON (${describeError(error)}).`)
  }
  if (!isObject(document)) throw new Error('A conversation pack must be a JSON object.')
  if (document.format !== PACK_FORMAT) {
    throw new Error(`"${source ?? 'the file'}" is not a conversation pack: format is ${JSON.stringify(document.format ?? null)}, expected "${PACK_FORMAT}".`)
  }
  if (!Number.isInteger(document.version) || document.version < 1) {
    throw new Error('The pack file has no usable format version.')
  }
  if (document.version > PACK_FORMAT_VERSION) {
    throw new Error(
      `The pack uses format version ${document.version}, but this device understands up to ${PACK_FORMAT_VERSION}. Update DeepSeek Harness on this device and import again.`,
    )
  }
  if (!isObject(document.session) || typeof document.session.id !== 'string' || document.session.id.length === 0) {
    throw new Error('The pack file has no source session identity.')
  }
  if (!Array.isArray(document.events)) throw new Error('The pack file has no event log.')
  for (let index = 0; index < document.events.length; index += 1) {
    const event = document.events[index]
    if (!isObject(event) || typeof event.type !== 'string' || Number(event.seq) !== index) {
      throw new Error(`The pack's event log is damaged at entry ${index}; import a complete pack file.`)
    }
  }
  if (document.attachments !== undefined && !isObject(document.attachments)) {
    throw new Error('The pack file has a malformed attachment table.')
  }
  return document
}

function packManifest(document, extra) {
  const attachments = isObject(document.attachments) ? document.attachments : {}
  const ids = Object.keys(attachments)
  let attachmentBytes = 0
  for (const id of ids) {
    const entry = attachments[id]
    if (isObject(entry) && Number.isInteger(entry.bytes)) attachmentBytes += entry.bytes
  }
  const session = isObject(document.session) ? document.session : {}
  const counts = countEvents(document.events)
  return {
    format: document.format,
    version: document.version,
    exportedAt: typeof document.exportedAt === 'string' ? document.exportedAt : undefined,
    title: typeof session.title === 'string' ? session.title : undefined,
    sessionId: String(session.id),
    createdAt: Number.isFinite(session.createdAt) ? session.createdAt : undefined,
    sourceCwd: typeof session.cwd === 'string' ? session.cwd : undefined,
    sourceFormatVersion: Number.isInteger(session.formatVersion) ? session.formatVersion : undefined,
    events: document.events.length,
    messages: counts.messages,
    turns: counts.turns,
    attachments: ids.length,
    attachmentBytes,
    ...extra,
  }
}

async function readPackFile(filePath) {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    throw new Error(`Cannot read "${filePath}": ${describeError(error)}.`)
  }
  if (!info.isFile()) throw new Error(`"${filePath}" is not a file.`)
  if (info.size > MAX_PACK_FILE_BYTES) {
    throw new Error(`"${filePath}" is ${info.size} bytes; this build reads packs up to ${MAX_PACK_FILE_BYTES} bytes.`)
  }
  return { text: await readFile(filePath, 'utf8'), bytes: info.size }
}

async function inspectPackFile(ctx, { filePath, agent }) {
  const resolved = path.resolve(workingDirectoryOf(ctx, agent) ?? process.cwd(), filePath)
  const read = await readPackFile(resolved)
  const document = parsePackText(read.text, resolved)
  return { path: resolved, bytes: read.bytes, ...packManifest(document) }
}

async function listPackFiles(ctx, { directory, agent }) {
  const resolved = path.resolve(workingDirectoryOf(ctx, agent) ?? process.cwd(), directory ?? DEFAULT_PACK_DIRECTORY)
  let entries
  try {
    entries = await readdir(resolved, { withFileTypes: true })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { directory: resolved, packs: [] }
    }
    throw new Error(`Cannot list "${resolved}": ${describeError(error)}.`)
  }
  const packs = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(PACK_SUFFIX)) continue
    const filePath = path.join(resolved, entry.name)
    try {
      const read = await readPackFile(filePath)
      const document = parsePackText(read.text, filePath)
      packs.push({ path: filePath, bytes: read.bytes, ...packManifest(document) })
    } catch (error) {
      packs.push({ path: filePath, error: describeError(error) })
    }
  }
  packs.sort((a, b) => String(b.exportedAt ?? '').localeCompare(String(a.exportedAt ?? '')))
  return { directory: resolved, packs }
}

/* ── import ─────────────────────────────────────────────────────────────── */

async function restoreAttachments(ctx, document, warnings) {
  const service = ctx.get('attachments')
  const table = isObject(document.attachments) ? document.attachments : {}
  const ids = Object.keys(table)
  if (ids.length === 0) return { mapping: new Map(), restored: 0 }
  if (service === undefined) {
    warnings.push('This device has no attachment service, so images and files in the pack were not restored.')
    return { mapping: new Map(), restored: 0 }
  }
  const mapping = new Map()
  let restored = 0
  for (const id of ids) {
    const entry = table[id]
    if (!isObject(entry) || typeof entry.data !== 'string') continue
    let bytes
    try {
      bytes = Buffer.from(entry.data, 'base64')
    } catch {
      warnings.push(`Attachment "${entry.name ?? id}" has unusable data and was not restored.`)
      continue
    }
    try {
      const reference =
        entry.kind === 'image'
          ? await service.saveImage({
              data: bytes,
              mediaType: typeof entry.mediaType === 'string' ? entry.mediaType : 'image/png',
              name: typeof entry.name === 'string' ? entry.name : undefined,
            })
          : await service.saveFile({ data: bytes, name: typeof entry.name === 'string' ? entry.name : undefined })
      mapping.set(id, reference)
      restored += 1
    } catch (error) {
      warnings.push(`Attachment "${entry.name ?? id}" could not be stored here (${describeError(error)}); the conversation keeps its reference but the bytes are missing.`)
    }
  }
  return { mapping, restored }
}

function titleEvent(seq, title) {
  return {
    type: 'session/title',
    seq,
    time: Date.now(),
    data: { title, messageSeqs: [], source: { kind: 'user' } },
  }
}

async function claimSessionId(ctx, persistence) {
  const sessions = ctx.get('sessions')
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `session-${randomUUID().replace(/-/gu, '')}`
    if (sessions?.get(candidate) !== undefined) continue
    let existing
    try {
      existing = await persistence.stat(candidate)
    } catch {
      existing = undefined
    }
    if (existing === undefined) return candidate
  }
  throw new Error('Could not claim a fresh session id on this device.')
}

/**
 * Import one pack as a new persisted session and attach it to its workspace.
 * @param ctx host context.
 * @param options pack text or file, target workspace directory, lineage mode, title override.
 */
async function importPackText(ctx, { text, source, workspacePath, mode, titleOverride }) {
  const document = parsePackText(text, source)
  const persistence = requireService(ctx, 'sessionPersistence', 'Importing a conversation')
  const warnings = []

  let cwd = workspacePath
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new Error('Importing a conversation needs a target workspace directory.')
  }
  cwd = path.resolve(cwd)
  let directoryInfo
  try {
    directoryInfo = await stat(cwd)
  } catch (error) {
    throw new Error(`The target workspace directory "${cwd}" does not exist (${describeError(error)}).`)
  }
  if (!directoryInfo.isDirectory()) throw new Error(`"${cwd}" is not a directory.`)

  const version = await currentFormatVersion(ctx, document.session.formatVersion)
  const restored = await restoreAttachments(ctx, document, warnings)
  const events = restored.mapping.size > 0
    ? document.events.map((event) => cloneWithAttachmentRefs(event, restored.mapping))
    : document.events

  const sessionId = await claimSessionId(ctx, persistence)
  const inheritedEventCount = Number(document.session.inheritedEventCount ?? 0)
  const header = {
    version,
    id: sessionId,
    createdAt: Date.now(),
    cwd,
    isSeeded: document.session.isSeeded === true || inheritedEventCount > 0,
  }
  if (mode === 'branch') header.parentSession = document.session.id

  const handle = await persistence.create(header)
  let appended = 0
  try {
    if (events.length > 0) {
      await handle.append(events)
      appended = events.length
    }
    await handle.flush()
    if (typeof titleOverride === 'string' && titleOverride.trim().length > 0) {
      try {
        await handle.append([titleEvent(appended, titleOverride.trim())])
        await handle.flush()
      } catch (error) {
        warnings.push(`The imported session kept its original title: ${describeError(error)}.`)
      }
    }
  } finally {
    await handle.close()
  }

  let workspace
  const workspaceRegistry = ctx.get('workspaceRegistry')
  if (workspaceRegistry !== undefined) {
    try {
      workspace = await workspaceRegistry.resolveByPath(cwd)
    } catch {
      workspace = undefined
    }
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(sessionId)
      } catch (error) {
        warnings.push(`The session was imported but not attached to its workspace: ${describeError(error)}.`)
      }
    } else {
      warnings.push(`No workspace owns "${cwd}", so the imported session may not appear in the sidebar until one does.`)
    }
  }

  let verified = false
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery !== undefined) {
    try {
      const stored = await sessionQuery.readSession(sessionId)
      verified = Array.isArray(stored.events) && stored.events.length >= appended
    } catch (error) {
      warnings.push(`The imported log could not be re-read for verification: ${describeError(error)}.`)
    }
  }

  const counts = countEvents(events)
  return {
    ok: true,
    sessionId,
    title: typeof titleOverride === 'string' && titleOverride.trim().length > 0
      ? titleOverride.trim()
      : typeof document.session.title === 'string' ? document.session.title : undefined,
    events: appended,
    messages: counts.messages,
    turns: counts.turns,
    attachmentsRestored: restored.restored,
    workspacePath: cwd,
    workspaceTitle: workspace?.title,
    mode: mode === 'branch' ? 'branch' : 'copy',
    sourceSessionId: document.session.id,
    verified,
    warnings,
  }
}

/* ── browser-facing queries ─────────────────────────────────────────────── */

async function listSessionsForPage(ctx) {
  const sessionQuery = requireService(ctx, 'sessionQuery', 'Listing conversations')
  const records = await sessionQuery.listSessions()
  const limited = records.slice(0, MAX_LISTED_SESSIONS)

  const snapshots = new Map()
  const persistence = ctx.get('sessionPersistence')
  if (persistence !== undefined) {
    try {
      for (const snapshot of await persistence.list()) {
        snapshots.set(String(snapshot.header.id), snapshot)
      }
    } catch {
      // event counts are a convenience, not a requirement
    }
  }

  const titles = new Map()
  if (limited.length > 0) {
    try {
      const observations = await sessionQuery.readTitleSnapshots(limited.map((record) => record.header.id))
      for (const observation of observations) {
        if (observation.status === 'fulfilled' && typeof observation.value?.title?.title === 'string') {
          titles.set(String(observation.sessionId), observation.value.title.title)
        }
      }
    } catch {
      // titles fall back to the header
    }
  }

  const workspaces = (ctx.get('workspaceRegistry')?.list() ?? []).map((workspace) => ({
    id: String(workspace.id),
    title: workspace.title,
    path: workspace.path,
    sessions: workspace.sessionIds.length,
  }))
  const byPath = new Map(workspaces.map((workspace) => [workspace.path, workspace]))

  const sessions = limited.map((record) => {
    const id = String(record.header.id)
    const workspace = record.header.cwd === undefined ? undefined : byPath.get(record.header.cwd)
    const snapshot = snapshots.get(id)
    return {
      id,
      title: titles.get(id) ?? `Session ${id.slice(-8)}`,
      createdAt: record.header.createdAt,
      live: record.live === true,
      cwd: record.header.cwd,
      workspaceTitle: workspace?.title,
      events: Number.isInteger(snapshot?.eventCount) ? snapshot.eventCount : undefined,
      bytes: Number.isInteger(snapshot?.sizeBytes) ? snapshot.sizeBytes : undefined,
    }
  })

  return { sessions, workspaces, total: records.length, truncated: records.length > limited.length }
}

/* ── tool definitions ───────────────────────────────────────────────────── */

const MODE_VALUES = ['copy', 'branch']

function exportTool(ops) {
  return {
    name: 'conversation_pack_export',
    description:
      'Package one conversation into a portable .dshpack.json file that another device can import with conversation_pack_import. The pack holds the complete history (messages, tool calls, titles) and, by default, the bytes of every image and file it references.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: {
          type: 'string',
          description: 'Session to package. Omit to package the conversation that calls this tool.',
        },
        path: {
          type: 'string',
          description:
            'Destination file, ending in .dshpack.json. Relative paths resolve against the working directory. Omit to write conversation-packs/<title>-<time>.dshpack.json there.',
        },
        includeAttachments: {
          type: 'boolean',
          description:
            'Inline image and file bytes so they survive the move. Default true; false produces a smaller text-only pack whose attachments are listed but not carried.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          path: { type: 'string' },
          bytes: { type: 'integer' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          events: { type: 'integer' },
          messages: { type: 'integer' },
          attachments: { type: 'integer' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        const result = isObject(value) ? value : {}
        const lines = [
          `Packaged ${result.events ?? 0} events (${result.messages ?? 0} messages) into ${result.bytes ?? 0} bytes.`,
          `File: ${result.path ?? '(unknown)'}`,
        ]
        if (result.attachments !== undefined) lines.push(`Inlined attachments: ${result.attachments}`)
        for (const warning of Array.isArray(result.warnings) ? result.warnings : []) lines.push(`Note: ${warning}`)
        lines.push('Move this file to the other device, then import it there with conversation_pack_import.')
        return textRender(lines)
      },
    },
    async execute(args, exec) {
      const input = isObject(args) ? args : {}
      const sessionId = typeof input.sessionId === 'string' && input.sessionId.length > 0
        ? input.sessionId
        : exec.agent?.id
      if (sessionId === undefined) throw new Error('conversation_pack_export needs a sessionId when no session calls it.')
      return cleanJson(await ops.exportSession({
        sessionId,
        agent: exec.agent,
        filePath: typeof input.path === 'string' && input.path.length > 0 ? input.path : undefined,
        includeAttachments: input.includeAttachments !== false,
      }))
    },
  }
}

function importTool(ops) {
  return {
    name: 'conversation_pack_import',
    description:
      'Import a .dshpack.json conversation pack as a new persisted session, so the history can be read, resumed, and continued on this device. The original session (if present here) is untouched.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'Pack file to import. Relative paths resolve against the working directory.',
        },
        workspacePath: {
          type: 'string',
          description:
            'Directory of an existing workspace that should receive the session. Omit to import into the working directory of the conversation that calls this tool.',
        },
        mode: {
          type: 'string',
          enum: MODE_VALUES,
          description:
            "'copy' (default) makes an independent session that records no parent. 'branch' records the source session as the imported session's parent, so it reads as a branch of that conversation.",
        },
        title: {
          type: 'string',
          description: 'New title for the imported session. Omit to keep the title from the pack.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          workspacePath: { type: 'string' },
          workspaceTitle: { type: 'string' },
          events: { type: 'integer' },
          messages: { type: 'integer' },
          attachmentsRestored: { type: 'integer' },
          mode: { type: 'string' },
          verified: { type: 'boolean' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        const result = isObject(value) ? value : {}
        const lines = [
          `Imported "${result.title ?? result.sessionId}" as ${result.sessionId}.`,
          `${result.events ?? 0} events (${result.messages ?? 0} messages), ${result.attachmentsRestored ?? 0} attachment(s) restored, mode ${result.mode}.`,
          `Workspace: ${result.workspaceTitle ?? result.workspacePath}`,
          result.verified === true
            ? 'The stored log was re-read successfully. Open the session in the sidebar to continue it.'
            : 'Open the session in the sidebar to continue it.',
        ]
        for (const warning of Array.isArray(result.warnings) ? result.warnings : []) lines.push(`Note: ${warning}`)
        return textRender(lines)
      },
    },
    async execute(args, exec) {
      const input = isObject(args) ? args : {}
      if (typeof input.path !== 'string' || input.path.length === 0) {
        throw new Error('conversation_pack_import needs the path of a pack file.')
      }
      return cleanJson(await ops.importPackFile({
        filePath: input.path,
        agent: exec.agent,
        workspacePath: typeof input.workspacePath === 'string' ? input.workspacePath : undefined,
        mode: MODE_VALUES.includes(input.mode) ? input.mode : 'copy',
        title: typeof input.title === 'string' ? input.title : undefined,
      }))
    },
  }
}

function inspectTool(ops) {
  return {
    name: 'conversation_pack_inspect',
    description:
      'Read a conversation pack without importing it: source session, title, export time, event and message counts, and whether image and file bytes travel with it. Use it before import to confirm the file is the conversation you expect.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'Pack file to read. Relative paths resolve against the working directory.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          bytes: { type: 'integer' },
          title: { type: 'string' },
          sessionId: { type: 'string' },
          exportedAt: { type: 'string' },
          events: { type: 'integer' },
          messages: { type: 'integer' },
          attachments: { type: 'integer' },
          attachmentBytes: { type: 'integer' },
          sourceCwd: { type: 'string' },
        },
      },
      render(_args, value) {
        const result = isObject(value) ? value : {}
        return textRender([
          `Pack "${result.title ?? '(untitled)'}" from session ${result.sessionId}.`,
          `${result.events ?? 0} events, ${result.messages ?? 0} messages, exported ${result.exportedAt ?? 'unknown'}.`,
          `Attachments: ${result.attachments ?? 0} (${result.attachmentBytes ?? 0} bytes inlined).`,
          `Source directory: ${result.sourceCwd ?? '(none)'}`,
        ])
      },
    },
    async execute(args, exec) {
      const input = isObject(args) ? args : {}
      if (typeof input.path !== 'string' || input.path.length === 0) {
        throw new Error('conversation_pack_inspect needs the path of a pack file.')
      }
      return cleanJson(await ops.inspectPackFile({ filePath: input.path, agent: exec.agent }))
    },
  }
}

function listTool(ops) {
  return {
    name: 'conversation_pack_list',
    description: 'List conversation packs already stored in a directory, newest export first.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description:
            'Directory to scan. Relative paths resolve against the working directory; omit for conversation-packs there.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          directory: { type: 'string' },
          packs: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                title: { type: 'string' },
                sessionId: { type: 'string' },
                exportedAt: { type: 'string' },
                events: { type: 'integer' },
                attachments: { type: 'integer' },
                bytes: { type: 'integer' },
                error: { type: 'string' },
              },
            },
          },
        },
      },
      render(_args, value) {
        const result = isObject(value) ? value : {}
        const packs = Array.isArray(result.packs) ? result.packs : []
        if (packs.length === 0) return textRender([`No conversation packs in ${result.directory ?? 'that directory'}.`])
        const lines = [`Conversation packs in ${result.directory}:`]
        for (const pack of packs) {
          if (pack.error !== undefined) {
            lines.push(`- ${pack.path}: unreadable (${pack.error})`)
            continue
          }
          lines.push(`- ${pack.path} — "${pack.title ?? '(untitled)'}", ${pack.events ?? 0} events, ${pack.attachments ?? 0} attachments, ${pack.bytes ?? 0} bytes`)
        }
        return textRender(lines)
      },
    },
    async execute(args, exec) {
      const input = isObject(args) ? args : {}
      return cleanJson(await ops.listPackFiles({
        directory: typeof input.directory === 'string' && input.directory.length > 0 ? input.directory : undefined,
        agent: exec.agent,
      }))
    },
  }
}

/* ── plugin ─────────────────────────────────────────────────────────────── */

export function apply(ctx) {
  const ops = {
    exportSession(options) {
      return exportSession(ctx, { attachmentBudget: MAX_ATTACHMENT_BYTES, ...options })
    },
    async importPackFile({ filePath, agent, workspacePath, mode, title }) {
      const base = workingDirectoryOf(ctx, agent)
      const resolved = path.resolve(base ?? process.cwd(), filePath)
      const read = await readPackFile(resolved)
      const target = typeof workspacePath === 'string' && workspacePath.length > 0
        ? path.resolve(base ?? process.cwd(), workspacePath)
        : base
      return importPackText(ctx, {
        text: read.text,
        source: resolved,
        workspacePath: target,
        mode,
        titleOverride: title,
      })
    },
    importPackBody(input, agent) {
      return importPackText(ctx, {
        text: input.text,
        source: input.source,
        workspacePath: input.workspacePath,
        mode: input.mode,
        titleOverride: input.title,
      })
    },
    inspectPackFile(options) {
      return inspectPackFile(ctx, options)
    },
    listPackFiles(options) {
      return listPackFiles(ctx, options)
    },
    listSessionsForPage() {
      return listSessionsForPage(ctx)
    },
    buildPackDocument(options) {
      return buildPackDocument(ctx, { attachmentBudget: MAX_ATTACHMENT_BYTES, includeAttachments: true, ...options })
    },
  }

  const tools = [exportTool(ops), importTool(ops), inspectTool(ops), listTool(ops)]
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `conversation-pack: ${tool.name}`)
  }

  /* Human commands: the same operations without the model in the loop. */
  const registerCommand = (definition) => {
    try {
      ctx.effect(() => ctx.commands.register(definition), `conversation-pack: /${definition.name}`)
    } catch (error) {
      console.warn(`[conversation-pack] could not register /${definition.name}: ${describeError(error)}`)
    }
  }

  registerCommand({
    definitionId: 'conversation-pack.pack',
    name: 'pack',
    description: 'Package this conversation as a portable .dshpack.json file',
    handler: async (invocation) => {
      try {
        const result = await ops.exportSession({ sessionId: invocation.agent.id, agent: invocation.agent })
        return {
          kind: 'success',
          text: `Packaged ${result.events} events into ${result.path} (${result.bytes} bytes). Move that file to another device and import it there.`,
        }
      } catch (error) {
        return { kind: 'error', text: describeError(error) }
      }
    },
  })

  registerCommand({
    definitionId: 'conversation-pack.unpack',
    name: 'unpack',
    description: 'Import a conversation pack file attached here or named by path',
    input: { hint: 'Pack file (attach it) or an absolute path', attachments: true },
    handler: async (invocation) => {
      try {
        const base = workingDirectoryOf(ctx, invocation.agent)
        const file = invocation.attachments.find((part) => part.type === 'file')
        if (file !== undefined) {
          const attachments = requireService(ctx, 'attachments', 'Reading the attached pack')
          const chunks = []
          for await (const chunk of attachments.readFileStream(file.attachment)) chunks.push(Buffer.from(chunk))
          const result = await ops.importPackBody(
            { text: Buffer.concat(chunks).toString('utf8'), source: file.attachment.name, workspacePath: base, mode: 'copy' },
            invocation.agent,
          )
          return {
            kind: 'success',
            text: `Imported "${result.title ?? result.sessionId}" as ${result.sessionId} into ${result.workspacePath} (${result.events} events, ${result.attachmentsRestored} attachments). Open it from the sidebar to continue.`,
          }
        }
        const name = invocation.rawInput.trim()
        if (name.length === 0) {
          return { kind: 'error', text: 'Attach a .dshpack.json file, or give its path: /unpack <path>' }
        }
        const result = await ops.importPackFile({
          filePath: name,
          agent: invocation.agent,
          workspacePath: undefined,
          mode: 'copy',
        })
        return {
          kind: 'success',
          text: `Imported "${result.title ?? result.sessionId}" as ${result.sessionId} into ${result.workspacePath} (${result.events} events). Open it from the sidebar to continue.`,
        }
      } catch (error) {
        return { kind: 'error', text: describeError(error) }
      }
    },
  })

  /* Authenticated browser routes backing the Settings page. */
  const connection = ctx.get('connection')
  if (connection !== undefined) {
    const json = (value, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })

    const answer = async (request, produce) => {
      try {
        const value = await produce()
        if (request.method === 'HEAD') return new Response(null, { status: 200 })
        return value
      } catch (error) {
        if (request.signal?.aborted === true) return new Response(null, { status: 499 })
        return json({ ok: false, error: describeError(error) }, 400)
      }
    }

    const registerRoute = (route) => {
      try {
        connection.fetch.register(route)
      } catch (error) {
        console.warn(`[conversation-pack] could not register ${route.path}: ${describeError(error)}`)
      }
    }

    registerRoute({
      path: ROUTES.sessions,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: (request) => answer(request, async () => json({ ok: true, ...(await ops.listSessionsForPage()) })),
    })

    registerRoute({
      path: ROUTES.download,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: (request) =>
        answer(request, async () => {
          const url = new URL(request.url)
          const sessionId = url.searchParams.get('sessionId')
          if (sessionId === null || sessionId.length === 0) return json({ ok: false, error: 'missing sessionId' }, 400)
          const includeAttachments = url.searchParams.get('attachments') !== 'false'
          const built = await ops.buildPackDocument({ sessionId, includeAttachments })
          if (request.method === 'HEAD') return new Response(null, { status: 200 })
          const text = JSON.stringify(built.document)
          const filename = `${packSlug(built.title, sessionId)}-${fileStamp()}${PACK_SUFFIX}`
          return new Response(text, {
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'content-disposition': `attachment; filename="${filename}"`,
              'cache-control': 'no-store',
            },
          })
        }),
    })

    registerRoute({
      path: ROUTES.import,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) =>
        answer(request, async () => {
          const body = await request.text()
          if (body.length > MAX_IMPORT_BODY_BYTES) {
            return json({ ok: false, error: 'This pack is too large to import from the browser; import it with the conversation_pack_import tool instead.' }, 413)
          }
          let parsed
          try {
            parsed = JSON.parse(body)
          } catch {
            return json({ ok: false, error: 'The import request was not valid JSON.' }, 400)
          }
          if (!isObject(parsed) || typeof parsed.pack !== 'string') {
            return json({ ok: false, error: 'The import request needs the pack file text.' }, 400)
          }
          const result = await ops.importPackBody(
            {
              text: parsed.pack,
              source: typeof parsed.source === 'string' ? parsed.source : 'uploaded pack',
              workspacePath: typeof parsed.workspacePath === 'string' ? parsed.workspacePath : undefined,
              mode: parsed.mode === 'branch' ? 'branch' : 'copy',
              title: typeof parsed.title === 'string' ? parsed.title : undefined,
            },
            undefined,
          )
          return json({ ok: true, result })
        }),
    })
  }
}
