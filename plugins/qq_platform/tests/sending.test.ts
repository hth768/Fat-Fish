import assert from 'node:assert/strict';
import test from 'node:test';
import { planReply, countChars } from '../src/normalize.ts';
import { markStickerPoolTag, dropStickerSentinel } from '../src/sticker-tag.ts';

test('连续标记补一次逗号；转义字面标记保持原文；不干扰编号表情',()=>{
  assert.equal(dropStickerSentinel(markStickerPoolTag('好耶[表情][表情:开心]出发吧').text),'好耶，出发吧');
  assert.equal(markStickerPoolTag('展示\\[表情:开心]').count,0);
  assert.equal(markStickerPoolTag('[表情14]').count,0);
  assert.equal(countChars(markStickerPoolTag('好耶[表情]出发吧').text),5);
});
test('长文本整段策略仍遵守字节上限，不丢 Unicode 或 @ 和引用',()=>{
  const text='测试😀'.repeat(150);
  const plan=planReply([{type:'reply',data:{id:'123'}},{type:'text',data:{text}},{type:'at',data:{qq:23456}}],{
    splitBySentence:true,sentencesPerMessage:1,maxBytes:100,noSplitChars:10,atPosition:'tail'});
  assert.equal(plan.reason,'no-split');
  assert.ok(plan.groups.every(g=>g.filter(x=>x.type==='text').every(x=>Buffer.byteLength(String(x.data.text))<=100)));
  assert.equal(plan.groups.flat().filter(x=>x.type==='text').map(x=>x.data.text).join(''),text);
  assert.equal(plan.groups[0][0].type,'reply');assert.equal(plan.groups.at(-1)!.at(-1)!.type,'at');
});
test('按句拆分兼容 LF、CRLF 和 CR，空行不多发气泡', () => {
  const text = '第一行\n第二行\r\n\r\n第三行\r第四行';
  const plan = planReply([{ type: 'text', data: { text } }], {
    splitBySentence: true, sentencesPerMessage: 1, maxBytes: 100, minSentenceChars: 0,
  });
  assert.deepEqual(plan.groups.map(g => g[0].data.text), ['第一行', '第二行', '第三行', '第四行']);
});

test('合并转发保留尾部 @，短句合并策略可关闭',()=>{
  const plan=planReply([{type:'at',data:{qq:23456}},{type:'text',data:{text:'第一句。第二句。'}}],{
    splitBySentence:true,sentencesPerMessage:1,maxBytes:100,forwardChars:1,atPosition:'tail'});
  assert.equal(plan.mode,'forward');assert.equal(plan.nodes.at(-1)!.data.content.at(-1)!.type,'at');
});
