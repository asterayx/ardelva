(function(){function e(e){return e.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm,``).replace(/`[^`\n]*`/g,``)}function t(e){let t=e.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);return t?[t[1],e.slice(t[0].length)]:[``,e]}function n(n){let[r,i]=t(n),a=new Set,o=r.match(/^tags:\s*\[(.*)\]\s*$/m)?.[1];o&&o.split(`,`).forEach(e=>l(e));let s=r.match(/^tags:\s*\n((?:\s*-\s*.+\n?)+)/m)?.[1];s&&s.split(`
`).forEach(e=>l(e.replace(/^\s*-\s*/,``)));let c=r.match(/^tags:[ \t]*([^\[\s].*)$/m)?.[1];c&&c.split(/[,\s]+/).forEach(e=>l(e));for(let t of e(i).matchAll(/(?:^|[\s(（，,。])#(?!(?=[0-9A-Fa-f]{0,7}\d)(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})(?![\p{L}\p{N}_\-/]))([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/gu))l(t[1]);return[...a];function l(e){let t=e.trim().replace(/^["'#]+|["']+$/g,``);t&&!/^\d+$/.test(t)&&a.add(t)}}var r={due:[`📅`,`📆`,`🗓`],scheduled:[`⏳`,`⌛`],start:[`🛫`],done:[`✅`],created:[`➕`],cancelled:[`❌`]},i={due:`📅`,scheduled:`⏳`,start:`🛫`,done:`✅`,created:`➕`,cancelled:`❌`},a=[[`🔺`,`highest`],[`⏫`,`high`],[`🔼`,`medium`],[`🔽`,`low`],[`⏬`,`lowest`]],o={highest:`🔺`,high:`⏫`,medium:`🔼`,low:`🔽`,lowest:`⏬`},s={highest:0,high:1,medium:2,none:3,low:4,lowest:5},c=[...Object.values(r).flat(),...a.map(([e])=>e),`🔁`].map(e=>e.replace(/[.*+?^${}()|[\]\\]/g,`\\$&`)).join(`|`),l=/^(\s*)(?:[-*+]|\d+[.)]) \[(.)\](?: (.*))?$/,u=`\\uFE0F?`,d=Object.keys(r).map(e=>[e,RegExp(`(?:^|\\s)(?:${r[e].join(`|`)})${u}\\s*(\\d{4}-\\d{2}-\\d{2})`,`u`)]),f=RegExp(`(?:^|\\s)(${a.map(([e])=>e).join(`|`)})${u}(?=\\s|$)`,`u`),p=RegExp(`(?:^|\\s)🔁${u}\\s*(.*?)(?=\\s+(?:${c})|\\s+\\^[A-Za-z0-9-]+\\s*$|\\s*$)`,`u`),m=/\s\^([A-Za-z0-9-]+)\s*$/;function h(e,t=0){let r=l.exec(e);if(!r)return null;let i=r[3]??``,o={line:t,raw:e,indent:r[1],status:r[2],done:r[2]===`x`||r[2]===`X`,cancelled:r[2]===`-`,text:``,due:null,scheduled:null,start:null,doneDate:null,created:null,cancelledDate:null,priority:null,recurrence:null,blockId:null,tags:[]},s=m.exec(i);s&&(o.blockId=s[1],i=i.slice(0,s.index));let c=e=>{let t=e.exec(i);return t&&(i=i.slice(0,t.index)+` `+i.slice(t.index+t[0].length)),t},u=c(p);u&&(o.recurrence=u[1].trim()||null);for(let[e,t]of d){let n=c(t);if(!n)continue;let r=n[1];e===`due`?o.due=r:e===`scheduled`?o.scheduled=r:e===`start`?o.start=r:e===`done`?o.doneDate=r:e===`created`?o.created=r:o.cancelledDate=r}let h=c(f);return h&&(o.priority=a.find(([e])=>e===h[1])[1]),o.text=i.replace(/\s+/g,` `).trim(),o.tags=n(o.text),o}function g(e){let t=e.split(`
`),n=[],r=0;if(t[0]?.trimEnd()===`---`){let e=t.findIndex((e,t)=>t>0&&e.trimEnd()===`---`);e>0&&(r=e+1)}let i=null;for(;r<t.length;r++){let e=t[r],a=/^\s*(```+|~~~+)/.exec(e)?.[1];if(i){a&&a[0]===i[0]&&a.length>=i.length&&(i=null);continue}if(a){i=a;continue}let o=h(e.replace(/\r$/,``),r);o&&n.push(o)}return n}function _(e,t,n){let a=RegExp(`\\s?(?:${r[t].join(`|`)})${u}\\s*\\d{4}-\\d{2}-\\d{2}`,`u`);return a.test(e)?n?e.replace(a,e=>e.replace(/\d{4}-\d{2}-\d{2}/,n)):e.replace(a,``):n?te(e,`${i[t]} ${n}`):e}function ee(e,t){let n=RegExp(`\\s?(?:${a.map(([e])=>e).join(`|`)})${u}(?=\\s|$)`,`u`),r=e.replace(n,``);return t?te(r,o[t]):r}function te(e,t){let n=m.exec(e),r=n?e.slice(0,n.index):e.replace(/\s+$/,``),i=n?e.slice(n.index):``;return r+(/\[.\]$/.test(r)||!/\s$/.test(r)?` `:``)+t+i}function v(e,t){return e.replace(/^(\s*(?:[-*+]|\d+[.)]) \[).(\])/,`$1${t}$2`)}function ne(e,t,n){let r=e.split(`
`),i=r[t]?.endsWith(`\r`)?`\r`:``,a=(r[t]??``).replace(/\r$/,``),o=h(a,t);if(!o)return null;if(o.status===` `||o.status===`/`){let e=_(v(a,`x`),`done`,n),s=0;if(o.recurrence){let e=le(o,n);e&&(r.splice(t,0,e+i),s=1)}return r[t+s]=e+i,{text:r.join(`
`),inserted:s}}return r[t]=_(_(v(a,` `),`done`,null),`cancelled`,null)+i,{text:r.join(`
`),inserted:0}}function re(e,t,n,r){let i=e.split(`
`),a=i[t]?.endsWith(`\r`)?`\r`:``,o=(i[t]??``).replace(/\r$/,``);return h(o)?(i[t]=_(o,n,r)+a,i.join(`
`)):null}var ie=864e5,y=e=>Date.UTC(+e.slice(0,4),e.slice(5,7)-1,+e.slice(8,10)),ae=e=>new Date(e).toISOString().slice(0,10),b=(e,t)=>ae(y(e)+t*ie),x=e=>new Date(y(e)).getUTCDay(),S=(e,t)=>new Date(Date.UTC(e,t+1,0)).getUTCDate(),C=[`sunday`,`monday`,`tuesday`,`wednesday`,`thursday`,`friday`,`saturday`],oe={日:0,天:0,一:1,二:2,三:3,四:4,五:5,六:6},se={一:1,两:2,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10};function ce(e){let t=e.trim().toLowerCase().replace(/\s+/g,` `),n=!1;/\s*when done$/.test(t)&&(n=!0,t=t.replace(/\s*when done$/,``)),/\s*完成后$/.test(t)&&(n=!0,t=t.replace(/\s*完成后$/,``));let r={weekdays:null,monthDay:null,whenDone:n},i=/^every (?:(\d+) )?(day|week|month|year)s?(?: on (.+))?$/.exec(t);if(i){let e=Math.max(1,Number(i[1]??1)),t=i[2],n=i[3]?.trim();if(!n)return{unit:t,interval:e,...r};if(t===`week`){let i=n.split(/\s*(?:,|and)\s*/).map(e=>C.findIndex(t=>t.startsWith(e.slice(0,3)))).filter(e=>e>=0);return i.length?{unit:t,interval:e,...r,weekdays:[...new Set(i)].sort()}:null}if(t===`month`){if(/^the last( day)?$/.test(n))return{unit:t,interval:e,...r,monthDay:-1};let i=/^the (\d{1,2})(?:st|nd|rd|th)?$/.exec(n);return i&&+i[1]>=1&&+i[1]<=31?{unit:t,interval:e,...r,monthDay:+i[1]}:null}return null}if(t===`every weekday`)return{unit:`week`,interval:1,...r,weekdays:[1,2,3,4,5]};if(i=/^every ((?:sun|mon|tue|wed|thu|fri|sat)[a-z]*(?:\s*(?:,|and)\s*(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*)*)$/.exec(t),i){let e=i[1].split(/\s*(?:,|and)\s*/).map(e=>C.findIndex(t=>t.startsWith(e.slice(0,3))));return{unit:`week`,interval:1,...r,weekdays:[...new Set(e)].sort()}}if(t=t.replace(/\s/g,``),t===`工作日`||t===`每个工作日`||t===`每工作日`)return{unit:`week`,interval:1,...r,weekdays:[1,2,3,4,5]};if(i=/^每(\d+|[一两二三四五六七八九十])?个?(天|日|周|星期|礼拜|月|年)(.*)$/.exec(t),!i)return null;let a=i[1]?se[i[1]]??Number(i[1]):1,o=i[2]===`天`||i[2]===`日`?`day`:i[2]===`月`?`month`:i[2]===`年`?`year`:`week`,s=i[3];if(!s)return{unit:o,interval:a,...r};if(o===`week`){let e=[...s.replace(/^[的]/,``).replace(/[周星期礼拜、，,和及]/g,``)].map(e=>oe[e]).filter(e=>e!==void 0);return e.length?{unit:o,interval:a,...r,weekdays:[...new Set(e)].sort()}:null}if(o===`month`){if(/^(的)?最后一天$/.test(s))return{unit:o,interval:a,...r,monthDay:-1};let e=/^(?:的)?(\d{1,2})(?:号|日)$/.exec(s);return e&&+e[1]>=1&&+e[1]<=31?{unit:o,interval:a,...r,monthDay:+e[1]}:null}return null}function w(e,t){if(e.unit===`day`)return b(t,e.interval);if(e.unit===`week`){if(!e.weekdays?.length)return b(t,7*e.interval);let n=(x(t)+6)%7,r=e=>(e+6)%7,i=e.weekdays.map(r).filter(e=>e>n).sort((e,t)=>e-t)[0];if(i!==void 0)return b(t,i-n);let a=Math.min(...e.weekdays.map(r));return b(t,7*e.interval-n+a)}let n=+t.slice(0,4),r=t.slice(5,7)-1,i=+t.slice(8,10),a=e=>String(e).padStart(2,`0`);if(e.unit===`month`){let t=r+e.interval,o=n+Math.floor(t/12),s=(t%12+12)%12,c=e.monthDay===-1?S(o,s):e.monthDay??i;return e.monthDay&&e.monthDay!==-1&&e.monthDay>i&&e.interval===1&&e.monthDay<=S(n,r)?`${n}-${a(r+1)}-${a(e.monthDay)}`:e.monthDay===-1&&i<S(n,r)&&e.interval===1?`${n}-${a(r+1)}-${a(S(n,r))}`:`${o}-${a(s+1)}-${a(Math.min(c,S(o,s)))}`}let o=n+e.interval;return`${o}-${a(r+1)}-${a(Math.min(i,S(o,r)))}`}function le(e,t){let n=e.recurrence?ce(e.recurrence):null;if(!n)return null;let r=_(_(v(e.raw,` `),`done`,null),`cancelled`,null);r=r.replace(m,``),e.created&&(r=_(r,`created`,t));let i=e.due??e.scheduled??e.start;if(!i)return r;let a=(y(w(n,n.whenDone?t:i))-y(i))/ie;for(let t of[`due`,`scheduled`,`start`]){let n=e[t];n&&(r=_(r,t,b(n,a)))}return r}var ue={highest:`highest`,high:`high`,medium:`medium`,none:`none`,low:`low`,lowest:`lowest`};function de(e,t){return e=e.trim().toLowerCase(),e===`today`||e===`今天`?t:e===`tomorrow`||e===`明天`?b(t,1):e===`yesterday`||e===`昨天`?b(t,-1):/^\d{4}-\d{2}-\d{2}$/.test(e)?e:null}function fe(e,t){let n={filters:[],limit:null,sort:[],errors:[]},r={due:`due`,scheduled:`scheduled`,starts:`start`,start:`start`,done:`doneDate`};for(let i of e.split(`
`)){let e=i.trim();if(!e||e.startsWith(`#`))continue;let a=e.toLowerCase(),o;if(a===`not done`)n.filters.push(e=>!e.done&&!e.cancelled);else if(a===`done`)n.filters.push(e=>e.done);else if(o=/^(no|has) (due|scheduled|start) date$/.exec(a)){let e=o[2]===`start`?`start`:o[2],t=o[1]===`has`;n.filters.push(n=>!!n[e]===t)}else if(o=/^(due|scheduled|starts|start) (this|next) week$/.exec(a)){let e=r[o[1]],i=b(t,-((x(t)+6)%7)+(o[2]===`next`?7:0)),a=b(i,6);n.filters.push(t=>{let n=t[e];return!!n&&n>=i&&n<=a})}else{if(o=/^(due|scheduled|starts|start|done)(?: (on or before|on or after|before|after|on|in))? (.+)$/.exec(a)){let e=r[o[1]],i=de(o[3],t);if(i){let t=o[2]??`on`;n.filters.push(n=>{let r=n[e];return r?t===`before`?r<i:t===`after`?r>i:t===`on or before`?r<=i:t===`on or after`?r>=i:r===i:!1});continue}}if(o=/^path (includes|does not include) (.+)$/.exec(a)){let e=o[2].trim(),t=o[1]!==`includes`;n.filters.push(n=>n.path.toLowerCase().includes(e)!==t)}else if(o=/^(?:tag|tags) (?:includes?|include) #?(.+)$/.exec(a)){let e=o[1].trim();n.filters.push(t=>t.tags.some(t=>t.toLowerCase()===e||t.toLowerCase().startsWith(e+`/`)))}else if(o=/^description (includes|does not include) (.+)$/.exec(a)){let e=o[2].trim(),t=o[1]!==`includes`;n.filters.push(n=>n.text.toLowerCase().includes(e)!==t)}else if(o=/^priority is (above |below )?(highest|high|medium|none|low|lowest)$/.exec(a)){let e=s[ue[o[2]]],t=o[1]?.trim();n.filters.push(n=>{let r=s[n.priority??`none`];return t===`above`?r<e:t===`below`?r>e:r===e})}else(o=/^limit(?: to)? (\d+)(?: tasks?)?$/.exec(a))?n.limit=Number(o[1]):(o=/^sort by (due|priority|path|scheduled|start)$/.exec(a))?n.sort.push(o[1]):/^(group by|hide|show|short mode|explain)\b/.test(a)||n.errors.push(e)}}return n}function pe(e,t,n){let r=fe(t,n),i=e.filter(e=>r.filters.every(t=>t(e))),a=r.sort.length?r.sort:[`due`,`priority`,`path`];i=[...i].sort((e,t)=>{for(let n of a){let r=0;if(n===`priority`)r=s[e.priority??`none`]-s[t.priority??`none`];else if(n===`path`)r=e.path<t.path?-1:+(e.path>t.path);else{let i=n===`start`?`start`:n,a=e[i],o=t[i];r=a===o?0:a?o?a<o?-1:1:-1:1}if(r)return r}return e.path===t.path?e.line-t.line:e.path<t.path?-1:1});let o=i.length;return r.limit!==null&&(i=i.slice(0,r.limit)),{tasks:i,total:o,errors:r.errors}}var me=[`周日`,`周一`,`周二`,`周三`,`周四`,`周五`,`周六`],he=(e,t)=>{let n=`${+e.slice(5,7)}月${+e.slice(8,10)}日`;return`${t&&e.slice(0,4)!==t.slice(0,4)?`${e.slice(0,4)}年`:``}${n} ${me[x(e)]}`};function T(e,t){let n=e.trim().toLowerCase().replace(/\s+/g,``);if(!n)return null;let r={今天:0,today:0,明天:1,tomorrow:1,后天:2,dayaftertomorrow:2,大后天:3,昨天:-1,yesterday:-1};if(n in r)return b(t,r[n]);let i=x(t),a=/^(next)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.exec(n);if(a&&C[C.findIndex(e=>e.startsWith(a[2]))].startsWith(n.replace(/^next/,``))){let e=C.findIndex(e=>e.startsWith(a[2]));return a[1]?b(b(t,7-(i+6)%7),(e+6)%7):b(t,(e-i+7)%7)}if(n===`nextweek`)return b(t,7-(i+6)%7);if(n===`nextmonth`)return w({unit:`month`,interval:1,weekdays:null,monthDay:null,whenDone:!1},t);if(a=/^(?:in)?(\d{1,3})(days?|weeks?|months?)(?:later)?$/.exec(n),a){let e=+a[1];return a[2].startsWith(`week`)?b(t,7*e):a[2].startsWith(`month`)?w({unit:`month`,interval:e,weekdays:null,monthDay:null,whenDone:!1},t):b(t,e)}let o=/^(下)?(?:周|星期|礼拜)([一二三四五六日天])$/.exec(n);if(o){let e=oe[o[2]];return o[1]?b(b(t,7-(i+6)%7),(e+6)%7):b(t,(e-i+7)%7)}if(n===`下周`)return b(t,7-(i+6)%7);if(n===`下个月`||n===`下月`)return w({unit:`month`,interval:1,weekdays:null,monthDay:null,whenDone:!1},t);if(o=/^(\d{1,3})(天|日|d|周|w|个月)后?$/.exec(n),o){let e=+o[1];return o[2]===`周`||o[2]===`w`?b(t,7*e):o[2]===`个月`?w({unit:`month`,interval:e,weekdays:null,monthDay:null,whenDone:!1},t):b(t,e)}o=/^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(n);let s=e=>String(e).padStart(2,`0`),c=(e,t,n)=>t>=1&&t<=12&&n>=1&&n<=S(e,t-1);if(o)return c(+o[1],+o[2],+o[3])?`${o[1]}-${s(+o[2])}-${s(+o[3])}`:null;if(o=/^(\d{1,2})(?:-|\/|月)(\d{1,2})日?$/.exec(n),o){let e=+t.slice(0,4);if(!c(e,+o[1],+o[2]))return null;let n=`${e}-${s(+o[1])}-${s(+o[2])}`;if(n<t){if(e++,!c(e,+o[1],+o[2]))return null;n=`${e}-${s(+o[1])}-${s(+o[2])}`}return n}return null}var ge=[{keys:[`高`,`高优先级`,`high`,`优先级`],label:`高优先级`,insert:`⏫`,detail:`⏫`},{keys:[`最高`,`最高优先级`,`紧急`,`highest`],label:`最高优先级`,insert:`🔺`,detail:`🔺`},{keys:[`中`,`中优先级`,`medium`],label:`中优先级`,insert:`🔼`,detail:`🔼`},{keys:[`低`,`低优先级`,`low`],label:`低优先级`,insert:`🔽`,detail:`🔽`},{keys:[`每天`,`重复`,`daily`],label:`每天重复`,insert:`🔁 every day`,detail:`🔁 every day`},{keys:[`每周`,`重复`,`weekly`],label:`每周重复`,insert:`🔁 every week`,detail:`🔁 every week`},{keys:[`工作日`,`重复`],label:`工作日重复`,insert:`🔁 every weekday`,detail:`🔁 every weekday`},{keys:[`每月`,`重复`,`monthly`],label:`每月重复`,insert:`🔁 every month`,detail:`🔁 every month`},{keys:[`每年`,`重复`,`yearly`],label:`每年重复`,insert:`🔁 every year`,detail:`🔁 every year`}],_e=[`今天`,`明天`,`后天`,`周一`,`周二`,`周三`,`周四`,`周五`,`周六`,`周日`,`下周一`,`下周五`,`下周`,`下个月`],ve=[{keys:[`high`,`priority`],label:`high priority`,insert:`⏫`,detail:`⏫`},{keys:[`highest`,`urgent`],label:`highest priority`,insert:`🔺`,detail:`🔺`},{keys:[`medium`],label:`medium priority`,insert:`🔼`,detail:`🔼`},{keys:[`low`],label:`low priority`,insert:`🔽`,detail:`🔽`},{keys:[`daily`,`every`,`repeat`],label:`every day`,insert:`🔁 every day`,detail:`🔁 every day`},{keys:[`weekly`,`every`,`repeat`],label:`every week`,insert:`🔁 every week`,detail:`🔁 every week`},{keys:[`weekday`,`every`,`repeat`],label:`every weekday`,insert:`🔁 every weekday`,detail:`🔁 every weekday`},{keys:[`monthly`,`every`,`repeat`],label:`every month`,insert:`🔁 every month`,detail:`🔁 every month`},{keys:[`yearly`,`every`,`repeat`],label:`every year`,insert:`🔁 every year`,detail:`🔁 every year`}],ye=[`today`,`tomorrow`,`mon`,`tue`,`wed`,`thu`,`fri`,`sat`,`sun`,`next mon`,`next fri`,`next week`,`next month`],be=[`Jan`,`Feb`,`Mar`,`Apr`,`May`,`Jun`,`Jul`,`Aug`,`Sep`,`Oct`,`Nov`,`Dec`],xe=[`Sun`,`Mon`,`Tue`,`Wed`,`Thu`,`Fri`,`Sat`],Se=(e,t)=>`${xe[x(e)]}, ${be[e.slice(5,7)-1]} ${+e.slice(8,10)}${t&&e.slice(0,4)!==t.slice(0,4)?`, ${e.slice(0,4)}`:``}`;function Ce(e,t,n=`zh`){if(n===`en`)return we(e,t);let r=e.trim().toLowerCase(),a=[],o=(e,n,r)=>{let o=`${i[n]} ${r}`;a.some(e=>e.insert===o)||a.push({label:e,detail:`${i[n]} ${he(r,t)}`,insert:o})},s=/^(计划|开始|到期)/.exec(r)?.[1],c=s===`计划`?`scheduled`:s===`开始`?`start`:`due`,l=s?r.slice(s.length):r,u=T(l,t);u&&o((s&&s!==`到期`?s:``)+l,c,u);for(let e of _e)(!l||e.startsWith(l))&&(l||[`今天`,`明天`,`后天`,`下周一`].includes(e))&&o((s&&s!==`到期`?s:``)+e,c,T(e,t));if(!s)for(let e of ge)(r?e.keys.some(e=>e.startsWith(r)):[`高优先级`,`每周重复`].includes(e.label))&&a.push({label:e.label,detail:e.detail,insert:e.insert});return a.slice(0,12)}function we(e,t){let n=e.trim().toLowerCase().replace(/\s+/g,` `),r=[],a=(e,n,a)=>{let o=`${i[n]} ${a}`;r.some(e=>e.insert===o)||r.push({label:e,detail:`${i[n]} ${Se(a,t)}`,insert:o})},o=/^(scheduled|start|due) ?/.exec(n)?.[1],s=o===`scheduled`?`scheduled`:o===`start`?`start`:`due`,c=o?n.slice(o.length).trim():n,l=e=>o&&o!==`due`?`${o} ${e}`:e,u=c?T(c,t):null;u&&a(l(c),s,u);for(let e of ye)(!c||e.startsWith(c))&&(c||[`today`,`tomorrow`,`next mon`].includes(e))&&a(l(e),s,T(e,t));if(!o)for(let e of ve)(n?e.keys.some(e=>e.startsWith(n))||e.label.startsWith(n):[`high priority`,`every week`].includes(e.label))&&r.push({label:e.label,detail:e.detail,insert:e.insert});return r.slice(0,12)}var Te=/(^|[^\d])\d{1,2}\s*[:：]\s*\d{2}(?!\d)|\d{1,2}\s*(点|點|时|時)|[一二两三四五六七八九十]{1,3}\s*(点|點)|\d{1,2}\s*(am|pm|a\.m\.|p\.m\.)(?![a-z])|\b(noon|midnight)\b|(中午|正午)/i;function Ee(e){return Te.test(e)}var De=/(大后天|后天|明天|明早|今天|下个?月|(?:下)?(?:周|星期|礼拜)[一二三四五六日天末]|下周|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|\b(?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\bnext\s+(?:week|month)\b|\btomorrow\b|\btoday\b)/i;function Oe(e,t){let n=De.exec(e);return n?T(n[1].replace(/\s+/g,``).replace(/号$/,`日`).replace(/^明早$/,`明天`).replace(/末$/,`六`),t):null}var ke=/[前内底末初旬]|月|周|星期|礼拜|节|元旦|季度|\b(by|before|within|end of|next|this|in \d|weeks?|months?|days?|eow|eom|q[1-4])\b/i;function Ae(e){return ke.test(e)}function je(e){let t=[],n=0;for(let r of e.split(`
`))t.push({text:r,from:n,to:n+r.length}),n+=r.length+1;return t}var Me=/^(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/,Ne=/^\s*(```|~~~)/,Pe=/^(\s*)([-*+]|\d+[.)])[ \t]+/,Fe=/^\s*>/,Ie=/^\s*\|/,Le=/(?:^|\s)\^([A-Za-z0-9-]+)[ \t]*$/;function E(e){let t=je(e),n=[],r=[],i=0;if(t[0]?.text===`---`){for(i=1;i<t.length&&t[i].text!==`---`;i++);i=i<t.length?i+1:0}let a=null,o=()=>{if(!a)return;let n=t[a.start].from,i=t[a.end].to,o=e.slice(n,i),s=Le.exec(t[a.end].text);r.push({id:s?.[1],text:s?o.slice(0,o.length-(t[a.end].text.length-s.index)).trimEnd():o,startLine:a.start,endLine:a.end,from:n,to:i,kind:a.kind}),a=null},s=null;for(;i<t.length;i++){let e=t[i].text,r=Ne.exec(e);if(s){r&&r[1]===s&&(s=null);continue}if(r){o(),s=r[1];continue}if(!e.trim()){o();continue}let c=Me.exec(e);if(c){o(),n.push({level:c[1].length,text:c[2].trim(),line:i,from:t[i].from,to:t[i].to});continue}let l=Pe.exec(e)?`list`:Fe.test(e)?`quote`:Ie.test(e)?`table`:`paragraph`,u=e.length-e.trimStart().length;if(a){if(l!==`list`&&(a.kind===`list`?u>a.indent||l===`paragraph`:a.kind===l||a.kind===`paragraph`&&l===`paragraph`)&&!Le.test(t[a.end].text)){a.end=i;continue}o()}a={kind:l,start:i,end:i,indent:u}}return o(),{headings:n,blocks:r}}function D(e){return e.normalize(`NFC`).replace(/[#|^:[\]]/g,` `).replace(/\s+/g,` `).trim().toLowerCase()}function Re(e){return e.replace(/[#|^:[\]]/g,` `).replace(/\s+/g,` `).trim()}function ze(e){if(!e)return{};let t=e.trim();if(t.startsWith(`^`))return{block:t.slice(1)};let n=t.split(`#`).map(e=>e.trim()).filter(Boolean);return n.length?{heading:n[n.length-1]}:{}}function Be(e,t){let n=D(t);return E(e).headings.find(e=>D(e.text)===n)??null}function O(e,t){let{headings:n}=E(e),r=D(t),i=n.findIndex(e=>D(e.text)===r);if(i<0)return null;let a=n[i],o=n.slice(i+1).find(e=>e.level<=a.level),s=o?o.from:e.length;return{heading:a,from:a.from,to:s,text:e.slice(a.from,s).replace(/\s+$/,``)}}function k(e,t){return E(e).blocks.find(e=>e.id===t)??null}function Ve(e,t){let{heading:n,block:r}=ze(t);if(r)return k(e,r)?.text??null;if(n)return O(e,n)?.text??null;let i=/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(e);return i?e.slice(i[0].length).replace(/^\s+/,``):e}function He(e=Math.random){let t=``;for(let n=0;n<6;n++)t+=`abcdefghijklmnopqrstuvwxyz0123456789`[Math.floor(e()*36)];return t}function Ue(e,t,n=He()){let r=E(e).blocks.find(e=>t>=e.startLine&&t<=e.endLine);if(!r)return null;if(r.id)return{text:e,id:r.id};if(r.kind===`table`)return{text:`${e.slice(0,r.to)}\n\n^${n}${e.slice(r.to)}`,id:n};let i=r.to;return{text:`${e.slice(0,i).replace(/[ \t]+$/,``)} ^${n}${e.slice(i)}`,id:n}}function A(e){let t=/^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(e);return t?{fm:t[1]??``,end:t[0].length}:null}var j=new Set([`tags`,`aliases`,`alias`,`cssclasses`]),M=/^\d{4}-\d{2}-\d{2}$/,N=/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?$/,We=/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/,Ge=/^([^\s:#\-'"[{][^:]*?|"[^"]*"|'[^']*'):(?:[ \t]+(.*?))?[ \t]*$/;function P(e){let t=e.trim();if(t.length>=2&&t.startsWith(`"`)&&t.endsWith(`"`))try{return JSON.parse(t)}catch{return t.slice(1,-1)}return t.length>=2&&t.startsWith(`'`)&&t.endsWith(`'`)?t.slice(1,-1).replace(/''/g,`'`):t}function Ke(e){let t=[],n=``,r=null;for(let i of e)r?(n+=i,i===r&&(r=null)):i===`"`||i===`'`?(r=i,n+=i):i===`,`?(t.push(n),n=``):n+=i;return t.push(n),t.map(P).map(e=>e.trim()).filter(e=>e!==``)}function qe(e,t){if(t===``||t===`~`||t===`null`)return{type:j.has(e.toLowerCase())?`list`:`text`,value:j.has(e.toLowerCase())?[]:null};if(t.startsWith(`[`))return t.endsWith(`]`)?{type:`list`,value:Ke(t.slice(1,-1))}:null;if(t.startsWith(`{`)||t.startsWith(`|`)||t.startsWith(`>`)||t.startsWith(`&`)||t.startsWith(`*`)||t.startsWith(`!`))return null;let n=t.startsWith(`"`)||t.startsWith(`'`);if(n&&!(t.length>=2&&t.endsWith(t[0])))return null;let r=P(t);return j.has(e.toLowerCase())?{type:`list`,value:n?[r]:r.split(e.toLowerCase()===`tags`?/[,\s]+/:/,/).map(e=>e.trim().replace(/^#/,``)).filter(Boolean)}:n?{type:`text`,value:r}:/^\s*#/.test(t)||/ #/.test(t)?null:t===`true`||t===`false`?{type:`checkbox`,value:t===`true`}:We.test(t)?{type:`number`,value:Number(t)}:M.test(t)?{type:`date`,value:t}:N.test(t)?{type:`datetime`,value:t.replace(` `,`T`)}:{type:`text`,value:t}}function F(e){let t=e.split(/\r?\n/),n=[];for(let e=0;e<t.length;e++){let r=t[e];if(!r.trim())continue;let i=Ge.exec(r);if(!i)return null;let a=P(i[1]).trim(),o=(i[2]??``).trim();if(!a||n.some(e=>e.key===a))return null;if(o===``&&e+1<t.length&&/^[ \t]*-([ \t]|$)/.test(t[e+1])){let r=[],i=e+1;for(;i<t.length&&/^[ \t]*-([ \t]|$)/.test(t[i]);){let e=t[i].replace(/^[ \t]*-[ \t]*/,``).trim();if(e.startsWith(`[`)||e.startsWith(`{`)||/^[^"'][^:]*:\s/.test(e))return null;e&&r.push(P(e).replace(a.toLowerCase()===`tags`?/^#/:/^$/,``)),i++}n.push({key:a,type:`list`,value:r,raw:t.slice(e,i).join(`
`)}),e=i-1;continue}if(e+1<t.length&&/^[ \t]+\S/.test(t[e+1]))return null;let s=qe(a,o);if(!s)return null;n.push({key:a,...s,raw:r})}return n}function Je(e){return!!(e===``||e!==e.trim()||/^[-?:,[\]{}#&*!|>'"%@`]/.test(e)||/: |\s#/.test(e)||e.endsWith(`:`)||/^(true|false|null|~|yes|no|on|off)$/i.test(e)||We.test(e)||M.test(e)||N.test(e))}var I=e=>Je(e)?JSON.stringify(e):e,Ye=e=>/^[^\s:#\-'"[{][^:]*$/.test(e)&&e===e.trim()?e:JSON.stringify(e);function L(e){if(e.raw!==void 0)return e.raw;let t=Ye(e.key),n=e.value;switch(e.type){case`list`:{let e=Array.isArray(n)?n.filter(e=>e.trim()!==``):[];return e.length?`${t}:\n`+e.map(e=>`  - ${I(e)}`).join(`
`):`${t}: []`}case`checkbox`:return`${t}: ${n===!0?`true`:`false`}`;case`number`:return typeof n==`number`&&Number.isFinite(n)?`${t}: ${n}`:`${t}:`;case`date`:case`datetime`:return typeof n==`string`&&n?`${t}: ${n}`:`${t}:`;default:return typeof n==`string`&&n!==``?`${t}: ${I(n)}`:`${t}:`}}function Xe(e){return e.map(L).join(`
`)}function Ze(e,t){let n=A(e),r=n?e.slice(n.end):e;return t.length?`---\n${Xe(t)}\n---\n`+(n?r:r?`
`+r:``):r.replace(/^\n/,``)}function Qe(e,t){let n=Array.isArray(e)?e.join(`, `):e===null?``:String(e);switch(t){case`list`:return Array.isArray(e)?e:n?n.split(/,\s*/).filter(Boolean):[];case`checkbox`:return e===!0||n===`true`;case`number`:{let e=Number(n);return n&&Number.isFinite(e)?e:null}case`date`:return M.test(n)?n:N.test(n)?n.slice(0,10):null;case`datetime`:return N.test(n)?n.replace(` `,`T`):M.test(n)?`${n}T00:00`:null;default:return n||null}}var $e=/^(\d{4})-(\d{1,2})-(\d{1,2})$/,R=e=>{let t=$e.exec(e);return Date.UTC(+t[1],t[2]-1,+t[3])/864e5},et=e=>new Date(e*864e5).toISOString().slice(0,10),z=(e,t)=>et(R(e)+t),B=e=>{let t=$e.exec(e.trim());if(!t)return null;let n=et(Date.UTC(+t[1],t[2]-1,+t[3])/864e5);return n===`${t[1]}-${t[2].padStart(2,`0`)}-${t[3].padStart(2,`0`)}`?n:null},tt=e=>{let t=new Date(R(e)*864e5).getUTCDay();return t===0?7:t},nt=(e,t)=>{let[n,r]=e.split(`-`).map(Number);return new Date(Date.UTC(n,r-1+t,1)).toISOString().slice(0,10)};function rt(e,t){let n=e.trim().toLowerCase().replace(/\s+/g,` `),r={today:0,今天:0,tomorrow:1,明天:1,yesterday:-1,昨天:-1,后天:2};if(n in r){let e=z(t,r[n]);return[e,z(e,1)]}let i=z(t,1-tt(t)),a={"this week":0,本周:0,这周:0,"next week":1,下周:1,"last week":-1,上周:-1};if(n in a){let e=z(i,7*a[n]);return[e,z(e,7)]}let o={"this month":0,本月:0,这个月:0,"next month":1,下月:1,下个月:1};if(n in o)return[nt(t,o[n]),nt(t,o[n]+1)];let s=/^(?:next (\d{1,2}) days?|未来 ?(\d{1,2}) ?天)$/.exec(n);if(s){let e=Number(s[1]??s[2]);return e>0?[t,z(t,e)]:null}if(s=/^(?:on )?(\d{4}-\d{1,2}-\d{1,2})$/.exec(n),s){let e=B(s[1]);return e?[e,z(e,1)]:null}if(s=/^(?:from )?(\d{4}-\d{1,2}-\d{1,2}) ?(?:to|~|～|至|到|-|–) ?(\d{4}-\d{1,2}-\d{1,2})$/.exec(n),s){let e=B(s[1]),t=B(s[2]);return e&&t&&t>=e?[e,z(t,1)]:null}return null}function it(e,t){let n={from:t,to:z(t,1),calendars:[],titles:[],hideAllDay:!1,hideDeclined:!1,limit:null,errors:[]},r=!1;for(let i of e.split(`
`)){let e=i.trim();if(!e||e.startsWith(`#`)||e.startsWith(`//`))continue;let a=rt(e,t);if(a){r?n.errors.push(`时间只能写一个：${e}`):([n.from,n.to]=a,r=!0);continue}let o=/^(?:calendar (?:includes|is)|日历 ?(?:包含|是)) ?[:：]? ?(.+)$/i.exec(e);o?n.calendars.push(o[1].trim()):(o=/^(?:title includes|标题 ?包含) ?[:：]? ?(.+)$/i.exec(e),o?n.titles.push(o[1].trim()):/^(hide all-?day|no all-?day|不显示全天(事件)?)$/i.test(e)?n.hideAllDay=!0:/^(hide declined|不显示已?拒绝(的)?)$/i.test(e)?n.hideDeclined=!0:(o=/^(?:limit|最多) ?(\d{1,3}) ?(?:条|个)?$/i.exec(e),o?n.limit=Math.max(1,Number(o[1])):n.errors.push(e)))}return R(n.to)-R(n.from)>62&&(n.to=z(n.from,62),n.errors.push(`一次最多显示 62 天`)),n}function at(e,t){let n=(e,t)=>t.some(t=>e.toLowerCase().includes(t.toLowerCase())),r=e.filter(e=>(!t.calendars.length||n(e.calendar,t.calendars))&&(!t.titles.length||n(`${e.title}\n${e.location}`,t.titles))&&!(t.hideAllDay&&e.allDay)&&!(t.hideDeclined&&e.selfStatus===`DECLINED`));return t.limit?r.slice(0,t.limit):r}({...Object.fromEntries(Object.entries({手帐:`Journal`,会议:`Meeting`,邮件:`Email`,人:`Person`,组织:`Organization`,项目:`Project`,文档:`Doc`,博客:`Blog`,视图:`View`,回顾:`Review`}).map(([e,t])=>[t.toLowerCase(),e]))});var ot={大类:`category`,助理:`assistant`,快捷指令:`actions`,输出:`output`,文件夹:`folder`},st=[...Object.keys(ot),...Object.values(ot)];function ct(e){let t=A(e);if(!t)return e;let n=t.fm.split(`
`),r=[],i=!1;for(let e of n){let t=/^([^\s:#][^:]*?)\s*:/.exec(e)?.[1];t===void 0?/^\s/.test(e)||(i=!1):i=st.includes(t.trim().toLowerCase()),i||r.push(e)}if(r.length===n.length)return e;let a=r.join(`
`);return`---\n${a}${a?`
`:``}---\n`+e.slice(t.end)}var V={zh:{templates:`模板`,daily:`日记`,dailyTemplate:`日记`,meetings:`会议`,transcripts:`转写`,attachments:`附件`,skills:`技能`,mail:`邮件`,mailTodo:`邮件待办`,aiChats:`AI 对话`},en:{templates:`Templates`,daily:`Journal`,dailyTemplate:`Journal`,meetings:`Meetings`,transcripts:`Transcripts`,attachments:`Attachments`,skills:`Skills`,mail:`Mail`,mailTodo:`Mail tasks`,aiChats:`AI chats`}};V.zh.templates,V.zh.daily,V.zh.dailyTemplate,V.zh.meetings;function H(e,t){let n=new Date(Date.UTC(e.year,e.month-1,e.day+t));return{...e,year:n.getUTCFullYear(),month:n.getUTCMonth()+1,day:n.getUTCDate()}}var lt=[`星期日`,`星期一`,`星期二`,`星期三`,`星期四`,`星期五`,`星期六`],ut=[`周日`,`周一`,`周二`,`周三`,`周四`,`周五`,`周六`],dt=[`Sunday`,`Monday`,`Tuesday`,`Wednesday`,`Thursday`,`Friday`,`Saturday`],ft=[`January`,`February`,`March`,`April`,`May`,`June`,`July`,`August`,`September`,`October`,`November`,`December`];function U(e){return new Date(Date.UTC(e.year,e.month-1,e.day)).getUTCDay()}function pt(e){let t=new Date(Date.UTC(e.year,e.month-1,e.day)),n=t.getUTCDay()||7;t.setUTCDate(t.getUTCDate()+4-n);let r=Date.UTC(t.getUTCFullYear(),0,1);return Math.ceil(((t.getTime()-r)/864e5+1)/7)}var W=(e,t=2)=>String(e).padStart(t,`0`);function G(e,t){return e.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|EEEE|EEE|HH|H|mm|ss|WW|W/g,(e,n)=>{if(n!==void 0)return n;switch(e){case`MMMM`:return ft[t.month-1];case`MMM`:return ft[t.month-1].slice(0,3);case`EEEE`:return dt[U(t)];case`EEE`:return dt[U(t)].slice(0,3);case`YYYY`:return W(t.year,4);case`YY`:return W(t.year%100);case`MM`:return W(t.month);case`M`:return String(t.month);case`DD`:return W(t.day);case`D`:return String(t.day);case`dddd`:return lt[U(t)];case`ddd`:return ut[U(t)];case`HH`:return W(t.hour);case`H`:return String(t.hour);case`mm`:return W(t.minute);case`ss`:return W(t.second);case`WW`:return W(pt(t));case`W`:return String(pt(t))}return e})}function mt(e,t){e=ct(e);let n=null,r=``,i=0;for(let a of e.matchAll(/\{\{\s*(title|date|time|yesterday|tomorrow|cursor)\s*(?:([+-])\s*(\d+))?\s*(?::([^}]*))?\}\}/g)){r+=e.slice(i,a.index),i=a.index+a[0].length;let o=a[4]?.trim(),s=a[2]?(a[2]===`-`?-1:1)*Number(a[3]):0;switch(a[1]){case`title`:r+=t.title;break;case`date`:r+=G(o||`YYYY-MM-DD`,H(t.date,s));break;case`time`:r+=G(o||`HH:mm`,t.date);break;case`yesterday`:r+=G(o||`YYYY-MM-DD`,H(t.date,-1));break;case`tomorrow`:r+=G(o||`YYYY-MM-DD`,H(t.date,1));break;case`cursor`:n===null&&(n=r.length)}}return r+=e.slice(i),{text:r,cursor:n}}function ht(e,t,n){let r=A(n.text),i=r?n.text.slice(r.end):n.text,a=n.cursor===null?null:r?Math.max(0,n.cursor-r.end):n.cursor,o=A(e),s=``,c=e,l=t;if(o&&(s=e.slice(0,o.end),c=e.slice(o.end),l=Math.max(0,t-o.end)),r){let e=F(r.fm),t=o?F(o.fm):[];if(e&&t){let n=[...t];for(let t of e){let e=n.findIndex(e=>e.key===t.key);if(e<0)n.push(t);else if(Array.isArray(n[e].value)&&Array.isArray(t.value)){let r=[...new Set([...n[e].value,...t.value])];r.length!==n[e].value.length&&(n[e]={key:t.key,type:`list`,value:r})}}s=Ze(``,n).replace(/\n*$/,`
`),!o&&c&&!c.startsWith(`
`)&&(s+=`
`)}else o||(s=n.text.slice(0,r.end))}let u=c.slice(0,l),d=c.slice(l),f=i.replace(/^\n+/,``),p=``;u&&!u.endsWith(`
`)?p=`

`:u&&!u.endsWith(`

`)&&f&&(p=`
`);let m=d&&!f.endsWith(`
`)?`
`:``,h=s+u+p+f+m+d,g=s.length+u.length+p.length,_=i.length-i.replace(/^\n+/,``).length;return{text:h,cursor:a===null?g+f.length:g+Math.max(0,a-_)}}var gt=[{name:`日记`,content:`---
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
`}],_t=[{name:`Journal`,content:`---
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
`}],vt=e=>e===`en`?_t:gt,K=`随手记`,q=`随心聊`,J=`Jottings`,Y=`Quick chat`,yt=[K,q,`对话记`,J,Y],X=[K,J],Z=[q,`对话记`,Y],bt=e=>e===`en`?{jot:J,chat:Y,tomorrow:`Tomorrow`}:{jot:K,chat:q,tomorrow:`明天`},xt=/^(好的?|好吧|嗯+|哦+|噢+|行|可以|收到|知道了|明白了?|谢谢(你|啦)?|多谢|辛苦了|ok(ay)?|thanks?( you)?|thx|👍|🙏)[\s!！。.~～]*$/i,St=e=>!!e.trim()&&!xt.test(e.trim());function Ct(e){let t=[],n=0,r=!1;for(let i of e.split(`
`)){if(/^\s*(```|~~~)/.test(i)){r=!r;continue}if(r)continue;let e=/^(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(i);if(e){n&&e[1].length<=n&&(n=0),!n&&yt.includes(e[2])&&(n=e[1].length);continue}if(!n)continue;let a=/^[-*+][ \t]+(?!\[[ xX]\])(\S.*)$/.exec(i);a?t.push(a[1]):/^[ \t]+\S/.test(i)&&t.length&&(t[t.length-1]+=`
`+i.trim())}return t}function wt(e){return e.replace(/^\s*\d{1,2}:\d{2}\s+/,``).replace(/\s*→\s*\[\[[^\]\n]*\]\]/g,``).replace(/\s+/g,` `).trim()}function Tt(e,t=K){let n=!1,r=null,i=0;for(let a of e.split(`
`)){let o=i;if(i+=a.length+1,/^\s*(```|~~~)/.test(a)){n=!n;continue}if(n)continue;let s=/^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(a);if(!s)continue;let c=s[1].length;if(r){if(c<=r.level)return{headingEnd:r.headingEnd,end:o}}else s[2].trim()===t&&(r={level:c,headingEnd:Math.min(i,e.length)})}return r?{headingEnd:r.headingEnd,end:e.length}:null}function Et(e,t){let[n,...r]=e.trim().replace(/\r\n/g,`
`).split(`
`);return`- ${t} ${n}`+r.map(e=>`
`+(e.trim()?`  `+e:``)).join(``)}function Q(e,t){for(let n of t){let t=Tt(e,n);if(t)return{name:n,...t}}return null}function Dt(e,t,n,r=K,i=`zh`){return Ot(e,Et(t,n),r,i)}function Ot(e,t,n=K,r=`zh`){let i=Z.includes(n),a=i?Z:X,o=Tt(e,n)??Q(e,a),s=Q(e,i?X:Z),c=s?s.name===`Jottings`||s.name===`Quick chat`?`en`:`zh`:r;if(o||(n=i?bt(c).chat:bt(c).jot),o){let n=e.slice(o.headingEnd,o.end).replace(/\s+$/,``),r=o.headingEnd+n.length,i=e.slice(0,r),a=e.slice(r),s=n.slice(n.lastIndexOf(`
`)+1),c=n?/^([-*+]|\d+\.)[ \t]|^[ \t]+\S/.test(s)?`
`:`

`:i.endsWith(`

`)?``:i.endsWith(`
`)?`
`:`

`,l=a.replace(/^\n*/,``);return i+c+t+`
`+(l?`
`+l:``)}let l=`## ${n}\n\n${t}\n`,u=i?Q(e,X):null;if(u){let t=e.slice(0,u.end).replace(/\s+$/,``),n=e.slice(u.end).replace(/^\n*/,``);return t+`

`+l+(n?`
`+n:``)}let d=/^##[ \t]+(明天|Tomorrow)[ \t]*$/m.exec(e);return d?e.slice(0,d.index)+l+`
`+e.slice(d.index):e+(e&&!e.endsWith(`
`)?`

`:e?`
`:``)+l}function kt(e){let t=Q(e,X);if(!t||Q(e,Z))return e;let n=e.slice(0,t.end).replace(/\s+$/,``),r=e.slice(t.end).replace(/^\n*/,``);return n+`

## `+(t.name===`Jottings`?Y:q)+`
`+(r?`
`+r:``)}function At(e){let t=/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(e);return t?e.slice(t[0].length):e}function jt(e,t){let n=t.trim();return n?n.startsWith(`^`)?k(e,n.slice(1))?.text??null:O(e,n)?.text??null:At(e)}var Mt=new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,961987163,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,310598401,607225278,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0xfc19dc6,604807628,770255983,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x6ca6351,338241895,666307205,773529912,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,275423344,430227734,506948616,659060556,883997877,958139571,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);function Nt(e){let t=[];for(let n=0;n<e.length;n++){let r=e.charCodeAt(n);if(r>=55296&&r<=56319&&n+1<e.length){let t=e.charCodeAt(n+1);t>=56320&&t<=57343?(r=65536+(r-55296<<10)+(t-56320),n++):r=65533}else r>=55296&&r<=57343&&(r=65533);r<128?t.push(r):r<2048?t.push(192|r>>6,128|r&63):r<65536?t.push(224|r>>12,128|r>>6&63,128|r&63):t.push(240|r>>18,128|r>>12&63,128|r>>6&63,128|r&63)}return Uint8Array.from(t)}function Pt(e){let t=typeof e==`string`?Nt(e):e,n=t.length*8,r=new Uint8Array((t.length+8>>6)+1<<6);r.set(t),r[t.length]=128;let i=new DataView(r.buffer);i.setUint32(r.length-8,Math.floor(n/4294967296)),i.setUint32(r.length-4,n>>>0);let a=new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,528734635,0x5be0cd19]),o=new Uint32Array(64),s=(e,t)=>e>>>t|e<<32-t;for(let e=0;e<r.length;e+=64){for(let t=0;t<16;t++)o[t]=i.getUint32(e+t*4);for(let e=16;e<64;e++){let t=s(o[e-15],7)^s(o[e-15],18)^o[e-15]>>>3,n=s(o[e-2],17)^s(o[e-2],19)^o[e-2]>>>10;o[e]=o[e-16]+t+o[e-7]+n>>>0}let[t,n,r,c,l,u,d,f]=a;for(let e=0;e<64;e++){let i=f+(s(l,6)^s(l,11)^s(l,25))+(l&u^~l&d)+Mt[e]+o[e]>>>0,a=(s(t,2)^s(t,13)^s(t,22))+(t&n^t&r^n&r)>>>0;f=d,d=u,u=l,l=c+i>>>0,c=r,r=n,n=t,t=i+a>>>0}a[0]+=t,a[1]+=n,a[2]+=r,a[3]+=c,a[4]+=l,a[5]+=u,a[6]+=d,a[7]+=f}return[...a].map(e=>e.toString(16).padStart(8,`0`)).join(``)}var $={"todo.parseLine":(e,t=0)=>h(e,t),"todo.parse":e=>g(e),"todo.setDate":(e,t,n)=>_(e,t,n),"todo.setPriority":(e,t)=>ee(e,t),"todo.toggle":(e,t,n)=>ne(e,t,n),"todo.setDateInNote":(e,t,n,r)=>re(e,t,n,r),"todo.parseRecurrence":e=>ce(e),"todo.nextDate":(e,t)=>w(e,t),"todo.nextOccurrence":(e,t)=>le(e,t),"todo.runQuery":(e,t,n)=>{let r=new Map(e.map((e,t)=>[e,t])),i=pe(e,t,n);return{order:i.tasks.map(e=>r.get(e)),total:i.total,errors:i.errors}},"todo.dateFromWord":(e,t)=>T(e,t),"todo.dueInText":(e,t)=>Oe(e,t),"todo.hasClockTime":e=>Ee(e),"todo.looksTimed":e=>Ae(e),"todo.suggestions":(e,t,n=`zh`)=>Ce(e,t,n),"structure.parse":e=>E(e),"structure.headingKey":e=>D(e),"structure.headingLinkText":e=>Re(e),"structure.parseSubpath":e=>ze(e??void 0),"structure.findHeading":(e,t)=>Be(e,t),"structure.findSection":(e,t)=>O(e,t),"structure.findBlock":(e,t)=>k(e,t),"structure.extract":(e,t)=>Ve(e,t??void 0),"structure.ensureBlockId":(e,t,n)=>Ue(e,t,n),"properties.split":e=>A(e),"properties.parse":e=>F(e),"properties.serialize":e=>L(e),"properties.setFrontmatter":(e,t)=>Ze(e,t),"properties.convert":(e,t)=>({value:Qe(e,t),type:t}),"calquery.parse":(e,t)=>it(e,t),"calquery.filter":(e,t)=>{let n=new Map(e.map((e,t)=>[e,t]));return at(e,t).map(e=>n.get(e))},"template.format":(e,t)=>G(e,t),"template.stripTypeKeys":e=>ct(e),"template.render":(e,t,n)=>mt(e,{title:t,date:n}),"template.insert":(e,t,n)=>ht(e,t,{text:n.text,cursor:n.cursor??null}),"template.defaults":e=>vt(e),"journal.worthJotting":e=>St(e),"journal.jotKey":e=>wt(e),"journal.items":e=>Ct(e),"journal.append":(e,t,n,r,i)=>Dt(e,t,n,r,i),"journal.appendItem":(e,t,n,r)=>Ot(e,t,n,r),"journal.withChatSection":e=>kt(e),"memory.sectionText":(e,t)=>jt(e,t),"memory.sectionHash":(e,t)=>{let n=jt(e,t);return n===null?null:Pt(n.replace(/\s+/g,` `).trim()).slice(0,16)}};function Ft(e,t){try{let n=Object.prototype.hasOwnProperty.call($,e)?$[e]:void 0;if(!n)return JSON.stringify({error:`unknown method: ${e}`});let r=n(...JSON.parse(t));return JSON.stringify({ok:r===void 0?null:r})}catch(e){return JSON.stringify({error:e instanceof Error?`${e.name}: ${e.message}`:String(e)})}}globalThis.ArdelvaCore={call:Ft,methods:Object.keys($)}})();