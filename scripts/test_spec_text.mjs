import test from 'node:test'
import assert from 'node:assert/strict'
import {readQuantities,quantityWarnings} from '../app/src/bj/quantities.ts'

const item=(text,x=0,group=1,y=0)=>({id:text,group,text,bounds:[x,y,x+20,y+20]})
const units=labels=>readQuantities(labels).map(q=>[q.unit,q.value])

test('外提总抽数与每包抽数分开，乘法只接受明确口径',()=>{
  const check=s=>quantityWarnings(readQuantities([item(s)]))
  for(const s of ['6 包，每包 90 抽，合计 540 抽','6包×90抽 共540抽',
    '６包 ９０抽／包 ５４０抽／提','6 PACKS x 90 PULLS, TOTAL 540 PULLS',
    '6 PACKS 90 PULLS / PACK 540 PULLS IN TOTAL']){
    assert.deepEqual(units([item(s)]),[['packs',6],['pulls',90],['totalPulls',540]],s)
    assert.deepEqual(check(s),[],s)
  }
  assert.deepEqual(units([item('每包共90抽')]),[['pulls',90]])
  assert.match(check('6包，每包90抽，合计450抽').join(),/相乘/)
  assert.match(check('6包，90抽，合计540抽').join(),/每包/)
  assert.match(check('6包，90抽，540抽').join(),/抽数不一致/)
  assert.match(check('每包 90 抽，总计 540 抽，整提 480 抽').join(),/总抽数不一致/)
  assert.deepEqual(check('90 抽 3 层'),[])
})

test('订单外包与内包、中文和英文分别计数',()=>{
  assert.deepEqual(units([item('６包 × ９０抽 ３层'),item('6 PACKS / 90 PULLS / 3-PLY')]),
    [['packs',6],['pulls',90],['ply',3],['packs',6],['pulls',90],['ply',3]])
  assert.deepEqual(units([item('6包，90抽，3层')]),[['packs',6],['pulls',90],['ply',3]])
  assert.equal(quantityWarnings(readQuantities([item('10卷，12 ROLLS')])).length,1)
  assert.equal(quantityWarnings(readQuantities([item('12 卷装 4 层'),item('12 ROLLS / 4 PLY')])).length,0)
  assert.equal(quantityWarnings(readQuantities([item('10 卷'),item('12 ROLLS')])).length,1)
})
test('不把货号、尺寸、促销加量、标准号当作数量',()=>{
  for(const s of ['SKU-12 ROLLS','A12卷','2.5层','1,200抽','10+2 卷','10 + 2卷','200 × 100 mm','GB/T 20810','2026包装']){
    assert.deepEqual(units([item(s)]),[],s)
  }
})
test('数值和单位须在同一组、同一行、足够近且一对一',()=>{
  const n=item('12'), u=item('卷',22)
  assert.deepEqual(units([u,n]),[['rolls',12]])
  for(const arr of [[n,item('卷',60)],[n,item('卷',22,2)],[n,item('卷',22,1,25)],
                     [n,item('10'),u],[n,u,item('层',23)],[n]]){
    assert.deepEqual(units(arr),[])
  }
})
