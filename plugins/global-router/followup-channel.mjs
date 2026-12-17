// A channel suggested by Marina needs matching words in the user's request.
// Only a notification or a result can be routed here. Files have their own tool.
const negative = /不(?:要|需|用|必|想|再|能|发|通过|在|希望)|没(?:有)?(?:说|让|要求)|勿|别|无需|无须|禁止|暂不|\b(?:never|no|not|don['’]t|without|avoid)\b/iu;
const discussion = /\?|[吗呢]\s*$|是否|能不能|能否|怎么|如何|假设|例如|比如|讨论|评估|举例|翻译|解释|示例|\b(?:how|whether|example|explain|translate|discuss)\b/iu;
const otherTarget = /他人|别人|朋友|客户|同事|群聊|微信群|文件|附件|图片|照片|文档|\.[a-z0-9]{2,5}\b|\b(?:file|attachment|photo|document|group|team)\b/iu;
const cancel = /取消|关闭|停止|撤销|\b(?:cancel|disable|stop|unsubscribe)\b/iu;
const channelName = /微信|桌面|\b(?:weixin|wechat|desktop)\b/iu;
const notification = /通知|提醒|跟进|发(?:送)?消息|汇报|回报|别发|不要发|\b(?:notify|notifications?|alerts?|remind|follow[ -]up|send|message)\b/iu;
const retraction = /^(?:(?:还是|先)?(?:算了|不用了?|不要了?|不需要了?|取消|撤销|别发了?)|(?:改发|改用|改成|换成)(?:邮件|邮箱|短信|钉钉|飞书)|never mind|cancel|no need|use (?:email|sms) instead)$/iu;

function withdrawsNotice(clause) {
  return retraction.test(clause.trim()) || (negative.test(clause) || cancel.test(clause)) && notification.test(clause);
}

export function revisesFollowup(text) {
  // A directory clarification such as “就在桌面上建” preserves the held choice.
  if (requestedFollowupChannel(text)) return true;
  return text.split(/[，,。；;！!\n]/u).some(clause => {
    const withdrawn = negative.test(clause) || cancel.test(clause);
    if (channelName.test(clause)) return withdrawn || notification.test(clause);
    return withdrawsNotice(clause);
  });
}

function asksForNotification(before, after, channel) {
  if (/^(?:请|还是|就)?(?:改成|改为|换成|切到|switch to)$/iu.test(before) && /^(?:吧|即可)?$/u.test(after)) return true;
  if (/^(?:上|里|端)?(?:通知|提醒|告诉|告知|汇报给|发消息给|发给|发|回)我(?:一下|一声|进度|结果)?$/u.test(after)) return true;
  if (/^(?:上|里)?(?:把|将)?(?:结果|进度|摘要)(?:发给|告诉|汇报给)我$/u.test(after)) return true;
  const viaChannel = /(?:^|后|完|了|好|请|用|通过|在|从|改成|改为|换成|切到|取消|关闭|停止|撤销|给我)$/u;
  if (viaChannel.test(before) && /^(?:上|里|端|的)?(?:给我)?(?:汇报|回报|提醒|通知|发(?:送)?(?:个|条)?消息)(?:一下|进度|结果)?$/u.test(after)) return true;
  const sendToMe = /(?:^|后|完|了|好|请|给我|直接|结果|进度|报告|摘要|消息|总结)(?:发(?:送)?|推送)(?:一下|个|条|一条|消息)?(?:给|到|至)?(?:我的?)?$/u;
  if (channel === 'wechat' && sendToMe.test(before) && /^(?:上|里|给我|消息|通知我|提醒我)?$/u.test(after)) return true;

  const delivery = /\b(?:on|via|to|through)(?: my)?$/iu;
  const when = /^(?:(?:when|once|after) (?:it's |the task is )?(?:done|finished|complete|completed))?$/iu;
  if (delivery.test(before) && when.test(after)) {
    const request = before.replace(delivery, '').trimEnd();
    return /\b(?:notify|alert|ping|message|update|remind) me$/iu.test(request)
      || /\bsend (?:me )?(?:the |a )?(?:results?|report|summary|updates?|progress|status|notifications?)$/iu.test(request);
  }
  return /\b(?:enable|disable|cancel|stop|use|switch to|send me a)$/iu.test(before)
    && /^(?:notifications?|alerts?|reminders?|updates?)$/iu.test(after);
}

export function requestedFollowupChannel(text, action) {
  if (!channelName.test(text)) return;
  const choices = new Set();
  const declined = new Set();
  let cancellation;
  const plain = text.normalize('NFKC').replace(/\x60{3}[\s\S]*?\x60{3}/gu, ' ')
    .replace(/“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"|(?<!\w)'[^']*'|\x60[^\x60]*\x60/gu, '…');
  for (const sentence of plain.split(/[。!\n]|(?<=\?)|\.(?:\s|$)/u)) {
    if (discussion.test(sentence) || /^\s*>/u.test(sentence)) continue;
    for (const clause of sentence.split(/[,;]/u)) {
      if (otherTarget.test(clause) || /["“”‘’「」\x60]/u.test(clause)) continue;
      const match = channelName.exec(clause);
      if (!match) {
        if (withdrawsNotice(clause)) choices.clear();
        continue;
      }
      const channel = /桌面|desktop/iu.test(match[0]) ? 'desktop' : 'wechat';
      if (negative.test(clause)) {
        declined.add(channel);
        continue;
      }
      const before = clause.slice(0, match.index).trim();
      const after = clause.slice(match.index + match[0].length).trim();
      if (cancel.test(clause)) {
        if (!after || notification.test(clause)) cancellation = channel;
      } else if (asksForNotification(before, after, channel)) choices.add(channel);
    }
  }
  if (action === 'cancel') return cancellation;
  if (!action && !choices.size) return cancellation;
  const [choice] = choices;
  if (choices.size === 1 && choice !== cancellation && !declined.has(choice)) return choice;
}
