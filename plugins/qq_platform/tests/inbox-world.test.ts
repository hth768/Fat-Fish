import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { QQWorld } from '../src/world.ts';
import { QQ_DEFAULTS } from '../src/config.ts';
import sharp from 'sharp';
import { animationMime } from '../src/image-attachments.ts';
import { getVoiceProvider } from '../src/voice.ts';

// 可用同一组行为测试校验实际打包入口；仍只连接假宿主与假协议端。
const releaseRoot = process.env.QQ_FINAL_TEST_PACKAGE;
const releaseMain = releaseRoot ? JSON.parse(readFileSync(join(releaseRoot, 'package.json'), 'utf8')).main : null;
const releaseDefinition = releaseRoot
  ? (await import(pathToFileURL(join(releaseRoot, releaseMain)).href)).default : null;
if (releaseRoot) assert.equal(typeof releaseDefinition?.create, 'function', '发布包必须导出可实例化的默认定义，不能回退到源码测试');

function fixture(t: TestContext, mode = 'active', patch = {}, packageDir = '') {
  const dir = mkdtempSync(join(tmpdir(), 'qq-inbox-world-'));
  const config = { ...structuredClone(QQ_DEFAULTS), receiveMode: mode, groups: [12345], privates: [23456], ...patch };
  const world: any = releaseDefinition
    ? releaseDefinition.create({ cfg: config, packageDir, dataDir: dir, secret: () => '' })
    : new QQWorld(config as any, packageDir, dir);
  const events: any[] = [];
  const log: any = { info() {}, warn() {}, error() {}, debug() {}, child: () => log };
  let fail = false;
  world.log = log;
  world.identity = { selfId: 10001, nickname: '本机bot', groups: new Map([[12345, '测试群']]), friends: new Map(), knownPeers: new Map() };
  world.driver = { stop: async () => {}, getMemberInfo: async () => null, getForwardMessages: async () => [
    { sender: { nickname: '转发者', user_id: 23456 }, content: [{ type: 'text', data: { text: '转发正文' } }] },
  ] };
  world.host = { log, isPaused: () => false, modelFacts: { accepts: () => true },
    pushEvent: async (e: any, opts: any) => {
      if (fail) throw new Error('fake storage failure');
      events.push({ ...e, opts });
      return { ...e, cursor: events.length };
    } };
  t.after(async () => { await world.stop(); rmSync(dir, { recursive: true, force: true }); });
  const call = (args: any) => world.tools().find((tool: any) => tool.name === 'qq_inbox').handler(args, {});
  const deliver = async (event: any) => { world.handleEvent(event); await world.msgChain; };
  const wakes = () => events.filter((e) => e.opts?.deliver !== false && e.opts?.trigger !== 'piggyback');
  return { world, events, call, deliver, wakes, config, fail: (v: boolean) => { fail = v; } };
}

test('私聊戳 bot 全部直投，bot 回戳回显仍被丢弃', async t => {
  for (const mode of ['passive', 'hybrid', 'batch', 'active']) {
    const f = fixture(t, mode, { alwaysDirectPrivate: true });
    const notice = (sender: number, target: number) => ({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      self_id: 10001, user_id: 23456, sender_id: sender, target_id: target });
    const incoming = notice(23456, 10001);
    const echo = notice(10001, 23456);
    await f.deliver(incoming);
    await f.deliver(echo);
    await f.world.handleNotice(echo, true);
    await f.deliver(incoming);
    assert.equal(f.events.filter(e => e.type === 'qq.poke').length, 2, mode);
    assert.equal(f.world.inbox.summary().total, 0, mode);
  }
});
test('私聊自己戳自己直投，并显示戳了自己', async t => {
  for (const mode of ['passive', 'hybrid', 'batch', 'active']) {
    const f = fixture(t, mode, { alwaysDirectPrivate: true });
    await f.deliver({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      self_id: 10001, user_id: 23456, sender_id: 23456, target_id: 23456 });
    assert.equal(f.events.length, 1, mode);
    assert.equal(f.events[0].type, 'qq.poke', mode);
    assert.match(f.events[0].text, /23456 戳了自己一下（被戳者=发起者本人）/, mode);
    assert.equal(f.events[0].meta.pokeSelf, true, mode);
    assert.equal(f.world.inbox.summary().total, 0, mode);
  }
});
test('群聊自己戳自己显示戳了自己；戳 bot 开关默认关、开启后按唤醒投递', async t => {
  const passive = fixture(t, 'passive');
  await passive.deliver({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    self_id: 10001, group_id: 12345, user_id: 23456, sender_id: 23456, target_id: 23456 });
  assert.equal(passive.events[0].type, 'qq.poke');
  assert.match(passive.events[0].text, /23456 戳了自己一下（被戳者=发起者本人）/);

  const off = fixture(t, 'batch', { groupPokeWake: false });
  await off.deliver({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    self_id: 10001, group_id: 12345, user_id: 23456, sender_id: 23456, target_id: 10001 });
  assert.equal(off.events[0].type, 'qq.poke');
  assert.match(off.events[0].text, /戳了你一下/);

  const on = fixture(t, 'batch', { groupPokeWake: true });
  await on.deliver(message(1));
  await on.deliver({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    self_id: 10001, group_id: 12345, user_id: 23456, sender_id: 23456, target_id: 10001 });
  assert.equal(on.events.length, 1);
  assert.equal(on.events[0].type, 'qq.message');
  assert.equal(on.events[0].meta.wakeReason, 'poke');
  assert.match(on.events[0].text, /戳了你一下/);
  assert.match(on.events[0].text, /外部正文-1/);
  assert.equal(on.world.inbox.summary().total, 0);
});
test('批量模式按同一套目标识别规则分流群戳', async t => {
  for (const [target, sender, wakes] of [[23456, undefined, true], [undefined, undefined, true], [23456, 23456, false], [34567, 23456, false]] as const) {
    const f = fixture(t, 'batch', { groupPokeWake: true });
    await f.deliver(message(1));
    await f.deliver({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      self_id: 10001, group_id: 12345, user_id: 23456, sender_id: sender, target_id: target });
    assert.equal(f.events.length, wakes ? 1 : 0);
    assert.equal(f.world.inbox.summary().total, wakes ? 0 : 2);
    if (wakes) {
      assert.equal(f.events[0].meta.wakeReason, 'poke');
      assert.match(f.events[0].text, /戳了你一下/);
    }
  }
});
test('主动查收私聊默认入箱，开启后实时消息和新近补收均直投，旧补收留在未读箱', async t => {
  const f = fixture(t, 'active', { privateAggregationWindow: 0 });
  const dm = (id: number) => message(id, { message_type: 'private', group_id: undefined });
  const notice = { post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: 10001, user_id: 23456, target_id: 10001 };
  await f.deliver(dm(1));
  await f.world.deliverRecovered('private:23456', dm(2), false);
  await f.deliver(notice);
  assert.equal(f.wakes().length, 0);
  assert.equal(f.world.inbox.summary().total, 3);
  f.config.alwaysDirectPrivate = true;
  await f.deliver(dm(3));
  await f.world.deliverRecovered('private:23456', dm(4), false);
  await f.deliver(notice);
  await f.world.deliverRecovered('private:23456', dm(5), true);
  assert.equal(f.wakes().length, 3);
  assert.equal(f.world.inbox.summary().total, 4);
});

test('群成员加入/退出直投开关', async t => {
  const on = fixture(t, 'batch', { directMemberEvents: true });
  await on.deliver({ post_type: 'notice', notice_type: 'group_increase', self_id: 10001,
    group_id: 12345, user_id: 34567, operator_id: 10001 });
  assert.equal(on.events[0].type, 'qq.member');
  assert.equal(on.world.inbox.summary().total, 0);

  const off = fixture(t, 'batch', { directMemberEvents: false });
  await off.deliver({ post_type: 'notice', notice_type: 'group_increase', self_id: 10001,
    group_id: 12345, user_id: 34567, operator_id: 10001 });
  assert.equal(off.events.length, 0);
  assert.equal(off.world.inbox.summary().total, 1);
});

function message(id = 1, patch = {}) {
  return { post_type: 'message', message_type: 'group', self_id: 10001, group_id: 12345, user_id: 23456,
    sender: { nickname: '用户昵称', role: 'member' }, time: 1730000000, message_id: id,
    message: [{ type: 'text', data: { text: `外部正文-${id}` } }], ...patch };
}
const textOf = (result: any) => typeof result === 'string' ? result : result.text;

test('批量接收逐条处理图片/文件/视频/转发，只投递一次且保留全部资料', async t => {
  const f=fixture(t,'batch',{batchMaxMessages:5,idleWakeMinutes:0});
  f.world.fetchBytes=async()=>await sharp({create:{width:2,height:2,channels:3,background:'red'}}).png().toBuffer();
  f.world.saveIncomingFile=async()=>({file:'hash.txt',size:12,label:'',tag:'',usage:''});
  f.config.vision.videoEnabled=true;
  f.world.videos={saveAndExtractTimeline:async()=>({file:'movie.mp4',segments:[{index:0,startSec:0,endSec:8,frameBytes:new Uint8Array([1]),audioBytes:null}]})};
  await f.deliver(message(1));
  await f.deliver(message(2,{message:[{type:'image',data:{url:'https://example.com/image.png'}}]}));
  await f.deliver(message(3,{message:[{type:'file',data:{file:'data'}}]}));
  await f.deliver(message(4,{message:[{type:'video',data:{url:'https://example.com/movie.mp4'}}]}));
  await f.deliver(message(5,{message:[{type:'forward',data:{id:'fwd'}}]}));
  t.mock.method(f.world.groupReceiver, 'now', () => Date.now() + 7 * 60000 + 1);
  await f.world.groupReceiver.flushReady();
  assert.equal(f.wakes().length,1);assert.equal(f.events[0].blobs.length,2);
  assert.deepEqual(f.events[0].meta.fileFiles,['hash.txt']);assert.deepEqual(f.events[0].meta.videoFiles,['movie.mp4']);
  assert.match(f.events[0].text,/转发正文/);assert.equal(f.world.inbox.summary().total,0);
});
test('batch 唤醒一次带上积压 notice，按时间顺序合并', async t => {
  const f=fixture(t,'batch',{batchMaxMessages:5});
  await f.deliver(message(1));
  await f.deliver({post_type:'notice',notice_type:'group_recall',group_id:12345,user_id:23456,self_id:10001,message_id:99});
  await f.deliver(message(2,{message:[{type:'at',data:{qq:'10001'}},{type:'text',data:{text:'看这个'}}]}));
  assert.equal(f.wakes().length,1);
  assert.equal(f.events[0].meta.noticeCount,1);
  assert.match(f.events[0].text,/撤回了一条消息/);
  assert.equal(f.world.inbox.summary().total,0);
});
test('防抖后续图片与文件不会丢失；合并投递失败时整批未读保留',async t=>{
  const f=fixture(t,'batch',{wakeDebounceSeconds:3,wakeDebounceMaxMessages:3,idleWakeMinutes:0});
  f.world.fetchBytes=async()=>await sharp({create:{width:2,height:2,channels:3,background:'red'}}).png().toBuffer();
  f.world.saveIncomingFile=async()=>({file:'saved.txt',size:1});
  await f.deliver(message(1,{message:[{type:'at',data:{qq:'10001'}},{type:'text',data:{text:'看这个'}}]}));
  await f.deliver(message(2,{message:[{type:'image',data:{url:'https://example.com/a.png'}}]}));
  f.fail(true);await f.deliver(message(3,{message:[{type:'file',data:{file:'x'}}]}));
  assert.equal(f.events.length,0);assert.equal(f.world.inbox.summary().total,3);
  f.fail(false);f.world.groupReceiver.retryAt.clear();await f.world.groupReceiver.flushReady();
  assert.equal(f.events.length,1);assert.equal(f.events[0].blobs.length,1);assert.deepEqual(f.events[0].meta.fileFiles,['saved.txt']);
  assert.equal(f.world.inbox.summary().total,0);
});
test('下载中取消监听、暂停、切换账号或接收模式都在实际投递前再次检查',async t=>{
  for (const change of ['unlisten','pause','account','active','stop']) {
    const f=fixture(t,'batch',{batchMaxMessages:1});
    f.world.fetchBytes=async()=>{
      if(change==='unlisten')f.config.groups=[];
      if(change==='pause')f.world.host.isPaused=()=>true;
      if(change==='account')f.world.identity.selfId=99999;
      if(change==='active')f.config.receiveMode='active';
      if(change==='stop')void f.world.stop();
      return await sharp({create:{width:1,height:1,channels:3,background:'red'}}).png().toBuffer();
    };
    await f.deliver(message(1,{message:[{type:'image',data:{url:'https://example.com/image.png'}}]}));
    assert.equal(f.events.length,0,change);
  }
});
test('正文 @ 昵称解析、同名降级和成员接口失败均不阻断正常发送',async t=>{
  const f=fixture(t,'hybrid',{sendIntervalMs:0});const sent:any[]=[];
  f.world.driver.getGroupMemberList=async()=>[{user_id:34567,nickname:'小明'},{user_id:45678,nickname:'重名'},{user_id:56789,nickname:'重名'}];
  f.world.driver.callApi=async(_api:string,p:any)=>{sent.push(p);return{message_id:sent.length};};
  await f.world.sendTo('group:12345','@小明，请看这里。');
  assert.equal(sent[0].message[0].data.qq,34567);
  await f.world.sendTo('group:12345','@重名 请看这里。');assert.ok(sent.at(-1).message.every((s:any)=>s.type!=='at'));
  f.world.memberIndex.clear();f.world.driver.getGroupMemberList=async()=>{throw new Error('offline');};
  const reply=await f.world.sendTo('group:12345','@未知用户 内容仍然发送。');assert.match(reply,/1\/1/);
});
test('表情池单发走远端 base64，零概率不影响单发；关闭单发/空池不假报成功',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'qq-pool-send-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'happy'));writeFileSync(join(dir,'happy','a.png'),await sharp({create:{width:2,height:2,channels:3,background:'red'}}).png().toBuffer());
  const f=fixture(t,'hybrid',{stickerPoolDir:dir,stickerPoolChance:0,stickerPoolMaxSide:0,imageTransport:'base64',sendIntervalMs:0});
  const calls:any[]=[];f.world.driver.callApi=async(_api:string,p:any)=>{calls.push(p);return{message_id:calls.length};};
  await f.world.sendTo('group:12345','[表情:happy]');await f.world.sendTo('group:12345','[表情:happy]');
  assert.equal(calls.length,2);assert.equal(calls[0].message.length,1);assert.match(calls[0].message[0].data.file,/^base64:\/\//);
  f.config.stickerPoolSoloEnabled=false;assert.match(await f.world.sendTo('group:12345','[表情]'),/没有可发送|未发送|什么都没/);assert.equal(calls.length,2);
  f.config.stickerPoolDir='';f.config.stickerPoolSoloEnabled=true;assert.match(await f.world.sendTo('group:12345','[表情]'),/什么都没发/);
});
test('长文本合并转发保留引用和尾部 @，不支持时回退且正文不丢失',async t=>{
  const f=fixture(t,'hybrid',{splitForwardChars:1,atPosition:'tail',sendIntervalMs:0});const calls:any[]=[];
  f.world.driver.callApi=async(api:string,p:any)=>{calls.push({api,p});if(api==='send_forward_msg')throw new Error('unsupported');return{message_id:calls.length};};
  await f.world.sendTo('group:12345','第一句。第二句。',123,[34567]);
  assert.equal(calls[0].api,'send_forward_msg');assert.equal(calls[0].p.messages[0].data.content[0].type,'reply');
  const messages=calls.slice(1).flatMap(x=>x.p.message);assert.equal(messages[0].type,'reply');assert.equal(messages.at(-1).type,'at');
  assert.equal(messages.filter(x=>x.type==='text').map(x=>x.data.text).join(''),'第一句。第二句。');
});
test('新面板字段可编辑，唤醒提示与接收模式一致',async t=>{
  const f=fixture(t,'batch');const panel=await f.world.invoke('patch','config',['world:qqbot','@patch',false]);
  assert.ok(panel.properties.some((p:any)=>p.key==='worlds.qqbot.batchMaxMessages'));
  assert.ok(panel.properties.some((p:any)=>p.key==='worlds.qqbot.batchFullDelayMinutes'));
  assert.ok(panel.properties.some((p:any)=>p.key==='worlds.qqbot.batchSilenceMinutes'));
  assert.ok(panel.properties.some((p:any)=>p.key==='worlds.qqbot.triggerKeywords'));
  assert.ok(panel.properties.some((p:any)=>p.key==='worlds.qqbot.groupPokeWake'));
  assert.ok(panel.properties.some((p:any)=>p.key==='worlds.qqbot.directMemberEvents'));
  assert.ok(!panel.properties.some((p:any)=>p.key==='worlds.qqbot.wsUrl'));
  assert.match(f.world.envPromptVars()['qq.receiveMode'],/批量模式/);
});

test('新鲜群断档消息接入批量队列，陈旧补档仍只入普通未读箱',async t=>{
  const f=fixture(t,'batch',{batchMaxMessages:2,idleWakeMinutes:0});
  await f.deliver(message(1));await f.world.deliverRecovered('group:12345',message(2),false);
  t.mock.method(f.world.groupReceiver, 'now', () => Date.now() + 7 * 60000 + 1);
  await f.world.groupReceiver.flushReady();
  assert.equal(f.events.length,1);assert.equal(f.events[0].meta.batchCount,2);
  await f.world.deliverRecovered('group:12345',message(3),true);
  assert.equal(f.events.length,1);assert.equal(f.world.inbox.summary().total,1);
  assert.equal(f.world.inbox.pending('group:12345').length,0);
});

test('100 条群消息、@和通知均不唤醒；peek 不泄露正文；默认一次只读5条', async (t) => {
  const f = fixture(t);
  for (let id = 1; id <= 100; id++) await f.deliver(message(id));
  await f.deliver(message(102, { message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: '请看我' } }] }));
  await f.deliver(message(103, { post_type: 'notice', notice_type: 'notify', sub_type: 'poke', target_id: 10001 }));
  await f.deliver(message(104, { group_id: 99999 }));
  await f.deliver(message(1)); // 重投去重
  assert.equal(f.events.length, 0);
  const peek = await f.call({ action: 'peek' });
  assert.equal(JSON.parse(peek).total, 102);
  assert.doesNotMatch(peek, /外部正文|用户昵称|请看我/);
  assert.doesNotMatch(f.world.envPromptVars()['qq.unread'], /外部正文|用户昵称/);
  const read = await f.call({ action: 'read', conversation: 'group:12345' });
  assert.match(read.text, /"read":5/);
  assert.match(read.text, /外部正文-5/);
  assert.doesNotMatch(read.text, /外部正文-6/);
  assert.match(read.text, /外部资料/);
  assert.equal(f.wakes().length, 0);
  assert.equal(f.events.length, 5);
  assert.ok(f.events.every((e) => e.origin === 'external' && e.opts.deliver === false));
  assert.equal(f.events[0].meta.conv, 'group:12345');
  assert.equal(f.events[0].meta.user, 23456);
  assert.equal(Date.parse(f.events[0].ts), 1730000000000);
  assert.equal(f.world._pendingReplyConvs.size, 0);
  assert.equal(JSON.parse(await f.call({ action: 'peek' })).total, 97);
});

test('active 开启私聊直投时不进未读箱', async (t) => {
  const f = fixture(t, 'active', { privateAggregationWindow: 0, alwaysDirectPrivate: true });
  for (let n = 1; n <= 4; n++) await f.deliver(message(n, { message_type: 'private', group_id: undefined }));
  assert.equal(f.events.length, 4);
  assert.ok(f.events.every(e => e.meta.conv === 'private:23456'));
  assert.equal(f.world.inbox.summary().total, 0);
  assert.equal(f.wakes().length, 4);
});

test('长消息不会被资料包装静默截断，超大批次提前分页且保留余下未读', async (t) => {
  const f = fixture(t);
  for (let n = 1; n <= 4; n++) await f.deliver(message(n, { message: 'x'.repeat(30000) + `END-${n}` }));
  const read = await f.call({ action: 'read', conversation: 'group:12345', limit: 20 });
  assert.match(read.text, /"read":2,"remaining":2/);
  assert.match(read.text, /END-1/);
  assert.match(read.text, /END-2/);
  assert.doesNotMatch(read.text, /END-3/);
  assert.equal(f.wakes().length, 0);
});

test('延迟处理图片和转发，读取时返回附件和原文，无后续唤醒', async (t) => {
  const f = fixture(t);
  let downloads = 0;
  const picture = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  f.world.fetchBytes = async () => { downloads++; return picture; };
  await f.deliver(message(1, { message: [{ type: 'image', data: { file: 'image.jpg', url: 'https://example.com/image.jpg' } }] }));
  await f.deliver(message(2, { message: [{ type: 'forward', data: { id: 'forward1' } }] }));
  assert.equal(downloads, 0);
  const result = await f.call({ action: 'read', conversation: 'group:12345' });
  assert.equal(downloads, 1);
  assert.equal(result.blobs.length, 1);
  assert.match(result.text, /转发正文/);
  assert.equal(f.wakes().length, 0);
});

test('读取落库失败保留未读，恢复后可以重试；非法数量或会话被拒绝', async (t) => {
  const f = fixture(t);
  await f.deliver(message());
  f.fail(true);
  const failed = await f.call({ action: 'read', conversation: 'group:12345' });
  assert.equal(failed.failed, true);
  assert.equal(JSON.parse(await f.call({ action: 'peek' })).total, 1);
  f.fail(false);
  assert.match(textOf(await f.call({ action: 'read', conversation: 'group:12345' })), /"read":1/);
  for (const limit of [0, 21, NaN, 1.5, '5']) assert.equal((await f.call({ action: 'read', conversation: 'group:12345', limit })).failed, true);
  assert.equal((await f.call({ action: 'read', conversation: 'group:99999' })).failed, true);
});

test('单次查收提醒只含数量，无默认计时、无空箱唤醒、不重复提醒', async (t) => {
  const f = fixture(t);
  await f.deliver(message());
  await f.world.checkInboxReminder();
  assert.equal(f.events.length, 0);
  assert.equal((await f.call({ action: 'plan_check', minutes: 1 })).failed, true);
  await f.call({ action: 'plan_check', minutes: 5 });
  f.world.inbox.plan(Date.now() - 1);
  await f.world.checkInboxReminder();
  await f.world.checkInboxReminder();
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].type, 'qq.inbox-check');
  assert.equal(f.events[0].origin, 'internal');
  assert.doesNotMatch(JSON.stringify(f.events), /外部正文|用户昵称/);
  await f.call({ action: 'read', conversation: 'group:12345' });
  f.world.inbox.plan(Date.now() - 1);
  await f.world.checkInboxReminder();
  assert.equal(f.wakes().length, 1);
  assert.equal(f.world.inbox.checkAt, null);
  await f.call({ action: 'plan_check', minutes: 5 });
  await f.call({ action: 'cancel_check' });
  assert.equal(f.world.inbox.checkAt, null);
});

test('默认混合模式仅私聊/@自己/戳自己唤醒，显式被动模式维持原消息投递', async (t) => {
  const hybrid = fixture(t, undefined, { receiveMode: undefined });
  assert.equal(hybrid.config.receiveMode, 'hybrid');
  await hybrid.deliver(message(1));
  assert.equal(hybrid.wakes().length, 0);
  await hybrid.deliver(message(2, { message_type: 'private' }));
  await hybrid.deliver(message(3, { message: [{ type: 'at', data: { qq: 10001 } }] }));
  await hybrid.deliver(message(4, { post_type: 'notice', notice_type: 'notify', sub_type: 'poke', target_id: 10001 }));
  assert.equal(hybrid.wakes().length, 3);
  assert.equal(JSON.parse(await hybrid.call({ action: 'peek' })).total, 1);
  const passive = fixture(t, 'passive');
  await passive.deliver(message(1));
  assert.equal(passive.wakes().length, 1);
  assert.equal(JSON.parse(await passive.call({ action: 'peek' })).total, 0);
});

test('空间发帖提醒可在运行时开关；关闭后仍可手动发帖，评论按接收模式处理', async (t) => {
  for (const mode of ['passive', 'hybrid', 'batch', 'active']) {
    const f = fixture(t, mode, { qzone: {
      enabled: true, chancePerTick: 1, autoReplyComments: { enabled: true },
    } });
    f.world.initQzone();
    const key = 'worlds.qqbot.qzone.postReminderEnabled';
    const panel = await f.world.invoke('qzone', 'config', ['world:qqbot', 'worlds.qqbot.qzone.', false]);
    assert.equal(panel.values[key], true, '升级旧配置时沿用原提醒行为');
    assert.ok(panel.properties.some((p: any) => p.key === key && p.type === 'boolean' && p.xHot));

    const postReminders = () => f.events.filter(e => e.type === 'qq.qzone.post').length;
    const expected = mode === 'active' ? 0 : 1;
    await f.world.qzone.tick();
    assert.equal(postReminders(), expected, mode);
    f.config.qzone.postReminderEnabled = false;
    await f.world.qzone.tick();
    assert.equal(postReminders(), expected, mode);

    const tool = f.world.tools().find((v: any) => v.name === 'qq_qzone');
    const status = await tool.handler({ action: 'status' }, {});
    assert.match(textOf(status), /提醒 bot 发说说=关/);
    let posted = '';
    f.world.driver.callApi = async (action: string, params: any) => {
      assert.equal(action, 'send_qzone_msg');
      posted = params.content;
      return null;
    };
    await tool.handler({ action: 'post', content: '手动发一条' }, {});
    assert.equal(posted, '手动发一条', mode);

    f.world.qzone.onEvent({ type: 'qq.message.comment.new', data: { tid: 'p1', commentId: 'c1', text: '评论' } });
    assert.equal(f.events.some(e => e.type === 'qq.qzone.reply'), mode === 'passive', mode);
    f.config.qzone.postReminderEnabled = true;
    await f.world.qzone.tick();
    assert.equal(postReminders(), expected * 2, mode);
  }
});

test('群内成功发送后，冒泡按群跳过且不扣配额，冷却跨重启并可热关闭', async t => {
  const f = fixture(t, 'passive', { groups: [12345, 34567], proactive: { enabled: true, mode: 'group', warmupChance: 1, stableChancePerTick: 1 },
    groupSpeak: { enabled: false }, routine: { enabled: false } });
  const a = 'group:12345', b = 'group:34567';
  const addGroup = (id: number) => { f.world.ensureConv('group', id).active = true; };
  addGroup(12345);
  f.world.initProactive();
  f.world.proactive.stop();
  assert.equal(f.config.proactive.minGapMin, 30);
  f.world.driver.callApi = async () => ({ message_id: 901 });
  await f.world.sendTo(a, '已收到');
  const stamp = f.world.proactive.states.get(a).lastGroupSpeechAt;
  assert.ok(Number.isFinite(stamp));
  f.world.initProactive();
  f.world.proactive.stop();
  const speaker = f.world.proactive;
  speaker.now = () => stamp + 30 * 60_000 - 1;
  await speaker.tick();
  assert.equal(f.events.filter(e => e.type === 'qq.proactive').length, 0);
  assert.equal(speaker.status().dailyCount, 0);
  addGroup(34567);
  f.world.driver.callApi = async () => { throw new Error('发送失败'); };
  await f.world.sendTo(b, '发送失败测试');
  await speaker.tick();
  assert.deepEqual(f.events.filter(e => e.type === 'qq.proactive').map(e => e.senderKey), [b]);
  assert.equal(speaker.status().dailyCount, 1);
  assert.equal(speaker.anyFirstMessageSent(), true, '首次发起后退出预热概率');
  f.config.proactive.minGapMin = 0;
  assert.ok(speaker.canSpeak({ address: a, kind: 'group' }));
  f.config.proactive.minGapMin = 30;
  assert.ok(!speaker.canSpeak({ address: a, kind: 'group' }));
  speaker.now = () => stamp + 30 * 60_000;
  await speaker.tick();
  assert.equal(f.events.filter(e => e.type === 'qq.proactive').at(-1)?.senderKey, a);
});

test('空间评论和自动回复保持安静；随机主动聊天定时器在主动模式下不启动', async (t) => {
  const f = fixture(t, 'active', { qzone: { ...structuredClone(QQ_DEFAULTS.qzone), enabled: true,
    commentAction: 'auto', autoReplyComments: { enabled: true, cooldownSec: 0, dailyQuota: 10 } } });
  f.world.initQzone();
  f.world.initProactive();
  assert.equal(f.world.proactive.timer, undefined);
  f.world.qzone.onEvent({ type: 'qq.message.comment.new', data: { tid: 'p1', commentId: 'c1', operatorNick: '外部昵称', text: '外部评论' } });
  await f.world.qzone.tick();
  assert.equal(f.events.length, 0);
  assert.equal(JSON.parse(await f.call({ action: 'peek' })).total, 1);
  const read = await f.call({ action: 'read', conversation: 'qzone' });
  assert.match(read.text, /外部评论/);
  assert.equal(f.wakes().length, 0);
});

test('撤销监听后不可读取，切换账号后不串号，切换被动模式不会自动倒出积压', async (t) => {
  const f = fixture(t);
  await f.deliver(message(1));
  f.config.receiveMode = 'passive';
  assert.equal(JSON.parse(await f.call({ action: 'peek' })).total, 1);
  assert.equal(f.events.length, 0);
  f.config.groups = [];
  assert.equal(JSON.parse(await f.call({ action: 'peek' })).total, 0);
  f.config.groups = [12345]; f.config.receiveMode = 'active';
  await f.deliver(message(2));
  f.world.identity.selfId = 10002;
  assert.equal(JSON.parse(await f.call({ action: 'peek' })).total, 0);
});

test('视频 file URL 进入时间轴处理，附件随主动查收返回；失败明确可见', async (t) => {
  const f = fixture(t);
  f.config.vision.videoEnabled = true;
  const urls: string[] = [];
  f.world.videos = { saveAndExtractTimeline: async (url: string) => {
    urls.push(url);
    return { file: 'video-123.mp4', segments: [{ index: 0, startSec: 0, endSec: 8, frameBytes: new Uint8Array([1]), audioBytes: null }] };
  } };
  await f.deliver(message(1, { message: [{ type: 'video', data: { file: 'https://example.com/v.mp4' } }] }));
  const result = await f.call({ action: 'read', conversation: 'group:12345' });
  assert.deepEqual(urls, ['https://example.com/v.mp4']);
  assert.equal(result.blobs.length, 1);
  assert.match(result.text, /视频片段.*0:00-0:08/);
  f.world.videos.saveAndExtractTimeline = async () => null;
  await f.deliver(message(2, { message: [{ type: 'video', data: { url: 'https://example.com/v.mp4' } }] }));
  assert.match((await f.call({ action: 'read', conversation: 'group:12345' })).text, /视频下载失败/);
  await f.deliver(message(3, { message: [{ type: 'video', data: { file: 'C:\\secret.mp4' } }] }));
  assert.match((await f.call({ action: 'read', conversation: 'group:12345' })).text, /未提供可用的公开下载地址/);
});

test('多个文件部分失败不串位，正文中的文件占位文本保持原样', async (t) => {
  const f = fixture(t);
  f.world.saveIncomingFile = async (_ev: any, data: any) => data.file === 'good'
    ? { file: 'file-0123456789abcdef.pdf', size: 1 } : null;
  await f.deliver(message(1, { message: [
    { type: 'text', data: { text: '原文[文件] A:' } },
    { type: 'file', data: { file: 'bad' } },
    { type: 'text', data: { text: ' B:' } },
    { type: 'file', data: { file: 'good' } },
  ] }));
  const result = await f.call({ action: 'read', conversation: 'group:12345' });
  assert.match(result.text, /原文\[文件\] A:\[文件未保存/);
  assert.match(result.text, /B:\[文件:file-0123456789abcdef.pdf\]/);
  assert.deepEqual(f.events[0].meta.fileFiles, ['file-0123456789abcdef.pdf']);
});

test('群和私聊文件直链失效后通过文件 ID 刷新，群 busid 保留', async (t) => {
  const f = fixture(t);
  const calls: any[] = [];
  const downloads: string[] = [];
  f.world.driver.callApi = async (action: string, params: any) => {
    calls.push({ action, params }); return { url: 'https://example.com/fresh' };
  };
  f.world.files = { flush() {}, saveUrl: async (url: string) => {
    downloads.push(url);
    return url.endsWith('/old') ? { ok: false } : { ok: true, meta: { file: 'file-0123456789abcdef.pdf' } };
  } };
  for (const group of [true, false]) {
    const ev = message(1, { group_id: group ? 12345 : undefined, message_type: group ? 'group' : 'private' });
    assert.ok(await f.world.saveIncomingFile(ev, { file_id: 'id1', busid: 0, url: 'https://example.com/old', name: 'a.pdf' }));
  }
  assert.deepEqual(downloads, ['https://example.com/old', 'https://example.com/fresh', 'https://example.com/old', 'https://example.com/fresh']);
  assert.equal(calls[0].action, 'get_group_file_url');
  assert.deepEqual(calls[0].params, { group_id: 12345, file_id: 'id1', busid: 0 });
  assert.equal(calls[1].action, 'get_private_file_url');
  assert.equal(calls[1].params.user_id, 23456);
});

test('文件上传通知下载失败不再误报为协议未提供地址', async (t) => {
  const f = fixture(t);
  f.world.saveIncomingFile = async () => null;
  await f.deliver(message(1, { post_type: 'notice', notice_type: 'group_upload', file: { id: 'id1', url: 'https://example.com/file' } }));
  const result = await f.call({ action: 'read', conversation: 'group:12345' });
  assert.match(result.text, /下载\/保存失败/);
});

test('手动收藏指定消息的第 N 张图片，与自动收藏去重、标注和发送共用同一库', async (t) => {
  const { StickerStore } = await import('../src/sticker.ts');
  const { existsSync, mkdirSync, writeFileSync } = await import('node:fs');
  const f = fixture(t, 'active', { imageTransport: 'base64', sendIntervalMs: 0, deliverImageAttachments: false });
  const dir = f.world.dataDir;
  const storeDir = join(dir, '收藏夹');
  const store = new StickerStore(storeDir, { ...f.config.vision, enabled: false }, f.world.log, dir);
  f.world.stickers = store;
  f.world.stickerDirAbs = storeDir;
  f.world.emojiDirAbs = join(dir, 'legacy');
  mkdirSync(f.world.emojiDirAbs);
  const gif = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).gif().toBuffer();
  mkdirSync(join(f.world.emojiDirAbs, '旧'));
  writeFileSync(join(f.world.emojiDirAbs, '旧', 'legacy.gif'), gif);
  f.config.sticker.enabled = false;
  const downloads: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    downloads.push(String(input));
    return new Response(gif);
  });
  const media = [{ type: 'sticker', data: { url: 'https://cdn.example/a.gif' } }, { type: 'sticker', data: { url: 'https://cdn.example/b.gif' } }];
  await f.deliver(message(77, { message: media }));
  await f.call({ action: 'read', conversation: 'group:12345' });
  const invoke = (args: any) => f.world.tools().find((t: any) => t.name === 'qq_sticker').handler(args, {});
  const save = { action: 'save', message_id: 77, index: 2, conv: 'group:12345', label: '微笑' };
  await invoke({ ...save, conv: 'private:23456' });
  await invoke({ ...save, index: 3 });
  assert.equal(downloads.length, 0);
  assert.match(await invoke(save), /已收藏/);
  assert.deepEqual(downloads, ['https://cdn.example/b.gif']);
  const m = store.stats().recent[0];
  assert.equal(m.label, '微笑');
  const persisted = () => JSON.parse(readFileSync(join(dir, 'sticker-index.json'), 'utf8'));
  assert.equal(persisted()[m.hash].file, m.file);
  store.ingest('https://cdn.example/b.gif', 'group:12345', '');
  for (let n=0; n<50 && m.count < 2; n++) await new Promise(r => setTimeout(r, 5));
  assert.equal(m.count, 2);
  assert.equal(store.size, 1);
  const sent: any[] = [];
  f.world.driver.callApi = async (_: string, args: any) => { sent.push(...args.message); return {message_id: 456}; };
  await f.world.sendTo('private:23456', `[表情包:${m.file}]`);
  await f.world.sendTo('private:23456', '[表情包:旧/legacy.gif]');
  assert.equal(sent.length, 2);
  for (const seg of sent) {
    assert.equal(seg.data.file, 'base64://' + gif.toString('base64'));
    assert.equal(seg.data.sub_type, 1);
  }
  const failure = await f.world.sendTo('private:23456', '看看[表情包:missing.gif]');
  assert.match(failure, /未发送/);
  assert.equal(sent.length, 2);
  f.world.imageDirAbs = f.world.emojiDirAbs;
  writeFileSync(join(f.world.imageDirAbs, 'bad.gif'), 'GIF89a');
  for (const marker of ['[表情包:bad.gif]', '[图片:bad.gif]']) {
    assert.match(await f.world.sendTo('private:23456', '前文。' + marker), /未发送.*损坏/);
  }
  assert.equal(sent.length, 2);
  await f.world.sendTo('private:23456', '[图片:旧/legacy.gif]');
  assert.equal(sent[2].type, 'image');
  assert.equal(sent[2].data.sub_type, undefined);
  await invoke({action:'delete',file:'../'+m.file});
  assert.equal(store.size, 1);
  assert.match(await invoke({action:'delete',file:m.file}), /已删除/);
  assert.equal(existsSync(join(storeDir, m.file)), false);
  assert.equal(store.size, 0);
  assert.deepEqual(persisted(), {});
});

test('跨天查收与聚合私聊：正文显示每条原消息的 ISO 时间及配置时区', async (t) => {
  const f = fixture(t, 'active', {timezone:'Asia/Shanghai'});
  const time = Date.parse('2026-11-06T23:59:59+08:00')/1000;
  await f.deliver(message(1, {time}));
  const read = await f.call({action:'read', conversation:'group:12345'});
  assert.match(read.text, /2026-11-06T23:59:59\.000\+08:00/);
  const p = fixture(t, 'passive', {timezone:'Asia/Shanghai', privateAggregationWindow: 100});
  for (let i=0;i<2;i++) await p.deliver(message(i+1,{time:time+i,message_type:'private',group_id:undefined}));
  await new Promise(r=>setTimeout(r,150));
  assert.equal(p.events.length, 1);
  assert.match(p.events[0].text,/2026-11-06T23:59:59\.000\+08:00[\s\S]+2026-11-07T00:00:00\.000\+08:00/);
});

test('空间评论区分贴主与父评论作者，参数缺失、协议失败或未确认时不重发', async t => {
  const f = fixture(t, 'active', { qzone: { enabled: true } });
  f.world.initQzone();
  const tool = f.world.tools().find((v: any) => v.name === 'qq_qzone');
  const calls: any[] = [];
  let result: any = { comment_id: '' };
  f.world.driver.callApi = async (name: string, params: unknown) => {
    calls.push([name, params]);
    if (result instanceof Error) throw result;
    return result;
  };
  const reply = (args = {}) => tool.handler({ action: 'reply', tid: 'abc', content: '你好', ...args }, {});
  const body = { tid: 'abc', content: '你好' };
  assert.match(await reply({ uin: 23456 }), /已对动态/);
  assert.deepEqual(calls.pop(), ['comment_qzone', { ...body, target_uin: 23456 }]);
  assert.match(await reply(), /已对动态/);
  assert.deepEqual(calls.pop(), ['comment_qzone', body]);
  for (const args of [{ uin: 0 }, { uin: 'abc' }, { comment_id: '0' }, { comment_uin: 34567 }]) {
    assert.match(await reply(args), /失败/);
  }
  assert.equal(calls.length, 0);
  const thread = { uin: '23456', comment_id: '0', comment_uin: 34567 };
  assert.match(await reply(thread), /未确认.*勿自动重试/);
  result = { comment_id: '1', parent_comment_id: '0', parent_comment_uin: 34567 };
  assert.match(await reply(thread), /已回复/);
  assert.deepEqual(calls[1], ['comment_qzone', { ...body, target_uin: 23456, comment_id: '0', comment_uin: 34567 }]);
  result = new Error('retcode=100');
  assert.match(await reply({ uin: 23456 }), /retcode=100.*勿自动重试.*贴主 uin.*权限/);
  assert.equal(calls.length, 3);
  result = { comments: [{ comment_id: '0', uin: 34567, name: '好友', content: '正文' }] };
  const detail = await tool.handler({ action: 'detail', tid: 'abc', uin: 23456 }, {});
  assert.match(detail, /comment_uin:34567, comment_id:0/);
  assert.deepEqual(calls.pop(), ['get_qzone_msg_detail', { tid: 'abc', target_uin: 23456 }]);
  f.world.config.qzone.commentAction = 'custom_comment';
  result = { comment_id: '2' };
  await reply({ uin: 23456 });
  assert.deepEqual(calls.pop(), ['custom_comment', { ...body, target_uin: 23456 }]);
});

test('空间评论使用说说 tid 和最近列表的贴主，重复编号与跨账号列表不会错投', async t => {
  const f = fixture(t, 'active', { qzone: { enabled: true } });
  f.world.initQzone();
  const tool = f.world.tools().find((v: any) => v.name === 'qq_qzone');
  const calls: any[] = [];
  f.world.driver.callApi = async (action: string, params: any) => {
    calls.push([action, params]);
    if (action === 'get_qzone_feeds') return { feeds: [
      { key: 'feed-key', tid: 'real-post', uin: '23456' },
      { key: 'legacy-post', uin: 34567 },
      { key: 'duplicate', uin: 23456 }, { key: 'duplicate', uin: 34567 },
    ] };
    if (action === 'comment_qzone' && params.tid === 'real-post' && params.target_uin !== 23456) {
      throw new Error('retcode=100');
    }
    return {};
  };
  const invoke = (args: any) => tool.handler(args, {});
  const reply = (tid: string, extra = {}) => invoke({ action: 'reply', tid, content: '你好', ...extra });
  const list = await invoke({ action: 'feeds' });
  assert.match(list, /real-post/);
  assert.doesNotMatch(list, /feed-key/);
  assert.match(await reply('real-post'), /已对动态/);
  assert.deepEqual(calls.at(-1), ['comment_qzone', { tid: 'real-post', content: '你好', target_uin: 23456 }]);
  await invoke({ action: 'detail', tid: 'legacy-post' });
  assert.deepEqual(calls.at(-1), ['get_qzone_msg_detail', { tid: 'legacy-post', target_uin: 34567 }]);
  const count = calls.length;
  assert.match(await reply('duplicate'), /贴主不明确/);
  assert.equal(calls.length, count);
  await reply('duplicate', { uin: 34567 });
  assert.equal(calls.at(-1)[1].target_uin, 34567);
  f.world.identity.selfId++;
  await invoke({ action: 'detail', tid: 'legacy-post' });
  assert.deepEqual(calls.at(-1), ['get_qzone_msg_detail', { tid: 'legacy-post' }]);
});

test('空友爱看开关热生效，已注册工具与在途读取遵守当前设置', async t => {
  const f = fixture(t, 'active', { qzone: { enabled: true } });
  f.world.initQzone();
  const key = 'worlds.qqbot.qzone.publicFeedEnabled';
  const panel = await f.world.invoke('qzone', 'config', ['world:qqbot', 'worlds.qqbot.qzone.', false]);
  assert.equal(panel.values[key], true, '旧配置升级后沿用已有浏览行为');
  assert.ok(panel.properties.some((p: any) => p.key === key && p.type === 'boolean' && p.xHot));
  const getTool = () => f.world.tools().find((v: any) => v.name === 'qq_qzone');
  const original = getTool();
  const actions = original.parameters.properties.action.enum.filter((a: string) => a.startsWith('public_'));
  assert.ok(actions.includes('public_forward'));
  const calls: string[] = [];
  let finishRead!: (result: unknown) => void;
  f.world.driver.callApi = async (name: string) => {
    calls.push(name);
    if (name === 'get_qzone_public_feeds') return new Promise(resolve => { finishRead = resolve; });
    if (name === 'get_qzone_feeds') return { feeds: [] };
    if (name === 'get_qzone_public_capabilities') return { enabled: true };
    throw new Error(name);
  };
  const pending = original.handler({ action: 'public_feeds' }, {});
  f.config.qzone.publicFeedEnabled = false;
  finishRead({ feeds: [{ text: '在途推荐正文' }] });
  assert.match(await pending, /已关闭。$/);
  const off = getTool();
  assert.doesNotMatch(JSON.stringify(off.parameters), /public_|feed_ref/);
  assert.doesNotMatch(f.world.envPromptVars()['qq.qzone'], /public_feeds/);
  for (const action of actions) assert.match(await original.handler({ action }, {}), /已关闭/);
  assert.match(await off.handler({ action: 'status' }, {}), /空友爱看=关/);
  assert.match(await off.handler({ action: 'feeds' }, {}), /空间动态资料/);
  assert.deepEqual(calls, ['get_qzone_public_feeds', 'get_qzone_feeds']);
  f.config.qzone.publicFeedEnabled = true;
  assert.ok(getTool().parameters.properties.action.enum.includes('public_feeds'));
  assert.match(f.world.envPromptVars()['qq.qzone'], /public_feeds/);
  assert.match(await original.handler({ action: 'public_capabilities' }, {}), /"enabled":true/);
});

test('空友爱看在空间工具内浏览和翻页，以原始动态点赞、推和转发', async t => {
  const f = fixture(t, 'active', { qzone: { ...QQ_DEFAULTS.qzone, enabled: true } });
  const first = { cell_common: { union_id: { feed_id: 'a' } }, cell_feed_transfer: 'opaque',
    cell_user_info: { user: { nick: '空友' } }, cell_text: { content: [{ text: '春天' }, { text: '来了' }] } };
  const second = { cell_summary: { summary: '第二页' } };
  const calls: Array<{ name: string; params: any }> = [];
  f.world.driver.callApi = async (name: string, params: any) => {
    calls.push({ name, params });
    switch (name) {
      case 'get_qzone_public_capabilities': return { entrance: true };
      case 'get_qzone_public_feeds': return params.cursor
        ? { feeds: [second], has_more: false }
        : { feeds: [first], has_more: true, next_cursor: 'opaque-list' };
      case 'get_qzone_public_feed_detail': return { feed: { feed: { ...first, cell_comment: {
        comments: [{ user: { nick: '小明' }, content: [{ content: '好看' }] }],
      } } }, has_more: true, attach_info: 'opaque-comments' };
      case 'get_qzone_public_comments': return { comments: [{ content: '下一条评论' }], has_more: false };
      case 'set_qzone_public_like':
      case 'set_qzone_public_upvote':
      case 'forward_qzone_public_feed': return null;
      default: throw new Error(name);
    }
  };
  const tool = f.world.tools().find((v: any) => v.name === 'qq_qzone');
  const run = (action: string, params = {}) => tool.handler({ action, ...params }, {});
  const read = async (action: string, params = {}) => {
    const result = await run(action, params);
    assert.match(result, /外部资料/);
    return JSON.parse(result.split('\n')[1]);
  };
  assert.match(await run('public_feeds'), /未启用/);
  f.world.initQzone();
  assert.deepEqual(await read('public_capabilities'), { entrance: true });
  const page = await read('public_feeds');
  const target = { feed_ref: page.feeds[0].feed_ref };
  assert.equal(page.feeds[0].author, '空友');
  assert.equal(page.feeds[0].text, '春天来了');
  assert.ok(!JSON.stringify(page).includes('opaque'));
  const next = await read('public_feeds', { cursor: page.next_cursor });
  assert.equal(calls.at(-1)?.params.cursor, 'opaque-list');
  assert.equal(next.next_cursor, null);
  assert.equal(next.feeds[0].text, '第二页');
  const detail = await read('public_detail', target);
  assert.deepEqual(detail.comments, [{ author: '小明', text: '好看' }]);
  const before = calls.length;
  assert.match(await run('public_comments', { feed_ref: next.feeds[0].feed_ref, cursor: detail.next_cursor }), /无效/);
  assert.match(await run('public_forward', { tid: 'a' }), /无效/);
  assert.match(await run('public_like', { ...target, enable: 'false' }), /须为/);
  assert.equal(calls.length, before);
  const comments = await read('public_comments', { ...target, cursor: detail.next_cursor });
  assert.equal(comments.comments[0].text, '下一条评论');
  assert.deepEqual(calls.at(-1)?.params, { feed: first, cursor: 'opaque-comments' });
  await run('public_like', target);
  await run('public_like', { ...target, enable: false });
  await run('public_upvote', target);
  await run('public_forward', { ...target, reason: '分享春天' });
  assert.deepEqual(calls.slice(-4), [
    { name: 'set_qzone_public_like', params: { feed: first, enable: true } },
    { name: 'set_qzone_public_like', params: { feed: first, enable: false } },
    { name: 'set_qzone_public_upvote', params: { feed: first, enable: true } },
    { name: 'forward_qzone_public_feed', params: { feed: first, reason: '分享春天' } },
  ]);
  f.world.driver.callApi = async () => { throw new Error('协议端未实现该动作'); };
  assert.match(await run('public_forward', target), /操作失败.*\n协议端未实现/);
  f.world.identity.selfId++;
  assert.match(await run('public_like', target), /引用无效/);
  assert.match(await run('public_feeds', { cursor: page.next_cursor }), /翻页引用无效/);
});

test('空间显式附图全部有效才发布：不静默丢图，也不替换为最近图片', async (t) => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const f = fixture(t, 'active', { qzone: { ...QQ_DEFAULTS.qzone, enabled: true, imageMode: 'recent' } });
  const dir = join(f.world.dataDir, 'owned');
  f.world.imageDirAbs = dir;
  f.world.stickerDirAbs = dir;
  mkdirSync(dir);
  const bytes = Buffer.from('GIF89a');
  writeFileSync(join(dir,'cat.gif'), bytes);
  writeFileSync(join(dir,'fake.gif'), 'not image');
  writeFileSync(join(dir,'large.gif'), Buffer.alloc(8*1024*1024+1));
  const calls: string[][] = [];
  f.world.driver.callApi = async (action: string, params: any) => { assert.equal(action, 'send_qzone_msg'); calls.push(params.images); return null; };
  f.world.recentImages.push({url:'https://example.org/recent.png'});
  f.world.initQzone();
  const tool = f.world.tools().find((v: any) => v.name === 'qq_qzone');
  const post = (images?: unknown) => tool.handler({action:'post',content:'配图测试',images}, {});
  for (const bad of [null, 'cat.gif', [123], [join(dir,'cat.gif')], ['[图片:../cat.gif]'], ['[图片:missing]'], ['[图片:fake.gif]'], ['[图片:large.gif]'], ['https://example.org/ok','file:///bad'], ['base64://!!!']]) {
    assert.match(await post(bad), /失败/);
    assert.equal(calls.length,0);
  }
  const inline = 'base64://'+bytes.toString('base64'), data = 'data:image/gif;base64,'+bytes.toString('base64');
  await post(['[图片:cat.gif]', '[表情包:cat.gif]', inline, data]);
  await post([]);
  await post();
  assert.deepEqual(calls, [[inline,inline,inline,data],[],['https://example.org/recent.png']]);
});

test('运行中外部导入文件后 qq_file list 和 send 立即生效，保存保留外部条目', async (t) => {
  const { createHash } = await import('node:crypto');
  const { writeFileSync } = await import('node:fs');
  const f = fixture(t, 'active', { asr: { ...QQ_DEFAULTS.asr, mode: 'off' }, sendIntervalMs: 0 });
  const calls: any[] = [];
  f.world.createDriver = () => ({ start: async () => {}, stop: async () => {}, callApi: async (action: string, params: any) => {
    calls.push({ action, params });
    return {};
  } });
  await f.world.start(f.world.host);
  const store = f.world.files;
  store.saveBytes(Buffer.from('existing'), 'existing.txt');
  store.flush();
  const bytes = Buffer.from('new markdown document');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const file = `file-${hash.slice(0, 16)}.md`;
  const index = join(f.world.dataDir, 'file-index.json');
  const rows = JSON.parse(readFileSync(index, 'utf8'));
  rows.push({ hash, file, ext: '.md', name: 'new.md', size: bytes.length, label: '新增文档', tag: '', usage: '', count: 1, firstSaved: Date.now(), lastSaved: Date.now() });
  writeFileSync(join(f.world.fileDirAbs, file), bytes);
  writeFileSync(index, JSON.stringify(rows));
  const invoke = (args: any) => f.world.tools().find((tool: any) => tool.name === 'qq_file').handler(args, {});
  assert.ok((await invoke({ action: 'list' })).includes(file));
  for (const to of ['private:23456', 'group:12345']) {
    assert.match(await invoke({ action: 'send', file, to }), /发送文件/);
  }
  const uploads = calls.filter(call => call.action.startsWith('upload_'));
  assert.deepEqual(uploads.map(call => call.action), ['upload_private_file', 'upload_group_file']);
  assert.ok(uploads.every(call => call.params.file === join(f.world.fileDirAbs, file) && call.params.name === 'new.md'));
  store.flush();
  assert.equal(JSON.parse(readFileSync(index, 'utf8')).length, 2);
});

test('升级：新目录优先，只恢复本部署索引匹配的旧文件，缺图可重新收藏', async (t) => {
  const { createHash } = await import('node:crypto');
  const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');
  const pkg = mkdtempSync(join(tmpdir(), 'qq-old-package-'));
  t.after(() => rmSync(pkg, {recursive:true,force:true}));
  const absoluteVideos = join(pkg,'custom-videos');
  const f = fixture(t,'active',{vision:{...QQ_DEFAULTS.vision, videoDir:absoluteVideos}, asr:{...QQ_DEFAULTS.asr,mode:'off'}, sendIntervalMs:0},pkg);
  const w = f.world, dir = w.dataDir;
  const current = Buffer.from('GIF89a-current'), previous = Buffer.from('GIF89a-legacy'), lost = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).gif().toBuffer();
  const meta = (kind: string, bytes: Buffer) => {
    const hash=createHash('sha256').update(bytes).digest('hex');
    return {hash,file:`${kind}-${hash.slice(0,16)}.gif`,ext:'.gif',size:bytes.length,label:'保留标注',count:1,sources:[],emotion:'开心',lastSeen:1};
  };
  for (const [kind,folder] of [['sticker','emoji'],['image','images'],['file','files']]) {
    for (const base of [dir,pkg]) mkdirSync(join(base,folder),{recursive:true});
    const [a,b,c]=[current,previous,lost].map(bytes=>meta(kind,bytes));
    writeFileSync(join(dir,folder,a.file),current);
    writeFileSync(join(pkg,folder,a.file),'wrong');
    writeFileSync(join(pkg,folder,b.file),previous);
    writeFileSync(join(pkg,folder,c.file),'wrong hash');
    writeFileSync(join(pkg,folder,'unindexed.gif'),previous);
    writeFileSync(join(dir,kind+'-index.json'),JSON.stringify(kind==='file'?[a,b,c]:Object.fromEntries([a,b,c].map(m=>[m.hash,m]))));
  }
  w.createDriver=()=>({start:async()=>{},stop:async()=>{},callApi:async()=>({message_id:123})});
  await w.start(w.host);
  assert.equal(w.videoDirAbs,absoluteVideos);
  for(const [kind,folder,store] of [['sticker','emoji',w.stickers],['image','images',w.images],['file','files',w.files]]){
    assert.equal(store.size,2);
    assert.deepEqual(readFileSync(join(dir,folder,meta(kind,current).file)),current);
    assert.deepEqual(readFileSync(join(dir,folder,meta(kind,previous).file)),previous);
    assert.ok(existsSync(join(pkg,folder,meta(kind,previous).file)));
    assert.ok(!existsSync(join(dir,folder,meta(kind,lost).file)));
    assert.ok(!existsSync(join(dir,folder,'unindexed.gif')));
  }
  assert.ok(w.files.resolve(meta('file',previous).file));
  const m=meta('sticker',lost);
  const result=await w.sendTo('private:23456',`[表情包:${m.file}]`);
  assert.match(result,/未发送/); assert.ok(result.includes(m.file));
  w.stickers.fetchBytes=async()=>lost;
  assert.equal((await w.stickers.saveOne('https://example.org/lost.gif','private:23456',{})).label,'保留标注');
  assert.equal(w.stickers.stats().total,3);
  const stats = w.tools().find((x: any) => x.name === 'qq_sticker_stats');
  const candidates = new Set<string>();
  for (let i = 0; i < 3; i++) {
    candidates.add(await stats.handler({ limit: 1 }, {}));
    assert.match(await stats.handler({ order: 'recent', limit: 1 }, {}), /最近/);
  }
  assert.equal(candidates.size, 3);
  assert.match(await w.sendTo('private:23456',`[表情包:${m.file}]`),/发送 1\/1/);
  const sent: any[] = [];
  w.driver.callApi=async (_: string,args: any)=>{sent.push(...args.message);return {message_id:111};};
  await w.sendTo('private:23456','字面示例：\\[图片:missing.gif]');
  assert.equal(sent[0].data.text,'字面示例：[图片:missing.gif]');
});


test('未读 newest 返回最新一页且报告跳过范围，失败保留旧积压，clear 不返回正文', async (t) => {
  const f = fixture(t);
  for (let id = 1; id <= 8; id++) await f.deliver(message(id));
  f.fail(true);
  assert.equal((await f.call({action:'read', conversation:'group:12345', limit:2, order:'newest'})).failed, true);
  assert.equal(JSON.parse(await f.call({action:'peek'})).total, 8);
  f.fail(false);
  const result = await f.call({action:'read', conversation:'group:12345', limit:2, order:'newest'});
  const receipt = JSON.parse(result.text.split('\n')[0]);
  assert.equal(receipt.read, 2);
  assert.equal(receipt.skipped, 6);
  assert.equal(receipt.remaining, 0);
  assert.ok(result.text.indexOf('外部正文-7') < result.text.indexOf('外部正文-8'));
  assert.doesNotMatch(result.text, /外部正文-1/);
  await f.deliver(message(9));
  const count = f.events.length;
  assert.equal((await f.call({action:'clear'})).failed, true);
  const cleared = await f.call({action:'clear', conversation:'all'});
  assert.equal(JSON.parse(cleared).cleared, 1);
  assert.doesNotMatch(cleared, /外部正文/);
  assert.equal(f.events.length, count);
});

test('混合模式关键词、引用自己与差集补齐；主动模式仍只入箱', async (t) => {
  const f = fixture(t, 'hybrid', {triggerKeywords:['鱼宝', '('], replyWake:true, historyBackfillLimit:2});
  for (let id=1; id<=3; id++) await f.deliver(message(id));
  await f.deliver(message(4, {message:[{type:'text',data:{text:'鱼宝你好'}}]}));
  assert.equal(f.events.length,1);
  assert.match(f.events[0].text,/外部正文-2/);
  assert.match(f.events[0].text,/更早 1 条已省略/);
  await f.deliver(message(5, {message:[{type:'text',data:{text:'('}}]}));
  assert.doesNotMatch(f.events[1].text,/外部正文-2|鱼宝你好/);
  f.world.rememberSentMessage('group:12345',{message_id:90});
  f.world.saveState();
  f.world.knownMessages.clear();
  f.world.loadState();
  await f.deliver(message(6,{message:[{type:'reply',data:{id:90}},{type:'text',data:{text:'引用回应'}}]}));
  assert.equal(f.events.length,3);
  f.config.receiveMode='active';
  await f.deliver(message(7,{message:[{type:'text',data:{text:'鱼宝'}}]}));
  assert.equal(f.events.length,3);
});
test('热更新 triggerKeywords 为字符串时不逐字唤醒', async (t) => {
  const f=fixture(t,'hybrid',{triggerKeywords:['小鲤鱼','@全体成员'],followWindowMinutes:1});
  (f.config as any).triggerKeywords='小鲤鱼,@全体成员';
  await f.deliver(message(1,{message:[{type:'text',data:{text:'那你给我充会员吧'}}]}));
  assert.equal(f.events.length,0);assert.equal(f.world.inbox.summary().total,1);
  await f.deliver(message(2,{message:[{type:'text',data:{text:'小鲤鱼看看'}}]}));
  assert.equal(f.events.length,1);assert.equal(f.events[0].meta.wakeKeyword,'小鲤鱼');
});

test('群输入节流合并到一次事件，clear 会取消待投递；私聊实时', async (t) => {
  const f=fixture(t,'passive',{inputMinIntervalSec:0.08,inputMaxMessagesPerWindow:3});
  await f.deliver(message(1));
  await f.deliver(message(2));
  await f.deliver(message(3));
  assert.equal(f.events.length,1);
  await f.deliver(message(4,{message_type:'private',group_id:undefined}));
  assert.equal(f.events.length,2);
  await new Promise(r=>setTimeout(r,120));
  await f.world.msgChain;
  assert.equal(f.events.length,3);
  assert.match(f.events[2].text,/外部正文-2/);
  assert.match(f.events[2].text,/外部正文-3/);
  await f.deliver(message(5));
  await f.call({action:'clear',conversation:'group:12345'});
  await new Promise(r=>setTimeout(r,120));
  await f.world.msgChain;
  assert.equal(f.events.length,3);
});

test('改 QQ 昵称只提交 nickname，成功后同步当前账号身份', async t => {
  const f = fixture(t);
  const set = (nickname: unknown) => f.world.tools().find((v: any) => v.name === 'qq_set_nickname').handler({ nickname }, {});
  const calls: unknown[] = [];
  f.world.driver.callApi = async (action: string, params: unknown) => { calls.push([action, params]); return null; };
  for (const invalid of [null, 123, '   ', '两\n行']) assert.match(await set(invalid), /请输入/);
  assert.match(await set('  小满🌙  '), /已更新/);
  assert.deepEqual(calls, [['set_qq_profile', { nickname: '小满🌙' }]]);
  assert.match(f.world.envPromptVars()['qq.self'], /小满🌙/);
  f.world.driver.callApi = async () => { throw new Error('协议端拒绝'); };
  assert.match(await set('未通过'), /协议端拒绝/);
  assert.equal(f.world.identity.nickname, '小满🌙');
  const ack = Promise.withResolvers<null>();
  f.world.driver.callApi = () => ack.promise;
  const pending = set('旧账号的新昵称');
  f.world.identity = { ...f.world.identity, selfId: 10002, nickname: '另一个账号' };
  ack.resolve(null);
  assert.match(await pending, /10001/);
  assert.equal(f.world.identity.nickname, '另一个账号');
});

test('头像工具按引用原消息与图片序号选图，准确区分 image 和 emoji 目录', async t => {
  const f = fixture(t, 'passive', { deliverImageAttachments: false });
  const tool = f.world.tools().find((v: any) => v.name === 'qq_set_avatar');
  const call = (args: any) => tool.handler(args, {});
  const red = await sharp({ create: { width: 6, height: 3, channels: 3, background: 'red' } }).png().toBuffer();
  const blue = await sharp({ create: { width: 3, height: 6, channels: 3, background: 'blue' } }).gif().toBuffer();
  const sizes: number[] = [];
  for (const [prop, dir, bytes] of [['imageDirAbs', 'images', red], ['emojiDirAbs', 'emoji', blue]] as const) {
    const path = join(f.world.dataDir, dir);
    f.world[prop] = path;
    mkdirSync(path);
    writeFileSync(join(path, '同名.png'), bytes);
  }
  f.world.driver.callApi = async (action: string, params: any) => {
    assert.equal(action, 'set_qq_avatar');
    assert.match(params.file, /^base64:\/\//);
    const meta = await sharp(Buffer.from(params.file.slice(9), 'base64')).metadata();
    assert.equal(meta.format, 'jpeg');
    sizes.push(meta.width!);
    return null;
  };
  f.world.fetchBytes = async (url: string) => url.endsWith('/two') ? blue : red;
  await f.deliver(message(-59, {message: ['one', 'two'].map(name =>
    ({ type: 'image', data: { url: 'https://example.org/' + name } })) }));
  f.events.length = 0;
  await f.deliver(message(71, { message: [{ type: 'reply', data: { id: '-59' } }, { type: 'text', data: { text: '用第二张换头像' } }] }));
  assert.match(f.events[0].text, /原消息 #-59/);
  const quoted = { action: 'set', source: 'quoted', conv: 'group:12345', message_id: -59, index: 2 };
  assert.match(await call(quoted), /已更换/);
  assert.doesNotMatch(await call({ ...quoted, conv: 'private:23456' }), /已更换/);
  assert.doesNotMatch(await call({ ...quoted, index: 3 }), /已更换/);
  for (const source of ['image', 'emoji']) {
    assert.match(await call({ action: 'list', source }), /同名.png/);
    assert.match(await call({ action: 'set', source, file: '同名.png' }), /已更换/);
  }
  writeFileSync(join(f.world.imageDirAbs, '坏图.png'), 'bad');
  for (const file of ['坏图.png', '../emoji/同名.png', '同名.jpg']) {
    assert.match(await call({ action: 'set', source: 'image', file }), /失败/);
  }
  assert.deepEqual(sizes, [3, 6, 3]);
  f.world.driver.callApi = async () => { throw new Error('协议端不支持'); };
  assert.match(await call(quoted), /协议端不支持/);
});

test('长图分段为合法 JPEG，引用图片也走相同处理', async (t) => {
  const f=fixture(t,'passive');
  const bytes=await sharp({create:{width:1880,height:8805,channels:3,background:'white'}}).png().toBuffer();
  f.world.fetchBytes=async()=>bytes;
  await f.deliver(message(1,{message:[{type:'image',data:{url:'https://example.com/long.png'}}]}));
  assert.equal(f.events[0].blobs.length,4);
  for(const blob of f.events[0].blobs){
    const meta=await sharp(blob.bytes).metadata();
    assert.equal(meta.format,'jpeg');
    assert.ok(meta.width!<=2048 && meta.height!<=2048);
    assert.equal(blob.mime,'image/jpeg');
  }
  assert.equal((await f.world.resolveQuoted(1, { kind: 'group', address: 'group:12345' })).blobs.length,4);
});

test('本地 QQ 收藏接受路径和 result=0，失败回退 base64 并清理临时文件', async (t) => {
  const {existsSync}=await import('node:fs');
  const f=fixture(t,'active',{imageTransport:'path',sticker:{...QQ_DEFAULTS.sticker,addToQQFavorites:true}});
  const files:string[]=[];
  f.world.driver.callApi=async (_:string,p:any)=>{files.push(p.file); assert.ok(existsSync(p.file)); return {result:0,isExist:0};};
  assert.equal(await f.world.pushStickerToQQFavorites(Buffer.from('GIF89a'),'.gif'),'protocol-confirmed');
  assert.equal(existsSync(files[0]),false);
  f.world.driver.callApi=async (_:string,p:any)=>{files.push(p.file); if(!p.file.startsWith('base64://')) throw Error('path unavailable'); return {emoji_id:'42'};};
  assert.equal(await f.world.pushStickerToQQFavorites(Buffer.from('GIF89a'),'.gif'),'42');
  assert.equal(existsSync(files[1]),false);
  assert.ok(files[2].startsWith('base64://'));
});

test('合并转发里的图和视频按发言人和顺序送达，被动、主动查收和批量都保留附件', async t => {
  const pixels = await sharp({create:{width:4,height:4,channels:3,background:'red'}}).png().toBuffer();
  for (const mode of ['passive', 'active', 'batch']) {
    const f = fixture(t, mode, { batchMaxMessages: 1, idleWakeMinutes: 0 });
    const pngOnly = mode === 'active';
    f.world.host.modelFacts.accepts = (mime: string) => !pngOnly || mime === 'image/png';
    f.config.vision.videoEnabled = true;
    const img = 'https://gchat.qpic.cn/a?x=1&y=2';
    const video = 'https://grouptalk.c2c.qq.com/a.mp4';
    const downloads: string[] = [];
    f.world.fetchBytes = async (url: string, redirect: string) => {
      assert.equal(redirect, 'error');
      downloads.push(url);
      return pixels;
    };
    f.world.driver.callApi = async (action: string, p: any) => {
      assert.equal(action, 'get_file');
      assert.equal(p.file_id, 'abc.mp4');
      return { url: video };
    };
    f.world.videos = { saveAndExtractTimeline: async (url: string, _options: unknown, redirect: string) => {
      assert.equal(redirect, 'error');
      downloads.push(url);
      return {file:'video-a.mp4',segments:[{index:0,startSec:0,endSec:8,frameBytes:pixels}]};
    } };
    f.world.driver.getForwardMessages = async () => [
      {type:'node',data:{name:'甲',uin:'123',content:'前[CQ:image,url=https://gchat.qpic.cn/a?x=1&amp;y=2]后'}},
      {sender:{nickname:'乙',user_id:456},message:[{type:'text',data:{text:'片段'}},{type:'video',data:{file:'abc.mp4'}}]},
    ];
    const delivered = Promise.withResolvers<any>();
    const originalPush = f.world.host.pushEvent;
    f.world.host.pushEvent = async (e: any, options: any) => {
      const receipt = await originalPush(e, options);
      if (e.type === 'qq.forward') delivered.resolve(e);
      return receipt;
    };
    await f.deliver(message(441, {message:[{type:'forward',data:{id:'forward-441'}}]}));
    let result;
    if (mode === 'active') {
      assert.deepEqual(downloads, []);
      result = await f.call({action:'read',conversation:'group:12345'});
      assert.equal(f.wakes().length, 0);
    } else if (mode === 'batch') {
      t.mock.method(f.world.groupReceiver, 'now', () => Date.now() + 7 * 60000 + 1);
      await f.world.groupReceiver.flushReady();
      result = f.events[0];
      assert.equal(f.wakes().length, 1);
      assert.deepEqual(result.meta.videoFiles, ['video-a.mp4']);
    } else result = await delivered.promise;
    assert.deepEqual(downloads, [img, video]);
    assert.match(result.text, /甲\(123\): 前\[图片 [^\]]+\].*后/);
    assert.match(result.text, /乙\(456\): 片段\[视频 .*video-a\.mp4/);
    assert.match(result.text, /00:00-00:08|0:00-0:08/);
    assert.equal(result.blobs.length, 2);
    assert.equal(result.blobs[0].mime, pngOnly ? 'image/png' : 'image/jpeg');
    assert.equal(result.blobs[1].mime, 'image/png');
    assert.equal((await sharp(result.blobs[0].bytes).metadata()).width, 4);
    for (const part of result.blobs) assert.ok(result.text.includes(part.name));
  }
});

test('内联转发视频经真实 FFmpeg 抽帧和提取 WAV，转写与画面同窗返回', { skip: !process.env.QQ_TEST_FFMPEG }, async t => {
  const { spawnSync } = await import('node:child_process');
  const { VideoStore } = await import('../src/video.ts');
  const ffmpeg = process.env.QQ_TEST_FFMPEG!;
  const generated = spawnSync(ffmpeg, ['-loglevel','error','-f','lavfi','-i','color=c=red:s=64x64:r=4:d=2',
    '-f','lavfi','-i','sine=frequency=440:duration=2','-c:v','mpeg4','-c:a','aac','-f','matroska','pipe:1'], { windowsHide: true });
  assert.equal(generated.status, 0, generated.stderr?.toString());
  const f = fixture(t, 'active');
  const cdn = 'https://grouptalk.c2c.qq.com/movie.mkv';
  const asr = 'https://asr.example';
  let transcriptions = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === cdn && options.redirect === 'error') return new Response(generated.stdout);
    if (url === asr + '/asr' && Buffer.from(options.body as Uint8Array).toString('ascii', 0, 4) === 'RIFF') {
      transcriptions++;
      return Response.json({ text: '这一段的声音' });
    }
    throw Error('unexpected URL or payload');
  });
  Object.assign(f.config.vision, { enabled: true, videoEnabled: true, videoAudioEnabled: true, videoMaxSegments: 1, videoSegmentSec: 2 });
  f.config.asr.mode = 'local';
  f.world.videos = new VideoStore(join(f.world.dataDir, 'videos'), [ffmpeg], f.world.log);
  f.world.voiceRuntime = () => ({ transcribeUrl: asr, transcribeTimeout: 1000 });
  f.world.vision = { describeImageBytes: async (b: Uint8Array) => (await sharp(b).metadata()).format === 'png' ? '红色画面' : null };
  for (const [i, acceptsImage] of [true, false].entries()) {
    f.world.host.modelFacts.accepts = (mime: string) => acceptsImage && mime === 'image/jpeg';
    await f.deliver(message(301 + i, {message:[{type:'forward', data:{content:[
      {content:[{type:'video',data:{url:cdn}}]},
    ]}}]}));
    const result = await f.call({action:'read', conversation:'group:12345'});
    assert.match(result.text, /0:00-0:02\] 声音转写：这一段的声音/);
    if (acceptsImage) {
      assert.equal(result.blobs.length, 1);
      assert.equal((await sharp(result.blobs[0].bytes).metadata()).format, 'jpeg');
    } else {
      assert.equal(result.blobs, undefined);
      assert.match(result.text, /画面描述：红色画面/);
    }
  }
  assert.equal(transcriptions, 2);
  assert.equal(f.wakes().length, 0);
});

test('转发媒体按视觉开关降级；坏图和超额媒体不影响后续文字，关闭视频不下载', async t => {
  const f = fixture(t);
  const picture = await sharp({create:{width:2,height:2,channels:3,background:'blue'}}).png().toBuffer();
  f.world.host.modelFacts.accepts = () => false;
  f.config.vision.enabled = true;
  f.config.vision.videoEnabled = false;
  let calls = 0;
  f.world.vision = { describeImageBytes: async (b: Uint8Array, mime: string) => {
    assert.equal(mime, 'image/jpeg'); assert.ok(b.byteLength); return '蓝色方块';
  } };
  f.world.fetchBytes = async () => { calls++; return calls === 1 ? null : picture; };
  f.world.driver.getForwardMessages = async () => [{content:[
    {type:'image',data:{url:'http://127.0.0.1/hidden'}},
    ...Array.from({length:7}, () => ({type:'image',data:{url:'https://gchat.qpic.cn/test'}})),
    {type:'video',data:{url:'https://grouptalk.c2c.qq.com/test.mp4'}},
    {type:'text',data:{text:'保留尾部'}},
  ]}];
  const read = async (id: number) => {
    await f.deliver(message(id, {message:[{type:'forward',data:{id:'mixed'}}]}));
    return f.call({action:'read', conversation:'group:12345'});
  };
  const result = await read(101);
  assert.match(result.text, /未取得可用.*图片下载失败.*蓝色方块.*已达本卡片处理上限.*保留尾部/s);
  assert.equal(result.blobs, undefined);
  assert.equal(calls, 5);
  f.config.vision.enabled = false;
  const off = await read(102);
  assert.doesNotMatch(off.text, /蓝色方块/);
  assert.equal(calls, 5);
});

test('合并转发截断提供总数与省略提示', async (t) => {
  const f=fixture(t,'passive');
  f.world.driver.getForwardMessages=async()=>Object.assign([{sender:{user_id:23456,nickname:'用户'},message:[{type:'text',data:{text:'转发正文'}}]}],{total:25});
  await f.deliver(message(1,{message:[{type:'forward',data:{id:'f'}}]}));
  const forward=f.events.find(e=>e.type==='qq.forward');
  assert.equal(forward.meta.total,25);
  assert.equal(forward.meta.truncated,true);
  assert.match(forward.text,/另有 24 条未展开/);
});

test('PR22 拆句保留 at 与 markdown 正文可读', async () => {
  const {splitReplyIntoMessages,renderIncoming,renderSegmentsPlain}=await import('../src/normalize.ts');
  const groups=splitReplyIntoMessages([{type:'at',data:{qq:23456}},{type:'text',data:{text:'第一句。\n第二句。'}}],{splitBySentence:true,sentencesPerMessage:1,maxBytes:1500});
  assert.equal(groups[0][0].type,'at');
  assert.equal(groups.flat().filter(s=>s.type==='at').length,1);
  const segments=[{type:'markdown',data:{content:'## **欢迎**\n[@用户](mqqapi://mention)\n![图片](https://example.com/a.png)'}}];
  assert.match(renderIncoming(segments,{timezone:'Asia/Shanghai',selfId:1}),/欢迎\n@用户\n\[图片\]/);
  assert.doesNotMatch(renderSegmentsPlain(segments),/mqqapi/);
});

test('断档补回遵循主动与混合接收模式，关闭或停用后不再处理', async (t) => {
  const f=fixture(t,'active');
  await f.world.deliverRecovered('private:23456',message(100,{message_type:'private',group_id:undefined}),false);
  assert.equal(f.events.length,0);
  assert.equal(JSON.parse(await f.call({action:'peek'})).total,1);
  f.config.receiveMode='hybrid';
  await f.world.deliverRecovered('group:12345',message(101),false);
  assert.equal(f.events.length,0);
  await f.world.deliverRecovered('private:23456',message(102,{message_type:'private',group_id:undefined}),false);
  assert.equal(f.events.length,1);
  f.config.gapRecovery.enabled=false;
  await f.world.deliverRecovered('private:23456',message(103,{message_type:'private',group_id:undefined}),false);
  assert.equal(f.events.length,1);
});


test('实际 qq_send 拆句后 atPosition=tail 把 @ 放在末条文字末尾', async (t) => {
  const f=fixture(t,'passive',{atPosition:'tail',sendIntervalMs:0});
  const sent:any[]=[];
  f.world.driver.callApi=async (_:string,args:any)=>{sent.push(args.message);return {message_id:sent.length};};
  const tool=f.world.tools().find((tool:any)=>tool.name==='qq_send');
  await tool.handler({to:'group:12345',text:'第一句。第二句。',at:['23456']},{});
  assert.equal(sent.length,2);
  assert.equal(sent[1].at(-1).type,'at');
  assert.equal(sent.flat().filter((s:any)=>s.type==='at').length,1);
});


test('引用只用同账号同会话收到的快照，编号复用后旧的排队引用不能改指新人', async t => {
  const f = fixture(t, 'passive', {groups:[12345, 54321]});
  let lookups = 0;
  f.world.driver.callApi = async () => { lookups++; return {message: '错误原文'}; };
  const reply = (id: number, time: number, patch = {}) => message(id, {time, message:[
    {type:'reply',data:{id:'-19'}}, {type:'text',data:{text:'引用'}}], ...patch});
  await f.deliver(message(-19,{time:100}));
  const first = reply(20,101);
  await f.deliver(first);
  assert.match(f.events.at(-1).text,/外部正文--19/);
  await f.deliver(reply(21,102,{group_id:54321}));
  assert.match(f.events.at(-1).text,/原消息不可用/);
  await f.deliver(message(-19,{time:103,message:'新的内容'}));
  await f.deliver(reply(22,104));
  assert.match(f.events.at(-1).text,/新的内容/);
  const c = {address:'group:12345',kind:'group'};
  const old = await f.world.resolveQuoted(-19,c,JSON.parse(JSON.stringify(first)));
  assert.equal(old.userId,undefined);
  assert.equal(old.text,'原消息不可用');
  await f.deliver(reply(23,103+86400));
  assert.match(f.events.at(-1).text,/原消息不可用/);
  f.world.identity.selfId = 99999;
  await f.deliver(reply(24,105,{self_id:99999}));
  assert.match(f.events.at(-1).text,/原消息不可用/);
  assert.equal(lookups,0);
});

test('引用缓存最多 2000 条，同秒编号碰撞拒绝猜测', async t => {
  const f = fixture(t,'passive');
  const c = {address:'group:12345',kind:'group'};
  const add = (ev:any) => f.world.quotes.capture(c.address,ev,{userId:23456,name:'名字'},'UTC');
  for(let i=1; i<=2001; i++) add(message(i));
  assert.equal((await f.world.resolveQuoted(1,c)).text,'原消息不可用');
  assert.match((await f.world.resolveQuoted(2,c)).text,/外部正文-2/);
  add(message(2,{message:'其他原文'}));
  assert.equal((await f.world.resolveQuoted(2,c)).text,'原消息不可用');
});

test('B站卡片保留视频链接和分P，去掉追踪参数，拒绝仿冒域名', async t => {
  const f = fixture(t, 'passive');
  for (const [i, url] of ['https://b23.tv/abc?t=foo', 'https://www.bilibili.com/video/BV1234567890?p=2&share=foo', 'https://b23.tv.evil.test/abc'].entries()) {
    const data = JSON.stringify({ prompt: '[QQ小程序]', meta: { detail_1: { title: '哔哩哔哩', desc: '视频标题', qqdocurl: url } } });
    await f.deliver(message(i+1, { message: [{type:'json', data:{data}}] }));
  }
  const text = f.events.map(e => e.text).join('\n');
  assert.match(text, /视频标题 https:\/\/b23.tv\/abc/);
  assert.match(text, /BV1234567890\?p=2/);
  assert.match(text, /按标题搜索/);
  assert.doesNotMatch(text, /evil.test|foo/);
});

test('名单外点名提醒须逐群开启，去重、不授权发送且遵守主动查收', async t => {
  const f = fixture(t, 'passive', { triggerKeywords: ['小鱼'] });
  const at = message(9, {group_id:78901, message:[{type:'at',data:{qq:10001}}]});
  await f.deliver(at);
  assert.equal(f.events.length, 0);
  f.config.mentionOnlyGroups = [78901];
  await f.deliver(at);
  await f.deliver(at);
  await f.deliver(message(10, {group_id:78901}));
  await f.deliver(message(11, {group_id:78901,message:'小鱼你好'}));
  const poke = {...at, post_type:'notice', notice_type:'notify', sub_type:'poke',target_id:10001};
  await f.deliver({...poke,target_id:23456});
  await f.deliver(poke);
  assert.equal(f.events.length, 3);
  assert.ok(f.events.every(e => e.type === 'qq.mention' && e.meta.readOnly));
  assert.equal(f.world.isListened('group',78901), false);
  f.config.receiveMode = 'active';
  await f.deliver({...at,message_id:12});
  assert.equal(f.events.length, 3);
});

test('同群并发发送不能穿过限速窗口，失败释放占用，其他群独立', async t => {
  const f = fixture(t, 'passive', {groupSpeak:{enabled:true,maxPerWindow:1,windowSec:60}});
  const w = f.world;
  const a = 'group:12345';
  const sent = async () => { w.recordGroupSpeak(a); return 'sent'; };
  await assert.rejects(w.guardedSend(a, async () => { throw Error('offline'); }));
  const pending = w.guardedSend(a, async () => {
    assert.match(await w.guardedSend(a, sent), /正在发送/);
    assert.equal(await w.guardedSend('group:2', async () => 'ok'), 'ok');
    return sent();
  });
  assert.equal(await pending, 'sent');
  assert.notEqual(await w.guardedSend(a, sent), 'sent');
});


test('时间面板控制 qq.now 精度；旧配置和无效时区都默认到分钟', t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 7, 8, 9, 10) });
  const now = () => f.world.envPromptVars()['qq.now'];
  const first = now();
  assert.match(first, /16:09（/);
  t.mock.timers.tick(1000);
  assert.equal(now(), first);
  f.config.timeShowSeconds = true;
  assert.match(now(), /16:09:11（/);
  f.config.timeShowSeconds = false;
  f.config.timezone = 'invalid/timezone';
  assert.match(now(), /\d{2}:\d{2}（/);
  assert.doesNotMatch(now(), /\d{2}:\d{2}:\d{2}/);
});

test('动画表情归档原始双帧 GIF，消息只携带 JPEG 预览和原件句柄', async t => {
  const f = fixture(t, 'batch', { batchMaxMessages: 1, idleWakeMinutes: 0 });
  const gif = Buffer.from('47494638396101000100800000000000ffffff21f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b', 'hex');
  f.world.fetchBytes = async () => gif;
  const push = f.world.host.pushEvent;
  f.world.host.pushEvent = async (event: any, opts: any) => {
    const saved = await push(event, opts);
    if (event.type === 'qq.animation') return { ...saved, blobs: [{ handle: 'log:original.gif' }] };
    return saved;
  };
  await f.deliver(message(41, { message: [{ type: 'sticker', data: { file: 'https://example.com/sticker.jpg' } }] }));
  t.mock.method(f.world.groupReceiver, 'now', () => Date.now() + 7 * 60000 + 1);
  await f.world.groupReceiver.flushReady();
  const original = f.events.find(e => e.type === 'qq.animation');
  assert.equal(original.opts.deliver, false);
  assert.equal(original.meta.platformMessageId, '41');
  assert.equal(original.blobs[0].mime, 'image/gif');
  assert.deepEqual(original.blobs[0].bytes, gif);
  assert.equal((await sharp(original.blobs[0].bytes).metadata()).pages, 2);
  assert.equal(f.wakes().length, 1);
  assert.match(f.wakes()[0].text, /log:original\.gif/);
  assert.deepEqual(f.wakes()[0].blobs.map((b: any) => b.mime), ['image/jpeg']);
  assert.equal((await sharp(f.wakes()[0].blobs[0].bytes).metadata()).format, 'jpeg');

  const webp = await sharp(gif, { animated: true }).webp().toBuffer();
  assert.equal(animationMime(webp), 'image/webp');
  const still = await sharp(gif).webp().toBuffer();
  assert.equal(animationMime(still), undefined);
  const png = await sharp(gif).png().toBuffer();
  assert.equal(animationMime(png), undefined);
  const animationControl = Buffer.from('000000086163544c0000000200000000f38d9370', 'hex');
  assert.equal(animationMime(Buffer.concat([png.subarray(0, 33), animationControl, png.subarray(33)])), 'image/apng');
});

test('Breeze 使用音色路径和密钥头；缺少密钥时报告变量名并在发送前返回', async t => {
  const f = fixture(t);
  const cfg = { ...f.world.voiceRuntime(), provider: 'breeze', voiceBaseUrl: 'https://example.com/v1/',
    voiceVoice: '声音 1', voiceApiKeySecret: 'TEST_VOICE_SECRET', voiceApiKey: 'test-only' };
  const warnings: string[] = [];
  const log = { info() {}, warn: (msg: string) => { warnings.push(msg); } };
  const request = t.mock.method(globalThis, 'fetch', async (url, init) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.pathname, '/v1/text-to-speech/' + encodeURIComponent(cfg.voiceVoice));
    assert.equal(endpoint.search, '?output_format=mp3&delivery=sync');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['xi-api-key'], cfg.voiceApiKey);
    assert.equal(init.headers.Authorization, undefined);
    assert.deepEqual(JSON.parse(init.body), { text: '测试' });
    return new Response('ID3', { headers: { 'content-type': 'audio/mpeg' } });
  });
  const ctx = { cfg, log, text: '测试', address: 'private:23456', driver: f.world.driver };
  const record = await getVoiceProvider('breeze').synthesize(ctx);
  assert.equal(record?.data.file, 'base64://SUQz');
  cfg.voiceApiKey = '';
  for (const provider of ['breeze', 'custom']) {
    cfg.provider = provider;
    assert.equal(await getVoiceProvider(provider).synthesize(ctx), null);
    assert.match(warnings.at(-1)!, /TEST_VOICE_SECRET/);
  }
  assert.equal(request.mock.callCount(), 1);
  assert.doesNotMatch(warnings.join(' '), /test-only/);
});
