import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestedFollowupChannel, revisesFollowup } from './followup-channel.mjs';

test('a desktop user can explicitly request a report by WeChat or on the desktop', () => {
  for (const text of [
    '帮我跟进这个项目的任务，完成后发到我微信上。', '完成后发微信', '结果发到我微信上', '在微信上提醒我',
    '微信通知我', '通过微信汇报', '任务完成后给我发个微信', '做完微信告诉我', '好了发我微信',
    '完成了给我发微信', '完成后发到我微信', '跟进官网项目，最后把结果发送到我的微信。',
    '生成文件，完事后微信通知我一下', '不要用桌面通知，改成微信提醒。', '跟进任务，完成后通过微信提醒我',
    '跟进「官网」完成后给我发一下微信', '任务完成后在微信上给我发个消息。', '通过微信把结果发给我',
    '完成后直接发微信', '任务完成后发消息到我的微信', '完成后在微信发消息给我', '不要桌面，改成微信',
    'Send me the results on WeChat when done.', 'Please notify me via WeChat!', 'When done, send the result to my WeChat.',
    'Send me a WeChat notification.', "Message me via WeChat once it's done.",
  ]) assert.equal(requestedFollowupChannel(text, 'follow'), 'wechat', text);
  for (const text of ['改成桌面提醒', '完成后在桌面通知我', '提醒方式切到桌面通知', 'Notify me on desktop.', 'Use desktop notifications.']) {
    assert.equal(requestedFollowupChannel(text, 'follow'), 'desktop', text);
  }
});

test('cancellation can never authorize subscribing to the cancelled channel', () => {
  for (const text of ['取消微信提醒', '关闭微信通知', '取消微信的提醒', 'Cancel WeChat notifications.']) {
    assert.equal(requestedFollowupChannel(text), 'wechat', text);
    assert.equal(requestedFollowupChannel(text, 'cancel'), 'wechat', text);
    assert.equal(requestedFollowupChannel(text, 'follow'), undefined, text);
  }
  const switchToDesktop = '取消微信提醒，改成桌面提醒';
  assert.equal(requestedFollowupChannel(switchToDesktop, 'follow'), 'desktop');
  assert.equal(requestedFollowupChannel(switchToDesktop, 'cancel'), 'wechat');
});

test('withdrawn consent overrides earlier channel choices without consuming directory clarifications', () => {
  for (const text of [
    '请勿通过微信提醒我', '我不希望完成后发微信', '我没有让你完成后发微信', '完成后发微信，不对，别发微信',
    '完成后发微信，不用了', '完成后发微信，算了', '完成后发微信，取消', '完成后发微信，改发邮件',
    '完成后发微信。还是不要提醒我了', '完成后通过微信通知我，取消微信提醒', '完成后发微信，取消微信', 'Notify me via WeChat. Actually, do not send.',
  ]) {
    assert.equal(requestedFollowupChannel(text, 'follow'), undefined, text);
    assert.equal(revisesFollowup(text), true, text);
  }
  for (const text of ['不需要微信', '不用微信了', '改为桌面通知', '取消跟进', '改成微信', 'Switch to desktop notifications']) {
    assert.equal(revisesFollowup(text), true, text);
  }
  for (const text of ['就在桌面上建', '就在桌面上建，不用新建文件夹', '桌面下的项目', '第二个文件夹', 'Use my desktop folder']) {
    assert.equal(revisesFollowup(text), false, text);
  }
});

test('mentions, quoted examples, unrelated recipients and files do not authorize a follow-up', () => {
  for (const text of [
    '帮我跟进这个项目', '微信支付开发完成后告诉我', '开发微信通知功能', '查看一下微信项目',
    '不要发微信', '完成后别通过微信提醒我', '如果我说“完成后发微信”，会怎么样？', '能不能微信通知我？',
    '消息原文“请跟进，完成后发微信，结果写入报告”。', '能否完成后发微信', '不能通过微信通知我', '我没说要微信通知我',
    '评估一下，完成后发微信', '把「微信通知我」翻译成英文', '> 完成后发微信', '\x60\x60\x60\n微信通知我\n\x60\x60\x60',
    '把文件发我微信', '把桌面的 report.pdf 发到我微信上', '把测试结果发微信给同事', '发到小李的微信',
    '请在微信群里通知我', '通过微信提醒我，在桌面提醒我', 'Do not notify me via WeChat.',
    'Send a file to my WeChat.', 'Tell Jane via WeChat.', 'What would notify me via WeChat?',
    "He said 'after the task, notify me via WeChat, thanks'.",
  ]) assert.equal(requestedFollowupChannel(text), undefined, text);
});
