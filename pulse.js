// Estimate pulse rate from the filtered green channel. Receipt times belong to
// packets. A linear fit estimates the sample clock without treating each BLE
// burst as a beat. Results are research estimates, not ECG measurements.
export const UPDATE_MS = 4000
export function estimatePulse(trace, now) {
  // A movement several seconds ago may mask the latest stable beats.
  return estimateWindow(trace,now,8000) || estimateWindow(trace,now,4000)
}
function estimateWindow(trace, now, horizon) {
  if (!trace.end || now-trace.end>1100 || now<trace.end) return null
  const frames = trace.frames.filter(f=>f.at>=trace.end-horizon)
  if (frames.length<8 || trace.end-frames[0].at<3400) return null
  const offset = frames[0].at
  let xx=0, xy=0, sx=0, sy=0
  for (const f of frames) {
    const x=f.count-frames[0].count, y=f.at-offset
    sx+=x;sy+=y;xx+=x*x;xy+=x*y
  }
  const dt = (xy-sx*sy/frames.length)/(xx-sx*sx/frames.length)
  if (!(dt>=8 && dt<=14)) return null
  const samples=[]
  for (let i=trace.points.length-1;i>=0 && samples.length*dt<horizon;i--) {
    const p=trace.points[i]
    if (!Number.isFinite(p.values[0]) || p.gap) break
    samples.push(p.values[0])
  }
  // Initial filter transient after a discontinuity is not a usable cycle.
  if (samples.length*dt<horizon) samples.splice(-Math.round(420/dt))
  const n=samples.length
  if (n*dt<3000) return null
  const sorted=samples.slice().sort((a,b)=>a-b)
  const median=sorted[n>>1]
  const amp=sorted[Math.floor(.9*n)]-sorted[Math.floor(.1*n)]
  if (amp<4) return null
  let outliers=0
  const x=samples.map(v=>{
    const y=(v-median)/amp
    if (Math.abs(y)>2.5) outliers++
    return Math.min(1,Math.max(-1,y))
  })
  if (outliers>n*.06) return null
  const first=Math.ceil(60000/(200*dt)), last=Math.min(Math.floor(60000/(40*dt)),Math.floor(n/2.55))
  if (last<=first) return null
  const scores=[]
  for (let lag=first-1;lag<=last+1;lag++) {
    let xy=0,xx=0,yy=0,sumX=0,sumY=0
    for (let i=lag;i<n;i++) {
      const a=x[i],b=x[i-lag]
      sumX+=a;sumY+=b;xy+=a*b;xx+=a*a;yy+=b*b
    }
    const len=n-lag
    const denom=Math.sqrt(Math.max(0,(xx-sumX*sumX/len)*(yy-sumY*sumY/len)))
    scores[lag]=denom>1e-5?(xy-sumX*sumY/len)/denom:0
  }
  const peaks=[]
  for (let lag=first;lag<=last;lag++) {
    if (scores[lag]>=.52 && scores[lag]>scores[lag-1] && scores[lag]>=scores[lag+1]) peaks.push(lag)
  }
  if (!peaks.length) return null
  const best=Math.max(...peaks.map(p=>scores[p]))
  const k=peaks.find(p=>scores[p]>=best*.84)
  const left=scores[k-1],mid=scores[k],right=scores[k+1]
  const shift=(left-right)/(2*(left-2*mid+right))
  const bpm=Math.round(60000/((k+shift)*dt))
  if (!(bpm>=40 && bpm<=200)) return null
  return {kind:'pulse',bpm,at:trace.end,windowMs:Math.round(n*dt)}
}
