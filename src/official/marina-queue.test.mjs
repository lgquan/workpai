import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createMarinaQueue } from './marina-queue.mjs';

const edit = (quote, kind = 'navigate', requires = [], op = 'add', task = quote) =>
  ({ op, kind, requires, quote, task });
const control = (op, quote) => edit(quote, 'none', [], op, '');
const proposal = (...changes) => ({ changes });

async function until(done) {
  for (let i = 0; i < 100; i++) {
    if (done()) return;
    await wait(5);
  }
  assert.fail('Queue did not settle');
}

function fixture(t, options = {}) {
  const calls = [], errors = [], controls = [], notices = [];
  const queue = createMarinaQueue({
    debounceMs: 0,
    propose({ messages, schema, signal }) {
      const { promise, resolve, reject } = Promise.withResolvers();
      calls.push({ input: JSON.parse(messages[1].content), schema, signal, resolve, reject });
      return promise;
    },
    onError: message => errors.push(message),
    onNotice: message => notices.push(message),
    onControl: action => controls.push(action),
    ...options,
  });
  t.after(() => queue.close());
  let index = 0;
  async function request(text) {
    await until(() => calls.length > index);
    const call = calls[index++];
    assert.equal(call.input.未处理原话, text);
    return call;
  }
  async function respond(text, ...changes) {
    const call = await request(text);
    call.resolve(proposal(...changes));
    await wait(0);
  }
  const speech = (revision, text, final = false, id = 'a') => queue.transcript({ id, revision, text, final });
  return { queue, calls, errors, controls, notices, speech, request, respond };
}

test('revising a launch to navigate inside an app drops the window-only completion condition', async t => {
  const { queue, respond } = fixture(t);
  queue.text('打开示例');
  await respond('打开示例', edit('打开示例', 'launch'));
  assert.equal(queue.next().kind, 'navigate');
  assert.equal(queue.next().applicationOnly, true);
  queue.text('改为打开设置页');
  await respond('改为打开设置页', edit('改为打开设置页', 'navigate', [], 'revise:G1'));
  assert.equal(queue.next().version, 2);
  assert.equal(queue.next().applicationOnly, undefined);
});

test('requiring a result on revision removes action-only completion', async t => {
  const { queue, respond, request } = fixture(t);
  queue.text('保存到桌面');
  await respond('保存到桌面', edit('保存到桌面', 'apply'));
  assert.equal(queue.next().kind, 'act');
  assert.equal(queue.next().actionOnly, true);
  queue.text('还要核对文件内容');
  const call = await request('还要核对文件内容');
  assert.equal(call.input.清单[0].actionOnly, true);
  call.resolve(proposal(edit('还要核对文件内容', 'act', [], 'revise:G1', '保存到桌面并核对文件内容')));
  await until(() => queue.next()?.version === 2);
  assert.equal(queue.next().actionOnly, undefined);
});

test('local approval waits for the full reply and preserves the scope of the original task', async t => {
  const { queue, speech, respond, request } = fixture(t);
  const task = '保存到桌面';
  const question = '是否替换草稿.txt？';
  queue.text(task);
  await respond(task, edit(task, 'apply'));
  assert.ok(queue.hold(queue.next(), question, true));
  const answer = '替换它';
  speech(1, answer);
  const draft = await request(answer);
  assert.equal(draft.input.待答追问[0].确认操作, 'approve:G1');
  draft.resolve(proposal(control('approve:G1', answer)));
  await wait(0);
  assert.equal(queue.next(), null);
  assert.equal(queue.summary()[0].approved, undefined);
  speech(2, answer + '，先不要', true);
  await respond(answer + '，先不要', control('hold:G1', answer + '，先不要'));
  assert.equal(queue.next(), null);
  assert.equal(queue.summary()[0].approved, undefined);

  queue.text('继续保存到桌面');
  await respond('继续保存到桌面', control('continue:G1', '继续保存到桌面'));
  assert.ok(queue.hold(queue.next(), question, true));
  queue.text(answer);
  await respond(answer, control('approve:G1', answer));
  const goal = queue.next();
  assert.equal(goal.approved, true);
  assert.equal(goal.text, task);
  assert.equal(goal.actionOnly, true);
  assert.deepEqual(goal.original, [answer]);
  assert.equal(goal.clarification.question, question);
});

test('a follow-up distinguishes opening a tool, a text answer and the pending question it answers', async t => {
  const { queue, speech, respond, request } = fixture(t);
  const launch = '打开我的计算器。';
  const question = '然后给我算1+1等于几？';
  const method = '在计算器里面给我算。';
  const prompt = '计算器已打开，请问您要计算什么算式？';
  const formula = '1+1等于几？';
  speech(1, launch, true, 'launch');
  await respond(launch, edit(launch, 'launch', [], 'add', '打开计算器'));
  assert.ok(queue.complete(queue.next(), '已打开计算器。'));
  speech(1, question, true, 'question');
  const second = await request(question);
  assert.equal(second.input.清单[0].applicationOnly, true);
  assert.equal(second.input.清单[0].source, launch);
  // Replay the earlier mistaken text-only answer, then the clarification.
  second.resolve(proposal(edit(question, 'answer', [], 'add', '计算并回答')));
  await until(() => queue.next());
  assert.ok(queue.complete(queue.next(), '1+1等于2。'));
  speech(1, method, true, 'method');
  const third = await request(method);
  assert.equal(third.input.清单[1].kind, 'answer');
  assert.equal(third.input.清单[1].source, question);
  third.resolve(proposal(edit(method, 'act', [], 'add', '使用计算器计算')));
  await until(() => queue.next());
  assert.ok(queue.hold(queue.next(), prompt));
  speech(1, formula, true, 'formula');
  const last = await request(formula);
  assert.deepEqual(last.input.待答追问, [{ 要修订的目标: 'revise:G3', 用户原话: method, 刚才的追问: prompt }]);
  last.resolve(proposal(edit(formula, 'act', [], 'revise:G3', '在计算器里面计算1+1并读回结果')));
  await until(() => queue.next());
  const goal = queue.next();
  assert.equal(goal.id, 'G3');
  assert.equal(goal.kind, 'act');
  assert.deepEqual(goal.original, [formula]);
  assert.deepEqual(goal.clarification, { source: method, question: prompt });
  assert.ok(queue.complete(goal, '计算器显示 2'));
  queue.text('只回答问题');
  assert.equal((await request('只回答问题')).input.待答追问, undefined);
});

test('user holds and withdrawn questions cannot turn unrelated speech into a reply', async t => {
  const { queue, respond, request } = fixture(t);
  queue.text('帮我填写表格，再打开菜单');
  await respond('帮我填写表格，再打开菜单', edit('帮我填写表格', 'act'), edit('再打开菜单'));
  assert.ok(queue.hold(queue.next(), '姓名填什么？'));
  queue.text('取消填写，先别打开菜单');
  await respond('取消填写，先别打开菜单', control('cancel:G1', '取消填写'), control('hold:G2', '先别打开菜单'));
  queue.text('小明是谁？');
  const call = await request('小明是谁？');
  assert.equal(call.input.待答追问, undefined);
  assert.equal(queue.summary()[0].clarification, undefined);
  call.resolve(proposal(edit('小明是谁？', 'answer')));
  await until(() => queue.next());
  assert.equal(queue.next().kind, 'answer');
  assert.equal(queue.summary()[0].status, 'cancelled');
  assert.equal(queue.summary()[1].status, 'held');
});

test('a pending question can be put on explicit hold without automatically resuming on new details', async t => {
  const { queue, respond, request } = fixture(t);
  const source = '填写' + '甲'.repeat(513);
  queue.text(source);
  await respond(source, edit(source, 'act', [], 'add', '填写表格'));
  assert.ok(queue.hold(queue.next(), '填写哪一栏？'));
  queue.text('这项先放一放');
  const pause = await request('这项先放一放');
  assert.equal(Array.from(pause.input.待答追问[0].用户原话).length, 513);
  assert.equal(Array.from(pause.input.清单[0].source).length, 513);
  pause.resolve(proposal(control('hold:G1', '这项先放一放')));
  await until(() => queue.summary()[0].userHold);
  queue.text('填在备注栏');
  const update = await request('填在备注栏');
  assert.equal(update.input.待答追问, undefined);
  update.resolve(proposal(edit('填在备注栏', 'act', [], 'revise:G1', '填写表格备注栏')));
  await until(() => queue.summary()[0].text === '填写表格备注栏');
  assert.equal(queue.next(), null);
});

test('answering a question retains restrictions from an earlier voice segment', async t => {
  const { queue, speech, respond, request } = fixture(t);
  speech(1, '只用鼠标，未经确认不要', true, 'limit');
  await respond('只用鼠标，未经确认不要', control('ignore', '只用鼠标，未经确认不要'));
  speech(1, '点击菜单', true, 'menu');
  await respond('点击菜单', edit('点击菜单'));
  assert.ok(queue.hold(queue.next(), '哪个菜单？'));
  speech(1, '主页', true, 'target');
  const answer = await request('主页');
  assert.deepEqual(answer.input.待答追问[0].之前的限制, ['只用鼠标，未经确认不要\n点击菜单']);
  answer.resolve(proposal(edit('主页', 'navigate', [], 'revise:G1', '点击主页菜单')));
  await wait(0);
  assert.deepEqual(queue.next().clarification.original, ['只用鼠标，未经确认不要\n点击菜单']);
});

test('a trailing constraint cannot be added as a task without a kind, or dropped during correction', async t => {
  const { queue, request } = fixture(t);
  const scope = '只在当前窗口。';
  const input = '逐页检查，' + scope;
  queue.text(input);
  const call = await request(input);
  const variants = call.schema.properties.changes.items.anyOf;
  const goal = variants.find(item => item.properties.op.enum.includes('add'));
  assert.ok(!goal.properties.kind.enum.includes('none'));
  const other = variants.find(item => item.properties.op.enum.includes('ignore'));
  assert.deepEqual(other.properties.kind.enum, ['none']);
  assert.deepEqual(other.properties.task.enum, ['']);
  assert.equal(other.properties.requires.maxItems, 0);
  call.resolve(proposal(edit('逐页检查，'), control('add', scope)));
  const correction = await request(input);
  assert.match(correction.input.上次格式问题, /第2项 add/);
  assert.equal(queue.next(), null);
  correction.resolve(proposal(edit(input)));
  await until(() => queue.next());
  assert.deepEqual(queue.next().original, [input]);
  assert.equal(queue.summary().length, 1);
});

test('skipping the instruction prefix gives the semantic retry an exact position without passing protocol advice to the user', async t => {
  const { queue, request, respond, errors } = fixture(t);
  const input = '按次序完成：先打开列表，然后收起侧栏。只用鼠标。';
  queue.text(input);
  await respond(input, edit('先打开列表'), edit('然后收起侧栏。只用鼠标。'));
  const retry = await request(input);
  assert.match(retry.input.上次格式问题, /第1段 quote.*第1个字符/);
  assert.deepEqual(queue.summary(), []);
  retry.resolve(proposal(edit('按次序完成：先打开列表'), edit('收起侧栏。只用鼠标。')));
  await until(() => errors.length);
  assert.match(errors[0], /原话已保留/);
  assert.doesNotMatch(errors[0], /quote|复制|摘录/);
  assert.deepEqual(queue.summary(), []);
});

test('a reporting requirement cannot reuse words already assigned to the ongoing action', async t => {
  const { queue, request, respond } = fixture(t);
  const input = '逐页核对，告诉我结果。只看当前窗口。';
  queue.text(input);
  await respond(input, edit(input), edit('告诉我结果。', 'answer', ['G1']));
  const retry = await request(input);
  assert.match(retry.input.上次格式问题, /互不重叠/);
  assert.equal(queue.next(), null);
  retry.resolve(proposal(edit('逐页核对，'), edit('告诉我结果。', 'answer', ['G1']), control('ignore', '只看当前窗口。')));
  await until(() => queue.next());
  assert.deepEqual(queue.next().original, [input]);
  assert.equal(queue.complete(queue.next(), '核对完成'), true);
  assert.equal(queue.next().kind, 'answer');
});

test('one in-flight snapshot and one backlog can start navigation before the utterance finishes', async t => {
  const { queue, speech, request, respond, calls } = fixture(t);
  queue.transcript({ id: 'a', revision: 1, text: '', tail: '打开日历' });
  speech(2, '打开日历');
  const first = await request('打开日历');
  speech(3, '打开日历，写入');
  speech(4, '打开日历，写入材料');
  assert.equal(calls.length, 1);
  first.resolve(proposal(edit('打开日历')));
  const second = await request('，写入材料');
  const navigation = queue.next();
  assert.equal(navigation.confirmed, false);
  assert.equal(queue.valid(navigation), true);
  assert.equal(queue.canDispatch(navigation), false);
  second.resolve(proposal(edit('写入材料', 'act', ['G1'])));
  await wait(0);
  assert.equal(queue.summary().length, 1);
  assert.equal(queue.canDispatch(navigation), true);
  speech(5, '打开日历，写入材料，保存', true);
  assert.equal(speech(4, '打开日历'), false);
  assert.equal(speech(6, '打开日历，写入材料，保存', true), false);
  await respond('，写入材料，保存', edit('写入材料', 'act', ['G1']), edit('保存', 'act', ['G2']));
  assert.equal(queue.complete(navigation, '应用已打开'), true);
  const writing = queue.next();
  assert.equal(writing.confirmed, true);
  assert.deepEqual(writing.ranges, [{ id: 'a', start: 5, end: 9, revision: 5 }]);
  assert.equal(queue.complete(writing, '材料可见'), true);
  assert.equal(queue.complete(queue.next(), '已重开核对'), true);
  assert.equal(queue.next(), null);
  assert.equal(calls.length, 3);
});

test('a provisional ignore never strips a qualifier from a later command', async t => {
  const { queue, speech, respond } = fixture(t);
  speech(1, '不要');
  await respond('不要', control('ignore', '不要'));
  speech(2, '不要打开文件，只读标题', true);
  await respond('不要打开文件，只读标题', control('ignore', '不要'), edit('打开文件'), edit('只读标题', 'screen'));
  assert.equal(queue.next(), null);
  await respond('不要打开文件，只读标题', control('ignore', '不要打开文件'), edit('只读标题', 'screen'));
  assert.equal(queue.next().kind, 'screen');
  assert.deepEqual(queue.next().original, ['不要打开文件，只读标题']);
});

test('finalized qualifiers survive a VAD split while the next segment is already in flight', async t => {
  const { queue, speech, request } = fixture(t);
  speech(1, '未经确认不要', true);
  const first = await request('未经确认不要');
  speech(1, '打开文件', true, 'b');
  first.resolve(proposal(control('ignore', '未经确认不要')));
  const second = await request('打开文件');
  assert.equal(second.input.上句仅检查跨话段的限定与否定不作为新指令, '未经确认不要');
  second.resolve(proposal(edit('打开文件')));
  await until(() => queue.next());
  assert.deepEqual(queue.next().original, ['未经确认不要\n打开文件']);
});

test('a final unresolved fragment freezes existing input and subsequent additions', async t => {
  const { queue, speech, respond } = fixture(t);
  queue.text('展开');
  await respond('展开', edit('展开'));
  const old = queue.next();
  speech(1, '先别', true);
  await respond('先别', control('wait', '先别'));
  assert.equal(queue.canDispatch(old), false);
  speech(1, '，展开', true, 'b');
  await respond('先别，展开', control('wait', '先别'), edit('展开'));
  assert.equal(queue.next(), null);
  assert.equal(queue.summary().length, 1);
});

test('an unfinished addition cannot donate its id to later navigation', async t => {
  const { queue, speech, respond } = fixture(t);
  speech(1, '写入，展开，预览');
  await respond('写入，展开，预览', edit('写入', 'act'), edit('展开'), edit('预览', 'navigate', ['G1']));
  assert.deepEqual(queue.summary(), []);
  speech(2, '写入，展开，预览', true);
  await respond('写入，展开，预览', edit('写入', 'act'), edit('展开'), edit('预览', 'navigate', ['G1']));
  assert.equal(queue.next().text, '写入');
  assert.deepEqual(queue.summary()[2].requires, ['G1']);
});

test('extending an already consumed word invalidates its old action', async t => {
  const { queue, speech, respond } = fixture(t);
  speech(1, '打开视图四');
  await respond('打开视图四', edit('打开视图四'));
  const old = queue.next();
  speech(2, '打开视图四十', true);
  assert.equal(queue.canDispatch(old), false);
  await respond('打开视图四十', edit('打开视图四十', 'navigate', [], 'revise:G1'));
  assert.equal(queue.next().text, '打开视图四十');
  assert.equal(queue.canDispatch(old), false);
});

test('a later revision cannot resurrect an overwritten, discarded or aborted source', async t => {
  const { queue, speech, request, respond } = fixture(t);
  speech(1, '打开计算机');
  await respond('打开计算机', edit('打开计算机'));
  const old = queue.next();
  speech(2, '打开计算器');
  assert.equal(queue.valid(old), false);
  await respond('打开计算器', edit('打开计算器', 'navigate', [], 'revise:G1'));
  assert.equal(queue.next().text, '打开计算器');
  assert.equal(queue.summary().length, 1);
  speech(3, '打开计算器，展开菜单');
  const late = await request('，展开菜单');
  speech(4, '', true);
  assert.equal(late.signal.aborted, true);
  late.resolve(proposal(edit('展开菜单')));
  await until(() => !queue.pending());
  assert.equal(queue.next(), null);
  assert.equal(queue.summary()[0].status, 'cancelled');
  speech(5, '打开计算器', true);
  assert.equal(queue.next(), null);
});

test('revise invalidates dependent versions and preserves independent tasks and receipts', async t => {
  const { queue, speech, respond } = fixture(t);
  queue.text('输入三点，保存，打开日历');
  await respond('输入三点，保存，打开日历',
    edit('输入三点', 'act'), edit('保存', 'act', ['G1']), edit('打开日历'));
  const old = queue.next();
  speech(1, '');
  assert.equal(queue.valid(old), false);
  speech(2, '改为四点，先不要保存', true);
  await respond('改为四点，先不要保存',
    edit('改为四点', 'act', [], 'revise:G1', '输入四点'), control('hold:G2', '先不要保存'));
  assert.equal(queue.complete(old, '旧结果'), false);
  assert.deepEqual(queue.summary().map(g => g.version), [2, 2, 1]);
  assert.equal(queue.complete(queue.next(), '已写四点'), true);
  assert.equal(queue.next().text, '打开日历');
  assert.equal(queue.summary()[1].status, 'held');
  assert.equal(queue.summary()[0].fact, '已写四点');
});

test('a compound change is atomic, cannot invent a source or introduce a cycle', async t => {
  const { queue, respond, errors } = fixture(t);
  queue.text('打开菜单，读取编号');
  await respond('打开菜单，读取编号', edit('打开菜单'), edit('读取编号', 'screen', ['G1']));
  const before = queue.summary();
  queue.text('先取消，改为编辑');
  await respond('先取消，改为编辑', control('cancel:G2', '先取消'), edit('愿望'));
  await respond('先取消，改为编辑', edit('改为编辑', 'act'));
  assert.deepEqual(queue.summary(), before);
  assert.equal(errors.length, 1);
  assert.equal(queue.next(), null);
  queue.resume();
  await respond('先取消，改为编辑', edit('先取消，改为编辑', 'act', ['G2'], 'revise:G1'));
  await respond('先取消，改为编辑');
  assert.deepEqual(queue.summary(), before);
  assert.equal(errors.length, 2);
});

test('a short pause preserves an incomplete negation across utterances and source gaps', async t => {
  const { queue, speech, respond, notices } = fixture(t);
  queue.text('保存，继续播放');
  await respond('保存，继续播放', edit('保存', 'act'), edit('继续播放', 'act'));
  speech(1, '先不要，暂停播放', true);
  await respond('先不要，暂停播放', control('block', '先不要'), control('hold:G2', '暂停播放'));
  assert.equal(queue.next(), null);
  assert.equal(notices.length, 1);
  speech(1, '保存', true, 'b');
  await respond('先不要，保存', control('hold:G1', '先不要，保存'));
  assert.deepEqual(queue.summary().map(g => g.status), ['held', 'held']);
});

test('cancellation invalidates multiple dependencies; insertion preserves dependencies and order', async t => {
  const { queue, respond } = fixture(t);
  queue.text('读第一项，读第二项，合并结果，再打开列表');
  await respond('读第一项，读第二项，合并结果，再打开列表',
    edit('读第一项', 'screen'), edit('读第二项', 'screen'), edit('合并结果', 'answer', ['G1', 'G2']), edit('再打开列表'));
  const previous = queue.next();
  queue.text('先合并，取消第二项，先说刚做了什么');
  await respond('先合并，取消第二项，先说刚做了什么',
    control('reorder:G3', '先合并'), control('cancel:G2', '取消第二项'), edit('先说刚做了什么', 'history', [], 'prepend'));
  assert.equal(queue.next().kind, 'history');
  assert.equal(queue.complete(queue.next(), '尚未执行'), true);
  assert.equal(queue.complete(previous, '1'), true);
  assert.equal(queue.next().id, 'G4');
  assert.equal(queue.summary().find(g => g.id === 'G3').version, 2);
});

test('text during takeover is checked before resuming; late network callbacks cannot take control', async t => {
  const { queue, request, respond, calls, controls } = fixture(t);
  queue.text('打印');
  await respond('打印', edit('打印', 'act'));
  const old = queue.next();
  queue.text('新增一项');
  const inFlight = await request('新增一项');
  queue.pause();
  queue.text('先取消打印');
  inFlight.resolve(proposal(edit('新增一项')));
  await wait(5);
  assert.equal(queue.next(), null);
  assert.equal(calls.length, 2);
  queue.resume();
  assert.equal(queue.valid(old), false);
  await respond('新增一项先取消打印', edit('新增一项'), control('cancel:G1', '先取消打印'));
  assert.equal(queue.next().id, 'G2');
  queue.text('全部停止');
  await respond('全部停止', control('stop', '全部停止'));
  assert.deepEqual(controls, ['stop']);
  assert.equal(queue.next(), null);
  assert.equal(queue.text('晚到消息'), false);
});

test('network failures preserve unconsumed words, repeated commands have distinct source identities', async t => {
  const { queue, speech, request, respond, errors } = fixture(t);
  speech(1, '滚动一页', true);
  const first = await request('滚动一页');
  first.reject(new Error('offline'));
  await until(() => errors.length > 0);
  queue.resume();
  await respond('滚动一页', edit('滚动一页'));
  assert.equal(queue.complete(queue.next(), '下一页'), true);
  speech(1, '滚动一页', true, 'b');
  await respond('滚动一页', edit('滚动一页'));
  assert.equal(queue.next().id, 'G2');
});

test('a later correction blocks even a speculative plan from the same utterance', async t => {
  const { queue, speech, request, respond } = fixture(t);
  speech(1, '展开侧栏');
  await respond('展开侧栏', edit('展开侧栏'));
  const old = queue.next();
  speech(2, '展开侧栏，还是先别展开');
  assert.equal(queue.valid(old), true);
  assert.equal(queue.canDispatch(old), false);
  const update = await request('，还是先别展开');
  speech(3, '展开侧栏，还是先别展开', true);
  update.resolve(proposal(control('hold:G1', '还是先别展开')));
  const final = await request('，还是先别展开');
  assert.equal(queue.canDispatch(old), false);
  assert.equal(queue.summary()[0].status, 'ready');
  final.resolve(proposal(control('hold:G1', '还是先别展开')));
  await until(() => !queue.pending());
  assert.equal(queue.canDispatch(old), false);
  assert.equal(queue.summary()[0].status, 'held');
});

test('a later utterance can replace an interim hold with a revision of the original goal', async t => {
  const { queue, speech, respond } = fixture(t);
  speech(1, '输入三', true);
  await respond('输入三', edit('输入三', 'act'));
  const old = queue.next();
  speech(1, '先别输入', false, 'b');
  await respond('先别输入', control('hold:G1', '先别输入'));
  assert.equal(queue.next(), null);
  assert.equal(queue.complete(old, '过期'), false);
  speech(2, '改为输入四', true, 'b');
  await respond('改为输入四', edit('改为输入四', 'act', [], 'revise:G1', '输入四'));
  assert.equal(queue.next().text, '输入四');
  assert.equal(queue.canDispatch(queue.next()), true);
  assert.equal(queue.canDispatch(old), false);
});

test('an empty final releases a previous goal blocked by an interim cancellation', async t => {
  const { queue, speech, respond } = fixture(t);
  speech(1, '打开页面', true);
  await respond('打开页面', edit('打开页面'));
  speech(1, '取消', false, 'b');
  await respond('取消', control('cancel:G1', '取消'));
  assert.equal(queue.next(), null);
  speech(2, '', true, 'b');
  await until(() => !queue.pending());
  assert.equal(queue.next().text, '打开页面');
  assert.equal(queue.canDispatch(queue.next()), true);
});

test('an extended cancellation is reconciled as a complete phrase before dispatch', async t => {
  const { queue, speech, respond } = fixture(t);
  speech(1, '保存', true);
  await respond('保存', edit('保存', 'act'));
  speech(1, '取消', false, 'b');
  await respond('取消', control('cancel:G1', '取消'));
  assert.equal(queue.next(), null);
  speech(2, '取消不相关操作', true, 'b');
  await respond('取消不相关操作', control('ignore', '取消不相关操作'));
  assert.equal(queue.next().text, '保存');
  assert.equal(queue.canDispatch(queue.next()), true);
});

test('retracting an interim hold or cancellation releases the same utterance’s navigation', async t => {
  for (const op of ['hold:G1', 'cancel:G1']) {
    const { queue, speech, respond } = fixture(t);
    speech(1, '展开');
    await respond('展开', edit('展开'));
    speech(2, '展开，先停一下');
    await respond('，先停一下', control(op, '先停一下'));
    assert.equal(queue.next(), null);
    speech(3, '展开', true);
    await until(() => !queue.pending());
    assert.equal(queue.next().text, '展开');
    assert.equal(queue.canDispatch(queue.next()), true);
  }
});

for (const late of [false, true]) {
  test(`an interim pause arriving ${late ? 'after' : 'before'} the final correction cannot suppress it`, async t => {
    for (const attempted of [true, false]) {
      const { queue, request, respond, speech, controls } = fixture(t, { canRestate: () => !attempted });
      const prefix = '展开菜单，', cue = '等一下', rest = cue + '，第二步改成向下滚动';
      speech(1, prefix);
      await respond(prefix, edit(prefix));
      const old = queue.next();
      speech(2, prefix + cue);
      const interim = await request(cue);
      if (late) speech(3, prefix + rest, true);
      interim.resolve(proposal(control('pause', cue)));
      await wait(0);
      assert.deepEqual(controls, []);
      assert.equal(queue.next(), null);
      assert.equal(queue.canDispatch(old), false);
      assert.equal(queue.complete(old, '迟到结果'), false);
      if (!late) speech(3, prefix + rest, true);
      const first = attempted ? 'G1' : 'G2';
      await respond(attempted ? rest : prefix + rest, ...attempted ? [] : [edit(prefix)],
        edit(rest, 'navigate', [first], 'add', '向下滚动'));
      assert.equal(queue.next().id, first);
      assert.equal(queue.complete(queue.next(), '已展开'), true);
      assert.equal(queue.next().text, '向下滚动');
      assert.deepEqual(controls, []);
    }
  });
}

test('a provisional pause freezes inputs until a confirmed pause, while stop remains immediate', async t => {
  const { queue, speech, respond, controls } = fixture(t);
  queue.text('打开菜单');
  await respond('打开菜单', edit('打开菜单'));
  const old = queue.next();
  speech(1, '全部暂停');
  await respond('全部暂停', control('pause', '全部暂停'));
  assert.equal(queue.canDispatch(old), false);
  assert.deepEqual(controls, []);
  speech(2, '全部暂停', true);
  await respond('全部暂停', control('pause', '全部暂停'));
  assert.deepEqual(controls, ['pause']);
  assert.equal(queue.next(), null);
  queue.resume();
  await until(() => !queue.pending());
  assert.equal(queue.canDispatch(old), false);
  assert.equal(queue.canDispatch(queue.next()), true);
  speech(1, '全部停止', false, 'b');
  await respond('全部停止', control('stop', '全部停止'));
  assert.deepEqual(controls, ['pause', 'stop']);
  assert.equal(queue.next(), null);
});

test('only disputed, entirely unsent navigation may be regrouped from the final sentence', async t => {
  for (const attempted of [true, false]) {
    const { queue, request, respond, speech, controls } = fixture(t, { canRestate: () => !attempted });
    const prefix = '展开第一项，';
    const rest = '再选第二项，等一下，第二步改成展开第三项';
    speech(1, prefix);
    await respond(prefix, edit(prefix));
    const old = queue.next();
    queue.transcript({ id: 'a', revision: 2, text: prefix, tail: rest });
    queue.canDispatch(old);
    (await request(undefined)).resolve({ verdict: 'block' });
    await until(() => !queue.next());
    speech(3, prefix + rest, true);
    const first = attempted ? 'G1' : 'G2';
    await respond(attempted ? rest : prefix + rest, ...attempted ? [] : [edit(prefix)],
      edit(rest, 'navigate', [first], 'add', '展开第三项'));
    assert.equal(queue.next().id, first);
    assert.equal(queue.summary().length, 2);
    assert.equal(queue.valid(old), attempted);
    assert.equal(queue.complete(queue.next(), '已展开'), true);
    assert.equal(queue.next().text, '展开第三项');
    assert.deepEqual(controls, []);
    queue.text('全部暂停');
    await respond('全部暂停', control('pause', '全部暂停'));
    assert.deepEqual(controls, ['pause']);
    assert.equal(queue.next(), null);
  }
});

test('a provisional correction is reviewed in parallel and can revoke the flight', async t => {
  const { queue, speech, respond, request, calls } = fixture(t);
  speech(1, '展开侧栏');
  await respond('展开侧栏', edit('展开侧栏'));
  const plan = queue.next();
  for (const [index, tail] of ['，先', '，先别', '，先别展开了'].entries()) {
    queue.transcript({ id: 'a', revision: index + 2, text: '展开侧栏', tail });
  }
  await wait(5);
  assert.equal(calls.length, 1);
  assert.equal(queue.pending(), true);
  assert.equal(queue.valid(plan), true);
  assert.equal(queue.canDispatch(plan), true);
  const check = await request(undefined);
  assert.deepEqual(check.schema.required, ['verdict']);
  assert.equal(check.input.暂定尾部, '，先别展开了');
  check.resolve({ verdict: 'block' });
  await until(() => !queue.next());
  assert.equal(queue.complete(plan, '已展开'), false);
  assert.equal(queue.summary()[0].fact, undefined);
  speech(5, '展开侧栏，先别展开了', true);
  await respond('，先别展开了', control('cancel:G1', '先别展开了'));
  assert.equal(queue.summary()[0].status, 'cancelled');
  assert.equal(queue.next(), null);
});

test('finalizing the same provisional suffix reopens reconciliation before applying the correction', async t => {
  const { queue, speech, respond, request } = fixture(t);
  speech(1, '打开计算器');
  await respond('打开计算器', edit('打开计算器'));
  const goal = queue.next();
  queue.transcript({ id: 'a', revision: 2, text: '打开计算器', tail: '，等等别打开' });
  assert.equal(queue.canDispatch(goal), true);
  const check = await request(undefined);
  check.resolve({ verdict: 'block' });
  await until(() => !queue.next());
  queue.transcript({ id: 'a', revision: 3, text: '打开计算器', tail: '，等等别打开了' });
  assert.equal(queue.next(), null);
  queue.transcript({ id: 'a', revision: 4, text: '打开计算器，等等别打开了', final: true });
  await respond('，等等别打开了', control('cancel:G1', '等等别打开了'));
  assert.equal(queue.summary()[0].status, 'cancelled');
});

test('an unrelated final cannot release navigation stopped by another utterance’s suffix', async t => {
  const { queue, speech, request, respond } = fixture(t);
  speech(1, '打开计算器');
  await respond('打开计算器', edit('打开计算器', 'launch'));
  const plan = queue.next();
  queue.transcript({ id: 'a', revision: 2, text: '打开计算器', tail: '，等等' });
  assert.equal(queue.canDispatch(plan), true);
  (await request(undefined)).resolve({ verdict: 'block' });
  await until(() => !queue.next());
  speech(1, '今天星期几', true, 'b');
  await respond('今天星期几', edit('今天星期几', 'answer'));
  assert.equal(queue.next(), null);
  speech(3, '打开计算器，别打开了', true);
  await respond('，别打开了', control('cancel:G1', '别打开了'));
  assert.equal(queue.next().text, '今天星期几');
});

test('only the latest read-only suffix verdict can revoke an interim proposal', async t => {
  const { queue, speech, request, calls } = fixture(t);
  speech(1, '进入资料页');
  const original = await request('进入资料页');
  queue.transcript({ id: 'a', revision: 2, text: '进入资料页', tail: '，然后' });
  original.resolve(proposal(edit('进入资料页')));
  await until(() => queue.next());
  const plan = queue.next();
  assert.equal(queue.canDispatch(plan), true);
  const stale = await request(undefined);
  queue.transcript({ id: 'a', revision: 3, text: '进入资料页', tail: '，然后读编号' });
  stale.resolve({ verdict: 'block' });
  await wait(0);
  assert.equal(queue.canDispatch(plan), true);
  const latest = await request(undefined);
  assert.equal(latest.input.暂定尾部, '，然后读编号');
  latest.resolve({ verdict: 'clear' });
  await until(() => queue.canDispatch(plan));
  queue.transcript({ id: 'a', revision: 4, text: '进入资料页', tail: '，然后读编号' });
  assert.equal(queue.canDispatch(plan), true);
  assert.equal(queue.summary().length, 1);
  assert.equal(calls.length, 3);
});

test('an unresolved final correction revokes the flight and keeps the replacement pending', async t => {
  const { queue, speech, request, respond } = fixture(t);
  speech(1, '切换到右侧');
  await respond('切换到右侧', edit('切换到右侧'));
  const plan = queue.next();
  queue.transcript({ id: 'a', revision: 2, text: '切换到右侧', tail: '，不对改成' });
  assert.equal(queue.canDispatch(plan), true);
  (await request(undefined)).resolve({ verdict: 'block' });
  await until(() => !queue.next());
  speech(3, '切换到右侧，不对改成', true);
  await respond('，不对改成', control('wait', '不对改成'));
  assert.equal(queue.canDispatch(plan), false);
  speech(1, '左侧', true, 'b');
  await respond('，不对改成左侧', edit('不对改成左侧', 'navigate', [], 'revise:G1', '切换到左侧'));
  assert.equal(queue.next().text, '切换到左侧');
  assert.equal(queue.canDispatch(plan), false);
});

test('a suffix check cannot add tasks or delay the next stable correction', async t => {
  const { queue, speech, request, respond } = fixture(t);
  speech(1, '向下滚动');
  await respond('向下滚动', edit('向下滚动'));
  const plan = queue.next();
  queue.transcript({ id: 'a', revision: 2, text: '向下滚动', tail: '，打开文档' });
  assert.equal(queue.canDispatch(plan), true);
  const check = await request(undefined);
  check.resolve({ verdict: 'clear', changes: [edit('打开文档')] });
  await until(() => !queue.next());
  assert.equal(queue.summary().length, 1);
  speech(3, '向下滚动', true);
  await until(() => queue.canDispatch(plan));
  assert.equal(queue.complete(plan, '已滚动'), true);

  speech(1, '展开菜单', false, 'b');
  await respond('展开菜单', edit('展开菜单'));
  queue.transcript({ id: 'b', revision: 2, text: '展开菜单', tail: '，等等' });
  assert.equal(queue.canDispatch(queue.next()), true);
  const late = await request(undefined);
  speech(3, '展开菜单，取消', true, 'b');
  assert.equal(late.signal.aborted, true);
  await respond('，取消', control('cancel:G2', '取消'));
  late.resolve({ verdict: 'clear' });
  await wait(0);
  assert.equal(queue.next(), null);
});

test('a provider cannot turn a word split at the stable boundary into a click', async t => {
  const { queue, respond } = fixture(t);
  queue.transcript({ id: 'a', revision: 1, text: '点击右侧的', tail: '下拉箭头' });
  await respond('点击右侧的', edit('点击右侧的'));
  assert.equal(queue.next(), null);
  queue.transcript({ id: 'a', revision: 2, text: '点击右侧的下拉箭头，', tail: '然后告诉我' });
  await respond('点击右侧的下拉箭头，', edit('点击右侧的下拉箭头'));
  assert.equal(queue.canDispatch(queue.next()), true);
});

test('an unfinished correction keeps the proposed action unconsumed until the final words', async t => {
  const { queue, speech, respond } = fixture(t);
  speech(1, '展开侧栏，点击第一项，等等先改成');
  await respond('展开侧栏，点击第一项，等等先改成', edit('展开侧栏'), edit('点击第一项'), control('block', '等等先改成'));
  assert.equal(queue.next(), null);
  assert.deepEqual(queue.summary(), []);
  speech(2, '展开侧栏，点击第一项，等等先改成第二项', true);
  await respond('展开侧栏，点击第一项，等等先改成第二项',
    edit('展开侧栏'), edit('点击第一项，等等先改成第二项', 'navigate', ['G1'], 'add', '点击第二项'));
  assert.deepEqual(queue.summary().map(goal => goal.text), ['展开侧栏', '点击第二项']);
});

test('pause permanently revokes an old proposal despite identical goal ID and version', async t => {
  const { queue, respond } = fixture(t);
  queue.text('查看设置');
  await respond('查看设置', edit('查看设置'));
  const old = queue.next();
  queue.pause();
  queue.resume();
  await until(() => !queue.pending());
  assert.equal(queue.valid(old), false);
  assert.equal(queue.complete(old, '过期'), false);
  assert.equal(queue.canDispatch(queue.next()), true);
});

test('out-of-order and repeated snapshots never revive cancelled goals', async t => {
  const { queue, speech, respond, calls } = fixture(t);
  speech(2, '打开视图');
  await respond('打开视图', edit('打开视图'));
  const old = queue.next();
  speech(3, '打开视图，取消打开');
  await respond('，取消打开', control('cancel:G1', '取消打开'));
  assert.equal(queue.next(), null);
  assert.equal(queue.summary()[0].status, 'ready');
  assert.equal(queue.canDispatch(old), false);
  assert.equal(queue.complete(old, '已打开'), false);
  assert.equal(speech(1, '打开视图'), false);
  speech(4, '打开视图，取消打开。', true);
  await respond('，取消打开。', control('cancel:G1', '取消打开'));
  await until(() => !queue.pending());
  assert.equal(calls.length, 3);
  assert.equal(queue.summary()[0].status, 'cancelled');
  assert.equal(queue.next(), null);
});

test('a rewritten source while the model is busy cannot be applied even if abort is ignored', async t => {
  const { queue, speech, request, respond } = fixture(t);
  speech(1, '选中第六行');
  const old = await request('选中第六行');
  speech(2, '选中第九行', true);
  await respond('选中第九行', edit('选中第九行'));
  assert.equal(old.signal.aborted, true);
  old.resolve(proposal(edit('选中第六行')));
  await wait(0);
  assert.deepEqual(queue.summary().map(g => g.text), ['选中第九行']);
});

test('a delayed final cannot grant write authority to a proposal from an earlier partial', async t => {
  const { queue, speech, request, respond } = fixture(t);
  speech(1, '输入四');
  const first = await request('输入四');
  speech(2, '输入四十', true);
  first.resolve(proposal(edit('输入四', 'act')));
  await respond('输入四十', edit('输入四十', 'act'));
  assert.deepEqual(queue.summary().map(g => g.text), ['输入四十']);
});

test('an unfinished revision suspends the original write and retains the complete correcting phrase', async t => {
  const { queue, speech, request, respond } = fixture(t);
  queue.text('输入三');
  await respond('输入三', edit('输入三', 'act'));
  const old = queue.next();
  speech(1, '改成四');
  const partial = await request('改成四');
  speech(2, '改成四十', true);
  partial.resolve(proposal(edit('改成四', 'act', [], 'revise:G1', '输入四')));
  await respond('改成四十', control('wait', '改成四十'));
  assert.equal(queue.next(), null);
  assert.equal(queue.summary()[0].status, 'held');
  assert.equal(queue.summary()[0].text, '输入三');
  assert.equal(queue.canDispatch(old), false);
  speech(1, '个', true, 'b');
  await respond('改成四十个', edit('改成四十个', 'act', [], 'revise:G1', '输入四十个'));
  assert.equal(queue.next().text, '输入四十个');
  assert.equal(queue.canDispatch(old), false);
  assert.equal(queue.canDispatch(queue.next()), true);
});

test('a non-navigation revision requires final confirmation even at a clean word boundary', async t => {
  const { queue, speech, respond } = fixture(t);
  queue.text('输入三');
  await respond('输入三', edit('输入三', 'act'));
  speech(1, '改成四');
  await respond('改成四', edit('改成四', 'act', [], 'revise:G1', '输入四'));
  assert.equal(queue.next(), null);
  assert.equal(queue.summary()[0].text, '输入三');
  speech(2, '改成四', true);
  await respond('改成四', edit('改成四', 'act', [], 'revise:G1', '输入四'));
  assert.equal(queue.next().text, '输入四');
  assert.equal(queue.canDispatch(queue.next()), true);
});

test('the next stable revision extending a navigation target invalidates a late partial', async t => {
  const { queue, speech, request, respond } = fixture(t);
  speech(1, '打开视图四');
  const partial = await request('打开视图四');
  speech(2, '打开视图四十', true);
  partial.resolve(proposal(edit('打开视图四')));
  await respond('打开视图四十', edit('打开视图四十'));
  assert.deepEqual(queue.summary().map(goal => goal.text), ['打开视图四十']);
});

test('capacity rejects the entire patch and preserves the pending speech for reconciliation', async t => {
  const { queue, respond, errors } = fixture(t);
  const batch = Array.from({ length: 65 }, (_, i) => edit('目标' + i));
  const text = batch.map(row => row.quote).join('，');
  queue.text(text);
  await respond(text, ...batch);
  await respond(text, ...batch);
  assert.match(errors[0], /待办已满/u);
  assert.deepEqual(queue.summary(), []);
  queue.text('撤销最后一项');
  await respond(text + '撤销最后一项', ...batch.slice(0, 64), control('ignore', '目标64撤销最后一项'));
  assert.equal(queue.summary().length, 64);
});

test('rolling history trims old completions without losing a prerequisite or a held item', async t => {
  const { queue, respond } = fixture(t);
  const batch = Array.from({ length: 14 }, (_, i) => edit('目标' + i));
  batch.splice(1, 0, edit('依赖第一项', 'act', ['G1']));
  const text = batch.map(row => row.quote).join('，');
  queue.text(text);
  await respond(text, ...batch);
  assert.equal(queue.complete(queue.next(), '事实'), true);
  assert.equal(queue.hold(queue.next(), '等待回答'), true);
  while (queue.next()) assert.equal(queue.complete(queue.next(), '完成'), true);
  assert.equal(queue.summary().length, 12);
  assert.equal(queue.summary()[0].fact, '事实');
  queue.text('继续那一项');
  await respond('继续那一项', control('continue:G2', '继续那一项'));
  assert.equal(queue.complete(queue.next(), '完成'), true);
  assert.equal(queue.summary().length, 10);
  assert.equal(queue.summary().some(g => g.id === 'G1'), false);
});

test('pinned dependencies survive reordering and enter the archive in completion order when released', async t => {
  const { queue, respond } = fixture(t);
  const batch = [
    edit('打开文件'), edit('另存', 'act', ['G1']), edit('发送副本', 'act', ['G2'], 'prepend'),
    edit('先预览', 'navigate', [], 'prepend'),
    ...Array.from({ length: 12 }, (_, i) => edit('目标' + i)),
  ];
  const text = batch.map(row => row.quote).join('，');
  queue.text(text);
  await respond(text, ...batch);
  for (const id of ['G4', 'G1', 'G2']) {
    assert.equal(queue.next().id, id);
    assert.equal(queue.complete(queue.next(), '回执' + id), true);
  }
  assert.equal(queue.hold(queue.next(), '等收件人'), true);
  while (queue.next()) assert.equal(queue.complete(queue.next(), '完成'), true);
  const retained = queue.summary();
  assert.equal(retained.length, 13);
  assert.deepEqual(retained.slice(0, 3).map(g => g.id), ['G3', 'G1', 'G2']);
  assert.equal(retained[0].status, 'held');
  assert.equal(retained[1].fact, '回执G1');
  assert.deepEqual(queue.historySummary().map(g => g.id), ['G4', 'G5', 'G6']);
  queue.text('继续发送');
  await respond('继续发送', control('continue:G3', '继续发送'));
  assert.equal(queue.next().id, 'G3');
  assert.equal(queue.complete(queue.next(), '已发送'), true);
  assert.deepEqual(queue.historySummary().map(g => g.id), ['G4', 'G1', 'G2', 'G5', 'G6', 'G7']);
  assert.equal(queue.summary().length, 10);
});

test('read-only history is available for references but cannot be edited or used as a prerequisite', async t => {
  const { queue, request, respond, errors } = fixture(t);
  const batch = Array.from({ length: 12 }, (_, i) => edit('目标' + i));
  const text = batch.map(row => row.quote).join('，');
  queue.text(text);
  await respond(text, ...batch);
  queue.text('取消第二项');
  await respond('取消第二项', control('cancel:G2', '取消第二项'));
  const old = queue.next();
  while (queue.next()) assert.equal(queue.complete(queue.next(), '已读到“重新打开”'), true);
  const history = queue.historySummary();
  assert.deepEqual(history, [{ id: 'G1', text: '目标0', fact: '已读到“重新打开”' }]);
  history[0].text = '被外部改动';
  assert.equal(queue.complete(old, '过期回执'), false);
  queue.text('刚才做了什么');
  const call = await request('刚才做了什么');
  assert.equal(call.input.只读历史摘要[0].text, '目标0');
  assert.equal(call.input.清单.some(g => g.id === 'G1'), false);
  const variants = call.schema.properties.changes.items.anyOf;
  assert.ok(variants.every(item => !item.properties.op.enum.includes('revise:G1')));
  call.resolve(proposal(edit('刚才做了什么', 'act', [], 'revise:G1')));
  await respond('刚才做了什么', edit('刚才做了什么', 'act', ['G1']));
  assert.equal(errors.length, 1);
  assert.equal(queue.next(), null);
  queue.resume();
  await respond('刚才做了什么', edit('刚才做了什么', 'history'));
  assert.equal(queue.next().kind, 'history');
  assert.equal(queue.next().id, 'G13');
});

test('history bounds apply even with a legacy profile, many goals and long Unicode facts', async t => {
  const { queue, respond } = fixture(t, { profile: 'continuous' });
  async function finishBatch(long) {
    const batch = Array.from({ length: 40 }, (_, i) => {
      const quote = '目标' + i;
      return edit(quote, 'navigate', [], 'add', long ? '📄'.repeat(100) : quote);
    });
    const text = batch.map(row => row.quote).join('，');
    queue.text(text);
    await respond(text, ...batch);
    while (queue.next()) assert.equal(queue.complete(queue.next(), long ? '🔎'.repeat(500) : '完成'), true);
  }
  await finishBatch(false);
  assert.equal(queue.summary().length, 10);
  assert.equal(queue.historySummary().length, 24);
  assert.equal(queue.historySummary()[0].id, 'G7');
  await finishBatch(true);
  const history = queue.historySummary();
  assert.ok(JSON.stringify(history).length <= 2400);
  assert.deepEqual(history.at(-1), { id: 'G70', text: '📄'.repeat(63) + '…', fact: '🔎'.repeat(127) + '…' });
  assert.equal(queue.summary()[0].fact, '🔎'.repeat(500));
  queue.close();
  assert.deepEqual(queue.historySummary(), []);
  assert.deepEqual(queue.summary(), []);
});

test('only explicit independent work can borrow a waiting goal, without preempting an active step', async t => {
  const { queue, respond } = fixture(t);
  const text = '等状态变化，读回结果，整理文档，等的时候先去数文件，告诉我数量';
  queue.text(text);
  await respond(text, edit('等状态变化', 'act'), edit('读回结果', 'screen', ['fact:G1']),
    edit('整理文档', 'act'), edit('等的时候先去数文件', 'act', [], 'independent'),
    edit('告诉我数量', 'answer', ['fact:G4']));
  const owner = queue.next();
  assert.equal(queue.canDefer(owner), true);
  assert.equal(queue.defer(owner, ''), false);
  assert.equal(queue.defer(owner, '原窗口中的状态变为已就绪', 1), true);
  assert.equal(queue.canDispatch(owner), false);
  const other = queue.next();
  assert.equal(other.id, 'G4');
  assert.equal(queue.canDefer(other), false);
  await wait(25);
  assert.equal(queue.canDispatch(other), true);
  assert.equal(queue.complete(other, '42 个'), true);
  const resumed = queue.next();
  assert.equal(resumed.id, owner.id);
  assert.equal(resumed.waitingFor, '原窗口中的状态变为已就绪');
  assert.equal(queue.canDispatch(owner), false);
  assert.equal(queue.canDefer(resumed), false);
  assert.equal(queue.complete(resumed, '已就绪'), true);
  assert.deepEqual(queue.next().factSources, ['G1']);
  const remaining = [];
  while (queue.next()) {
    remaining.push(queue.next().id);
    queue.complete(queue.next(), '已完成');
  }
  assert.deepEqual(remaining, ['G2', 'G3', 'G5']);
});

test('a wait deadline wakes the host without new speech after early completion or a pause', async t => {
  const changes = [];
  const { queue, respond, calls } = fixture(t, { onChange: () => changes.push(queue.next()?.id) });
  queue.text('等刷新，期间查看目录');
  await respond('等刷新，期间查看目录', edit('等刷新', 'act'), edit('期间查看目录', 'navigate', [], 'independent'));
  assert.equal(queue.defer(queue.next(), '刷新结束', 80), true);
  const before = queue.next();
  queue.pause();
  assert.equal(queue.next(), null);
  assert.equal(queue.complete(before, '旧回执'), false);
  queue.resume();
  await until(() => !queue.pending());
  assert.equal(queue.next().id, 'G2');
  queue.complete(queue.next(), '已查看');
  await until(() => changes.at(-1) === 'G1');
  assert.equal(queue.next().waitingFor, '刷新结束');
  assert.equal(calls.length, 1);
});

test('a revised wait cannot return to its old condition or release a cancelled input', async t => {
  const { queue, respond } = fixture(t);
  queue.text('等甲，期间先打开设置');
  await respond('等甲，期间先打开设置', edit('等甲', 'act'), edit('期间先打开设置', 'navigate', [], 'independent'));
  const owner = queue.next();
  assert.equal(queue.defer(owner, '甲就绪', 1000), true);
  const other = queue.next();
  queue.text('改为等乙，取消设置');
  assert.equal(queue.canDispatch(other), false);
  await respond('改为等乙，取消设置', edit('改为等乙', 'act', [], 'revise:G1'), control('cancel:G2', '取消设置'));
  assert.equal(queue.next().text, '改为等乙');
  assert.equal(queue.next().waitingFor, undefined);
  assert.equal(queue.canDispatch(owner), false);
  assert.equal(queue.complete(other, '过期'), false);
  assert.equal(queue.canDefer(queue.next()), false);
});

test('only ready independent work can enter a wait and a disconnect revokes its scheduled wake', async t => {
  const connection = new AbortController();
  const changes = [];
  const { queue, respond } = fixture(t, {
    signal: connection.signal,
    onChange: () => changes.push(queue.next()?.id),
  });
  queue.text('等刷新，期间读标题，再查文档');
  await respond('等刷新，期间读标题，再查文档', edit('等刷新', 'act'),
    edit('期间读标题', 'screen', [], 'independent'), edit('再查文档', 'act', ['fact:G2'], 'independent'));
  assert.equal(queue.defer(queue.next(), '刷新结束', 150), true);
  assert.equal(queue.next().id, 'G2');
  queue.complete(queue.next(), '标题');
  assert.equal(queue.next().id, 'G3');
  queue.complete(queue.next(), '已查看文档');
  assert.equal(queue.next(), null);
  queue.text('然后打印，等的时候可以查看目录');
  await respond('然后打印，等的时候可以查看目录', edit('然后打印', 'act'),
    edit('等的时候可以查看目录', 'navigate', [], 'independent'));
  assert.equal(queue.next().id, 'G5');
  queue.complete(queue.next(), '已查看目录');
  assert.equal(queue.next(), null);
  connection.abort();
  const count = changes.length;
  await wait(180);
  assert.equal(changes.length, count);
  assert.deepEqual(queue.summary(), []);
});

test('defer stays off for ordinary additions, unconfirmed speech, or a read-only screen question', async t => {
  const { queue, speech, respond } = fixture(t);
  queue.text('当前是什么状态，等待时去查看文件');
  await respond('当前是什么状态，等待时去查看文件', edit('当前是什么状态', 'screen'),
    edit('等待时去查看文件', 'act', [], 'independent'));
  assert.equal(queue.defer(queue.next(), '加载中'), false);
  queue.complete(queue.next(), '处理中');
  queue.complete(queue.next(), '已查看');
  speech(1, '展开，期间先看别处，');
  await respond('展开，期间先看别处，', edit('展开'), edit('期间先看别处', 'navigate', [], 'independent'));
  assert.equal(queue.canDefer(queue.next()), false);
  speech(2, '展开，之后再返回', true);
  await respond('，之后再返回', edit('之后再返回'));
  assert.equal(queue.canDefer(queue.next()), false);
});

test('correcting completed evidence creates a new goal and atomically rebinds unfinished consumers', async t => {
  const { queue, respond, request } = fixture(t);
  queue.text('读数，照抄，保存，打开日历');
  await respond('读数，照抄，保存，打开日历', edit('读数', 'screen'), edit('照抄', 'act', ['fact:G1']),
    edit('保存', 'act', ['G2']), edit('打开日历'));
  queue.complete(queue.next(), '七');
  const old = queue.next();
  queue.text('我说的是第三行的数字');
  const call = await request('我说的是第三行的数字');
  const allowed = call.schema.properties.changes.items.anyOf.flatMap(item => item.properties.op.enum);
  assert.equal(allowed.includes('correct:G1'), true);
  assert.equal(allowed.includes('correct:G2'), false);
  call.resolve(proposal(edit('我说的是第三行的数字', 'screen', [], 'correct:G1', '读第三行数字')));
  await until(() => queue.next()?.corrects === 'G1');
  const correction = queue.next();
  assert.deepEqual(correction.requires, ['G1']);
  assert.equal(correction.id, 'G5');
  assert.equal(queue.complete(old, '旧数字'), false);
  const goals = Object.fromEntries(queue.summary().map(goal => [goal.id, goal]));
  assert.equal(goals.G1.fact, '七');
  assert.equal(goals.G1.status, 'done');
  assert.deepEqual(goals.G2.factSources, ['G5']);
  assert.deepEqual(goals.G2.requiredVersions, { G5: 1 });
  assert.deepEqual([goals.G2.version, goals.G3.version, goals.G4.version], [2, 2, 1]);
  queue.complete(correction, '八');
  assert.equal(queue.next().id, 'G2');
  assert.deepEqual(queue.next().requires, ['G5']);
});

test('a correction after a completed write requires rechecking the effect instead of repeating it', async t => {
  const { queue, respond } = fixture(t);
  queue.text('读编号，填草稿，提交');
  await respond('读编号，填草稿，提交', edit('读编号', 'screen'), edit('填草稿', 'act', ['fact:G1']),
    edit('提交', 'act', ['G2']));
  queue.complete(queue.next(), '编号 010');
  queue.complete(queue.next(), '已填 010');
  queue.text('编号改成下一行的');
  await respond('编号改成下一行的', edit('编号改成下一行的', 'screen', [], 'correct:G1'));
  assert.equal(queue.next().id, 'G4');
  queue.complete(queue.next(), '编号 011');
  const submit = queue.next();
  assert.equal(submit.id, 'G3');
  assert.deepEqual(submit.requires, ['G2', 'G4']);
  assert.deepEqual(submit.recheckSources, ['G2']);
  assert.equal(queue.summary().find(row => row.id === 'G2').fact, '已填 010');
});

test('cancelling a correction blocks its consumers until the same result gets a new correction', async t => {
  const { queue, respond } = fixture(t);
  const input = '读编号，填编号，保存';
  queue.text(input);
  await respond(input, edit('读编号', 'screen'), edit('填编号', 'act', ['fact:G1']), edit('保存', 'act', ['G2']));
  queue.complete(queue.next(), '旧值');
  queue.text('改为第二组');
  await respond('改为第二组', edit('改为第二组', 'screen', [], 'correct:G1'));
  const stale = queue.next();
  queue.text('取消这次纠正');
  await respond('取消这次纠正', control('cancel:G4', '取消这次纠正'));
  assert.equal(queue.next(), null);
  assert.equal(queue.complete(stale, '不该采用的值'), false);
  const cancelled = queue.summary().find(goal => goal.id === 'G2');
  assert.deepEqual(cancelled.requires, ['G4']);
  assert.match(cancelled.reason, /前置任务已取消/);
  queue.text('改为第三组');
  await respond('改为第三组', edit('改为第三组', 'screen', [], 'correct:G1'));
  assert.equal(queue.next().id, 'G5');
  queue.complete(queue.next(), '新值');
  const consumer = queue.next();
  assert.equal(consumer.id, 'G2');
  assert.equal(consumer.version, cancelled.version + 1);
  assert.deepEqual(consumer.requires, ['G5']);
  assert.deepEqual(consumer.factSources, ['G5']);
  assert.deepEqual(consumer.requiredVersions, { G5: 1 });
  queue.complete(consumer, '新值已填');
  assert.equal(queue.next().id, 'G3');
  assert.deepEqual(queue.next().requiredVersions, { G2: consumer.version });
  assert.equal(queue.summary().find(goal => goal.id === 'G4').status, 'cancelled');
});

test('a later correction repairs its own cancelled branch without reviving unrelated cancelled inputs', async t => {
  const { queue, respond } = fixture(t);
  const input = '读编号，填编号，核对录入，另读标题，念标题';
  queue.text(input);
  await respond(input, edit('读编号', 'screen'), edit('填编号', 'act', ['fact:G1']),
    edit('核对录入', 'act', ['fact:G2']), edit('另读标题', 'screen'), edit('念标题', 'answer', ['fact:G4']));
  queue.complete(queue.next(), '010');
  queue.complete(queue.next(), '已填 010');
  queue.text('编号改用第二组');
  await respond('编号改用第二组', edit('编号改用第二组', 'screen', [], 'correct:G1'));
  queue.complete(queue.next(), '020');
  queue.text('再改为第三组');
  await respond('再改为第三组', edit('再改为第三组', 'screen', [], 'correct:G6'));
  queue.text('取消第三组，取消读标题');
  await respond('取消第三组，取消读标题', control('cancel:G7', '取消第三组'), control('cancel:G4', '取消读标题'));
  assert.equal(queue.next(), null);
  queue.text('改为第四组');
  await respond('改为第四组', edit('改为第四组', 'screen', [], 'correct:G6'));
  assert.equal(queue.next().id, 'G8');
  queue.complete(queue.next(), '040');
  const review = queue.next();
  assert.deepEqual(review.requires, ['G2', 'G8']);
  assert.deepEqual(review.factSources, ['G8']);
  assert.deepEqual(review.recheckSources, ['G2']);
  queue.complete(review, '已核对');
  assert.equal(queue.next(), null);
  assert.deepEqual(queue.summary().find(row => row.id === 'G5').requires, ['G4']);
});

test('successive corrections keep old write receipts and bind only the newest values alongside other facts', async t => {
  const { queue, respond } = fixture(t);
  const input = '读编号，填编号，读标题，念出编号和标题';
  queue.text(input);
  await respond(input, edit('读编号', 'screen'), edit('填编号', 'act', ['fact:G1']), edit('读标题', 'screen'),
    edit('念出编号和标题', 'answer', ['fact:G2', 'fact:G3']));
  queue.complete(queue.next(), '010');
  queue.complete(queue.next(), '已填 010');
  queue.complete(queue.next(), '标题');
  for (const [source, replacement, text] of [['G1', 'G5', '改成下一行的编号'], ['G5', 'G6', '再改成最后一行']]) {
    queue.text(text);
    await respond(text, edit(text, 'screen', ['G2'], 'correct:' + source));
    const correction = queue.next();
    assert.equal(correction.id, replacement);
    assert.deepEqual(correction.requires, ['G2', source]);
    assert.deepEqual(correction.recheckSources, ['G2']);
    queue.complete(correction, replacement + ' 的新编号');
    const report = queue.next();
    assert.equal(report.id, 'G4');
    assert.deepEqual(report.requires, ['G2', 'G3', replacement]);
    assert.deepEqual(report.recheckSources, ['G2']);
    assert.deepEqual(report.factSources, ['G3', replacement]);
    assert.equal(report.requiredVersions[replacement], correction.version);
    assert.equal(queue.summary().find(goal => goal.id === 'G2').fact, '已填 010');
  }
});

test('an unfinished correction freezes dispatch and a cyclic replacement rejects the entire patch', async t => {
  const { queue, respond, speech, errors } = fixture(t);
  queue.text('读取，填入');
  await respond('读取，填入', edit('读取', 'screen'), edit('填入', 'act', ['fact:G1']));
  queue.complete(queue.next(), '十');
  const before = queue.summary();
  speech(1, '还是改为');
  await respond('还是改为', edit('还是改为', 'navigate', [], 'correct:G1'));
  assert.equal(queue.next(), null);
  speech(2, '还是改为另一个', true);
  await respond('还是改为另一个', edit('还是改为另一个', 'screen', ['G2'], 'correct:G1'));
  await respond('还是改为另一个', edit('还是改为另一个', 'screen', ['fact:G99'], 'correct:G1'));
  assert.equal(errors.length, 1);
  assert.deepEqual(queue.summary(), before);
});

test('disabling the task graph retains the original semantic protocol and order', async t => {
  const { queue, respond, request } = fixture(t, { taskGraph: false });
  queue.text('打开页面');
  await respond('打开页面', edit('打开页面'));
  queue.complete(queue.next(), '已打开');
  queue.text('等待，去查看文件');
  const call = await request('等待，去查看文件');
  const allowed = call.schema.properties.changes.items.anyOf.flatMap(item => item.properties.op.enum);
  assert.equal(allowed.includes('independent'), false);
  assert.equal(allowed.includes('correct:G1'), false);
  call.resolve(proposal(edit('等待', 'act', ['G1']), edit('去查看文件')));
  await until(() => queue.next());
  assert.equal(queue.canDefer(queue.next()), false);
  assert.equal(queue.next().requiredVersions, undefined);
});
