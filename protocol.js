// Shared R99 library. Refresh with sync_bluefy.py.
// Same wire format as protocol.py. Each GATT indication may hold part of a frame.
const SUFFIX = '-7333-be46-b7ae-689e71722bd5'
const SERVICE = 'be940000' + SUFFIX
const COMMAND = 'be940001' + SUFFIX
const STREAM = 'be940003' + SUFFIX
const NAME = 'R99'

function crc(bytes, start, end) {
  let v = 0xffff
  for (let i = start; i < end; i++) {
    v ^= bytes[i] << 8
    for (let k = 0; k < 8; k++) v = ((v << 1) ^ ((v & 0x8000) ? 0x1021 : 0)) & 0xffff
  }
  return v
}

function encode(op, payload) {
  const a = new Uint8Array(6 + payload.length)
  const v = new DataView(a.buffer)
  v.setUint16(0, op)
  v.setUint16(2, a.length, true)
  a.set(payload, 4)
  v.setUint16(a.length - 2, crc(a, 0, a.length - 2), true)
  return a.buffer
}

function optics(mask) {
  if (mask !== 7 && mask !== 5) throw new Error('不支持的光学通道')
  return [mask, 4, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0]
}

class Frames {
  constructor() {
    this.tail = new Uint8Array(0)
    this.discarded = 0
  }

  feed(chunk) {
    const a = new Uint8Array(this.tail.length + chunk.byteLength)
    a.set(this.tail)
    a.set(new Uint8Array(chunk), this.tail.length)
    const view = new DataView(a.buffer)
    const found = []
    let keep = 0
    // Retain an incomplete prefix, unless a later complete frame passes CRC.
    for (let i = 0; i + 6 <= a.length; i++) {
      const size = view.getUint16(i + 2, true)
      const end = i + size
      if (size >= 6 && size <= 8192) {
        if (end > a.length) continue
        if (crc(a, i, end - 2) === view.getUint16(end - 2, true)) {
          this.discarded += i - keep
          found.push({ op: view.getUint16(i), data: a.slice(i + 4, end - 2) })
          keep = end
          i = end - 1
          continue
        }
      }
      if (keep === i) {
        keep++
        this.discarded++
      }
    }
    this.tail = a.slice(keep)
    return found
  }
}

function decodeWave(op, data) {
  const ppg = op === 0x060f
  const tag = data[0]
  if (ppg ? !(tag >= 1 && tag <= 7) : (op !== 0x0608 || tag !== 2)) return null
  const active = ppg ? [1, 4, 2].map(flag => !!(tag & flag)) : [true, true, true]
  const width = ppg ? 4 * active.filter(Boolean).length : 6
  const extra = (data.length - 1) % width
  if (extra > 1 || data.length < width + 1 + extra) return null
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const rows = []
  for (let i = 1 + extra; i < data.length;) {
    const row = [null, null, null]
    for (let c = 0; c < 3; c++) {
      if (!active[c]) continue
      row[c] = ppg ? v.getInt32(i, true) : v.getInt16(i, true)
      i += ppg ? 4 : 2
    }
    rows.push(row)
  }
  return { kind: ppg ? 'ppg' : 'acc', seq: extra ? data[1] : null, tag, rows }
}

class OxygenTest {
  constructor() {
    this.last = null
    this.done = false
    this.result = null
  }

  feed(uuid, op, data, now) {
    if (this.done) return
    if (uuid === STREAM && op === 0x0602 && data.length === 1 && data[0] > 0 && data[0] <= 100) {
      this.last = { percent: data[0], time: now }
    }
    if (uuid === COMMAND && op === 0x040e && data.length === 2 && data[0] === 2) {
      this.done = true
      if (data[1] === 1) this.result = this.last
    }
  }
}

export { NAME, SERVICE, COMMAND, STREAM, encode, optics, Frames, decodeWave, OxygenTest }
