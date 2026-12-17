import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { ArrowRight, ChevronDown, CircleHelp, Code2, Command, FileCode2, Folder, Menu, MessageSquarePlus, MoreHorizontal, Send, Settings2, ShieldCheck, SquarePen, X, Zap } from "lucide-react";

const DEFAULT_API = "https://zerocode-cloud-api-2l3z.onrender.com";
type Auth = { base_url:string; access_token:string; refresh_token:string; user:{email?:string; role?:string} };
type Message = { role:"user"|"assistant"; content:string; id:string };
type Thread = { id:string; title:string; messages:Message[]; updated:number };
const makeId=()=>Math.random().toString(36).slice(2,10);
const starter=[{icon:Code2,title:"Construire une fonctionnalité",prompt:"Aide-moi à concevoir et implémenter une fonctionnalité. Commence par analyser le contexte."},{icon:ShieldCheck,title:"Auditer la sécurité",prompt:"Effectue un audit de sécurité approfondi, identifie les risques et propose des correctifs priorisés."},{icon:FileCode2,title:"Comprendre un projet",prompt:"Explique-moi l'architecture de mon projet, ses points d'entrée et ses conventions."},{icon:Zap,title:"Débloquer un problème",prompt:"Aide-moi à diagnostiquer ce problème étape par étape et à trouver une solution fiable."}];

function readAuth():Auth|null { try { const raw=sessionStorage.getItem("zc.web.auth"); return raw?JSON.parse(raw):null; } catch{return null;} }
function apiError(data:any){return String(data?.detail?.message||data?.detail||data?.error||data?.message||"Une erreur est survenue.");}

export default function App(){
 const [auth,setAuth]=useState<Auth|null>(readAuth);
 const [guestBusy,setGuestBusy]=useState(false);
 const [email,setEmail]=useState(""); const [password,setPassword]=useState("");
 const [register,setRegister]=useState(false); const [authBusy,setAuthBusy]=useState(false); const [authError,setAuthError]=useState("");
 const [threads,setThreads]=useState<Thread[]>(()=>{const savedAuth=readAuth();if(!savedAuth||savedAuth.user.role==="guest")return [];try{return JSON.parse(localStorage.getItem("zc.web.threads")||"[]");}catch{return [];}});
 const [active,setActive]=useState<string|null>(null); const [draft,setDraft]=useState(""); const [busy,setBusy]=useState(false);
 const [mobileNav,setMobileNav]=useState(false); const [settingsOpen,setSettingsOpen]=useState(false); const [notice,setNotice]=useState("");
 const endRef=useRef<HTMLDivElement>(null); const inputRef=useRef<HTMLTextAreaElement>(null);
 const current=threads.find(t=>t.id===active)||null;
 const isGuest=auth?.user.role==="guest";
 useEffect(()=>{if(auth&&auth.user.role!=="guest")localStorage.setItem("zc.web.threads",JSON.stringify(threads));},[threads,auth]);
 useEffect(()=>{endRef.current?.scrollIntoView({behavior:"smooth"});},[current?.messages,busy]);
 useEffect(()=>{if(notice){const id=setTimeout(()=>setNotice(""),3600);return()=>clearTimeout(id);}},[notice]);

 async function continueAsGuest(){
  if(guestBusy)return;setGuestBusy(true);setAuthError("");
  try{
   const response=await fetch(DEFAULT_API+"/v1/auth/guest",{method:"POST",headers:{"Accept":"application/json"}});
   const data=await response.json().catch(()=>({}));
   if(!response.ok)throw new Error(apiError(data));
   if(!data.access_token||!data.refresh_token)throw new Error("Le serveur n'a pas créé de session invitée.");
   // Guest credentials remain in memory only: refreshing the page starts a new session.
   setAuth({base_url:DEFAULT_API,access_token:data.access_token,refresh_token:data.refresh_token,user:data.user||{role:"guest"}});
   setThreads([]);setActive(null);setDraft("");
  }catch(err){setAuthError(err instanceof Error?err.message:"Mode invité indisponible.");}
  finally{setGuestBusy(false);}
 }
 async function authenticate(e:FormEvent){
  e.preventDefault(); if(authBusy)return; setAuthBusy(true);setAuthError("");
  try{
   const base=DEFAULT_API; const endpoint=register?"/v1/auth/register":"/v1/auth/login";
   const response=await fetch(base+endpoint,{method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify({email:email.trim(),password,...(!register?{device_name:"ZeroCode Web"}:{})})});
   const data=await response.json().catch(()=>({}));
   if(!response.ok)throw new Error(apiError(data));
   if(register){setRegister(false);setNotice("Compte créé. Connecte-toi pour continuer.");setPassword("");return;}
   const next={base_url:base,access_token:data.access_token,refresh_token:data.refresh_token,user:data.user||{email:email.trim()}};
   if(!next.access_token||!next.refresh_token)throw new Error("Réponse du serveur incomplète.");
   sessionStorage.setItem("zc.web.auth",JSON.stringify(next));setAuth(next);setPassword("");
  }catch(err){setAuthError(err instanceof Error?err.message:"Connexion impossible.");}finally{setAuthBusy(false);}
 }
 function logout(){sessionStorage.removeItem("zc.web.auth");setAuth(null);setThreads([]);setActive(null);}
 async function refreshToken(a:Auth):Promise<Auth>{
  const r=await fetch(a.base_url+"/v1/auth/refresh",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({refresh_token:a.refresh_token})});
  const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error("Session expirée. Reconnecte-toi.");
  const n={...a,access_token:d.access_token,refresh_token:d.refresh_token,user:d.user||a.user};if(a.user.role!=="guest")sessionStorage.setItem("zc.web.auth",JSON.stringify(n));setAuth(n);return n;
 }
 function newThread(){const t:Thread={id:makeId(),title:"Nouvelle conversation",messages:[],updated:Date.now()};setThreads(p=>[t,...p]);setActive(t.id);setMobileNav(false);setTimeout(()=>inputRef.current?.focus(),60);}
 async function send(text=draft){
  const prompt=text.trim();if(!prompt||busy||!auth)return;
  let thread=current;if(!thread){thread={id:makeId(),title:prompt.slice(0,42),messages:[],updated:Date.now()};setThreads(p=>[thread!,...p]);setActive(thread.id);}
  const user:Message={role:"user",content:prompt,id:makeId()};const history=[...thread.messages,user];
  setThreads(p=>p.map(t=>t.id===thread!.id?{...t,title:t.messages.length?t.title:prompt.slice(0,42),messages:history,updated:Date.now()}:t));
  setDraft("");setBusy(true);
  try{
   let session=auth;
   const request=()=>fetch(session.base_url+"/v1/chat/completions",{method:"POST",headers:{"Authorization":"Bearer "+session.access_token,"Content-Type":"application/json","Accept":"text/event-stream"},body:JSON.stringify({model:"auto",messages:history.map(m=>({role:m.role,content:m.content})),stream:true,stream_options:{include_usage:true}})});
   let response=await request();if(response.status===401){session=await refreshToken(session);response=await request();}
   if(!response.ok){const d=await response.json().catch(()=>({}));throw new Error(apiError(d));}
   if(!response.body)throw new Error("Le flux de réponse n'est pas disponible.");
   const reader=response.body.getReader();const decoder=new TextDecoder();let buffer="";let answer="";
   const assistantId=makeId();
   const update=(content:string)=>setThreads(p=>p.map(t=>t.id===thread!.id?{...t,messages:[...history,{role:"assistant",content,id:assistantId}],updated:Date.now()}:t));
   while(true){const {value,done}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});const lines=buffer.split("\n");buffer=lines.pop()||"";
    for(const line of lines){if(!line.startsWith("data:"))continue;const raw=line.slice(5).trim();if(!raw||raw==="[DONE]")continue;try{const event=JSON.parse(raw);if(event.error)throw new Error(apiError(event.error));const delta=event.choices?.[0]?.delta?.content;if(typeof delta==="string"){answer+=delta;update(answer);}}catch(err){if(err instanceof Error&&err.message!=="Unexpected end of JSON input")throw err;}}
   }
   if(!answer.trim())update("Je n'ai pas reçu de contenu. Réessaie dans un instant.");
  }catch(err){setThreads(p=>p.map(t=>t.id===thread!.id?{...t,messages:[...history,{role:"assistant",id:makeId(),content:"**Erreur :** "+(err instanceof Error?err.message:"requête impossible") }]}:t));}
  finally{setBusy(false);inputRef.current?.focus();}
 }
 function onKey(e:KeyboardEvent<HTMLTextAreaElement>){if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();void send();}}
 if(!auth)return <main className="auth-screen"><div className="auth-orb orb-one"/><div className="auth-orb orb-two"/><section className="auth-card"><div className="brand"><span className="brand-mark"><Code2 size={19}/></span><span>ZeroCode</span><i>WEB</i></div><div className="auth-intro"><div className="eyebrow"><span/> VOTRE ESPACE DE TRAVAIL</div><h1>Le code,<br/><em>sans détour.</em></h1><p>Un espace de développement intelligent, accessible partout. Retrouve ton espace de travail.</p></div><form className="auth-form" onSubmit={authenticate}><div className="form-title"><div className="auth-icon"><Code2 size={20}/></div><div><span>COMPTE ZEROCode</span><h2>{register?"Créer un compte":"Bienvenue"}</h2><p>{register?"Rejoins ton espace de travail.":"Connecte-toi pour continuer."}</p></div></div><label>Adresse e-mail<input type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="vous@exemple.com" autoComplete="username" required/></label><label>Mot de passe<input type="password" value={password} onChange={e=>setPassword(e.target.value)} placeholder="Votre mot de passe" autoComplete={register?"new-password":"current-password"} minLength={8} required/></label>{authError&&<div className="error" role="alert">{authError}</div>}<button className="primary auth-submit" disabled={authBusy}>{authBusy?"Connexion…":register?"Créer mon compte":"Se connecter"}<ArrowRight size={17}/></button></form><button className="guest-entry" type="button" disabled={guestBusy} onClick={()=>void continueAsGuest()}>{guestBusy?"Ouverture de la session…":"Continuer sans compte"} <ArrowRight size={16}/></button><button className="auth-switch" onClick={()=>{setRegister(!register);setAuthError("");}}>{register?"Déjà un compte ? Se connecter":"Pas encore de compte ? Créer un compte"}</button><p className="auth-foot"><ShieldCheck size={14}/> Connexion chiffrée · Session conservée dans cet onglet</p></section><div className="auth-bottom">ZERO CODE. FULL FOCUS.</div></main>;

 return <div className="app-shell">
  {mobileNav&&<button className="scrim" aria-label="Fermer le menu" onClick={()=>setMobileNav(false)}/>}
  <aside className={"sidebar "+(mobileNav?"sidebar-open":"")}><div className="side-brand"><span className="brand-mark"><Code2 size={17}/></span><b>ZeroCode</b><button className="icon-btn mobile-close" onClick={()=>setMobileNav(false)}><X size={18}/></button></div><button className="new-chat" onClick={newThread}><SquarePen size={17}/> Nouvelle conversation <span>⌘ K</span></button><div className="side-label">ESPACE DE TRAVAIL</div><button className="side-link active"><MessageSquarePlus size={16}/> Assistant</button><button className="side-link" onClick={()=>setNotice("L'espace projets sera connecté au moteur d'exécution distant dans une prochaine étape.")}><Folder size={16}/> Projets <span className="soon">Bientôt</span></button><div className="history-label"><span>RÉCENT</span><MoreHorizontal size={15}/></div><div className="thread-list">{threads.map(t=><button key={t.id} className={"thread-item "+(active===t.id?"selected":"")} onClick={()=>{setActive(t.id);setMobileNav(false);}}><MessageSquarePlus size={14}/><span>{t.title}</span></button>)}</div><div className="sidebar-bottom"><div className="cloud-status"><span className="status-dot"/> Service opérationnel <span className="status-pill">ACTIF</span></div><button className="profile" onClick={()=>setSettingsOpen(true)}><div className="avatar">{(auth.user.email||"Z").slice(0,1).toUpperCase()}</div><div><b>{isGuest?"Mode invité":auth.user.email||"Mon compte"}</b><small>{isGuest?"Session temporaire":"Compte ZeroCode"}</small></div><Settings2 size={16}/></button></div></aside>
  <main className="main-area"><header className="topbar"><div className="top-left"><button className="icon-btn menu-toggle" onClick={()=>setMobileNav(true)}><Menu size={19}/></button><span className="breadcrumb">Workspace</span><span className="crumb-sep">/</span><span className="crumb-current">{current?.title||"Assistant"}</span></div><div className="top-actions">{isGuest&&<div className="guest-chip"><span/> MODE INVITÉ · NON ENREGISTRÉ</div>}<div className="model-chip"><span/> Auto <ChevronDown size={13}/></div><button className="icon-btn" aria-label="Aide" onClick={()=>setNotice("ZeroCode Web · Assistant") }><CircleHelp size={17}/></button><button className="icon-btn" aria-label="Paramètres" onClick={()=>setSettingsOpen(true)}><Settings2 size={17}/></button></div></header>
   <section className="chat-stage">{!current||current.messages.length===0?<div className="welcome"><div className="welcome-symbol"><Code2 size={22}/></div><div className="welcome-eyebrow">ZEROCode · INTELLIGENCE DE DÉVELOPPEMENT</div><h1>On commence<br/><em>par quoi ?</em></h1><p>Que tu partes d'une idée ou d'un problème concret, commençons ici.</p><div className="suggestions">{starter.map(({icon:Icon,title,prompt})=><button className="suggestion" key={title} onClick={()=>void send(prompt)}><span><Icon size={17}/></span><b>{title}</b><ArrowRight size={15}/></button>)}</div></div>:<div className="conversation">{current.messages.map(m=><article className={"message "+m.role} key={m.id}><div className="message-avatar">{m.role==="assistant"?<Code2 size={15}/>:<span>{(auth.user.email||"U").slice(0,1).toUpperCase()}</span>}</div><div className="message-body"><div className="message-name">{m.role==="assistant"?"ZeroCode":"Vous"}</div><div className="message-content">{m.content.split("```").map((part,i)=>i%2?<pre key={i}><code>{part.replace(/^\w+\n/,"")}</code></pre>:<p key={i}>{part}</p>)}</div></div></article>)}{busy&&<div className="thinking"><span/><span/><span/> ZeroCode réfléchit…</div>}<div ref={endRef}/></div>}
   </section><div className="composer-wrap"><div className="composer"><textarea ref={inputRef} value={draft} onChange={e=>setDraft(e.target.value)} onKeyDown={onKey} placeholder="Décris ce que tu veux construire…" rows={1}/><div className="composer-bottom"><div className="composer-hint"><span><Command size={12}/> Entrée</span> pour envoyer <i>·</i> Maj + Entrée pour une nouvelle ligne</div><button className="send-btn" disabled={!draft.trim()||busy} onClick={()=>void send()} aria-label="Envoyer"><Send size={17}/></button></div></div><div className="composer-note"><ShieldCheck size={12}/> ZeroCode · Vérifie les changements avant de les appliquer.</div></div>
  </main>
  {settingsOpen&&<div className="modal-backdrop" onClick={()=>setSettingsOpen(false)}><section className="settings-modal" onClick={e=>e.stopPropagation()}><div className="modal-head"><div><span>COMPTE & SESSION</span><h2>Paramètres</h2></div><button className="icon-btn" onClick={()=>setSettingsOpen(false)}><X size={18}/></button></div><div className="account-row"><div className="avatar large">{(auth.user.email||"Z").slice(0,1).toUpperCase()}</div><div><b>{isGuest?"Mode invité":auth.user.email}</b><small>{isGuest?"Aucune conversation sauvegardée":"Compte connecté"}</small></div></div><button className="logout-btn" onClick={logout}>{isGuest?"Se connecter / créer un compte":"Se déconnecter"}</button><p className="modal-foot">{isGuest?"Les messages restent uniquement dans la mémoire de cet onglet. Ils disparaissent à son actualisation ou à sa fermeture.":"Cette session est indépendante de Desktop et du terminal. Elle reste active dans cet onglet."}</p></section></div>}
  {notice&&<div className="toast">{notice}</div>}
 </div>;
}