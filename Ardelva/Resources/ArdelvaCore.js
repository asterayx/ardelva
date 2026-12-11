(function(){function e(e){return e.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm,``).replace(/`[^`\n]*`/g,``)}function t(e){let t=e.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);return t?[t[1],e.slice(t[0].length)]:[``,e]}function n(n){let[r,i]=t(n),a=new Set,o=r.match(/^tags:\s*\[(.*)\]\s*$/m)?.[1];o&&o.split(`,`).forEach(e=>l(e));let s=r.match(/^tags:\s*\n((?:\s*-\s*.+\n?)+)/m)?.[1];s&&s.split(`
`).forEach(e=>l(e.replace(/^\s*-\s*/,``)));let c=r.match(/^tags:[ \t]*([^\[\s].*)$/m)?.[1];c&&c.split(/[,\s]+/).forEach(e=>l(e));for(let t of e(i).matchAll(/(?:^|[\s(（，,。])#(?!(?=[0-9A-Fa-f]{0,7}\d)(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})(?![\p{L}\p{N}_\-/]))([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/gu))l(t[1]);return[...a];function l(e){let t=e.trim().replace(/^["'#]+|["']+$/g,``);t&&!/^\d+$/.test(t)&&a.add(t)}}var r={due:[`📅`,`📆`,`🗓`],scheduled:[`⏳`,`⌛`],start:[`🛫`],done:[`✅`],created:[`➕`],cancelled:[`❌`]},i={due:`📅`,scheduled:`⏳`,start:`🛫`,done:`✅`,created:`➕`,cancelled:`❌`},a=[[`🔺`,`highest`],[`⏫`,`high`],[`🔼`,`medium`],[`🔽`,`low`],[`⏬`,`lowest`]],o={highest:`🔺`,high:`⏫`,medium:`🔼`,low:`🔽`,lowest:`⏬`},s={highest:0,high:1,medium:2,none:3,low:4,lowest:5},c=[...Object.values(r).flat(),...a.map(([e])=>e),`🔁`].map(e=>e.replace(/[.*+?^${}()|[\]\\]/g,`\\$&`)).join(`|`),l=/^(\s*)(?:[-*+]|\d+[.)]) \[(.)\](?: (.*))?$/,u=`\\uFE0F?`,d=Object.keys(r).map(e=>[e,RegExp(`(?:^|\\s)(?:${r[e].join(`|`)})${u}\\s*(\\d{4}-\\d{2}-\\d{2})`,`u`)]),f=RegExp(`(?:^|\\s)(${a.map(([e])=>e).join(`|`)})${u}(?=\\s|$)`,`u`),p=RegExp(`(?:^|\\s)🔁${u}\\s*(.*?)(?=\\s+(?:${c})|\\s+\\^[A-Za-z0-9-]+\\s*$|\\s*$)`,`u`),m=/\s\^([A-Za-z0-9-]+)\s*$/;function h(e,t=0){let r=l.exec(e);if(!r)return null;let i=r[3]??``,o={line:t,raw:e,indent:r[1],status:r[2],done:r[2]===`x`||r[2]===`X`,cancelled:r[2]===`-`,text:``,due:null,scheduled:null,start:null,doneDate:null,created:null,cancelledDate:null,priority:null,recurrence:null,blockId:null,tags:[]},s=m.exec(i);s&&(o.blockId=s[1],i=i.slice(0,s.index));let c=e=>{let t=e.exec(i);return t&&(i=i.slice(0,t.index)+` `+i.slice(t.index+t[0].length)),t},u=c(p);u&&(o.recurrence=u[1].trim()||null);for(let[e,t]of d){let n=c(t);if(!n)continue;let r=n[1];e===`due`?o.due=r:e===`scheduled`?o.scheduled=r:e===`start`?o.start=r:e===`done`?o.doneDate=r:e===`created`?o.created=r:o.cancelledDate=r}let h=c(f);return h&&(o.priority=a.find(([e])=>e===h[1])[1]),o.text=i.replace(/\s+/g,` `).trim(),o.tags=n(o.text),o}function g(e){let t=e.split(`
`),n=[],r=0;if(t[0]?.trimEnd()===`---`){let e=t.findIndex((e,t)=>t>0&&e.trimEnd()===`---`);e>0&&(r=e+1)}let i=null;for(;r<t.length;r++){let e=t[r],a=/^\s*(```+|~~~+)/.exec(e)?.[1];if(i){a&&a[0]===i[0]&&a.length>=i.length&&(i=null);continue}if(a){i=a;continue}let o=h(e.replace(/\r$/,``),r);o&&n.push(o)}return n}function _(e,t,n){let a=RegExp(`\\s?(?:${r[t].join(`|`)})${u}\\s*\\d{4}-\\d{2}-\\d{2}`,`u`);return a.test(e)?n?e.replace(a,e=>e.replace(/\d{4}-\d{2}-\d{2}/,n)):e.replace(a,``):n?v(e,`${i[t]} ${n}`):e}function ee(e,t){let n=RegExp(`\\s?(?:${a.map(([e])=>e).join(`|`)})${u}(?=\\s|$)`,`u`),r=e.replace(n,``);return t?v(r,o[t]):r}function v(e,t){let n=m.exec(e),r=n?e.slice(0,n.index):e.replace(/\s+$/,``),i=n?e.slice(n.index):``;return r+(/\[.\]$/.test(r)||!/\s$/.test(r)?` `:``)+t+i}function y(e,t){return e.replace(/^(\s*(?:[-*+]|\d+[.)]) \[).(\])/,`$1${t}$2`)}function te(e,t,n){let r=e.split(`
`),i=r[t]?.endsWith(`\r`)?`\r`:``,a=(r[t]??``).replace(/\r$/,``),o=h(a,t);if(!o)return null;if(o.status===` `||o.status===`/`){let e=_(y(a,`x`),`done`,n),s=0;if(o.recurrence){let e=se(o,n);e&&(r.splice(t,0,e+i),s=1)}return r[t+s]=e+i,{text:r.join(`
`),inserted:s}}return r[t]=_(_(y(a,` `),`done`,null),`cancelled`,null)+i,{text:r.join(`
`),inserted:0}}function ne(e,t,n,r){let i=e.split(`
`),a=i[t]?.endsWith(`\r`)?`\r`:``,o=(i[t]??``).replace(/\r$/,``);return h(o)?(i[t]=_(o,n,r)+a,i.join(`
`)):null}var b=864e5,x=e=>Date.UTC(+e.slice(0,4),e.slice(5,7)-1,+e.slice(8,10)),re=e=>new Date(e).toISOString().slice(0,10),S=(e,t)=>re(x(e)+t*b),C=e=>new Date(x(e)).getUTCDay(),w=(e,t)=>new Date(Date.UTC(e,t+1,0)).getUTCDate(),T=[`sunday`,`monday`,`tuesday`,`wednesday`,`thursday`,`friday`,`saturday`],ie={日:0,天:0,一:1,二:2,三:3,四:4,五:5,六:6},ae={一:1,两:2,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10};function oe(e){let t=e.trim().toLowerCase().replace(/\s+/g,` `),n=!1;/\s*when done$/.test(t)&&(n=!0,t=t.replace(/\s*when done$/,``)),/\s*完成后$/.test(t)&&(n=!0,t=t.replace(/\s*完成后$/,``));let r={weekdays:null,monthDay:null,whenDone:n},i=/^every (?:(\d+) )?(day|week|month|year)s?(?: on (.+))?$/.exec(t);if(i){let e=Math.max(1,Number(i[1]??1)),t=i[2],n=i[3]?.trim();if(!n)return{unit:t,interval:e,...r};if(t===`week`){let i=n.split(/\s*(?:,|and)\s*/).map(e=>T.findIndex(t=>t.startsWith(e.slice(0,3)))).filter(e=>e>=0);return i.length?{unit:t,interval:e,...r,weekdays:[...new Set(i)].sort()}:null}if(t===`month`){if(/^the last( day)?$/.test(n))return{unit:t,interval:e,...r,monthDay:-1};let i=/^the (\d{1,2})(?:st|nd|rd|th)?$/.exec(n);return i&&+i[1]>=1&&+i[1]<=31?{unit:t,interval:e,...r,monthDay:+i[1]}:null}return null}if(t===`every weekday`)return{unit:`week`,interval:1,...r,weekdays:[1,2,3,4,5]};if(i=/^every ((?:sun|mon|tue|wed|thu|fri|sat)[a-z]*(?:\s*(?:,|and)\s*(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*)*)$/.exec(t),i){let e=i[1].split(/\s*(?:,|and)\s*/).map(e=>T.findIndex(t=>t.startsWith(e.slice(0,3))));return{unit:`week`,interval:1,...r,weekdays:[...new Set(e)].sort()}}if(t=t.replace(/\s/g,``),t===`工作日`||t===`每个工作日`||t===`每工作日`)return{unit:`week`,interval:1,...r,weekdays:[1,2,3,4,5]};if(i=/^每(\d+|[一两二三四五六七八九十])?个?(天|日|周|星期|礼拜|月|年)(.*)$/.exec(t),!i)return null;let a=i[1]?ae[i[1]]??Number(i[1]):1,o=i[2]===`天`||i[2]===`日`?`day`:i[2]===`月`?`month`:i[2]===`年`?`year`:`week`,s=i[3];if(!s)return{unit:o,interval:a,...r};if(o===`week`){let e=[...s.replace(/^[的]/,``).replace(/[周星期礼拜、，,和及]/g,``)].map(e=>ie[e]).filter(e=>e!==void 0);return e.length?{unit:o,interval:a,...r,weekdays:[...new Set(e)].sort()}:null}if(o===`month`){if(/^(的)?最后一天$/.test(s))return{unit:o,interval:a,...r,monthDay:-1};let e=/^(?:的)?(\d{1,2})(?:号|日)$/.exec(s);return e&&+e[1]>=1&&+e[1]<=31?{unit:o,interval:a,...r,monthDay:+e[1]}:null}return null}function E(e,t){if(e.unit===`day`)return S(t,e.interval);if(e.unit===`week`){if(!e.weekdays?.length)return S(t,7*e.interval);let n=(C(t)+6)%7,r=e=>(e+6)%7,i=e.weekdays.map(r).filter(e=>e>n).sort((e,t)=>e-t)[0];if(i!==void 0)return S(t,i-n);let a=Math.min(...e.weekdays.map(r));return S(t,7*e.interval-n+a)}let n=+t.slice(0,4),r=t.slice(5,7)-1,i=+t.slice(8,10),a=e=>String(e).padStart(2,`0`);if(e.unit===`month`){let t=r+e.interval,o=n+Math.floor(t/12),s=(t%12+12)%12,c=e.monthDay===-1?w(o,s):e.monthDay??i;return e.monthDay&&e.monthDay!==-1&&e.monthDay>i&&e.interval===1&&e.monthDay<=w(n,r)?`${n}-${a(r+1)}-${a(e.monthDay)}`:e.monthDay===-1&&i<w(n,r)&&e.interval===1?`${n}-${a(r+1)}-${a(w(n,r))}`:`${o}-${a(s+1)}-${a(Math.min(c,w(o,s)))}`}let o=n+e.interval;return`${o}-${a(r+1)}-${a(Math.min(i,w(o,r)))}`}function se(e,t){let n=e.recurrence?oe(e.recurrence):null;if(!n)return null;let r=_(_(y(e.raw,` `),`done`,null),`cancelled`,null);r=r.replace(m,``),e.created&&(r=_(r,`created`,t));let i=e.due??e.scheduled??e.start;if(!i)return r;let a=(x(E(n,n.whenDone?t:i))-x(i))/b;for(let t of[`due`,`scheduled`,`start`]){let n=e[t];n&&(r=_(r,t,S(n,a)))}return r}var ce={highest:`highest`,high:`high`,medium:`medium`,none:`none`,low:`low`,lowest:`lowest`};function le(e,t){return e=e.trim().toLowerCase(),e===`today`||e===`今天`?t:e===`tomorrow`||e===`明天`?S(t,1):e===`yesterday`||e===`昨天`?S(t,-1):/^\d{4}-\d{2}-\d{2}$/.test(e)?e:null}function ue(e,t){let n={filters:[],limit:null,sort:[],errors:[]},r={due:`due`,scheduled:`scheduled`,starts:`start`,start:`start`,done:`doneDate`};for(let i of e.split(`
`)){let e=i.trim();if(!e||e.startsWith(`#`))continue;let a=e.toLowerCase(),o;if(a===`not done`)n.filters.push(e=>!e.done&&!e.cancelled);else if(a===`done`)n.filters.push(e=>e.done);else if(o=/^(no|has) (due|scheduled|start) date$/.exec(a)){let e=o[2]===`start`?`start`:o[2],t=o[1]===`has`;n.filters.push(n=>!!n[e]===t)}else if(o=/^(due|scheduled|starts|start) (this|next) week$/.exec(a)){let e=r[o[1]],i=S(t,-((C(t)+6)%7)+(o[2]===`next`?7:0)),a=S(i,6);n.filters.push(t=>{let n=t[e];return!!n&&n>=i&&n<=a})}else{if(o=/^(due|scheduled|starts|start|done)(?: (on or before|on or after|before|after|on|in))? (.+)$/.exec(a)){let e=r[o[1]],i=le(o[3],t);if(i){let t=o[2]??`on`;n.filters.push(n=>{let r=n[e];return r?t===`before`?r<i:t===`after`?r>i:t===`on or before`?r<=i:t===`on or after`?r>=i:r===i:!1});continue}}if(o=/^path (includes|does not include) (.+)$/.exec(a)){let e=o[2].trim(),t=o[1]!==`includes`;n.filters.push(n=>n.path.toLowerCase().includes(e)!==t)}else if(o=/^(?:tag|tags) (?:includes?|include) #?(.+)$/.exec(a)){let e=o[1].trim();n.filters.push(t=>t.tags.some(t=>t.toLowerCase()===e||t.toLowerCase().startsWith(e+`/`)))}else if(o=/^description (includes|does not include) (.+)$/.exec(a)){let e=o[2].trim(),t=o[1]!==`includes`;n.filters.push(n=>n.text.toLowerCase().includes(e)!==t)}else if(o=/^priority is (above |below )?(highest|high|medium|none|low|lowest)$/.exec(a)){let e=s[ce[o[2]]],t=o[1]?.trim();n.filters.push(n=>{let r=s[n.priority??`none`];return t===`above`?r<e:t===`below`?r>e:r===e})}else(o=/^limit(?: to)? (\d+)(?: tasks?)?$/.exec(a))?n.limit=Number(o[1]):(o=/^sort by (due|priority|path|scheduled|start)$/.exec(a))?n.sort.push(o[1]):/^(group by|hide|show|short mode|explain)\b/.test(a)||n.errors.push(e)}}return n}function de(e,t,n){let r=ue(t,n),i=e.filter(e=>r.filters.every(t=>t(e))),a=r.sort.length?r.sort:[`due`,`priority`,`path`];i=[...i].sort((e,t)=>{for(let n of a){let r=0;if(n===`priority`)r=s[e.priority??`none`]-s[t.priority??`none`];else if(n===`path`)r=e.path<t.path?-1:+(e.path>t.path);else{let i=n===`start`?`start`:n,a=e[i],o=t[i];r=a===o?0:a?o?a<o?-1:1:-1:1}if(r)return r}return e.path===t.path?e.line-t.line:e.path<t.path?-1:1});let o=i.length;return r.limit!==null&&(i=i.slice(0,r.limit)),{tasks:i,total:o,errors:r.errors}}var fe=[`周日`,`周一`,`周二`,`周三`,`周四`,`周五`,`周六`],pe=(e,t)=>{let n=`${+e.slice(5,7)}月${+e.slice(8,10)}日`;return`${t&&e.slice(0,4)!==t.slice(0,4)?`${e.slice(0,4)}年`:``}${n} ${fe[C(e)]}`};function D(e,t){let n=e.trim().toLowerCase().replace(/\s+/g,``);if(!n)return null;let r={今天:0,today:0,明天:1,tomorrow:1,后天:2,dayaftertomorrow:2,大后天:3,昨天:-1,yesterday:-1};if(n in r)return S(t,r[n]);let i=C(t),a=/^(next)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.exec(n);if(a&&T[T.findIndex(e=>e.startsWith(a[2]))].startsWith(n.replace(/^next/,``))){let e=T.findIndex(e=>e.startsWith(a[2]));return a[1]?S(S(t,7-(i+6)%7),(e+6)%7):S(t,(e-i+7)%7)}if(n===`nextweek`)return S(t,7-(i+6)%7);if(n===`nextmonth`)return E({unit:`month`,interval:1,weekdays:null,monthDay:null,whenDone:!1},t);if(a=/^(?:in)?(\d{1,3})(days?|weeks?|months?)(?:later)?$/.exec(n),a){let e=+a[1];return a[2].startsWith(`week`)?S(t,7*e):a[2].startsWith(`month`)?E({unit:`month`,interval:e,weekdays:null,monthDay:null,whenDone:!1},t):S(t,e)}let o=/^(下)?(?:周|星期|礼拜)([一二三四五六日天])$/.exec(n);if(o){let e=ie[o[2]];return o[1]?S(S(t,7-(i+6)%7),(e+6)%7):S(t,(e-i+7)%7)}if(n===`下周`)return S(t,7-(i+6)%7);if(n===`下个月`||n===`下月`)return E({unit:`month`,interval:1,weekdays:null,monthDay:null,whenDone:!1},t);if(o=/^(\d{1,3})(天|日|d|周|w|个月)后?$/.exec(n),o){let e=+o[1];return o[2]===`周`||o[2]===`w`?S(t,7*e):o[2]===`个月`?E({unit:`month`,interval:e,weekdays:null,monthDay:null,whenDone:!1},t):S(t,e)}o=/^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(n);let s=e=>String(e).padStart(2,`0`),c=(e,t,n)=>t>=1&&t<=12&&n>=1&&n<=w(e,t-1);if(o)return c(+o[1],+o[2],+o[3])?`${o[1]}-${s(+o[2])}-${s(+o[3])}`:null;if(o=/^(\d{1,2})(?:-|\/|月)(\d{1,2})日?$/.exec(n),o){let e=+t.slice(0,4);if(!c(e,+o[1],+o[2]))return null;let n=`${e}-${s(+o[1])}-${s(+o[2])}`;if(n<t){if(e++,!c(e,+o[1],+o[2]))return null;n=`${e}-${s(+o[1])}-${s(+o[2])}`}return n}return null}var me=[{keys:[`高`,`高优先级`,`high`,`优先级`],label:`高优先级`,insert:`⏫`,detail:`⏫`},{keys:[`最高`,`最高优先级`,`紧急`,`highest`],label:`最高优先级`,insert:`🔺`,detail:`🔺`},{keys:[`中`,`中优先级`,`medium`],label:`中优先级`,insert:`🔼`,detail:`🔼`},{keys:[`低`,`低优先级`,`low`],label:`低优先级`,insert:`🔽`,detail:`🔽`},{keys:[`每天`,`重复`,`daily`],label:`每天重复`,insert:`🔁 every day`,detail:`🔁 every day`},{keys:[`每周`,`重复`,`weekly`],label:`每周重复`,insert:`🔁 every week`,detail:`🔁 every week`},{keys:[`工作日`,`重复`],label:`工作日重复`,insert:`🔁 every weekday`,detail:`🔁 every weekday`},{keys:[`每月`,`重复`,`monthly`],label:`每月重复`,insert:`🔁 every month`,detail:`🔁 every month`},{keys:[`每年`,`重复`,`yearly`],label:`每年重复`,insert:`🔁 every year`,detail:`🔁 every year`}],he=[`今天`,`明天`,`后天`,`周一`,`周二`,`周三`,`周四`,`周五`,`周六`,`周日`,`下周一`,`下周五`,`下周`,`下个月`],ge=[{keys:[`high`,`priority`],label:`high priority`,insert:`⏫`,detail:`⏫`},{keys:[`highest`,`urgent`],label:`highest priority`,insert:`🔺`,detail:`🔺`},{keys:[`medium`],label:`medium priority`,insert:`🔼`,detail:`🔼`},{keys:[`low`],label:`low priority`,insert:`🔽`,detail:`🔽`},{keys:[`daily`,`every`,`repeat`],label:`every day`,insert:`🔁 every day`,detail:`🔁 every day`},{keys:[`weekly`,`every`,`repeat`],label:`every week`,insert:`🔁 every week`,detail:`🔁 every week`},{keys:[`weekday`,`every`,`repeat`],label:`every weekday`,insert:`🔁 every weekday`,detail:`🔁 every weekday`},{keys:[`monthly`,`every`,`repeat`],label:`every month`,insert:`🔁 every month`,detail:`🔁 every month`},{keys:[`yearly`,`every`,`repeat`],label:`every year`,insert:`🔁 every year`,detail:`🔁 every year`}],_e=[`today`,`tomorrow`,`mon`,`tue`,`wed`,`thu`,`fri`,`sat`,`sun`,`next mon`,`next fri`,`next week`,`next month`],ve=[`Jan`,`Feb`,`Mar`,`Apr`,`May`,`Jun`,`Jul`,`Aug`,`Sep`,`Oct`,`Nov`,`Dec`],ye=[`Sun`,`Mon`,`Tue`,`Wed`,`Thu`,`Fri`,`Sat`],be=(e,t)=>`${ye[C(e)]}, ${ve[e.slice(5,7)-1]} ${+e.slice(8,10)}${t&&e.slice(0,4)!==t.slice(0,4)?`, ${e.slice(0,4)}`:``}`;function xe(e,t,n=`zh`){if(n===`en`)return Se(e,t);let r=e.trim().toLowerCase(),a=[],o=(e,n,r)=>{let o=`${i[n]} ${r}`;a.some(e=>e.insert===o)||a.push({label:e,detail:`${i[n]} ${pe(r,t)}`,insert:o})},s=/^(计划|开始|到期)/.exec(r)?.[1],c=s===`计划`?`scheduled`:s===`开始`?`start`:`due`,l=s?r.slice(s.length):r,u=D(l,t);u&&o((s&&s!==`到期`?s:``)+l,c,u);for(let e of he)(!l||e.startsWith(l))&&(l||[`今天`,`明天`,`后天`,`下周一`].includes(e))&&o((s&&s!==`到期`?s:``)+e,c,D(e,t));if(!s)for(let e of me)(r?e.keys.some(e=>e.startsWith(r)):[`高优先级`,`每周重复`].includes(e.label))&&a.push({label:e.label,detail:e.detail,insert:e.insert});return a.slice(0,12)}function Se(e,t){let n=e.trim().toLowerCase().replace(/\s+/g,` `),r=[],a=(e,n,a)=>{let o=`${i[n]} ${a}`;r.some(e=>e.insert===o)||r.push({label:e,detail:`${i[n]} ${be(a,t)}`,insert:o})},o=/^(scheduled|start|due) ?/.exec(n)?.[1],s=o===`scheduled`?`scheduled`:o===`start`?`start`:`due`,c=o?n.slice(o.length).trim():n,l=e=>o&&o!==`due`?`${o} ${e}`:e,u=c?D(c,t):null;u&&a(l(c),s,u);for(let e of _e)(!c||e.startsWith(c))&&(c||[`today`,`tomorrow`,`next mon`].includes(e))&&a(l(e),s,D(e,t));if(!o)for(let e of ge)(n?e.keys.some(e=>e.startsWith(n))||e.label.startsWith(n):[`high priority`,`every week`].includes(e.label))&&r.push({label:e.label,detail:e.detail,insert:e.insert});return r.slice(0,12)}var Ce=/(^|[^\d])\d{1,2}\s*[:：]\s*\d{2}(?!\d)|\d{1,2}\s*(点|點|时|時)|[一二两三四五六七八九十]{1,3}\s*(点|點)|\d{1,2}\s*(am|pm|a\.m\.|p\.m\.)(?![a-z])|\b(noon|midnight)\b|(中午|正午)/i;function we(e){return Ce.test(e)}var Te=/(大后天|后天|明天|明早|今天|下个?月|(?:下)?(?:周|星期|礼拜)[一二三四五六日天末]|下周|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|\b(?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\bnext\s+(?:week|month)\b|\btomorrow\b|\btoday\b)/i;function Ee(e,t){let n=Te.exec(e);return n?D(n[1].replace(/\s+/g,``).replace(/号$/,`日`).replace(/^明早$/,`明天`).replace(/末$/,`六`),t):null}var De=/[前内底末初旬]|月|周|星期|礼拜|节|元旦|季度|\b(by|before|within|end of|next|this|in \d|weeks?|months?|days?|eow|eom|q[1-4])\b/i;function Oe(e){return De.test(e)}function ke(e){let t=[],n=0;for(let r of e.split(`
`))t.push({text:r,from:n,to:n+r.length}),n+=r.length+1;return t}var Ae=/^(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/,je=/^\s*(```|~~~)/,Me=/^(\s*)([-*+]|\d+[.)])[ \t]+/,Ne=/^\s*>/,Pe=/^\s*\|/,O=/(?:^|\s)\^([A-Za-z0-9-]+)[ \t]*$/;function k(e){let t=ke(e),n=[],r=[],i=0;if(t[0]?.text===`---`){for(i=1;i<t.length&&t[i].text!==`---`;i++);i=i<t.length?i+1:0}let a=null,o=()=>{if(!a)return;let n=t[a.start].from,i=t[a.end].to,o=e.slice(n,i),s=O.exec(t[a.end].text);r.push({id:s?.[1],text:s?o.slice(0,o.length-(t[a.end].text.length-s.index)).trimEnd():o,startLine:a.start,endLine:a.end,from:n,to:i,kind:a.kind}),a=null},s=null;for(;i<t.length;i++){let e=t[i].text,r=je.exec(e);if(s){r&&r[1]===s&&(s=null);continue}if(r){o(),s=r[1];continue}if(!e.trim()){o();continue}let c=Ae.exec(e);if(c){o(),n.push({level:c[1].length,text:c[2].trim(),line:i,from:t[i].from,to:t[i].to});continue}let l=Me.exec(e)?`list`:Ne.test(e)?`quote`:Pe.test(e)?`table`:`paragraph`,u=e.length-e.trimStart().length;if(a){if(l!==`list`&&(a.kind===`list`?u>a.indent||l===`paragraph`:a.kind===l||a.kind===`paragraph`&&l===`paragraph`)&&!O.test(t[a.end].text)){a.end=i;continue}o()}a={kind:l,start:i,end:i,indent:u}}return o(),{headings:n,blocks:r}}function A(e){return e.normalize(`NFC`).replace(/[#|^:[\]]/g,` `).replace(/\s+/g,` `).trim().toLowerCase()}function Fe(e){return e.replace(/[#|^:[\]]/g,` `).replace(/\s+/g,` `).trim()}function j(e){if(!e)return{};let t=e.trim();if(t.startsWith(`^`))return{block:t.slice(1)};let n=t.split(`#`).map(e=>e.trim()).filter(Boolean);return n.length?{heading:n[n.length-1]}:{}}function Ie(e,t){let n=A(t);return k(e).headings.find(e=>A(e.text)===n)??null}function M(e,t){let{headings:n}=k(e),r=A(t),i=n.findIndex(e=>A(e.text)===r);if(i<0)return null;let a=n[i],o=n.slice(i+1).find(e=>e.level<=a.level),s=o?o.from:e.length;return{heading:a,from:a.from,to:s,text:e.slice(a.from,s).replace(/\s+$/,``)}}function N(e,t){return k(e).blocks.find(e=>e.id===t)??null}function Le(e,t){let{heading:n,block:r}=j(t);if(r)return N(e,r)?.text??null;if(n)return M(e,n)?.text??null;let i=/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(e);return i?e.slice(i[0].length).replace(/^\s+/,``):e}function Re(e=Math.random){let t=``;for(let n=0;n<6;n++)t+=`abcdefghijklmnopqrstuvwxyz0123456789`[Math.floor(e()*36)];return t}function ze(e,t,n=Re()){let r=k(e).blocks.find(e=>t>=e.startLine&&t<=e.endLine);if(!r)return null;if(r.id)return{text:e,id:r.id};if(r.kind===`table`)return{text:`${e.slice(0,r.to)}\n\n^${n}${e.slice(r.to)}`,id:n};let i=r.to;return{text:`${e.slice(0,i).replace(/[ \t]+$/,``)} ^${n}${e.slice(i)}`,id:n}}function P(e){let t=/^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(e);return t?{fm:t[1]??``,end:t[0].length}:null}var F=new Set([`tags`,`aliases`,`alias`,`cssclasses`]),I=/^\d{4}-\d{2}-\d{2}$/,L=/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?$/,R=/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/,Be=/^([^\s:#\-'"[{][^:]*?|"[^"]*"|'[^']*'):(?:[ \t]+(.*?))?[ \t]*$/;function z(e){let t=e.trim();if(t.length>=2&&t.startsWith(`"`)&&t.endsWith(`"`))try{return JSON.parse(t)}catch{return t.slice(1,-1)}return t.length>=2&&t.startsWith(`'`)&&t.endsWith(`'`)?t.slice(1,-1).replace(/''/g,`'`):t}function Ve(e){let t=[],n=``,r=null;for(let i of e)r?(n+=i,i===r&&(r=null)):i===`"`||i===`'`?(r=i,n+=i):i===`,`?(t.push(n),n=``):n+=i;return t.push(n),t.map(z).map(e=>e.trim()).filter(e=>e!==``)}function He(e,t){if(t===``||t===`~`||t===`null`)return{type:F.has(e.toLowerCase())?`list`:`text`,value:F.has(e.toLowerCase())?[]:null};if(t.startsWith(`[`))return t.endsWith(`]`)?{type:`list`,value:Ve(t.slice(1,-1))}:null;if(t.startsWith(`{`)||t.startsWith(`|`)||t.startsWith(`>`)||t.startsWith(`&`)||t.startsWith(`*`)||t.startsWith(`!`))return null;let n=t.startsWith(`"`)||t.startsWith(`'`);if(n&&!(t.length>=2&&t.endsWith(t[0])))return null;let r=z(t);return F.has(e.toLowerCase())?{type:`list`,value:n?[r]:r.split(e.toLowerCase()===`tags`?/[,\s]+/:/,/).map(e=>e.trim().replace(/^#/,``)).filter(Boolean)}:n?{type:`text`,value:r}:/^\s*#/.test(t)||/ #/.test(t)?null:t===`true`||t===`false`?{type:`checkbox`,value:t===`true`}:R.test(t)?{type:`number`,value:Number(t)}:I.test(t)?{type:`date`,value:t}:L.test(t)?{type:`datetime`,value:t.replace(` `,`T`)}:{type:`text`,value:t}}function B(e){let t=e.split(/\r?\n/),n=[];for(let e=0;e<t.length;e++){let r=t[e];if(!r.trim())continue;let i=Be.exec(r);if(!i)return null;let a=z(i[1]).trim(),o=(i[2]??``).trim();if(!a||n.some(e=>e.key===a))return null;if(o===``&&e+1<t.length&&/^[ \t]*-([ \t]|$)/.test(t[e+1])){let r=[],i=e+1;for(;i<t.length&&/^[ \t]*-([ \t]|$)/.test(t[i]);){let e=t[i].replace(/^[ \t]*-[ \t]*/,``).trim();if(e.startsWith(`[`)||e.startsWith(`{`)||/^[^"'][^:]*:\s/.test(e))return null;e&&r.push(z(e).replace(a.toLowerCase()===`tags`?/^#/:/^$/,``)),i++}n.push({key:a,type:`list`,value:r,raw:t.slice(e,i).join(`
`)}),e=i-1;continue}if(e+1<t.length&&/^[ \t]+\S/.test(t[e+1]))return null;let s=He(a,o);if(!s)return null;n.push({key:a,...s,raw:r})}return n}function Ue(e){return!!(e===``||e!==e.trim()||/^[-?:,[\]{}#&*!|>'"%@`]/.test(e)||/: |\s#/.test(e)||e.endsWith(`:`)||/^(true|false|null|~|yes|no|on|off)$/i.test(e)||R.test(e)||I.test(e)||L.test(e))}var V=e=>Ue(e)?JSON.stringify(e):e,We=e=>/^[^\s:#\-'"[{][^:]*$/.test(e)&&e===e.trim()?e:JSON.stringify(e);function H(e){if(e.raw!==void 0)return e.raw;let t=We(e.key),n=e.value;switch(e.type){case`list`:{let e=Array.isArray(n)?n.filter(e=>e.trim()!==``):[];return e.length?`${t}:\n`+e.map(e=>`  - ${V(e)}`).join(`
`):`${t}: []`}case`checkbox`:return`${t}: ${n===!0?`true`:`false`}`;case`number`:return typeof n==`number`&&Number.isFinite(n)?`${t}: ${n}`:`${t}:`;case`date`:case`datetime`:return typeof n==`string`&&n?`${t}: ${n}`:`${t}:`;default:return typeof n==`string`&&n!==``?`${t}: ${V(n)}`:`${t}:`}}function Ge(e){return e.map(H).join(`
`)}function U(e,t){let n=P(e),r=n?e.slice(n.end):e;return t.length?`---\n${Ge(t)}\n---\n`+(n?r:r?`
`+r:``):r.replace(/^\n/,``)}function Ke(e,t){let n=Array.isArray(e)?e.join(`, `):e===null?``:String(e);switch(t){case`list`:return Array.isArray(e)?e:n?n.split(/,\s*/).filter(Boolean):[];case`checkbox`:return e===!0||n===`true`;case`number`:{let e=Number(n);return n&&Number.isFinite(e)?e:null}case`date`:return I.test(n)?n:L.test(n)?n.slice(0,10):null;case`datetime`:return L.test(n)?n.replace(` `,`T`):I.test(n)?`${n}T00:00`:null;default:return n||null}}var W=/^(\d{4})-(\d{1,2})-(\d{1,2})$/,G=e=>{let t=W.exec(e);return Date.UTC(+t[1],t[2]-1,+t[3])/864e5},qe=e=>new Date(e*864e5).toISOString().slice(0,10),K=(e,t)=>qe(G(e)+t),q=e=>{let t=W.exec(e.trim());if(!t)return null;let n=qe(Date.UTC(+t[1],t[2]-1,+t[3])/864e5);return n===`${t[1]}-${t[2].padStart(2,`0`)}-${t[3].padStart(2,`0`)}`?n:null},Je=e=>{let t=new Date(G(e)*864e5).getUTCDay();return t===0?7:t},Ye=(e,t)=>{let[n,r]=e.split(`-`).map(Number);return new Date(Date.UTC(n,r-1+t,1)).toISOString().slice(0,10)};function Xe(e,t){let n=e.trim().toLowerCase().replace(/\s+/g,` `),r={today:0,今天:0,tomorrow:1,明天:1,yesterday:-1,昨天:-1,后天:2};if(n in r){let e=K(t,r[n]);return[e,K(e,1)]}let i=K(t,1-Je(t)),a={"this week":0,本周:0,这周:0,"next week":1,下周:1,"last week":-1,上周:-1};if(n in a){let e=K(i,7*a[n]);return[e,K(e,7)]}let o={"this month":0,本月:0,这个月:0,"next month":1,下月:1,下个月:1};if(n in o)return[Ye(t,o[n]),Ye(t,o[n]+1)];let s=/^(?:next (\d{1,2}) days?|未来 ?(\d{1,2}) ?天)$/.exec(n);if(s){let e=Number(s[1]??s[2]);return e>0?[t,K(t,e)]:null}if(s=/^(?:on )?(\d{4}-\d{1,2}-\d{1,2})$/.exec(n),s){let e=q(s[1]);return e?[e,K(e,1)]:null}if(s=/^(?:from )?(\d{4}-\d{1,2}-\d{1,2}) ?(?:to|~|～|至|到|-|–) ?(\d{4}-\d{1,2}-\d{1,2})$/.exec(n),s){let e=q(s[1]),t=q(s[2]);return e&&t&&t>=e?[e,K(t,1)]:null}return null}function Ze(e,t){let n={from:t,to:K(t,1),calendars:[],titles:[],hideAllDay:!1,hideDeclined:!1,limit:null,errors:[]},r=!1;for(let i of e.split(`
`)){let e=i.trim();if(!e||e.startsWith(`#`)||e.startsWith(`//`))continue;let a=Xe(e,t);if(a){r?n.errors.push(`时间只能写一个：${e}`):([n.from,n.to]=a,r=!0);continue}let o=/^(?:calendar (?:includes|is)|日历 ?(?:包含|是)) ?[:：]? ?(.+)$/i.exec(e);o?n.calendars.push(o[1].trim()):(o=/^(?:title includes|标题 ?包含) ?[:：]? ?(.+)$/i.exec(e),o?n.titles.push(o[1].trim()):/^(hide all-?day|no all-?day|不显示全天(事件)?)$/i.test(e)?n.hideAllDay=!0:/^(hide declined|不显示已?拒绝(的)?)$/i.test(e)?n.hideDeclined=!0:(o=/^(?:limit|最多) ?(\d{1,3}) ?(?:条|个)?$/i.exec(e),o?n.limit=Math.max(1,Number(o[1])):n.errors.push(e)))}return G(n.to)-G(n.from)>62&&(n.to=K(n.from,62),n.errors.push(`一次最多显示 62 天`)),n}function Qe(e,t){let n=(e,t)=>t.some(t=>e.toLowerCase().includes(t.toLowerCase())),r=e.filter(e=>(!t.calendars.length||n(e.calendar,t.calendars))&&(!t.titles.length||n(`${e.title}\n${e.location}`,t.titles))&&!(t.hideAllDay&&e.allDay)&&!(t.hideDeclined&&e.selfStatus===`DECLINED`));return t.limit?r.slice(0,t.limit):r}({...Object.fromEntries(Object.entries({手帐:`Journal`,会议:`Meeting`,邮件:`Email`,人:`Person`,组织:`Organization`,项目:`Project`,文档:`Doc`,博客:`Blog`,视图:`View`,回顾:`Review`}).map(([e,t])=>[t.toLowerCase(),e]))});var $e={大类:`category`,助理:`assistant`,快捷指令:`actions`,输出:`output`,文件夹:`folder`},et=[...Object.keys($e),...Object.values($e)];function tt(e){let t=P(e);if(!t)return e;let n=t.fm.split(`
`),r=[],i=!1;for(let e of n){let t=/^([^\s:#][^:]*?)\s*:/.exec(e)?.[1];t===void 0?/^\s/.test(e)||(i=!1):i=et.includes(t.trim().toLowerCase()),i||r.push(e)}if(r.length===n.length)return e;let a=r.join(`
`);return`---\n${a}${a?`
`:``}---\n`+e.slice(t.end)}var J={zh:{templates:`模板`,daily:`日记`,dailyTemplate:`日记`,meetings:`会议`,transcripts:`转写`,attachments:`附件`,skills:`技能`,mail:`邮件`,mailTodo:`邮件待办`,aiChats:`AI 对话`},en:{templates:`Templates`,daily:`Journal`,dailyTemplate:`Journal`,meetings:`Meetings`,transcripts:`Transcripts`,attachments:`Attachments`,skills:`Skills`,mail:`Mail`,mailTodo:`Mail tasks`,aiChats:`AI chats`}};J.zh.templates,J.zh.daily,J.zh.dailyTemplate,J.zh.meetings;function Y(e,t){let n=new Date(Date.UTC(e.year,e.month-1,e.day+t));return{...e,year:n.getUTCFullYear(),month:n.getUTCMonth()+1,day:n.getUTCDate()}}var nt=[`星期日`,`星期一`,`星期二`,`星期三`,`星期四`,`星期五`,`星期六`],rt=[`周日`,`周一`,`周二`,`周三`,`周四`,`周五`,`周六`],it=[`Sunday`,`Monday`,`Tuesday`,`Wednesday`,`Thursday`,`Friday`,`Saturday`],at=[`January`,`February`,`March`,`April`,`May`,`June`,`July`,`August`,`September`,`October`,`November`,`December`];function X(e){return new Date(Date.UTC(e.year,e.month-1,e.day)).getUTCDay()}function ot(e){let t=new Date(Date.UTC(e.year,e.month-1,e.day)),n=t.getUTCDay()||7;t.setUTCDate(t.getUTCDate()+4-n);let r=Date.UTC(t.getUTCFullYear(),0,1);return Math.ceil(((t.getTime()-r)/864e5+1)/7)}var Z=(e,t=2)=>String(e).padStart(t,`0`);function Q(e,t){return e.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|EEEE|EEE|HH|H|mm|ss|WW|W/g,(e,n)=>{if(n!==void 0)return n;switch(e){case`MMMM`:return at[t.month-1];case`MMM`:return at[t.month-1].slice(0,3);case`EEEE`:return it[X(t)];case`EEE`:return it[X(t)].slice(0,3);case`YYYY`:return Z(t.year,4);case`YY`:return Z(t.year%100);case`MM`:return Z(t.month);case`M`:return String(t.month);case`DD`:return Z(t.day);case`D`:return String(t.day);case`dddd`:return nt[X(t)];case`ddd`:return rt[X(t)];case`HH`:return Z(t.hour);case`H`:return String(t.hour);case`mm`:return Z(t.minute);case`ss`:return Z(t.second);case`WW`:return Z(ot(t));case`W`:return String(ot(t))}return e})}function st(e,t){e=tt(e);let n=null,r=``,i=0;for(let a of e.matchAll(/\{\{\s*(title|date|time|yesterday|tomorrow|cursor)\s*(?:([+-])\s*(\d+))?\s*(?::([^}]*))?\}\}/g)){r+=e.slice(i,a.index),i=a.index+a[0].length;let o=a[4]?.trim(),s=a[2]?(a[2]===`-`?-1:1)*Number(a[3]):0;switch(a[1]){case`title`:r+=t.title;break;case`date`:r+=Q(o||`YYYY-MM-DD`,Y(t.date,s));break;case`time`:r+=Q(o||`HH:mm`,t.date);break;case`yesterday`:r+=Q(o||`YYYY-MM-DD`,Y(t.date,-1));break;case`tomorrow`:r+=Q(o||`YYYY-MM-DD`,Y(t.date,1));break;case`cursor`:n===null&&(n=r.length)}}return r+=e.slice(i),{text:r,cursor:n}}function ct(e,t,n){let r=P(n.text),i=r?n.text.slice(r.end):n.text,a=n.cursor===null?null:r?Math.max(0,n.cursor-r.end):n.cursor,o=P(e),s=``,c=e,l=t;if(o&&(s=e.slice(0,o.end),c=e.slice(o.end),l=Math.max(0,t-o.end)),r){let e=B(r.fm),t=o?B(o.fm):[];if(e&&t){let n=[...t];for(let t of e){let e=n.findIndex(e=>e.key===t.key);if(e<0)n.push(t);else if(Array.isArray(n[e].value)&&Array.isArray(t.value)){let r=[...new Set([...n[e].value,...t.value])];r.length!==n[e].value.length&&(n[e]={key:t.key,type:`list`,value:r})}}s=U(``,n).replace(/\n*$/,`
`),!o&&c&&!c.startsWith(`
`)&&(s+=`
`)}else o||(s=n.text.slice(0,r.end))}let u=c.slice(0,l),d=c.slice(l),f=i.replace(/^\n+/,``),p=``;u&&!u.endsWith(`
`)?p=`

`:u&&!u.endsWith(`

`)&&f&&(p=`
`);let m=d&&!f.endsWith(`
`)?`
`:``,h=s+u+p+f+m+d,g=s.length+u.length+p.length,_=i.length-i.replace(/^\n+/,``).length;return{text:h,cursor:a===null?g+f.length:g+Math.max(0,a-_)}}var lt=[{name:`日记`,content:`---
type: 手帐
date: {{date}}
tags: [日记]
---

# {{date:YYYY年M月D日 dddd}}

← [[{{yesterday}}]] · [[{{tomorrow}}]] →

## 日程

\`\`\`calendar
{{date}}
\`\`\`

## 今日要事

- [ ] {{cursor}}

## 到期和计划

\`\`\`tasks
not done
due on or before {{date}}
\`\`\`

## 随手记

## 随心聊

## 明天
`},{name:`会议`,content:`---
type: 会议
date: {{date}}
attendees: []
tags: [会议]
---

# {{title}}

## 议题

- {{cursor}}

## 讨论

## 结论

## 待办

- [ ]
`},{name:`人`,content:`---
type: 人
组织:
职位:
电话:
邮箱:
tags: [人]
---

# {{title}}

## 基本情况

{{cursor}}

## 往来记录

> 提到这个人的会议、邮件、手帐和其他页面会自动列在下面（在那些页面里写 [[{{title}}]] 就行）。

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`},{name:`组织`,content:`---
type: 组织
关系: 客户
行业:
网站:
tags: [组织]
---

# {{title}}

> 关系写 客户 / 供应商 / 合作伙伴 / 竞争对手（可以写多个）。

## 基本情况

{{cursor}}

## 联系人

\`\`\`pages
type: 人
where: 组织 包含 this
view: list
\`\`\`

## 没解决的问题

- [ ]

\`\`\`tasks
not done
description includes {{title}}
\`\`\`

## 往来记录

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`},{name:`项目`,content:`---
type: 项目
status: 进行中
start: {{date}}
due:
tags: [项目]
---

# {{title}}

## 目标

{{cursor}}

## 任务

- [ ]

> 其他页面里提到这个项目的待办（写成 - [ ] 某事 [[{{title}}]]）：

\`\`\`tasks
not done
description includes {{title}}
\`\`\`

## 风险

## 进展记录

- {{date}}：

## 相关页面

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`},{name:`文档`,content:`---
type: 文档
状态: 草稿
读者:
来源:
tags: [文档]
---

# {{title}}

## 背景

{{cursor}}

## 内容

## 结论
`},{name:`博客`,content:`---
type: 博客
date: {{date}}
来源:
tags: [博客]
---

# {{title}}

{{cursor}}
`},{name:`回顾`,content:`---
type: 回顾
从: {{date-6}}
到: {{date}}
tags: [回顾]
---

# 回顾：{{date-6:M月D日}}–{{date:M月D日}}

> 改上面的「从」「到」就能换成任意一段时间（一周、一个月、一个项目阶段）。打开右边的助理，点「起草这段时间的回顾」。

## 完成了什么

{{cursor}}

## 学到什么

## 问题

## 下一步

- [ ]

---

## 这段时间的记录

\`\`\`pages
type: 手帐, 会议, 邮件
from: this.从
to: this.到
sort: date asc
view: timeline
\`\`\`

## 这段时间新写或更新的页面

\`\`\`pages
type: 文档, 博客, 项目, 人, 组织
from: this.从
to: this.到
view: table
fields: type, 状态
\`\`\`
`},{name:`视图`,content:`---
type: 视图
tags: [视图]
---

# {{title}}

> 视图页的内容由下面的查询块生成。改条件：点进查询块直接改（每行一个条件，例如 type: 博客 / folder: 客户 / where: 状态 = 草稿 / days: 30 / view: 卡片）。

\`\`\`pages
type: 博客
sort: date desc
view: cards
\`\`\`
`}],ut=[{name:`Journal`,content:`---
type: Journal
date: {{date}}
tags: [journal]
---

# {{date:EEEE, MMMM D, YYYY}}

← [[{{yesterday}}]] · [[{{tomorrow}}]] →

## Schedule

\`\`\`calendar
{{date}}
\`\`\`

## Top priorities

- [ ] {{cursor}}

## Due and planned

\`\`\`tasks
not done
due on or before {{date}}
\`\`\`

## Jottings

## Quick chat

## Tomorrow
`},{name:`Meeting`,content:`---
type: Meeting
date: {{date}}
attendees: []
tags: [meeting]
---

# {{title}}

## Agenda

- {{cursor}}

## Discussion

## Decisions

## Action items

- [ ]
`},{name:`Person`,content:`---
type: Person
organization:
role:
phone:
email:
tags: [person]
---

# {{title}}

## About

{{cursor}}

## Interactions

> Meetings, emails, journal entries and other pages that mention this person are listed below automatically (just write [[{{title}}]] in those pages).

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`},{name:`Organization`,content:`---
type: Organization
relationship: Customer
industry:
website:
tags: [organization]
---

# {{title}}

> Relationship: Customer / Supplier / Partner / Competitor (more than one is fine).

## About

{{cursor}}

## Contacts

\`\`\`pages
type: Person
where: organization contains this
view: list
\`\`\`

## Open issues

- [ ]

\`\`\`tasks
not done
description includes {{title}}
\`\`\`

## Interactions

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`},{name:`Project`,content:`---
type: Project
status: Active
start: {{date}}
due:
tags: [project]
---

# {{title}}

## Goals

{{cursor}}

## Tasks

- [ ]

> Tasks elsewhere that mention this project (write them as - [ ] something [[{{title}}]]):

\`\`\`tasks
not done
description includes {{title}}
\`\`\`

## Risks

## Progress log

- {{date}}:

## Related pages

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`},{name:`Doc`,content:`---
type: Doc
status: Draft
audience:
source:
tags: [doc]
---

# {{title}}

## Background

{{cursor}}

## Content

## Conclusion
`},{name:`Blog`,content:`---
type: Blog
date: {{date}}
source:
tags: [blog]
---

# {{title}}

{{cursor}}
`},{name:`Review`,content:`---
type: Review
from: {{date-6}}
to: {{date}}
tags: [review]
---

# Review: {{date-6:MMM D}} – {{date:MMM D}}

> Change "from" and "to" above to review any period (a week, a month, a project phase). Open the assistant on the right and click "Draft a review of this period".

## What got done

{{cursor}}

## What I learned

## Problems

## Next steps

- [ ]

---

## Records from this period

\`\`\`pages
type: Journal, Meeting, Email
from: this.from
to: this.to
sort: date asc
view: timeline
\`\`\`

## Pages written or updated in this period

\`\`\`pages
type: Doc, Blog, Project, Person, Organization
from: this.from
to: this.to
view: table
fields: type, status
\`\`\`
`},{name:`View`,content:`---
type: View
tags: [view]
---

# {{title}}

> This page is generated by the query block below. To change the conditions, edit the query block directly (one condition per line, e.g. type: Blog / folder: Clients / where: status = Draft / days: 30 / view: cards).

\`\`\`pages
type: Blog
sort: date desc
view: cards
\`\`\`
`}],dt=e=>e===`en`?ut:lt,$={"todo.parseLine":(e,t=0)=>h(e,t),"todo.parse":e=>g(e),"todo.setDate":(e,t,n)=>_(e,t,n),"todo.setPriority":(e,t)=>ee(e,t),"todo.toggle":(e,t,n)=>te(e,t,n),"todo.setDateInNote":(e,t,n,r)=>ne(e,t,n,r),"todo.parseRecurrence":e=>oe(e),"todo.nextDate":(e,t)=>E(e,t),"todo.nextOccurrence":(e,t)=>se(e,t),"todo.runQuery":(e,t,n)=>{let r=new Map(e.map((e,t)=>[e,t])),i=de(e,t,n);return{order:i.tasks.map(e=>r.get(e)),total:i.total,errors:i.errors}},"todo.dateFromWord":(e,t)=>D(e,t),"todo.dueInText":(e,t)=>Ee(e,t),"todo.hasClockTime":e=>we(e),"todo.looksTimed":e=>Oe(e),"todo.suggestions":(e,t,n=`zh`)=>xe(e,t,n),"structure.parse":e=>k(e),"structure.headingKey":e=>A(e),"structure.headingLinkText":e=>Fe(e),"structure.parseSubpath":e=>j(e??void 0),"structure.findHeading":(e,t)=>Ie(e,t),"structure.findSection":(e,t)=>M(e,t),"structure.findBlock":(e,t)=>N(e,t),"structure.extract":(e,t)=>Le(e,t??void 0),"structure.ensureBlockId":(e,t,n)=>ze(e,t,n),"properties.split":e=>P(e),"properties.parse":e=>B(e),"properties.serialize":e=>H(e),"properties.setFrontmatter":(e,t)=>U(e,t),"properties.convert":(e,t)=>({value:Ke(e,t),type:t}),"calquery.parse":(e,t)=>Ze(e,t),"calquery.filter":(e,t)=>{let n=new Map(e.map((e,t)=>[e,t]));return Qe(e,t).map(e=>n.get(e))},"template.format":(e,t)=>Q(e,t),"template.stripTypeKeys":e=>tt(e),"template.render":(e,t,n)=>st(e,{title:t,date:n}),"template.insert":(e,t,n)=>ct(e,t,{text:n.text,cursor:n.cursor??null}),"template.defaults":e=>dt(e)};function ft(e,t){try{let n=Object.prototype.hasOwnProperty.call($,e)?$[e]:void 0;if(!n)return JSON.stringify({error:`unknown method: ${e}`});let r=n(...JSON.parse(t));return JSON.stringify({ok:r===void 0?null:r})}catch(e){return JSON.stringify({error:e instanceof Error?`${e.name}: ${e.message}`:String(e)})}}globalThis.ArdelvaCore={call:ft,methods:Object.keys($)}})();