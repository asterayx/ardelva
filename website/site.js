// Clickable local scripts. No microphone, search, model or account APIs.
const $ = s => document.querySelector(s);
const en = document.documentElement.lang === 'en';
const tr = pair => pair[en ? 1 : 0];
const t = (zh, english) => en ? english : zh;
const language = $('#language'), other = new URL(language.href), current = new URL(location.href);
const fresh = () => ({ created: false, recorded: false, minutes: false, inPlan: false, web: false, internal: false, concept: false, shared: false, points: '', generatedPoints: '', editing: false, done: [false, false] });
const states = { meeting: fresh(), research: fresh() };
const flags = ['created','recorded','minutes','inPlan','web','internal','concept','shared'];
let scenario = current.searchParams.get('scenario') === 'research' ? 'research' : 'meeting';
let mode = ['notes','assistant','plan'].includes(current.searchParams.get('mode')) ? current.searchParams.get('mode') : 'notes';
let agentOpen = current.searchParams.get('agent') === '1';
for (const flag of flags) states[scenario][flag] = current.searchParams.get(flag) === '1';
if (/^[01]{2}$/.test(current.searchParams.get('done') ?? '')) states[scenario].done = [...current.searchParams.get('done')].map(v => v === '1');
// One-time same-tab language handoff. Typed points never enter a URL or request.
try {
  const handoff = JSON.parse(sessionStorage.getItem('ardelva-demo-handoff') || 'null');
  sessionStorage.removeItem('ardelva-demo-handoff');
  if (handoff && Date.now() - handoff.at < 60000) for (const id of ['meeting','research']) {
    const saved = handoff.states?.[id]; if (!saved) continue;
    for (const key of flags) states[id][key] = saved[key] === true;
    for (const key of ['points','generatedPoints']) if (typeof saved[key] === 'string') states[id][key] = saved[key].slice(0,1200);
    if (Array.isArray(saved.done)) states[id].done = [saved.done[0] === true, saved.done[1] === true];
  }
} catch { /* Storage may be unavailable. Keep the public sample state. */ }
// Normalize unsupported deep links so no action can bypass its inputs.
for (const s of Object.values(states)) {
  s.minutes = s.minutes && s.created && s.recorded;
  s.inPlan = s.inPlan && s.minutes;
  s.web = s.web && s.recorded; s.internal = s.internal && s.web; s.concept = s.concept && s.internal;
}
let timer, recordingId = null, recordingPosition = 0, cardOpener;
const node = (parent, tag, content, className) => { const el = document.createElement(tag); if (content != null) el.textContent = content; if (className) el.className = className; parent.append(el); return el; };
function button(parent, title, callback, attrs = {}) { const b = node(parent,'button',title); b.type = 'button'; for (const [key,value] of Object.entries(attrs)) b.setAttribute(key,value); b.addEventListener('click',callback); return b; }
function section(parent, heading, body) { node(parent,'h3',heading); node(parent,'p',body); }
function title() { return scenario === 'meeting' ? t('项目周会','Project meeting') : states.research.concept ? t('项目决策卡 · 产品构想','Project decision card · Product concept') : t('灵感随记','Voice ideas'); }
function status(message) { $('#demo-status').textContent = message; }
function syncLanguage() {
  other.search = ''; other.searchParams.set('scenario',scenario); other.searchParams.set('mode',mode); other.searchParams.set('agent',agentOpen ? '1' : '0');
  const s = states[scenario]; for (const key of flags) if (s[key]) other.searchParams.set(key,'1');
  other.searchParams.set('done',s.done.map(Number).join('')); language.href = other.href;
}
function closeCard() { $('#inline-card').hidden = true; if (cardOpener?.isConnected) cardOpener.focus(); }
function card(heading, body, action) {
  cardOpener = document.activeElement; const el = $('#inline-card'); el.replaceChildren(); el.hidden = false;
  node(el,'h3',heading); node(el,'p',body);
  if (action) button(el,action.label,() => { action.run(); closeCard(); });
  button(el,t('关闭','Close'),closeCard).focus();
}
$('#inline-card').addEventListener('keydown',e => { if (e.key === 'Escape') closeCard(); });
function showSource(kind) {
  const src = demoScripts.research[kind];
  card(tr(src.title), tr(src.sources[0]) + '\n' + tr(src.sources[1]) + '\n\n' + tr(src.sources[2]) + '\n' + tr(src.sources[3]));
}
function showRecording() { card(t('原始录音转写 · 示例','Original transcript · Sample'),tr(demoScripts[scenario].recording)); }
function pauseRecording() {
  clearInterval(timer); timer = undefined;
  if (recordingId) { status(t('录音回放已暂停，可继续','Playback paused; you can resume')); $('.demo-record-status').textContent = t('录音已暂停 · 可继续','Recording paused · Resume when ready'); }
}
function startRecording() {
  const s = states[scenario];
  if (scenario === 'meeting' && !s.created) return;
  if (s.recorded) return showRecording();
  if (timer) { pauseRecording(); renderControls(); return; }
  if (recordingId !== scenario) { recordingId = scenario; recordingPosition = 0; }
  const id = scenario, words = tr(demoScripts[id].recording);
  $('#recording-view').hidden = false; $('#live-transcript').textContent = words.slice(0,recordingPosition);
  $('.demo-record-status').textContent = t('● 正在录音 · 模拟转写','● Recording · Simulated transcript');
  timer = setInterval(() => {
    recordingPosition += en ? 24 : 9;
    $('#live-transcript').textContent = words.slice(0,recordingPosition);
    if (recordingPosition >= words.length) {
      clearInterval(timer); timer = undefined; recordingId = null; recordingPosition = 0; states[id].recorded = true;
      if (id === 'research') agentOpen = true;
      render(); status(id === 'meeting' ? t('录音完成。结合手输要点生成纪要。','Recording complete. Combine it with your typed points.') : t('灵感已记录，助手已打开。先做外部搜索。','Idea captured; assistant opened. Start with external search.'));
    }
  },160);
  renderControls();
}
function renderControls() {
  const el = $('#capture-controls'); el.replaceChildren(); const s = states[scenario];
  if (scenario === 'meeting' && !s.created) {
    node(el,'p',t('项目：知识助手试点。新建一篇会议纪要，边录音边记重点。','Project: knowledge-assistant pilot. Create meeting notes, then record while typing key points.'),'note-callout');
    button(el,t('＋ 新建会议纪要','＋ New meeting notes'),() => { s.created = true; render(); },{'id':'new-meeting'}); return;
  }
  const label = s.recorded ? t('查看录音','View recording') : timer ? t('暂停录音','Pause recording') : recordingId === scenario ? t('继续录音','Resume recording') : scenario === 'meeting' ? t('● 启动录音','● Start recording') : t('● 录音输入灵感','● Record an idea');
  button(el,label,startRecording,{'id':'record-button','aria-pressed':String(!!timer)});
  if (scenario === 'meeting') {
    button(el,t('模板：项目周会','Template: Project meeting'),() => card(t('项目周会模板','Project meeting template'),t('议题 → 讨论（录音 + 手输重点）→ 结论（含负责人、截止日和 todo）。生成后可将结论中的 todo 加入计划。','Agenda → Discussion (recording + typed points) → Conclusions (owners, due dates and todos). Add the resulting todos to Plan.')),{'id':'meeting-template'});
    const generate = button(el,s.minutes ? t('重新生成纪要','Regenerate minutes') : t('结合要点生成纪要','Generate minutes with key points'),generateMinutes,{'id':'generate-minutes'});
    generate.disabled = !s.recorded || !!timer;
    if (s.minutes) button(el,s.inPlan ? t('查看计划任务','View tasks in Plan') : t('todo 加入计划','Add todos to Plan'),() => { if (s.inPlan) { mode = 'plan'; agentOpen = false; render(); } else addToPlan(); },{'id':'toolbar-plan'}).disabled = s.generatedPoints !== s.points.trim();
    if (s.minutes) button(el,s.editing ? t('收起要点','Hide key points') : t('编辑手输要点','Edit typed points'),() => { s.editing = !s.editing; renderNote(); },{'id':'edit-points'});
  }
}
function generateMinutes() {
  const s = states.meeting; if (!s.created || !s.recorded || timer) return;
  s.minutes = true; s.generatedPoints = s.points.trim(); s.editing = false;
  render(); $('.demo-editor').scrollTop = 0;
  status(t('已按模板合并录音和手输要点，结论中生成 2 项 todo','Recording and typed points combined; 2 todos generated in Conclusions'));
}
function addToPlan() {
  const s = states.meeting; if (!s.minutes || s.generatedPoints !== s.points.trim()) return;
  s.inPlan = true; renderNote(); syncLanguage(); status(t('2 项 todo 已加入计划；再次点击不会重复创建','2 todos added to Plan; repeated clicks do not duplicate tasks'));
}
function renderTasks(target) {
  const el = $(target); el.replaceChildren(); const s = states.meeting;
  if (!s.minutes || (target === '#plan-tasks' && !s.inPlan)) {
    if (target === '#plan-tasks') node(el,'p',t('还没有加入的任务。回到纪要，把结论中的 todo 加入计划。','No tasks added yet. Open the minutes and add the conclusion todos to Plan.'),'note-callout'); return;
  }
  if (target === '#task-list') node(el,'h4',t('结论中的 todo','Todos from the conclusions'));
  demoScripts.meeting.tasks.forEach((task,i) => {
    const label = node(el,'label',null,'demo-task'), input = document.createElement('input');
    input.type = 'checkbox'; input.checked = s.done[i]; input.dataset.task = String(i); label.append(input); node(label,'span',tr(task));
    input.addEventListener('change',() => {
      s.done[i] = input.checked; document.querySelectorAll(`[data-task="${i}"]`).forEach(el => { el.checked = s.done[i]; });
      status(t('任务已更新 · 完成 ','Tasks updated · Complete ') + s.done.filter(Boolean).length + ' / 2'); syncLanguage();
    });
  });
}
function renderNote() {
  const s = states[scenario], el = $('#note-content'); el.replaceChildren(); $('#note-actions').replaceChildren(); $('#task-list').replaceChildren();
  $('#note-title').textContent = title();
  $('#note-meta').textContent = scenario === 'meeting' ? t('2026 年 12 月 14 日 · 林夏、陈宇','14 December 2026 · Lin, Chen') : t('产品研究 / 灵感','Product research / Ideas');
  if (s.shared) $('#note-meta').textContent += t(' · 项目组可读',' · Shared with project team');
  renderControls();
  $('#meeting-input').hidden = scenario !== 'meeting' || !s.created || (s.minutes && !s.editing);
  // Keep the same textarea node while recording so typing, selection and IME are not interrupted.
  if ($('#manual-points').value !== states.meeting.points) $('#manual-points').value = states.meeting.points;
  $('#recording-view').hidden = !s.recorded && recordingId !== scenario;
  if (s.recorded) { $('#live-transcript').textContent = tr(demoScripts[scenario].recording); $('.demo-record-status').textContent = t('录音已完成 · 示例转写','Recording complete · Sample transcript'); }
  if (s.minutes || s.concept) $('#recording-view').hidden = true;
  if (scenario === 'meeting') {
    if (s.minutes) {
      section(el,t('议题','Agenda'),t('知识助手试点：产品范围、权限验证和任务分工。','Knowledge-assistant pilot: scope, permission validation and assignments.'));
      section(el,t('讨论','Discussion'),tr(demoScripts.meeting.discussion));
      if (s.generatedPoints) { node(el,'h4',t('手输重点','Typed key points')); node(el,'p',s.generatedPoints); }
      section(el,t('结论','Conclusions'),tr(demoScripts.meeting.conclusion));
      if (s.generatedPoints) node(el,'p',t('执行时同时遵循手输要点：','Also apply the typed requirements: ') + s.generatedPoints,'note-callout');
      renderTasks('#task-list');
      const add = button($('#note-actions'),s.inPlan ? t('已加入计划 · 2 项','Added to Plan · 2 tasks') : t('将 2 项 todo 加入计划','Add 2 todos to Plan'),addToPlan,{'id':'add-to-plan'});
      add.disabled = s.generatedPoints !== s.points.trim();
      if (s.inPlan) button($('#note-actions'),t('查看计划中的任务 →','View tasks in Plan →'),() => { mode = 'plan'; agentOpen = false; render(); },{'id':'view-plan'});
      if (s.generatedPoints !== s.points.trim()) node($('#note-actions'),'p',t('要点已修改，请重新生成纪要。','Key points changed. Regenerate the minutes.'),'note-callout');
    }
  } else {
    if (!s.recorded) node(el,'p',t('灵感来了，点「录音输入灵感」。录音完成后，笔记助理会自动打开。','An idea just arrived. Click “Record an idea”; the note assistant opens when recording completes.'),'note-callout');
    if (s.concept) for (const [head,body] of demoScripts.research.sections) section(el,tr(head),tr(body));
    else if (s.recorded) node(el,'p',t('灵感已保留。先搜索外部市场，再检索内部能力，合成产品构想。','Idea saved. Research the market, search internal capabilities, then synthesize the product concept.'),'note-callout');
    if (s.web) button(el,t('↗ 外部搜索资料','↗ External research'),() => showSource('external'),{class:'note-source'});
    if (s.internal) button(el,t('↗ 内部知识库资料','↗ Company knowledge sources'),() => showSource('internal'),{class:'note-source'});
  }
  renderTasks('#plan-tasks');
  const cal = $('#calendar-content'); cal.replaceChildren();
  node(cal,'p',t('任务来自「项目周会」的结论。勾选状态会回到纪要；截止日期不会自动占用日历时段。','Tasks come from the project meeting conclusions. Completion syncs to the minutes; due dates do not reserve calendar time.'),'note-callout');
}
$('#manual-points').addEventListener('input',e => {
  states.meeting.points = e.target.value;
  if (states.meeting.minutes) { const add = $('#add-to-plan'); if (add) add.disabled = states.meeting.generatedPoints !== states.meeting.points.trim(); }
  status(states.meeting.minutes ? t('要点已修改，请重新生成纪要','Key points changed; regenerate the minutes') : t('手输要点已保留在当前页面','Typed points retained on this page'));
});
$('#fill-points').addEventListener('click',() => { states.meeting.points = tr(demoScripts.meeting.sampleNotes); $('#manual-points').value = states.meeting.points; $('#manual-points').dispatchEvent(new Event('input')); $('#manual-points').focus(); });
function message(parent, text, user = false) { node(node(parent,'div',null,user ? 'demo-message user' : 'demo-message'),'p',text); }
function renderChat() {
  const chat = $('#demo-chat'); chat.replaceChildren(); const s = states[scenario];
  if (scenario === 'meeting') {
    message(chat,s.minutes ? t('已合并录音与手输要点，按项目周会模板生成纪要。结论中的 todo 可以加入计划并持续跟踪。','Recording and typed points are combined in the project meeting template. Add the conclusion todos to Plan and track them there.') : t('新建纪要后可边录音边手输重点。录音完成，再结合两份输入生成纪要。','Create meeting notes, record while typing key points, then generate minutes from both inputs.'));
  } else {
    if (s.recorded) message(chat,tr(demoScripts.research.recording),true);
    message(chat,t('先用通用产品词搜索外部市场，再检索企业现状。两份依据齐备后，生成产品概念、市场现状、MVP计划和任务分解。','Search the external market with generic product terms, then company knowledge. Combine both into a concept, market landscape, MVP plan and task breakdown.'));
    for (const [flag,kind] of [['web','external'],['internal','internal']]) if (s[flag]) {
      message(chat,tr(demoScripts.research[kind].title),true);
      const m = node(chat,'div',null,'demo-message'); node(m,'small',t('搜索完成 · 预设示例资料','Search complete · Scripted sample sources')); node(m,'p',tr(demoScripts.research[kind].answer));
      button(m,t('查看搜索资料 ↗','View search sources ↗'),() => showSource(kind),{'data-source':kind});
    }
    if (s.concept) message(chat,t('已结合语音灵感、外部市场线索和内部能力，写入四部分产品构想。可在笔记中查看并下载。','Combined your voice idea, market signals and internal capabilities into four sections. Review the concept in the note or download it.'));
  }
  chat.scrollTop = chat.scrollHeight;
}
function researchAction(action) {
  const s = states.research;
  if (action === 'web' && s.recorded) s.web = true;
  else if (action === 'internal' && s.web) s.internal = true;
  else if (action === 'concept' && s.internal) s.concept = true;
  else return;
  renderNote(); renderChat(); renderSuggestions(); syncLanguage();
  if (action === 'concept') $('.demo-editor').scrollTop = 0;
  status(action === 'concept' ? t('产品构想已写入笔记 · 4 个部分','Product concept written to the note · 4 sections') : t('搜索结果已显示在助理中 · 示例资料','Search results shown in assistant · Sample sources'));
}
function renderSuggestions() {
  const el = $('#demo-suggestions'); el.replaceChildren(); const s = states[scenario];
  if (scenario === 'research') {
    for (const [action,label,enabled] of [['web',t('外部搜索','External search'),s.recorded],['internal',t('内部搜索','Internal search'),s.web],['concept',t('合成产品构想','Synthesize concept'),s.internal]]) {
      const b = button(el,label,() => researchAction(action),{'data-action':action,'aria-pressed':String(s[action])}); b.disabled = !enabled;
    }
  } else {
    const b = button(el,t('结合要点生成纪要','Generate minutes with points'),generateMinutes,{'data-action':'minutes'}); b.disabled = !s.recorded || !s.created || !!timer;
    if (s.minutes) button(el,t('todo 加入计划','Add todos to Plan'),addToPlan,{'data-action':'plan'}).disabled = s.generatedPoints !== s.points.trim();
  }
  $('#demo-mic').disabled = scenario === 'meeting' && !s.created;
  $('#compose-hint').textContent = t('点击控件体验 · 录音与搜索均为模拟','Click to try · Recording and search are simulated');
}
function render() {
  $('#inline-card').hidden = true;
  document.querySelectorAll('[data-scenario]').forEach(b => b.setAttribute('aria-pressed',String(b.dataset.scenario === scenario)));
  document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed',String(b.dataset.mode === mode)));
  $('#demo-breadcrumb').textContent = mode === 'plan' ? t('计划 / 任务','Plan / Tasks') : t('知识库 / ','Knowledge / ') + title();
  $('#note-view').hidden = mode === 'plan'; $('#plan-view').hidden = mode !== 'plan';
  $('.demo-agent').hidden = !agentOpen; $('.demo-body').classList.toggle('agent-closed',!agentOpen); $('#toggle-assistant').setAttribute('aria-pressed',String(agentOpen));
  renderNote(); renderChat(); renderSuggestions(); syncLanguage();
  $('#export-demo').disabled = scenario === 'meeting' ? !states.meeting.created : !states.research.recorded;
  $('#share-demo').disabled = $('#export-demo').disabled;
}
function leaveRecording() { pauseRecording(); recordingId = null; recordingPosition = 0; }
document.querySelectorAll('[data-scenario]').forEach(b => b.addEventListener('click',() => { leaveRecording(); scenario = b.dataset.scenario; mode = 'notes'; agentOpen = scenario === 'research' && states.research.recorded; render(); $('.demo-editor').scrollTop = 0; }));
document.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click',() => { pauseRecording(); mode = b.dataset.mode; if (mode === 'assistant') agentOpen = true; if (mode === 'plan') { scenario = 'meeting'; agentOpen = false; } render(); }));
$('#toggle-assistant').addEventListener('click',() => { agentOpen = !agentOpen; render(); });
$('#demo-mic').addEventListener('click',startRecording);
$('#reset-demo').addEventListener('click',() => { leaveRecording(); states[scenario] = fresh(); mode = 'notes'; agentOpen = false; render(); status(t('当前场景已重置','Current scenario reset')); });
$('#share-demo').addEventListener('click',() => card(t('分享给项目组','Share with project team'),t('项目组成员可读当前笔记。这里只更新演示状态，不发送消息。','Project team members can read this note. Only demo state changes; no message is sent.'),{label:t('确认分享','Confirm sharing'),run:() => { states[scenario].shared = true; renderNote(); syncLanguage(); status(t('已分享给项目组 · 演示状态','Shared with project team · Demo state')); }}));
$('#export-demo').addEventListener('click',() => {
  const s = states[scenario], content = ['# '+title(),t('虚构演示资料','Fictional demo material')];
  if (s.recorded) content.push('## '+t('原始录音转写','Original recording transcript'),tr(demoScripts[scenario].recording));
  if (scenario === 'meeting' && !s.minutes && s.points) content.push('## '+t('手输要点','Typed points'),s.points);
  for (const el of $('#note-content').children) if (el.tagName !== 'BUTTON') content.push((el.tagName === 'H3' ? '## ' : el.tagName === 'H4' ? '### ' : '') + el.textContent);
  if (scenario === 'meeting' && s.minutes) content.push('## '+t('结论中的 todo','Todos from the conclusions'),...demoScripts.meeting.tasks.map((task,i) => `- [${s.done[i] ? 'x' : ' '}] ${tr(task)}`),s.inPlan ? t('已加入计划','Added to Plan') : t('尚未加入计划','Not added to Plan yet'));
  const url = URL.createObjectURL(new Blob([content.join('\n\n')+'\n'],{type:'text/markdown;charset=utf-8'}));
  const a = document.createElement('a'); a.href = url; a.download = `ardelva-${scenario}-demo.md`; a.click(); setTimeout(() => URL.revokeObjectURL(url),1000);
});
function updateSection() { const target = document.getElementById(location.hash.slice(1)); if (target instanceof HTMLDetailsElement) target.open = true; other.hash = target ? location.hash : ''; syncLanguage(); }
window.addEventListener('hashchange',updateSection); window.addEventListener('pagehide',pauseRecording);
$('a[href="#private"]').addEventListener('click',() => { $('#private').open = true; });
language.addEventListener('click',() => {
  try { sessionStorage.setItem('ardelva-demo-handoff',JSON.stringify({at:Date.now(),states})); } catch { /* Continue without typed-point handoff. */ }
  const question = [...document.querySelectorAll('details[open]')].find(el => { const r = el.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 80; });
  other.hash = question?.id ? '#'+question.id : '#demo'; syncLanguage();
});
render(); updateSection(); status(t('点「新建会议纪要」开始，或打开「灵感随记」','Create meeting notes to begin, or open Voice ideas'));
