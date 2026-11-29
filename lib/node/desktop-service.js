import { execFile } from 'node:child_process'
import { createHash, randomUUID as nodeRandomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024
const DEFAULT_CHUNK_BYTES = 256 * 1024
const LOCAL_X11_DISPLAY = /^:\d+(?:\.\d+)?$/
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')

const CAPTURE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bitmap.Size)
  $bitmap.Save($env:DSH_REMOTE_SCREENSHOT, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}
[Console]::WriteLine((@{ width = $bounds.Width; height = $bounds.Height } | ConvertTo-Json -Compress))
`

function defaultRunCommand(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      ...options,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr
        reject(error)
      } else {
        resolve({ stdout, stderr, code: 0 })
      }
    })
  })
}

function dimensionsFrom(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).filter((line) => line.trim() !== '')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index])
      if (Number.isInteger(value?.width) && value.width > 0
        && Number.isInteger(value?.height) && value.height > 0) {
        return { width: value.width, height: value.height }
      }
    } catch {
      // Try the preceding line; PowerShell may emit informational output.
    }
  }
  throw new Error('PowerShell did not return valid screenshot dimensions.')
}

function x11PngDimensions(bytes) {
  // The local encoder is trusted. Check the header and chunk boundaries so
  // truncated or misplaced output cannot be published as a complete screenshot.
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)
    && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    let hasData = false
    for (let offset = 33; offset + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(offset)
      const end = offset + length + 12
      if (end > bytes.length) break
      const type = bytes.toString('ascii', offset + 4, offset + 8)
      if (type === 'IDAT' && length > 0) hasData = true
      if (type === 'IEND') {
        if (length === 0 && end === bytes.length && hasData
          && width > 0 && width <= 0x7fffffff && height > 0 && height <= 0x7fffffff) {
          return { width, height }
        }
        break
      }
      offset = end
    }
  }
  throw new Error('FFmpeg did not return a complete PNG.')
}

export class DesktopError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.name = 'DesktopError'
    this.code = code
  }
}

export function createDesktopService({
  stateDir,
  platform = process.platform,
  runCommand = defaultRunCommand,
  powershell = process.env.DSH_REMOTE_PWSH || 'powershell.exe',
  x11Display = process.env.DSH_REMOTE_X11_DISPLAY,
  x11Authority = process.env.XAUTHORITY,
  timeoutMs = 15_000,
  maxBytes = DEFAULT_MAX_BYTES,
  maxChunkBytes = DEFAULT_CHUNK_BYTES,
  ttlMs = 10 * 60 * 1000,
  maxEntries = 16,
  now = Date.now,
  randomUUID = nodeRandomUUID,
} = {}) {
  if (typeof stateDir !== 'string' || stateDir === '') {
    throw new TypeError('stateDir is required')
  }
  const screenshotDir = path.join(stateDir, 'screenshots')
  const entries = new Map()
  const useX11 = platform === 'linux' && typeof x11Display === 'string' && LOCAL_X11_DISPLAY.test(x11Display)

  async function captureWindows(filePath) {
    const result = await runCommand(powershell, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      CAPTURE_SCRIPT,
    ], {
      env: { ...process.env, DSH_REMOTE_SCREENSHOT: filePath },
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
    })
    if (typeof result?.code === 'number' && result.code !== 0) {
      throw new Error(String(result.stderr || `PowerShell exited with ${result.code}`))
    }
    const dimensions = dimensionsFrom(result?.stdout)
    const stat = await fsp.stat(filePath)
    if (!stat.isFile() || stat.size <= 0) throw new Error('Screenshot file is empty.')
    if (stat.size > maxBytes) {
      throw new DesktopError(`Screenshot exceeds ${maxBytes} bytes.`, 'screenshot-too-large')
    }
    return { ...dimensions, bytes: await fsp.readFile(filePath) }
  }

  async function captureX11() {
    let result
    try {
      result = await runCommand('/usr/bin/ffmpeg', [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-framerate', '1',
        '-f', 'x11grab', '-i', x11Display,
        '-frames:v', '1', '-c:v', 'png', '-threads', '1', '-f', 'image2pipe', 'pipe:1',
      ], {
        env: {
          DISPLAY: x11Display,
          HOME: os.homedir(),
          ...(x11Authority ? { XAUTHORITY: x11Authority } : {}),
        },
        shell: false,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        encoding: 'buffer',
        maxBuffer: maxBytes,
      })
    } catch (error) {
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        throw new DesktopError(`Screenshot exceeds ${maxBytes} bytes.`, 'screenshot-too-large', { cause: error })
      }
      if (error?.code === 'ENOENT') throw new Error('Install X11-enabled FFmpeg at /usr/bin/ffmpeg.', { cause: error })
      if (error?.killed) throw new Error(`X11 capture timed out after ${timeoutMs} ms.`, { cause: error })
      throw new Error('FFmpeg could not capture the configured X11 screen.', { cause: error })
    }
    if (typeof result?.code === 'number' && result.code !== 0) {
      throw new Error('FFmpeg could not capture the configured X11 screen.')
    }
    const bytes = result?.stdout
    if (!Buffer.isBuffer(bytes)) throw new Error('FFmpeg did not return binary output.')
    if (bytes.length > maxBytes) {
      throw new DesktopError(`Screenshot exceeds ${maxBytes} bytes.`, 'screenshot-too-large')
    }
    return { ...x11PngDimensions(bytes), bytes }
  }

  function remove(id) {
    const entry = entries.get(id)
    if (!entry) return false
    entries.delete(id)
    try {
      fs.unlinkSync(entry.filePath)
    } catch {
      // The file may already have been removed by external state cleanup.
    }
    return true
  }

  function cleanup() {
    let removed = 0
    const time = now()
    for (const [id, entry] of entries) {
      if (time - entry.capturedAtMs >= ttlMs && remove(id)) removed += 1
    }
    return removed
  }

  function requireEntry(id) {
    cleanup()
    const entry = entries.get(id)
    if (!entry) throw new DesktopError('Screenshot id was not found or has expired.', 'screenshot-not-found')
    return entry
  }

  return {
    async capture() {
      if (platform !== 'win32' && !useX11) {
        const message = platform === 'linux'
          ? 'Desktop capture requires a local DSH_REMOTE_X11_DISPLAY (e.g. :0).'
          : `Desktop capture is unsupported on ${platform}.`
        throw new DesktopError(message, 'unsupported')
      }
      cleanup()
      await fsp.mkdir(screenshotDir, { recursive: true, ...(useX11 ? { mode: 0o700 } : {}) })
      const id = randomUUID()
      const filePath = path.join(screenshotDir, `${id}.png`)
      let ownsFile = !useX11
      try {
        const { width, height, bytes } = useX11 ? await captureX11() : await captureWindows(filePath)
        if (useX11) {
          const file = await fsp.open(filePath, 'wx', 0o600)
          ownsFile = true
          try {
            await file.writeFile(bytes)
          } finally {
            await file.close()
          }
        }
        const capturedAtMs = now()
        const metadata = {
          id,
          width,
          height,
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          format: 'png',
          capturedAt: new Date(capturedAtMs).toISOString(),
        }
        entries.set(id, { filePath, metadata, capturedAtMs })
        while (entries.size > maxEntries) remove(entries.keys().next().value)
        return { ...metadata }
      } catch (error) {
        if (ownsFile) await fsp.unlink(filePath).catch(() => {})
        if (error instanceof DesktopError) throw error
        throw new DesktopError(`Desktop capture failed: ${String(error?.message ?? error)}`, 'capture-failed')
      }
    },

    stat(id) {
      return { ...requireEntry(id).metadata }
    },

    readChunk(id, offset = 0, length = maxChunkBytes) {
      const entry = requireEntry(id)
      if (!Number.isInteger(offset) || offset < 0 || offset > entry.metadata.bytes
        || !Number.isInteger(length) || length <= 0 || length > maxChunkBytes) {
        throw new DesktopError('Invalid screenshot chunk range.', 'invalid-range')
      }
      const size = Math.min(length, entry.metadata.bytes - offset)
      const data = Buffer.alloc(size)
      let handle
      try {
        handle = fs.openSync(entry.filePath, 'r')
        let bytesRead = 0
        while (bytesRead < size) {
          const count = fs.readSync(handle, data, bytesRead, size - bytesRead, offset + bytesRead)
          if (count <= 0) break
          bytesRead += count
        }
        // A short read must not expose the zero-filled tail of Buffer.alloc().
        return bytesRead === size ? data : data.subarray(0, bytesRead)
      } finally {
        if (handle !== undefined) fs.closeSync(handle)
      }
    },

    release(id) {
      return remove(id)
    },

    cleanup,

    dispose() {
      let removed = 0
      for (const id of [...entries.keys()]) {
        if (remove(id)) removed += 1
      }
      return removed
    },
  }
}
