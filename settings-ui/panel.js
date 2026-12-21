"use strict";
(function(){
  const invoke=window.__TAURI__.core.invoke, isWindows=/Win/.test(navigator.platform||navigator.userAgent);
  const back=document.getElementById("back-to-chat");const single=isWindows||!!window.__WHATRUST_SINGLE__;back.hidden=!single;
  let dirty=false, attentionDirty=false, cleanupDirty=false, diagnosticsBusy=false, timer;
  document.querySelector(".prefs").addEventListener("input",e=>{
    if(e.target.closest("#sec-attention")) {
      if(e.target.closest("#attention-settings form"))attentionDirty=true;
    } else if(e.target.closest("#media-cleanup-form")) {
      cleanupDirty=!!cleanupChanged();
    } else if(!["new_account_name", "activity-recording", "storage-account"].includes(e.target.id))dirty=true;
  });
  window.addEventListener("whatrust-attention-settings-saved",()=>{attentionDirty=false;});
  window.addEventListener("whatrust-media-cleanup-saved",()=>{cleanupDirty=false;});
  window.addEventListener("whatrust:settings-saved",()=>{dirty=false;});
  async function close(){if((dirty||attentionDirty||cleanupDirty) && !await Dlg.confirm("Your changes have not been saved.",{title:"Go back without saving?",okLabel:"Back"}))return;await invoke("close_app_panel");}
  back.onclick=close;
  document.addEventListener("keydown",e=>{if(e.key==="Escape" && !document.querySelector('.dlg-backdrop,dialog[open],.account-actions[data-open=true]') && !e.defaultPrevented){e.preventDefault();close();}});
  const names={pending:"Waiting to send",submitted:"Sent to Windows; display not confirmed",failed:"Send failed",suppressed:"Not sent",activated:"Alert opened",dismissed:"Alert dismissed"};
  const reasons={locked:"App locked",notifications_disabled:"Notifications off",foreground_disabled:"Foreground alerts off",active_chat_disabled:"Active chat",muted:"Muted chat",mute_state_unknown:"Mute state not confirmed",windows_rejected:"Windows rejected the send"};
  function row(title,text){const r=document.createElement("div");r.className="row";const t=document.createElement("span");t.className="row-text";const strong=document.createElement("span");strong.className="row-title";strong.textContent=title;const small=document.createElement("span");small.className="row-subtitle";small.textContent=text;t.append(strong,small);r.appendChild(t);return r;}
  async function diagnostics(){
    if(diagnosticsBusy||document.hidden)return;diagnosticsBusy=true;
    try{
      const d=await invoke("notification_diagnostics"), routes=document.getElementById("route-status"),history=document.getElementById("notification-history");
      routes.replaceChildren();history.replaceChildren();
      for(const a of d.accounts){const adapter=d.adapters["wa-"+a.id];routes.appendChild(row(a.name,t(d.native[a.id]?"Native capture active":"Native capture unavailable; fallback bridge")+" · "+t(adapter?.mounted?"Integrated controls":"Access from the window menu")+" · "+t(adapter?.detector?"Additional detector available when reliable signals exist":"Waiting for a compatible chat")));}
      for(const n of d.recent.slice(0,20)){const account=d.accounts.find(a=>a.id===n.account_id)?.name||"whatRust";history.appendChild(row(new Date(n.time*1000).toLocaleTimeString(I18n.locale())+" · "+account,t(names[n.status]||n.status)+(n.reason?" — "+t(reasons[n.reason]||n.reason):"")));}
      if(!d.recent.length)history.appendChild(row("No alerts recorded","Upcoming events will appear here during this run."));
      const rec=document.getElementById("activity-recording");if(rec&&document.activeElement!==rec)rec.checked=d.recording!==false;
      document.documentElement.dataset.version=d.version;
    }catch(e){document.getElementById("diagnostic-note").textContent=String(e);}finally{diagnosticsBusy=false;}
  }
  document.getElementById("activity-recording").addEventListener("change",async e=>{try{await invoke("set_activity_recording",{enabled:e.target.checked});}catch(err){document.getElementById("diagnostic-note").textContent=String(err);}await diagnostics();});
  document.getElementById("clear-activity").onclick=async()=>{try{await invoke("clear_activity_log");}catch(err){document.getElementById("diagnostic-note").textContent=String(err);}await diagnostics();};
  document.getElementById("test-notification").onclick=async()=>{try{document.getElementById("diagnostic-note").textContent=await invoke("test_notification");await diagnostics();}catch(e){document.getElementById("diagnostic-note").textContent=String(e);}};
  document.getElementById("windows-notifications").onclick=()=>invoke("open_notification_settings").catch(e=>{document.getElementById("diagnostic-note").textContent=String(e);});
  if(!isWindows){document.getElementById("windows-notifications").hidden=true;}
  const isMac=!isWindows&&/Mac/.test(navigator.platform||navigator.userAgent);
  const macPermissions=document.getElementById("mac-permissions");
  if(macPermissions){
    macPermissions.hidden=!isMac;
    if(isMac){
      const macSummary=()=>macPermissions.querySelector("summary");
      const macMenu=()=>macPermissions.querySelector(".mac-permissions-menu");
      function placeMacPermissions(){
        if(!macPermissions.open)return;
        const summary=macSummary(), menu=macMenu();
        if(!summary||!menu||typeof summary.getBoundingClientRect!=="function")return;
        const rect=summary.getBoundingClientRect(), pane=document.querySelector(".prefs").getBoundingClientRect();
        if(rect.bottom<pane.top||rect.top>pane.bottom){macPermissions.open=false;return;}
        const gap=6, padding=12, width=menu.offsetWidth, natural=menu.scrollHeight+2;
        const below=Math.max(0,innerHeight-padding-rect.bottom-gap), above=Math.max(0,rect.top-gap-padding);
        const down=below>=natural||below>=above;
        menu.style.maxHeight=Math.max(40,Math.min(innerHeight-24,down?below:above))+"px";
        const height=menu.getBoundingClientRect().height;
        const top=down?rect.bottom+gap:rect.top-height-gap;
        const edge=document.documentElement.dir==="rtl"?rect.left:rect.right-width;
        menu.style.left=Math.max(padding,Math.min(edge,innerWidth-width-padding))+"px";
        menu.style.top=Math.max(padding,Math.min(top,innerHeight-height-padding))+"px";
      }
      function closeMacPermissions(restore){if(!macPermissions.open)return;macPermissions.open=false;if(restore)macSummary()?.focus({preventScroll:true});}
      for(const button of macPermissions.querySelectorAll("[data-pane]")){
        button.onclick=()=>{
          closeMacPermissions(true);
          invoke("open_notification_settings",{pane:button.dataset.pane}).catch(e=>{document.getElementById("diagnostic-note").textContent=String(e);});
        };
      }
      macPermissions.addEventListener("toggle",()=>{macSummary()?.setAttribute("aria-expanded",String(macPermissions.open));placeMacPermissions();});
      macPermissions.addEventListener("keydown",e=>{
        if(e.key==="Escape"&&macPermissions.open){e.preventDefault();e.stopPropagation();closeMacPermissions(true);return;}
        if(!macPermissions.open||!["ArrowDown","ArrowUp","Home","End"].includes(e.key))return;
        const buttons=[...macPermissions.querySelectorAll("[data-pane]")];
        if(!buttons.length)return;
        e.preventDefault();
        const at=buttons.indexOf(document.activeElement);
        const next=e.key==="Home"?0:e.key==="End"?buttons.length-1:(at+(e.key==="ArrowDown"?1:-1)+buttons.length)%buttons.length;
        buttons[next].focus();
      });
      document.addEventListener("click",e=>{if(macPermissions.open&&!macPermissions.contains(e.target))closeMacPermissions(false);});
      document.querySelector(".prefs").addEventListener("scroll",placeMacPermissions);
      window.addEventListener("resize",placeMacPermissions);
    }
  }
  const paths={contas:'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2 M17 3a4 4 0 0 1 0 8 M23 21v-2a4 4 0 0 0-3-3.87 M13 7a4 4 0 1 1-8 0a4 4 0 0 1 8 0',notificacoes:'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9 M10 21h4',voz:'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3 M6 11a6 6 0 0 0 12 0 M12 17v3 M9 21h6',attention:'M4 5h16l2 9v5H2v-5z M2 14h6l2 3h4l2-3h6 M12 8v3 M12 13h.01',standin:'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',aparencia:'M12 22a1 1 0 0 1 0-20a10 9 0 0 1 10 9a5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z M13.5 5.9a.6.6 0 1 0 0 1.2a.6.6 0 1 0 0-1.2 M17.5 9.9a.6.6 0 1 0 0 1.2a.6.6 0 1 0 0-1.2 M6.5 11.9a.6.6 0 1 0 0 1.2a.6.6 0 1 0 0-1.2 M8.5 6.9a.6.6 0 1 0 0 1.2a.6.6 0 1 0 0-1.2',seguranca:'M12 3l8 4v6c0 5-8 8-8 8s-8-3-8-8V7z M9 12l2 2l4-4',sistema:'M12 2v10 M6 5a9 9 0 1 0 12 0',atalhos:'M3 5h18v14H3z M6 9h1 M10 9h1 M14 9h1 M18 9h1 M6 13h1 M10 13h1 M14 13h4',atualizacoes:'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 11v5 M12 8h.01',rede:'M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20 M12 2a14.5 14.5 0 0 0 0 20a14.5 14.5 0 0 0 0-20 M2 12h20',diagnostico:'M3 12h4l3-8l4 16l3-8h4'};
  paths.storage = 'M4 4h16l2 10v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-5z M2 14h20 M6 17h.01 M10 17h.01';
  function showSection(id){if(!document.getElementById(id))id='sec-contas';for(const group of document.querySelectorAll('.prefs>.group'))group.hidden=group.id!==id;for(const link of document.querySelectorAll('.settings-nav a'))link.setAttribute('aria-current',link.hash==='#'+id?'page':'false');document.querySelector('.prefs').scrollTop=0;if(id==='sec-storage')refreshMediaCleanupStatus();}
  for(const link of document.querySelectorAll('.settings-nav a')){const key=link.hash.replace('#sec-',''),svg=document.createElementNS('http://www.w3.org/2000/svg','svg'),path=document.createElementNS('http://www.w3.org/2000/svg','path');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');path.setAttribute('d',paths[key]);svg.appendChild(path);link.prepend(svg);link.onclick=e=>{e.preventDefault();history.replaceState(null,'',link.hash);showSection(link.hash.slice(1));};}
  showSection(location.hash.slice(1)||'sec-contas');
  diagnostics();timer=setInterval(diagnostics,3000);
  const cleanupTimer=setInterval(refreshMediaCleanupStatus,15000);
  window.addEventListener("pagehide",()=>{clearInterval(timer);clearInterval(cleanupTimer);});
})();
