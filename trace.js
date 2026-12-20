// Shared R99 library. Refresh with sync_bluefy.py.
// Keep the display filters causal, with the same coefficients as web/ui.js.
function biquad(cutoff, q, high) {
  const omega = 2 * Math.PI * cutoff / 100
  const cos = Math.cos(omega)
  const a = Math.sin(omega) / (2 * q)
  const b0 = (1 + (high ? cos : -cos)) / (2 * (1 + a))
  const b1 = (high ? -2 : 2) * b0
  const a1 = -2 * cos / (1 + a)
  const a2 = (1 - a) / (1 + a)
  let x1, x2, y1, y2
  return x => {
    if (x1 === undefined) { x1 = x2 = x; y1 = y2 = high ? 0 : x }
    const y = b0 * (x + x2) + b1 * x1 - a1 * y1 - a2 * y2
    x2 = x1; x1 = x; y2 = y1; y1 = y
    return y
  }
}

function filter() {
  const first = biquad(6, 0.5411961001, false)
  const second = biquad(6, 1.3065629649, false)
  const high = biquad(0.5, Math.SQRT1_2, true)
  let prev, older
  return x => {
    if (prev === undefined) older = prev = x
    const median = x + prev + older - Math.max(x, prev, older) - Math.min(x, prev, older)
    older = prev; prev = x
    return high(second(first(median)))
  }
}

// A 100 Hz register setting delivered about 69 XYZ groups/s on YC162R99 0.01.
// This is a display timebase only. Rate and interval diagnostics use BLE receipt times.
const ACC_STEP = 1000 / 69
const MAX_LAG = 2500
const WINDOW_MS = 10000
const BUFFER_MS = 1600

// Both sensors share the viewport. Never advance it past the most recent packet.
function windowEnd(traces, smooth, now) {
  const latest = Math.max(traces.ppg.end, traces.acc.end)
  return smooth && latest ? Math.min(latest, now - BUFFER_MS) : latest
}

function inWindow(trace, end) {
  return trace.points.filter(p => p.t >= end - WINDOW_MS && p.t <= end)
}

class Trace {
  constructor() {
    this.points = []
    this.frames = []
    this.count = this.jumps = 0
    this.end = 0
    this.seq = null
    this.filters = []
  }

  push({ kind, tag, rows, seq }, at) {
    const delta = seq != null && this.seq != null ? (seq - this.seq) & 255 : null
    const jump = delta !== null && delta !== 1
    const elapsed = at - this.end
    const timedOut = (kind !== 'acc' || delta === null) && elapsed > 1000
    let gap = jump || this.tag !== tag || elapsed < 0 || timedOut
    let sampleEnd = at
    let step = gap ? 10 : elapsed / rows.length
    if (kind === 'acc') {
      // The ring often sends 2–3 consecutive packets in a burst after a ~1 s wait.
      // Place groups by sequence, including unfilled space for short sequence gaps.
      step = ACC_STEP
      if (this.sampleEnd != null) {
        const packets = delta > 1 && delta < 128 ? delta : 1
        const predicted = this.sampleEnd + packets * rows.length * step
        if (!gap && at - predicted <= MAX_LAG) sampleEnd = Math.min(at, predicted)
        else gap = true
        // A burst can catch up to the estimated clock. Move the visible time grid
        // back as one unit rather than compressing 29 values into e.g. 30 ms.
        if (predicted > sampleEnd) {
          const shift = predicted - sampleEnd
          for (const p of this.points) p.t -= shift
        }
      }
    }
    if (jump) this.jumps++
    if (gap) this.filters = []
    rows.forEach((raw, index) => {
      const values = kind === 'acc' ? raw : raw.map((x, i) => {
        if (x === null) return null
        if (!this.filters[i]) this.filters[i] = filter()
        return this.filters[i](x)
      })
      this.points.push({ t: sampleEnd - (rows.length - 1 - index) * step,
        raw, values, gap: gap && !index })
    })
    this.count += rows.length
    this.seq = seq
    this.tag = tag
    this.sampleEnd = sampleEnd
    this.end = at
    this.frames.push({ at, count: this.count })
    while (this.frames.length > 180 || this.frames[0].at < at - 10000) this.frames.shift()
    let cut = Math.max(0, this.points.length - 1600)
    // Retain the left edge of the delayed ten-second window even in instant mode.
    while (cut < this.points.length && this.points[cut].t < at - WINDOW_MS - BUFFER_MS) cut++
    if (cut) this.points.splice(0, cut)
  }

  rate(now) {
    const first = this.frames[0]
    if (!first || now - this.end > 2000 || this.end - first.at < 1000) return '—'
    return ((this.count - first.count) * 1000 / (this.end - first.at)).toFixed(1)
  }

  maxInterval(now) {
    let longest = 0
    for (let i = 1; i < this.frames.length; i++) {
      const previous = this.frames[i - 1].at
      if (previous >= now - 10000) longest = Math.max(longest, this.frames[i].at - previous)
    }
    return longest || null
  }
}

export { Trace, windowEnd, inWindow, BUFFER_MS }
