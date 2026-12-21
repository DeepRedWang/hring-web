import {Trace,windowEnd,inWindow} from './trace.js'

const colors = ['#00a77b','#865dd9','#ed5b64','#2682e4','#e29822','#b461c5']
// Illustration for the disconnected page only. Never enters traces, counts or files.
function illustration(channel,t,raw) {
  if (channel >= 3) {
    const f = t*5.3 + channel*4.3
    return .13*Math.sin(f)+.08*Math.sin(f*2.7)+.04*Math.sin(f*8.1)+.07*Math.cos(23*t)
      + (4-channel)*.34 +.25*Math.sin(f*1.25)*Math.exp(-((t-5.7)**2)/.17)
  }
  const phase = (1.16*t+.04*Math.sin(2.9*t)+.31+channel*.011)%1
  const peak = (c,w) => Math.exp(-(((phase-c)/w)**2))
  const pulse = peak(.235,phase<.235?.072:.14) + .36*peak(.485,.095)+.12*peak(.61,.17)
  return (pulse*(.88+.085*Math.sin(3*t+channel))-.32)*1.34 + .055*Math.cos(4.6*t)
    + (raw ? .16*Math.sin(2*t)+.04*Math.sin(84*t) : 0)
}
const empty = () => ({ppg:new Trace(), acc:new Trace()})

export class Scope {
  constructor() {
    this.canvas = document.getElementById('canvas')
    this.plot = document.getElementById('scope')
    this.ctx = this.canvas.getContext('2d')
    this.nodes = [0,1,2,3].map(i => document.getElementById('v'+i))
    this.traces = empty()
    this.preview = true
    this.filtered = true
    this.smooth = false
    this.last = 0
    this.dirty = true
    this.mask = 7
    this.motion = true
    this.lastScroll = 0
    this.resize = this.resize.bind(this)
    this.resize()
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(this.resize)
      this.observer.observe(this.canvas)
    }
    window.addEventListener('resize',this.resize)
    requestAnimationFrame(t => this.frame(t))
  }
  resize() {
    const {width,height} = this.canvas.getBoundingClientRect()
    const scale = Math.min(window.devicePixelRatio || 1,3)
    if (width===this.width && height-25===this.height && scale===this.scale) return
    this.scale = scale
    this.width = width
    this.height = height-25
    this.canvas.width = Math.round(width * scale)
    this.canvas.height = Math.round(height * scale)
    this.ctx.setTransform(scale,0,0,scale,0,0)
    this.dirty = true
  }
  reset() {
    this.preview = false
    this.traces = empty()
    this.dirty = true
  }
  push(packet,at) {
    this.traces[packet.kind].push(packet,at)
    this.dirty = true
  }
  frame(t) {
    // Reduce canvas work during a swipe without throttling BLE or recording.
    const now=Date.now()
    if (t-this.last >= (now-this.lastScroll<200?125:31) && !document.hidden) {
      const end = windowEnd(this.traces,this.smooth,now)
      if ((this.dirty || end !== this.end) && this.height>0) {
        this.end = end
        this.paint(end)
        this.last = t
        this.dirty = false
      }
    }
    requestAnimationFrame(next => this.frame(next))
  }
  paint(end) {
    const dual = (this.traces.ppg.tag ?? this.mask)===5
    const lanes = dual?[0,1]:[0,1,2]
    if (this.motion) lanes.push(3)
    const c = this.ctx, w = this.width, h = this.height, lane = h/lanes.length
    if (this.dual!==dual || this.drawnMotion!==this.motion) {
      this.dual=dual
      this.drawnMotion=this.motion
      this.plot.classList.toggle('dual',dual)
      this.plot.classList.toggle('opticalOnly',!this.motion)
      this.canvas.setAttribute('aria-label','十秒波形图，依次为'+lanes.map(i=>['绿光','红外','红光','三轴加速度'][i]).join('、'))
    }
    c.clearRect(0,0,w,h+25)
    c.lineWidth = 1
    c.font = '12px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
    const half = x => Math.round(x)+.5
    for (const major of [false,true]) {
      c.strokeStyle = major ? '#e1e9ec' : '#f0f4f5'
      c.beginPath()
      for (let i=0;i<=40;i++) {
        if ((i%4===0)!==major) continue
        const x = half((w-1)*i/40)
        c.moveTo(x,0);c.lineTo(x,h)
      }
      for (let i=0;i<=lanes.length*4;i++) {
        if ((i%4===0)!==major) continue
        const y = half(lane*i/4)
        c.moveTo(0,y);c.lineTo(w,y)
      }
      c.stroke()
    }
    c.fillStyle = '#657885'
    for (let i=0;i<=10;i+=(w<490 ? 2 : 1)) {
      c.textAlign = i===0?'left':i===10?'right':'center'
      c.fillText(i===10?'0 s':String(i-10),w*i/10,h+19)
    }
    const ppg = inWindow(this.traces.ppg,end), acc = inWindow(this.traces.acc,end)
    for (let row=0;row<lanes.length;row++) {
      const i=lanes[row]
      const motion = i===3, data = motion?acc:ppg
      const key = !motion && this.filtered ? 'values':'raw'
      const channels = motion?[0,1,2]:[i]
      const text = this.nodes[i]
      if (!data.length) {
        text.textContent = this.preview ? '' : '—'
        if (!this.preview) continue
      }
      const loY = row*lane + Math.min(23,lane*.31), hiY = (row+1)*lane-6
      const center = (loY+hiY)*.5
      let low=Infinity, high=-Infinity
      for (const p of data) for (const k of channels) {
        const val = p[key][k]
        if (val!=null) { low=Math.min(low,val);high=Math.max(high,val) }
      }
      if (data.length) text.textContent = channels.map(k => {
        const n = data[data.length-1][key][k]
        return n==null?'—':n.toFixed(key==='raw'?0:1)
      }).join('  ')
      const mid = (low+high)/2, scale = (hiY-loY)/Math.max(2,high-low)
      c.save()
      c.beginPath(); c.rect(0,row*lane,w,lane); c.clip()
      c.lineJoin='round'; c.lineCap='round'
      for (const k of channels) {
        const index=motion?k+3:i
        c.strokeStyle=colors[index]
        c.lineWidth=motion?1.5:1.95
        c.beginPath()
        if (this.preview) {
          for (let x=0;x<=w;x+=.65) {
            const y=center-(hiY-loY)*.57*illustration(index,10*x/w,!this.filtered)
            if (x===0) c.moveTo(x,y)
            else c.lineTo(x,y)
          }
          c.stroke()
          if (!motion) {
            c.lineTo(w,hiY+4);c.lineTo(0,hiY+4);c.closePath()
            const grad=c.createLinearGradient(0,loY,0,hiY+4)
            grad.addColorStop(0,colors[index]+'27');grad.addColorStop(1,colors[index]+'02')
            c.fillStyle=grad;c.fill()
          }
        } else {
          let pen=false
          for (const p of data) {
            const val=p[key][k]
            if (val==null) {pen=false;continue}
            const x=w*(p.t-end+10000)/10000, y=center-(val-mid)*scale
            if (!pen || p.gap) c.moveTo(x,y)
            else c.lineTo(x,y)
            pen=true
          }
          c.stroke()
        }
      }
      c.restore()
    }
  }
}
