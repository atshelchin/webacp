// The design kit every widget gets: the page's look as ready-made pieces, so
// an agent assembles a tool from them instead of designing one from scratch
// (spacing, type, controls, states all decided here, once). Documented for
// the agent in the show_widget description (tools.ts).

export const KIT_CSS = `
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;overflow-x:hidden}
body{padding:16px;background:transparent;color:var(--text);font:15px/1.55 system-ui,-apple-system,'Segoe UI','PingFang SC',sans-serif;-webkit-font-smoothing:antialiased}
:root{accent-color:var(--accent);--r:10px}
img,svg,canvas,video{max-width:100%}
h1,h2,h3{margin:0;line-height:1.3;font-weight:650}h1{font-size:19px}h2{font-size:16.5px}h3{font-size:14.5px}
p{margin:0}
a{color:var(--accent)}

/* expanded (full screen): a centered column with room around it */
html.expanded body{padding:32px 28px 48px}
html.expanded body>*{max-width:760px;margin-left:auto;margin-right:auto}
html.expanded .app{max-width:640px;gap:24px}
html.expanded .hero .value{font-size:42px}
@media (max-width:640px){html.expanded body{padding:20px 16px 32px}}

/* layout */
.app{display:grid;gap:20px;max-width:560px;margin:0 auto}
.stack{display:grid;gap:12px}.stack.tight{gap:6px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.row.between{justify-content:space-between}.row.end{justify-content:flex-end}
.row>.grow,.grow{flex:1;min-width:0}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.section{display:grid;gap:12px;padding-top:18px;border-top:1px solid var(--line)}
.section:first-child{border-top:0;padding-top:0}
.section-title{font-size:13px;font-weight:600;color:var(--muted);letter-spacing:.01em}

/* type */
.muted{color:var(--muted)}.small{font-size:13px}.mono{font-family:var(--mono);font-size:12.5px;overflow-wrap:anywhere}
.num{font-variant-numeric:tabular-nums}
.hero{display:grid;gap:2px}
.hero .label{font-size:13px;color:var(--muted)}
.hero .value{font-size:34px;font-weight:700;letter-spacing:-.02em;line-height:1.15;font-variant-numeric:tabular-nums}
.hero .sub{font-size:13.5px;color:var(--muted)}

/* controls */
.field{display:grid;gap:6px}
.field>label,.label{font-size:13px;color:var(--muted);font-weight:500}
.field .hint{font-size:12.5px;color:var(--muted)}
input:not([type=checkbox]):not([type=radio]):not([type=range]),select,textarea{font:inherit;font-size:15px;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:var(--r);height:40px;padding:0 12px;width:100%;min-width:0;outline:none;transition:border-color .15s,box-shadow .15s}
textarea{height:auto;min-height:84px;padding:10px 12px;resize:vertical;line-height:1.5}
input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
input::placeholder,textarea::placeholder{color:var(--faint)}
input[type=range]{width:100%}
button{font:inherit;font-size:14.5px;font-weight:550;height:40px;padding:0 16px;border-radius:var(--r);border:1px solid var(--line);background:var(--bg);color:var(--text);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;transition:background .15s,border-color .15s,filter .15s}
button:hover{background:var(--hover)}
button:disabled{opacity:.5;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.primary:hover{filter:brightness(1.08);background:var(--accent)}
button.ghost{background:transparent;border-color:transparent;color:var(--muted)}
button.ghost:hover{background:var(--hover);color:var(--text)}
button.danger{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 35%,var(--line))}
button.block{width:100%}
button.icon{width:40px;padding:0}
button.sm{height:32px;padding:0 12px;font-size:13px}
.input-group{display:flex}
.input-group>input,.input-group>select{border-radius:var(--r) 0 0 var(--r)}
.input-group>button{border-radius:0 var(--r) var(--r) 0;margin-left:-1px;height:auto;align-self:stretch;padding:0 14px}
.segmented{display:inline-flex;background:var(--panel);border-radius:var(--r);padding:3px;gap:3px}
.segmented>button{height:32px;border:0;background:transparent;color:var(--muted);font-size:13.5px;padding:0 12px;border-radius:8px}
.segmented>button.on,.segmented>button[aria-pressed=true]{background:var(--bg);color:var(--text);box-shadow:0 1px 3px rgb(0 0 0 / .12)}
label.check{display:flex;align-items:center;gap:8px;font-size:14.5px;cursor:pointer}

/* values and lists */
.copyable{display:flex;align-items:center;gap:6px;padding:4px 4px 4px 12px;background:var(--panel);border-radius:var(--r);min-height:40px}
.copyable>:first-child{flex:1;min-width:0;font-family:var(--mono);font-size:13px;overflow-wrap:anywhere}
.copyable>button{height:32px;width:32px;padding:0;border:0;background:transparent;color:var(--muted)}
.copyable>button:hover{background:var(--hover);color:var(--text)}
.list{display:grid;border:1px solid var(--line);border-radius:12px;overflow:hidden}
.list>.item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;min-height:44px}
.list>.item+.item{border-top:1px solid var(--line)}
.item .value{font-variant-numeric:tabular-nums;font-weight:550;text-align:right}
.badge{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;font-size:12px;font-weight:600;background:var(--panel);color:var(--muted)}
.badge.ok{background:color-mix(in srgb,var(--ok) 14%,transparent);color:var(--ok)}
.badge.warn{background:color-mix(in srgb,var(--warn) 16%,transparent);color:var(--warn)}
.badge.bad{background:color-mix(in srgb,var(--bad) 12%,transparent);color:var(--bad)}
.chip{display:inline-block;padding:2px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent);font-size:12.5px;font-weight:550}

/* feedback */
.status{padding:10px 12px;border-radius:var(--r);font-size:13.5px;background:var(--panel);color:var(--text)}
.status.ok{background:color-mix(in srgb,var(--ok) 12%,transparent);color:var(--ok)}
.status.warn{background:color-mix(in srgb,var(--warn) 14%,transparent);color:color-mix(in srgb,var(--warn) 80%,var(--text))}
.status.error{background:color-mix(in srgb,var(--bad) 10%,transparent);color:var(--bad)}
.status:empty,[hidden]{display:none!important}
.empty{color:var(--muted);text-align:center;padding:24px 12px;font-size:14px}
details.advanced{border:1px solid var(--line);border-radius:var(--r)}
details.advanced>summary{cursor:pointer;list-style:none;padding:10px 12px;font-size:14px;color:var(--muted);display:flex;justify-content:space-between}
details.advanced>summary::after{content:'▾'}
details.advanced[open]>summary::after{content:'▴'}
details.advanced>summary::-webkit-details-marker{display:none}
details.advanced>:not(summary){margin:0 12px 12px}

/* explanations (small figures) */
.flow{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px}
.flow .node{padding:6px 12px;border:1px solid var(--line);border-radius:999px;font-weight:550;white-space:nowrap}
.flow .edge{color:var(--muted);font-size:12.5px;white-space:nowrap}.flow .edge::after{content:' →'}
.stats{display:flex;gap:12px 28px;flex-wrap:wrap}.stats b{display:block;font-size:22px;font-weight:700;letter-spacing:-.01em}.stats small{color:var(--muted);font-size:12.5px}
.tex{font-size:1.05em}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{border-bottom:1px solid var(--line);padding:8px 10px;text-align:left}th{color:var(--muted);font-weight:600;font-size:13px}
`;

const COPY_ICON =
	'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON =
	'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';

/** Behavior that comes with the kit: buttons with data-copy copy the text
 * of the element they name (an empty one gets a copy icon). */
export const KIT_JS = `
(function(){
  function fill(){document.querySelectorAll('button[data-copy]').forEach(function(b){if(!b.innerHTML.trim()){b.innerHTML='${COPY_ICON}';b.setAttribute('aria-label',b.getAttribute('aria-label')||'Copy')}})}
  addEventListener('DOMContentLoaded',fill);new MutationObserver(fill).observe(document.documentElement,{childList:true,subtree:true});
  addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('button[data-copy]');if(!b)return;var t=document.querySelector(b.getAttribute('data-copy'));if(!t)return;
    var text=('value' in t&&t.value!==undefined&&t.tagName!=='BUTTON')?t.value:t.textContent;
    var done=function(){var old=b.innerHTML;b.innerHTML=b.textContent.trim()&&old.indexOf('<svg')<0?'Copied':'${CHECK_ICON}';setTimeout(function(){b.innerHTML=old},1200)};
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text.trim()).then(done,function(){parent.postMessage({webacp:'copy',text:text.trim()},'*');done()})}else{parent.postMessage({webacp:'copy',text:text.trim()},'*');done()}});
})();
`;
