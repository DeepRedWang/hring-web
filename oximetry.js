// Optical sample counts at the configured 100 Hz. Never splice across a
// missing packet, channel change or reconnect. Arrival times remain unmodified.
export const MIN_PAIRS=600, MAX_PAIRS=800

export function pairedCount(trace) {
  let n=0
  if (trace.tag!==7) return n
  for (let i=trace.points.length-1;i>=0 && n<MAX_PAIRS;i--) {
    const p=trace.points[i]
    if (!Number.isFinite(p.raw[1]) || !Number.isFinite(p.raw[2])) break
    n++
    if (p.gap) break
  }
  return n
}

function mean(x) {return x.reduce((a,b)=>a+b,0)/x.length}
function rms(x) {return Math.sqrt(x.reduce((s,v)=>s+v*v,0)/x.length)}
function smooth(v,radius) {
  const out=[], width=radius*2+1
  let sum=0
  for (let i=0;i<v.length;i++) {
    sum+=v[i]
    if (i>=width) sum-=v[i-width]
    if (i>=width-1) out.push(sum/width)
  }
  return out
}

function channel(points,k) {
  // A three-point median rejects isolated spikes. Both moving averages
  // have unit DC gain. Only the AC branch subtracts the local baseline.
  const clean=[]
  for (let i=1;i<points.length-1;i++) {
    const a=points[i-1].raw[k], b=points[i].raw[k], c=points[i+1].raw[k]
    clean.push(a+b+c-Math.min(a,b,c)-Math.max(a,b,c))
  }
  const low=smooth(clean,3), baseline=smooth(low,50)
  const ac=baseline.map((v,i)=>low[i+50]-v)
  const center=mean(ac)
  for (let i=0;i<ac.length;i++) ac[i]-=center
  return {ac, dc:mean(low), amplitude:rms(ac), baseline}
}

function similarity(x,y,lag=0) {
  let xx=0,yy=0,xy=0
  for (let i=lag;i<x.length;i++) {
    const a=x[i],b=y[i-lag]
    xx+=a*a;yy+=b*b;xy+=a*b
  }
  return xy/Math.sqrt(xx*yy) || 0
}

function periodic(x) {
  // Require a repeatable pulse within 40–200 bpm at the nominal sample rate.
  let prev=similarity(x,x,29), current=similarity(x,x,30)
  for (let lag=30;lag<=150;lag++) {
    const next=similarity(x,x,lag+1)
    if (current>=.50 && current>prev && current>=next) return true
    prev=current
    current=next
  }
  return false
}
function halfRatio(red,ir,start,end) {
  const normalized=c=>rms(c.ac.slice(start,end))/mean(c.baseline.slice(start,end))
  return normalized(red)/normalized(ir)
}

// Research estimate only. Generic linear approximation, not calibrated to R99.
// https://pmc.ncbi.nlm.nih.gov/articles/PMC8286955/
export function estimateOxygen(trace,now) {
  const at=trace.end, n=pairedCount(trace)
  const meta={at,n,percent:null}
  const reject=reason=>({...meta,reason})
  if (trace.tag!==7) return reject('需要红光和红外')
  if (!at || now-at>1100 || now<at) return reject('等待新数据')
  if (n<MIN_PAIRS) return reject('正在积累连续数据')
  const points=trace.points.slice(-n)
  const red=channel(points,2), ir=channel(points,1)
  Object.assign(meta,{redDC:red.dc,irDC:ir.dc,redAC:red.amplitude,irAC:ir.amplitude})
  // Heuristic signal-quality gates, not physiological thresholds.
  for (const c of [ir,red]) {
    if (!(c.dc>0) || c.amplitude<2 || c.amplitude/c.dc<.00015) return reject('脉动较弱，请调整佩戴')
    if (c.amplitude/c.dc>.08 || c.ac.some(v=>Math.abs(v)>5*c.amplitude) ||
        Math.max(...c.baseline)-Math.min(...c.baseline)>.1*c.dc)
      return reject('基线变化过大，请保持静止')
  }
  meta.correlation=similarity(red.ac,ir.ac)
  if (meta.correlation<.8) return reject('两路波形不一致')
  if (!periodic(ir.ac) || !periodic(red.ac)) return reject('脉搏周期不清晰')
  const half=Math.floor(red.ac.length/2)
  const a=halfRatio(red,ir,0,half), b=halfRatio(red,ir,half,red.ac.length)
  if (!(Math.min(a,b)>0 && Math.max(a,b)/Math.min(a,b)<=1.25)) return reject('两段比值不稳定')
  const ratio=(red.amplitude/red.dc)/(ir.amplitude/ir.dc)
  meta.ratio=ratio
  const value=110-25*ratio
  // No clamping out-of-range numbers to a plausible-looking percentage.
  if (!(value>=70 && value<=100)) return reject('超出估算范围')
  return {...meta,kind:'spo2_estimate',percent:Math.round(value)}
}
