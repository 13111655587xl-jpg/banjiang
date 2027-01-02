// A conservative text check. It never substitutes a number or infers an order.
// Only pass enabled text layers. Bounds describe the ink, not a loose text box.
export type SpecText = {
  id: string
  text: string
  group?: number
  bounds: [number, number, number, number]
}

export const specLabels = {rolls:'卷数', packs:'包数', pulls:'抽数', totalPulls:'总抽数', ply:'层数'}
type Unit = keyof typeof specLabels
const units: Record<string,Unit> = {
  '卷':'rolls', ROLL:'rolls', ROLLS:'rolls',
  '包':'packs', PACK:'packs', PACKS:'packs',
  '抽':'pulls', PULL:'pulls', PULLS:'pulls',
  '层':'ply', PLY:'ply', PLIES:'ply',
}

function adjacent(a: SpecText, b: SpecText) {
  if (a.group !== b.group) return false
  const [,top,right,bottom] = a.bounds
  const [x,y,,end] = b.bounds
  const overlap = Math.min(bottom,end) - Math.max(top,y)
  const h = Math.min(bottom-top,end-y)
  return h > 0 && overlap >= h * 0.5 && x >= right-1 && x-right <= h * 0.8
}

export function readQuantities(layers: SpecText[]) {
  const found: {unit: Unit; value: number; ids: string[]; perPack?: boolean}[] = []
  const labels = layers.map(l => ({...l,text:l.text.normalize('NFKC').trim().toUpperCase()}))
  // Exclude embedded product codes, decimal tails, promotions and dimensions.
  const pattern = /(?<![A-Z0-9_+~-])(?<!\d[.,])(\d{1,6})\s*[-‐‑]?\s*(卷|包(?!装)|抽|层|ROLLS?\b|PACKS?\b|PULLS?\b|PLY\b|PLIES\b)/g
  for (const l of labels) {
    const text = l.text.replace(/(\d)\s*[+~至-]\s*(?=\d)/g,'$1+')
      .replace(/(包|PACKS?)\s*X\s*(?=\d)/g,'$1×')
    for (const m of text.matchAll(pattern)) {
      let unit=units[m[2]]
      const fact={value:Number(m[1]),ids:[l.id]}
      if(unit==='pulls'){
        const left=text.slice(0,m.index).trimEnd()
        const right=text.slice(m.index!+m[0].length).trimStart()
        const perPack=/(?:每包(?:共|含|计)?|(?:包|PACKS?)\s*×|PER PACK)\s*[:：]?$/.test(left)
          || /^(?:\/\s*(?:包|PACK\b)|PER\s+PACK\b)/.test(right)
        const total=/(?:合计|总计|总共|共|整提|总抽数|\bTOTAL)\s*[:：]?$/.test(left)
          || /^(?:\/\s*提|IN TOTAL\b|TOTAL\b)/.test(right)
        if(perPack){
          found.push({...fact,unit,perPack:true})
          continue
        }
        if(total)unit='totalPulls'
      }
      found.push({...fact,unit})
    }
  }
  // Some packaging PSDs put a large number and its unit in different layers.
  // Do not join by layer order or guess when two neighbours are plausible.
  const numbers = labels.filter(l => /^\d{1,6}$/.test(l.text))
  const suffixes = labels.filter(l => Object.hasOwn(units,l.text))
  for (const suffix of suffixes) {
    const candidates = numbers.filter(n => adjacent(n,suffix))
    if (candidates.length !== 1) continue
    const number = candidates[0]
    if (suffixes.filter(s => adjacent(number,s)).length !== 1) continue
    found.push({unit:units[suffix.text],value:Number(number.text),ids:[number.id,suffix.id]})
  }
  return found
}

// Arithmetic needs explicit packaging scope. Two unqualified numbers never
// become a per-pack / total pair just because they happen to multiply.
export function pullTotalIssue(found: ReturnType<typeof readQuantities>) {
  const unique = (key:Unit) => {
    const values = new Set(found.filter(f=>f.unit===key).map(f=>f.value))
    return values.size===1?[...values][0]:undefined
  }
  const packs=unique('packs'), per=unique('pulls'), total=unique('totalPulls')
  if(total===undefined||per===undefined||packs===undefined)return
  if(!found.some(f=>f.unit==='pulls'&&f.perPack))return 'scope-unknown'
  if(packs*per!==total)return 'inconsistent'
}

export function quantityWarnings(found: ReturnType<typeof readQuantities>) {
  const warnings: string[] = []
  for (const key of Object.keys(specLabels) as Unit[]) {
    const values = new Set(found.filter(f => f.unit === key).map(f => f.value))
    if (values.size > 1) warnings.push(specLabels[key]+'不一致（'+[...values].join('、')+'），请对照订单复核中英文及各处标注')
  }
  const issue=pullTotalIssue(found)
  if(issue==='inconsistent')warnings.push('包数与每包抽数相乘不等于总抽数，请核对包装范围与赠量')
  if(issue==='scope-unknown')warnings.push('请确认抽数是否指每包，未自动核算整提总量')
  return warnings
}
