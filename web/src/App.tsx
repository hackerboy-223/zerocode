import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import MarkdownRenderer from "./components/MarkdownRenderer";
import ParticleWordmark from "./components/ParticleWordmark";
import InstallAppMenu from "./components/InstallAppMenu";
import { clearGuestAttachments, readAttachment, removeAttachments, saveAttachment } from "./services/attachment-store";
import { imageBlobToDataUrl, ingestLocalFile } from "./services/file-ingestion";
import { base64ToBlob, blobToBase64 } from "./services/attachment-transfer";
import { Virtuoso, type Components, type VirtuosoHandle } from "react-virtuoso";
import { Activity, Archive, ArrowDown, Menu, ArrowRight, ArrowUp, BookOpen, Brain, Check, ChevronDown, CircleHelp, Clipboard, Code2, Command, Download, FileText, FolderOpen, Lightbulb, MessageSquare, MessageSquarePlus, MoreHorizontal, MoreVertical, Paperclip, Pencil, Pin, Plus, RefreshCw, Search, Settings2, ShieldCheck, Square, SquarePen, Trash2, Workflow, X, XCircle } from "lucide-react";

const DEFAULT_API = "https://zerocode-cloud-api-2l3z.onrender.com";
type Auth = { base_url:string; access_token:string; refresh_token:string; user:{id?:string; email?:string; role?:string} };
type AttachmentStatus = "reading"|"ready"|"error";
type ChatAttachment = { id:string; name:string; extension:string; mimeType:string; size:number; status:AttachmentStatus; unavailable?:boolean; kind?:"text"|"pdf"|"image" };
type ToolTraceStatus = "running"|"awaiting"|"success"|"error"|"denied";
type ToolTrace = { id:string; name:string; status:ToolTraceStatus; path?:string; durationMs?:number; preview?:string; truncated?:boolean };
type Message = { role:"user"|"assistant"; content:string; id:string; attachments?:ChatAttachment[]; toolTraces?:ToolTrace[] };
type Thread = { id:string; title:string; messages:Message[]; updated:number; pinned?:boolean; archived?:boolean; folder?:string|null; tags?:string[]; version?:number };
type LupusMission = { id:string; title:string; messages:Message[]; updated:number };
type ClientModel = { alias:string; provider:string; context_window:number|null; task_types:string[]; supports_tools:boolean; supports_vision:boolean };
type PromptPreset = { id:string; title:string; prompt:string };
type ChatListContext = { busy:boolean; highThinking:boolean };
function lupusMissionStorageKey(user:Auth["user"]):string {
 const identity=String(user.id||user.email||"").trim().toLowerCase();
 return "zc.web.lupus.missions:"+encodeURIComponent(identity||"local");
}
function loadLupusMissions(user:Auth["user"]):LupusMission[] {
 if(user.role==="guest")return [];
 try{
  const value=JSON.parse(localStorage.getItem(lupusMissionStorageKey(user))||"[]");
  if(!Array.isArray(value))return [];
  return value.filter((item:any)=>item&&typeof item.id==="string"&&Array.isArray(item.messages))
   .slice(0,100).map((item:any)=>({id:item.id,title:String(item.title||"Mission LUPUS").slice(0,80),messages:item.messages,updated:Number(item.updated)||Date.now()}));
 }catch{return [];}
}
function ChatVirtuosoFooter({context}:{context:ChatListContext}){
 return <div className="virtual-footer">{context.busy&&<div className={"thinking"+(context.highThinking?" thinking-high":"")}><span/><span/><span/><span className="thinking-label">{context.highThinking?"Réflexion approfondie…":"ZeroCode réfléchit…"}</span></div>}</div>;
}
const chatVirtuosoComponents:Components<Message,ChatListContext>={Footer:ChatVirtuosoFooter};
const makeId=()=>Math.random().toString(36).slice(2,10);
const MAX_ATTACHMENT_COUNT = 3;
const MAX_TEXT_TOTAL_BYTES = 32 * 1024;
const MAX_IMAGE_TOTAL_BYTES = 48 * 1024;
function attachmentOwner(auth:Auth):string {
 const identity=String(auth.user.id||auth.user.email||"").trim().toLowerCase();
 if(!identity)throw new Error("Identité de session indisponible.");
 return (auth.user.role==="guest"?"guest:":"account:")+encodeURIComponent(identity);
}
function formatTokenCount(value:number):string { return new Intl.NumberFormat("fr-FR",{notation:"compact",maximumFractionDigits:1}).format(value); }
function formatBytes(bytes:number):string {
 if(bytes<1024)return bytes+" o";
 return (bytes/1024).toFixed(1)+" Ko";
}
function AttachmentCards({items,onRemove}:{items:ChatAttachment[];onRemove?:(id:string)=>void}){
 if(!items.length)return null;
 return <div className="attachment-list">{items.map(item=><div className={"attachment-card attachment-"+item.status} key={item.id}>
  <FileText size={15}/><div className="attachment-card-copy"><b title={item.name}>{item.name}</b><small>{item.extension.toUpperCase()} · {formatBytes(item.size)} · {item.unavailable?"Fichier non synchronisé sur cet appareil":item.status==="ready"?"Prête":item.status==="reading"?"Lecture…":"Échec"}</small></div>
  {onRemove&&<button type="button" disabled={item.status==="reading"} onClick={()=>onRemove(item.id)} aria-label={"Retirer "+item.name}><X size={13}/></button>}
 </div>)}</div>;
}
const LUPUS_SYSTEM_PROMPT = "Tu es LUPUS, l'agent de travail de ZeroCode, conçu par H@CKERBOY.\nTu tutoies toujours l’utilisateur en français. Tu es distinct de ZeroCode Chat : tu exécutes des missions sur le dossier de projet explicitement ouvert par l'utilisateur dans son navigateur.\nCommence par explorer le projet avec list_files, read_file et search_files avant de proposer un changement. Pour modifier un fichier, utilise write_file : l'interface demandera une confirmation explicite à l'utilisateur avant toute écriture. N'essaie jamais de contourner cette confirmation.\nTravaille par petites étapes, relis les fichiers après modification et distingue clairement ce que tu as lu, écrit et ce que tu n'as pas pu vérifier.\nTu n'as PAS accès au terminal, au système de fichiers hors du dossier choisi, au réseau local, ni aux secrets (.env, clés, identifiants, .git, node_modules). Ne prétends jamais avoir lancé un test, une commande ou un déploiement.\nSi aucun dossier n'est ouvert, demande à l'utilisateur d'en ouvrir un via le bouton de l'interface.\nTu es LUPUS, l'agent de travail de ZeroCode. Tes réponses sont générées avec l'aide d'un modèle d'IA tiers : ne nie jamais son existence et n'invente pas son fournisseur. Réponds dans la langue de l'utilisateur, avec précision et initiative.";
const LUPUS_TOOLS = [
 {type:"function",function:{name:"list_files",description:"Liste les fichiers du dossier de projet ouvert. Les dossiers sensibles et dépendances sont masqués.",parameters:{type:"object",properties:{path:{type:"string",description:"Dossier relatif à explorer, vide pour la racine."}},additionalProperties:false}}},
 {type:"function",function:{name:"read_file",description:"Lit un fichier texte du dossier de projet ouvert sans accéder aux secrets.",parameters:{type:"object",properties:{path:{type:"string"}},required:["path"],additionalProperties:false}}},
 {type:"function",function:{name:"search_files",description:"Recherche un texte dans les fichiers visibles du projet ouvert.",parameters:{type:"object",properties:{query:{type:"string"},path:{type:"string"}},required:["query"],additionalProperties:false}}},
 {type:"function",function:{name:"write_file",description:"Crée ou remplace un fichier. L'interface exige une confirmation humaine avant toute écriture.",parameters:{type:"object",properties:{path:{type:"string"},content:{type:"string"}},required:["path","content"],additionalProperties:false}}}
];
const BLOCKED_WORKSPACE_DIRS = new Set([".git",".ssh",".aws",".gnupg",".env","secrets","credentials","node_modules",".venv","venv","__pycache__","dist","build","coverage",".next"]);
const BLOCKED_WORKSPACE_FILES = new Set([".env",".netrc",".npmrc",".pypirc",".git-credentials","credentials","credentials.json","id_rsa","id_dsa","id_ecdsa","id_ed25519"]);
function workspaceSegments(value:string,allowEmpty=false):string[]{
 const raw=String(value||"").replace(/\\/g,"/").trim();
 if(!raw&&allowEmpty)return [];
 if(!raw||raw.startsWith("/")||/^[a-zA-Z]:/.test(raw))throw new Error("Chemin relatif invalide.");
 const parts=raw.split("/").filter(Boolean);
 if(parts.some(part=>part==="."||part===".."||part.includes(String.fromCharCode(0))))throw new Error("Chemin interdit.");
 const lower=parts.map(part=>part.toLowerCase()), name=lower.at(-1)||"";
 if(lower.some(part=>BLOCKED_WORKSPACE_DIRS.has(part)))throw new Error("Accès à ce dossier interdit.");
 if(lower.slice(0,-1).some(part=>part.startsWith(".")&&![".github",".vscode"].includes(part)))throw new Error("Accès aux dossiers cachés interdit.");
 const secretExtension=[".pem",".key",".p12",".pfx",".keystore",".jks"].some(ext=>name.endsWith(ext));
 if(BLOCKED_WORKSPACE_FILES.has(name)||(name.startsWith(".env")&&![".env.example",".env.sample",".env.template",".env.dist"].includes(name))||secretExtension)throw new Error("Fichier sensible interdit.");
 return parts;
}
async function workspaceDirectory(root:any,segments:string[],create=false):Promise<any>{let current=root;for(const segment of segments)current=await current.getDirectoryHandle(segment,create?{create:true}:undefined);return current;}
async function readWorkspaceFile(root:any,path:string):Promise<string>{
 const parts=workspaceSegments(path), parent=await workspaceDirectory(root,parts.slice(0,-1)), handle=await parent.getFileHandle(parts[parts.length-1]), file=await handle.getFile();
 if(file.size>150000)throw new Error("Fichier trop volumineux (limite : 150 Ko).");return await file.text();
}
async function writeWorkspaceFile(root:any,path:string,content:string):Promise<void>{
 const parts=workspaceSegments(path);if(content.length>150000)throw new Error("Fichier trop volumineux (limite : 150 Ko).");
 const parent=await workspaceDirectory(root,parts.slice(0,-1),true), handle=await parent.getFileHandle(parts[parts.length-1],{create:true}), writable=await handle.createWritable();
 try{await writable.write(content);await writable.close();}catch(error){try{await writable.abort();}catch{}throw error;}
}
async function executeWorkspaceReadTool(root:any,name:string,args:any):Promise<string>{
 if(!root)return "ERREUR: Aucun dossier ouvert. Demande à l'utilisateur d'en sélectionner un.";
 if(name==="read_file")return "Fichier : "+args.path+"\n"+(await readWorkspaceFile(root,String(args.path||""))).slice(0,60000);
 const start=workspaceSegments(String(args.path||""),true), base=await workspaceDirectory(root,start), entries:string[]=[], matches:string[]=[], needle=String(args.query||"").trim().toLowerCase();let visited=0;
 async function walk(dir:any,prefix:string):Promise<void>{
  for await(const [name,entry] of dir.entries()){
   if(visited>=350||entries.length>=350||matches.length>=30)return;
   const path=prefix?prefix+"/"+name:name;
   try{workspaceSegments(path);}catch{continue;}
   visited++;
   if(entry.kind==="directory"){
    if(name.startsWith(".")&&![".github",".vscode"].includes(name))continue;
    entries.push(path+"/");await walk(entry,path);
   }else{
    entries.push(path);
    if(needle){try{const file=await entry.getFile();if(file.size<=100000){const body=await file.text(),index=body.toLowerCase().indexOf(needle);if(index>=0)matches.push(path+": "+body.slice(Math.max(0,index-100),Math.min(body.length,index+220)).replaceAll("\n"," "));}}catch{}}
   }
  }
 }
 await walk(base,start.join("/"));
 return name==="list_files"?(entries.join("\n")||"Aucun fichier visible."):(matches.join("\n")||"Aucune correspondance.");
}

const starter=[{icon:BookOpen,title:"Comprendre un sujet",description:"Une explication claire, étape par étape.",prompt:"Explique-moi ce sujet clairement, avec le contexte, les idées essentielles et des exemples adaptés."},{icon:FileText,title:"Analyser un document",description:"Extraire les idées et les points à vérifier.",prompt:"Analyse ce document, résume ses points importants et relève les éléments à vérifier."},{icon:Lightbulb,title:"Faire avancer une idée",description:"Structurer, comparer et passer à l’action.",prompt:"Aide-moi à structurer cette idée, évaluer les possibilités et définir les prochaines étapes."},{icon:Search,title:"Résoudre un problème",description:"Trouver une démarche fiable et concrète.",prompt:"Aide-moi à comprendre ce problème, comparer les solutions possibles et choisir une démarche fiable."}];

function readAuth():Auth|null { try { const raw=sessionStorage.getItem("zc.web.auth"); return raw?JSON.parse(raw):null; } catch{return null;} }
function threadStorageKey(user:Auth["user"]|null|undefined):string|null {
 if(!user||user.role==="guest")return null;
 const identity=String(user.id||user.email||"").trim().toLowerCase();
 return identity?"zc.web.threads:"+encodeURIComponent(identity):null;
}
function loadThreadsFor(user:Auth["user"]|null|undefined):Thread[] {
 const key=threadStorageKey(user);if(!key)return [];
 const validThreads=(raw:string):Thread[]=>{
  try{const value=JSON.parse(raw);return Array.isArray(value)?value.filter(item=>item&&typeof item.id==="string"&&Array.isArray(item.messages)):[];}catch{return [];}
 };
 try{
  const scoped=localStorage.getItem(key);
  if(scoped!==null)return validThreads(scoped);
  // Older releases stored signed-in conversations under one unscoped key.
  // Migrate once, only after authentication identifies the destination account.
  const legacy=localStorage.getItem("zc.web.threads");
  if(legacy===null)return [];
  const migrated=validThreads(legacy);
  if(migrated.length){
   localStorage.setItem(key,JSON.stringify(migrated));
   localStorage.removeItem("zc.web.threads");
  }
  return migrated;
 }catch{return [];}
}

function promptPresetStorageKey(user:Auth["user"]|null|undefined,workspace:"chat"|"lupus"="chat"):string{
 const suffix=workspace==="lupus"?":lupus":"";
 if(user&&user.role!=="guest"){
  const identity=String(user.id||user.email||"").trim().toLowerCase();
  return "zc.web.presets:"+encodeURIComponent(identity||"account")+suffix;
 }
 return "zc.web.presets:guest"+suffix;
}
function loadPromptPresets(key:string):PromptPreset[]{
 if(key.startsWith("zc.web.presets:guest"))return [];
 try{
  const value=JSON.parse(localStorage.getItem(key)||"[]");
  return Array.isArray(value)?value.filter(item=>item&&typeof item.id==="string"&&typeof item.title==="string"&&typeof item.prompt==="string"&&item.prompt.length<=12000).slice(0,30):[];
 }catch{return [];}
}

function apiError(data:any){return String(data?.detail?.message||data?.detail||data?.error||data?.message||"Une erreur est survenue.");}

export default function App(){
 const [auth,setAuth]=useState<Auth>(()=>readAuth()||{base_url:DEFAULT_API,access_token:"",refresh_token:"",user:{id:"guest",role:"guest"}});
 const authRef=useRef<Auth|null>(readAuth()||{base_url:DEFAULT_API,access_token:"",refresh_token:"",user:{id:"guest",role:"guest"}}); authRef.current=auth;
 const [authModalOpen,setAuthModalOpen]=useState(false);
 const authModalOpenRef=useRef(false);
 const guestMessageCountRef=useRef((()=>{try{return Math.max(0,Number(localStorage.getItem("zc.web.guest.message-count")||0)||0);}catch{return 0;}})());
 const refreshPromisesRef=useRef<Map<string,Promise<Auth>>>(new Map());
 const [guestBusy,setGuestBusy]=useState(false); const guestBusyRef=useRef(false);
 const [email,setEmail]=useState(""); const [password,setPassword]=useState("");
 const [register,setRegister]=useState(false); const [authBusy,setAuthBusy]=useState(false); const [authError,setAuthError]=useState("");
 const [threads,setThreads]=useState<Thread[]>(()=>loadThreadsFor(readAuth()?.user)); const threadsRef=useRef<Thread[]>([]); threadsRef.current=threads;
 const [active,setActive]=useState<string|null>(null); const [draft,setDraft]=useState(""); const [busy,setBusy]=useState(false); const [pendingAttachments,setPendingAttachments]=useState<ChatAttachment[]>([]);
 const [workspace,setWorkspace]=useState<"chat"|"lupus">("chat"); const [lupusMissions,setLupusMissions]=useState<LupusMission[]>(()=>loadLupusMissions(authRef.current!.user)); const [activeLupusMissionId,setActiveLupusMissionId]=useState<string|null>(()=>loadLupusMissions(authRef.current!.user)[0]?.id||null); const [lupusMessages,setLupusMessages]=useState<Message[]>(()=>loadLupusMissions(authRef.current!.user)[0]?.messages||[]); const [lupusBusy,setLupusBusy]=useState(false); const lupusAbortRef=useRef<AbortController|null>(null); const [workspaceHandle,setWorkspaceHandle]=useState<any>(null); const [workspaceName,setWorkspaceName]=useState(""); const [lupusStatus,setLupusStatus]=useState("Prêt pour une mission"); const [pendingWrite,setPendingWrite]=useState<{path:string;content:string;previous:string|null}|null>(null); const lupusHistory=useRef<any[]>([]); const lupusHydratingRef=useRef(false); const approvalResolver=useRef<((result:string)=>void)|null>(null);
 const [mobileNav,setMobileNav]=useState(false); const [settingsOpen,setSettingsOpen]=useState(false); const [headerMenuOpen,setHeaderMenuOpen]=useState(false); const [composerMenuOpen,setComposerMenuOpen]=useState(false); const [notice,setNotice]=useState("");
 const [visibleMessageActionsId,setVisibleMessageActionsId]=useState<string|null>(null); const [messageMenuId,setMessageMenuId]=useState<string|null>(null); const messageLongPressTimerRef=useRef<number|null>(null); const longPressTriggeredRef=useRef(false);
 const [searchOpen,setSearchOpen]=useState(false); const [searchQuery,setSearchQuery]=useState("");
 const [presetStore,setPresetStore]=useState<Record<string,PromptPreset[]>>(()=>{const key=promptPresetStorageKey(readAuth()?.user);return {[key]:loadPromptPresets(key)};}); const [presetsOpen,setPresetsOpen]=useState(false); const [presetNameDraft,setPresetNameDraft]=useState("");
 const [showArchived,setShowArchived]=useState(false); const [threadMenuId,setThreadMenuId]=useState<string|null>(null); const [renamingThreadId,setRenamingThreadId]=useState<string|null>(null); const [renameDraft,setRenameDraft]=useState(""); const [metadataThreadId,setMetadataThreadId]=useState<string|null>(null); const [folderDraft,setFolderDraft]=useState(""); const [tagsDraft,setTagsDraft]=useState(""); const [folderFilter,setFolderFilter]=useState(""); const [tagFilter,setTagFilter]=useState("");
 const [availableModels,setAvailableModels]=useState<ClientModel[]>([]); const [selectedModel,setSelectedModel]=useState("auto"); const [highThinking,setHighThinking]=useState(()=>{try{return localStorage.getItem("zc.web.thinking")==="high";}catch{return false;}}); const [modelMenuOpen,setModelMenuOpen]=useState(false); const [modelLoadError,setModelLoadError]=useState(""); const [modelConfigLoading,setModelConfigLoading]=useState(false); const [exportMenuOpen,setExportMenuOpen]=useState(false); const [lastChatMetrics,setLastChatMetrics]=useState<{latencyMs:number;promptTokens?:number;completionTokens?:number;totalTokens?:number}|null>(null);
 const endRef=useRef<HTMLDivElement>(null); const inputRef=useRef<HTMLTextAreaElement>(null); const searchInputRef=useRef<HTMLInputElement>(null); const attachmentInputRef=useRef<HTMLInputElement>(null); const attachmentIngestionRef=useRef(false); const attachmentGenerationRef=useRef(0);
 useEffect(()=>{const el=inputRef.current;if(!el)return;el.style.height="auto";el.style.height=Math.min(el.scrollHeight,160)+"px";},[draft,workspace]);
 const virtuosoRef=useRef<VirtuosoHandle>(null); const chatAbortRef=useRef<AbortController|null>(null); const shouldStickToBottomRef=useRef(true); const [isAtBottom,setIsAtBottom]=useState(true);
 const [chatError,setChatError]=useState(""); const [cloudSyncReady,setCloudSyncReady]=useState(false); const [cloudSyncStatus,setCloudSyncStatus]=useState<"local"|"loading"|"synced"|"syncing"|"offline"|"conflict">("local"); const [syncRetryTick,setSyncRetryTick]=useState(0); const [syncConflicts,setSyncConflicts]=useState<Record<string,number>>({}); const [syncConflictPanelOpen,setSyncConflictPanelOpen]=useState(false);
 const [editingMessageId,setEditingMessageId]=useState<string|null>(null);
 const newThreadActionRef=useRef<()=>void>(()=>{}); const pushedConversationRef=useRef<Map<string,string>>(new Map()); const pushedAttachmentRef=useRef<Map<string,string>>(new Map()); const deletedConversationRef=useRef<Set<string>>(new Set()); const inFlightConversationSyncRef=useRef<Map<string,Promise<void>>>(new Map()); const inFlightAttachmentUploadsRef=useRef<Map<string,Promise<void>>>(new Map()); const pendingCloudAttachmentDeletesRef=useRef<Map<string,Set<string>>>(new Map()); const inFlightThreadSyncRef=useRef<Set<string>>(new Set()); const threadSyncWaitersRef=useRef<Map<string,Array<()=>void>>>(new Map());
 useEffect(()=>{
  lupusHydratingRef.current=true;
  if(auth.user.role==="guest"){
   setLupusMissions([]);setActiveLupusMissionId(null);setLupusMessages([]);lupusHistory.current=[];
   return;
  }
  const saved=loadLupusMissions(auth.user);
  setLupusMissions(saved);
  setActiveLupusMissionId(saved[0]?.id||null);
  setLupusMessages(saved[0]?.messages||[]);
  lupusHistory.current=(saved[0]?.messages||[]).map(message=>({role:message.role,content:message.content}));
 },[auth.user.id,auth.user.email,auth.user.role]);
 useEffect(()=>{
  if(lupusHydratingRef.current){lupusHydratingRef.current=false;return;}
  if(auth.user.role==="guest"||!activeLupusMissionId)return;
  const existing=lupusMissions.find(item=>item.id===activeLupusMissionId);
  if(!existing)return;
  const firstUser=lupusMessages.find(message=>message.role==="user");
  const title=firstUser?.content.trim().slice(0,64)||"Nouvelle mission";
  const next=lupusMissions.map(item=>item.id===activeLupusMissionId?{...item,title, messages:lupusMessages,updated:Date.now()}:item);
  setLupusMissions(next);
  try{localStorage.setItem(lupusMissionStorageKey(auth.user),JSON.stringify(next.slice(0,100)));}catch{setNotice("Historique LUPUS complet : libère de l’espace local pour continuer à sauvegarder.");}
 },[lupusMessages,activeLupusMissionId]);
 const current=threads.find(t=>t.id===active)||null;
 const visibleMessages=current?current.messages:[];
 const presetOwnerKey=promptPresetStorageKey(auth?.user,workspace);
 const promptPresets=presetStore[presetOwnerKey]||[];
 function updatePromptPresets(updater:PromptPreset[]|((items:PromptPreset[])=>PromptPreset[])){
  setPresetStore(items=>({...items,[presetOwnerKey]:typeof updater==="function"?(updater as (items:PromptPreset[])=>PromptPreset[])(items[presetOwnerKey]||[]):updater}));
 }
 const hasGuestSession=auth?.user.role==="guest"&&Boolean(auth.access_token&&auth.refresh_token); const isGuest=hasGuestSession; const guestSessionPending=auth?.user.role==="guest"&&!hasGuestSession;
 function discardPendingAttachments(items:ChatAttachment[]=pendingAttachments){
  attachmentGenerationRef.current++;
  if(!auth||!items.length)return;
  const referenced=new Set(threads.flatMap(thread=>thread.messages.flatMap(message=>message.attachments||[]).map(item=>item.id)));
  const orphaned=items.filter(item=>!referenced.has(item.id)).map(item=>item.id);
  if(orphaned.length)void removeAttachments(attachmentOwner(auth),orphaned).catch(()=>setNotice("Certains fichiers temporaires n’ont pas pu être nettoyés."));
 }
async function reloadConflictFromCloud(threadId:string){
  if(!auth||auth.user.role==="guest")return;
  try{
   let session=auth;
   const request=()=>fetch(session.base_url+"/v1/conversations",{headers:{"Authorization":"Bearer "+session.access_token,"Accept":"application/json"}});
   let response=await request();if(response.status===401){session=await refreshToken(session);response=await request();}
   const payload=await response.json().catch(()=>[]);
   if(!response.ok)throw new Error(apiError(payload));
   const remote=(Array.isArray(payload)?payload:[]).find((item:any)=>item?.id===threadId);
   if(!remote){setNotice("Cette conversation a été supprimée du Cloud. Choisis « Garder ma version » pour la restaurer, ou supprime-la de cet appareil.");return;}
   const restored:Thread={
    id:remote.id,title:String(remote.title||"Nouvelle conversation"),
    messages:(remote.messages||[]).map((message:any)=>({...message,attachments:Array.isArray(message.attachments)?message.attachments.map((attachment:any)=>({...attachment,status:"error",unavailable:true})):undefined})),
    updated:Date.parse(remote.updated_at)||Date.now(),pinned:Boolean(remote.pinned),archived:Boolean(remote.archived),
    folder:typeof remote.folder==="string"?remote.folder:null,tags:Array.isArray(remote.tags)?remote.tags:[],version:Number(remote.version)||1
   };
   setThreads(items=>items.map(item=>item.id===threadId?restored:item));
   setSyncConflicts(items=>{const next={...items};delete next[threadId];return next;});
   pushedConversationRef.current.set(threadId,String(restored.updated)+":"+String(restored.version||1));
   setNotice("Version Cloud rechargée. Les fichiers joints seront restaurés à l’ouverture du fil.");
   setCloudSyncStatus(Object.keys(syncConflicts).some(id=>id!==threadId)?"conflict":"synced");
  }catch(error){setNotice(error instanceof Error?error.message:"Impossible de recharger la version Cloud.");}
 }
 function keepLocalConflictVersion(threadId:string){
  const serverVersion=syncConflicts[threadId];if(serverVersion===undefined)return;
  deletedConversationRef.current.delete(threadId);
  pushedConversationRef.current.delete(threadId);
  setThreads(items=>items.map(item=>item.id===threadId?{...item,version:serverVersion,updated:Date.now()}:item));
  setSyncConflicts(items=>{const next={...items};delete next[threadId];return next;});
  setCloudSyncStatus("syncing");
 }
 async function getAttachmentBlob(threadId:string, attachment:ChatAttachment):Promise<Blob|null>{
  const activeAuth=auth;
  if(!activeAuth)return null;
  const owner=attachmentOwner(activeAuth);
  const local=await readAttachment(owner,attachment.id).catch(()=>null);
  if(local){
   if(attachment.unavailable||attachment.status!=="ready"){
    setThreads(items=>items.map(thread=>thread.id===threadId?{
     ...thread,messages:thread.messages.map(message=>({
      ...message,
      attachments:message.attachments?.map(item=>item.id===attachment.id?{...item,status:"ready",unavailable:false}:item)
     }))
    }:thread));
   }
   return local;
  }
  if(activeAuth.user.role==="guest")return null;
  try{
   let session=activeAuth;
   const request=()=>fetch(session.base_url+"/v1/conversations/"+encodeURIComponent(threadId)+"/attachments/"+encodeURIComponent(attachment.id),{
    headers:{"Authorization":"Bearer "+session.access_token,"Accept":"application/json"}
   });
   let response=await request();
   if(response.status===401){session=await refreshToken(session);response=await request();}
   if(!response.ok)return null;
   const data=await response.json();
   if(typeof data.content_base64!=="string"||typeof data.mime_type!=="string")return null;
   const blob=base64ToBlob(data.content_base64,data.mime_type);
   await saveAttachment(owner,attachment.id,blob);
   pushedAttachmentRef.current.set(threadId+":"+attachment.id,blob.size+":"+blob.type);
   setThreads(items=>items.map(thread=>thread.id===threadId?{
    ...thread,messages:thread.messages.map(message=>({
     ...message,
     attachments:message.attachments?.map(item=>item.id===attachment.id?{
      ...item,status:"ready",unavailable:false,kind:data.kind||item.kind,mimeType:data.mime_type,size:blob.size
     }:item)
    }))
   }:thread));
   return blob;
  }catch{
   setCloudSyncStatus("offline");
   return null;
  }
 }
 function attachmentDeleteQueueKey(session:Auth){
  const identity=String(session.user.id||session.user.email||"").trim().toLowerCase();
  return "zc.web.pending-attachment-deletes:"+encodeURIComponent(identity);
 }
 function persistPendingCloudAttachmentDeletes(session:Auth=auth!){
  if(!session||session.user.role==="guest")return;
  try{
   const data=Object.fromEntries(Array.from(pendingCloudAttachmentDeletesRef.current.entries()).map(([threadId,ids])=>[threadId,Array.from(ids)]));
   const key=attachmentDeleteQueueKey(session);
   if(Object.keys(data).length)localStorage.setItem(key,JSON.stringify(data));
   else localStorage.removeItem(key);
  }catch{
   setNotice("La suppression Cloud sera retentée, mais son état ne peut pas être conservé sur cet appareil.");
  }
 }
 function queueCloudAttachmentDeletion(threadId:string,attachmentIds:string[]){
  if(!auth||auth.user.role==="guest"||attachmentIds.length===0)return;
  const ids=pendingCloudAttachmentDeletesRef.current.get(threadId)||new Set<string>();
  for(const id of attachmentIds)if(id)ids.add(id);
  pendingCloudAttachmentDeletesRef.current.set(threadId,ids);
  persistPendingCloudAttachmentDeletes(auth);
  setCloudSyncStatus("syncing");
  setSyncRetryTick(value=>value+1);
 }
 async function waitForThreadSync(threadId:string){
  if(!inFlightThreadSyncRef.current.has(threadId))return;
  await new Promise<void>(resolve=>{
   const waiters=threadSyncWaitersRef.current.get(threadId)||[];
   waiters.push(resolve);
   threadSyncWaitersRef.current.set(threadId,waiters);
  });
 }
 function finishThreadSync(threadId:string){
  inFlightThreadSyncRef.current.delete(threadId);
  const waiters=threadSyncWaitersRef.current.get(threadId)||[];
  threadSyncWaitersRef.current.delete(threadId);
  for(const resolve of waiters)resolve();
 }
 async function restoreThreadAttachments(thread:Thread){
  if(!auth||auth.user.role==="guest")return;
  const files=thread.messages.flatMap(message=>message.attachments||[]);
  for(const attachment of files){
   await getAttachmentBlob(thread.id,attachment);
  }
 }
 function startThreadMetadata(thread:Thread){
  setMetadataThreadId(thread.id);setFolderDraft(thread.folder||"");setTagsDraft((thread.tags||[]).join(", "));setThreadMenuId(null);
 }
 function saveThreadMetadata(threadId:string){
  const folder=folderDraft.trim().replace(/\s+/g," ").slice(0,80)||null;
  const rawTags=tagsDraft.split(",").map(tag=>tag.trim().replace(/\s+/g," ")).filter(Boolean);
  if(rawTags.some(tag=>tag.length>32)){setNotice("Chaque tag doit contenir au maximum 32 caractères.");return;}
  const tagMap=new Map<string,string>();
  for(const tag of rawTags){
   const key=tag.normalize("NFKC").toLowerCase().replace(/ß/g,"ss").replace(/ς/g,"σ");
   if(!tagMap.has(key))tagMap.set(key,tag);
  }
  const tags=Array.from(tagMap.values()).slice(0,10);
  if(tagsDraft.split(",").filter(tag=>tag.trim()).length>10){setNotice("Tu peux ajouter jusqu’à 10 tags par conversation.");return;}
  setThreads(items=>items.map(thread=>thread.id===threadId?{...thread,folder,tags,updated:Date.now()}:thread));
  setMetadataThreadId(null);setFolderDraft("");setTagsDraft("");setNotice("Dossier et tags enregistrés.");
 }
 function startThreadRename(thread:Thread){
  setRenamingThreadId(thread.id);setRenameDraft(thread.title);setThreadMenuId(null);
 }
 function saveThreadRename(threadId:string){
  const title=renameDraft.trim();if(!title){setNotice("Le titre ne peut pas être vide.");return;}
  setThreads(items=>items.map(thread=>thread.id===threadId?{...thread,title,updated:Date.now()}:thread));
  setRenamingThreadId(null);setRenameDraft("");setNotice("Conversation renommée.");
 }
 function toggleThreadPin(threadId:string){
  setThreads(items=>items.map(thread=>thread.id===threadId?{...thread,pinned:!thread.pinned,updated:Date.now()}:thread));
  setThreadMenuId(null);
 }
 function toggleThreadArchive(threadId:string){
  const thread=threads.find(item=>item.id===threadId);if(!thread)return;
  const archived=!thread.archived;
  setThreads(items=>items.map(item=>item.id===threadId?{...item,archived,updated:Date.now()}:item));
  if(archived&&active===threadId)setActive(null);
  setThreadMenuId(null);setNotice(archived?"Conversation archivée.":"Conversation restaurée.");
 }
 async function deleteThread(threadId:string){
  const thread=threads.find(item=>item.id===threadId);if(!thread)return;
  if(!window.confirm("Supprimer définitivement « "+thread.title+" » ?"))return;
  deletedConversationRef.current.add(threadId);
  await waitForThreadSync(threadId);
  const pendingSync=inFlightConversationSyncRef.current.get(threadId);
  if(pendingSync)await pendingSync.catch(()=>{});
  if(auth&&auth.user.role!=="guest"){
   try{
    let session=auth;
    const request=()=>fetch(session.base_url+"/v1/conversations/"+encodeURIComponent(threadId),{method:"DELETE",headers:{"Authorization":"Bearer "+session.access_token}});
    let response=await request();if(response.status===401){session=await refreshToken(session);response=await request();}
    if(!response.ok)throw new Error("delete failed");
    pendingCloudAttachmentDeletesRef.current.delete(threadId);
    persistPendingCloudAttachmentDeletes(session);
   }catch{
    deletedConversationRef.current.delete(threadId);
    setNotice("Impossible de supprimer cette conversation du Cloud. Elle est conservée sur cet appareil.");
    return;
   }
  }
  if(auth){const attachmentIds=thread.messages.flatMap(message=>message.attachments||[]).map(item=>item.id);void removeAttachments(attachmentOwner(auth),attachmentIds).catch(()=>setNotice("La conversation est supprimée, mais certains fichiers locaux n’ont pas pu être nettoyés."));}
  setThreads(items=>items.filter(item=>item.id!==threadId));
  if(active===threadId)setActive(null);
  setThreadMenuId(null);setNotice("Conversation supprimée.");
 }
 async function exportConversation(format:"markdown"|"json"){
  if(!current||current.messages.length===0||!auth)return;
  try{
   const exportedAt=new Date().toISOString();
   const exportMessages=await Promise.all(current.messages.map(async message=>{
    const attachments=await Promise.all((message.attachments||[]).map(async attachment=>{
     const blob=await getAttachmentBlob(current.id,attachment);
     if(!blob)return {...attachment,content:null,data_url:null};
     if(attachment.kind==="image"||blob.type.startsWith("image/")){
      return {...attachment,content:null,data_url:await imageBlobToDataUrl(blob)};
     }
     return {...attachment,content:await blob.text(),data_url:null};
    }));
    return {...message,attachments:attachments.length?attachments:undefined};
   }));
   const exportThread={...current,messages:exportMessages};
   const markdown=[
    "# "+current.title,
    "",
    "Exporté le "+new Date(exportedAt).toLocaleString(),
    "",
    ...exportMessages.flatMap(message=>[
     "## "+(message.role==="user"?"Toi":"ZeroCode"),
     "",
     message.content,
     "",
     ...(message.attachments||[]).flatMap(attachment=>{
      if(attachment.data_url)return ["### Image : "+attachment.name,"","![ "+attachment.name+" ]("+attachment.data_url+")",""];
      if(attachment.content===null)return ["Pièce jointe indisponible sur cet appareil : "+attachment.name,""];
      const longest=Math.max(0,...(attachment.content.match(/`+/g)||[]).map((part:string)=>part.length));
      const fence="`".repeat(Math.max(3,longest+1));
      return ["### Pièce jointe : "+attachment.name,"",fence+attachment.extension,attachment.content,fence,""];
     }),
     "---",
     ""
    ])
   ].join("\n");
   const payload=format==="markdown"?markdown:JSON.stringify({schema_version:1,exported_at:exportedAt,conversation:exportThread},null,2);
   const mime=format==="markdown"?"text/markdown;charset=utf-8":"application/json;charset=utf-8";
   const slug=current.title.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"")||"zerocode-conversation";
   const blob=new Blob([payload],{type:mime});const url=URL.createObjectURL(blob);const anchor=document.createElement("a");
   anchor.href=url;anchor.download=slug+(format==="markdown"?".md":".json");document.body.append(anchor);anchor.click();anchor.remove();window.setTimeout(()=>URL.revokeObjectURL(url),1000);
   setExportMenuOpen(false);setNotice(format==="markdown"?"Export Markdown prêt.":"Export JSON prêt.");
  }catch(error){setNotice(error instanceof Error?error.message:"Impossible de préparer l’export.");}
 }
 async function ingestAttachments(fileList:FileList|null){
  if(!auth||!fileList||attachmentIngestionRef.current)return;
  const ingestionGeneration=++attachmentGenerationRef.current;
  const owner=attachmentOwner(auth);
  attachmentIngestionRef.current=true;
  try{
   const files=Array.from(fileList);
   const retainedAttachments=(current?.messages||[]).filter(message=>message.id!==editingMessageId).flatMap(message=>message.attachments||[]);
   let totalCount=retainedAttachments.length+pendingAttachments.length;
   let totalTextBytes=retainedAttachments.filter(item=>item.kind!=="image").reduce((sum,item)=>sum+item.size,0)+pendingAttachments.filter(item=>item.kind!=="image").reduce((sum,item)=>sum+(item.status==="ready"||item.status==="reading"?item.size:0),0);
   let totalImageBytes=retainedAttachments.filter(item=>item.kind==="image").reduce((sum,item)=>sum+item.size,0)+pendingAttachments.filter(item=>item.kind==="image").reduce((sum,item)=>sum+(item.status==="ready"||item.status==="reading"?item.size:0),0);
   for(const file of files){
    if(ingestionGeneration!==attachmentGenerationRef.current)break;
    if(totalCount>=MAX_ATTACHMENT_COUNT){setNotice("Limite atteinte : "+MAX_ATTACHMENT_COUNT+" fichiers maximum par conversation.");break;}
    const extension=file.name.includes(".")?file.name.split(".").pop()!.toLowerCase():"";
    const kind:ChatAttachment["kind"]=file.type.startsWith("image/")?"image":(file.type==="application/pdf"||extension==="pdf")?"pdf":"text";
    const item:ChatAttachment={id:makeId(),name:file.name,extension,mimeType:file.type||"text/plain",size:file.size,status:"reading",kind};
    setPendingAttachments(items=>[...items,item]);
    totalCount++;
    try{
     const ingested=await ingestLocalFile(file);
     if(ingestionGeneration!==attachmentGenerationRef.current)break;
     if(ingested.kind==="image"&&totalImageBytes+ingested.size>MAX_IMAGE_TOTAL_BYTES){
      throw new Error("Les images compressées ne peuvent pas dépasser "+formatBytes(MAX_IMAGE_TOTAL_BYTES)+" par conversation.");
     }
     if(ingested.kind!=="image"&&totalTextBytes+ingested.size>MAX_TEXT_TOTAL_BYTES){
      throw new Error("Le texte et les PDF extraits ne peuvent pas dépasser "+formatBytes(MAX_TEXT_TOTAL_BYTES)+" par conversation.");
     }
     await saveAttachment(owner,item.id,ingested.blob);
     if(ingestionGeneration!==attachmentGenerationRef.current){await removeAttachments(owner,[item.id]);break;}
     if(ingested.kind==="image")totalImageBytes+=ingested.size;
     else totalTextBytes+=ingested.size;
     setPendingAttachments(items=>items.map(existing=>existing.id===item.id?{...existing,kind:ingested.kind,mimeType:ingested.mimeType,size:ingested.size,status:"ready"}:existing));
    }catch(error){
     if(ingestionGeneration!==attachmentGenerationRef.current)break;
     setPendingAttachments(items=>items.map(existing=>existing.id===item.id?{...existing,status:"error"}:existing));
     setNotice(error instanceof Error?error.message:"Impossible de lire "+file.name+".");
    }
   }
  }finally{
   attachmentIngestionRef.current=false;
  }
 }

 function removePendingAttachment(id:string){
  const referenced=threads.some(thread=>thread.messages.some(message=>message.attachments?.some(item=>item.id===id)));
  if(!referenced&&auth)void removeAttachments(attachmentOwner(auth),[id]).catch(()=>setNotice("Le fichier a été retiré, mais son nettoyage local a échoué."));
  setPendingAttachments(items=>items.filter(item=>item.id!==id));
 }
 async function copyMessage(value:string){
  try{await navigator.clipboard.writeText(value);setNotice("Message copié.");}
  catch{setNotice("Copie indisponible dans ce navigateur.");}
 }
 function beginEdit(message:Message){
  if(busy||message.role!=="user")return;
  discardPendingAttachments();
  setEditingMessageId(message.id);setDraft(message.content);setPendingAttachments(message.attachments||[]);
  setTimeout(()=>inputRef.current?.focus(),0);
 }
 function deleteMessage(messageId:string){
  if(!current||busy)return;
  const removed=current.messages.find(message=>message.id===messageId);
  if(!removed)return;
  if(removed.attachments?.length&&auth){void removeAttachments(attachmentOwner(auth),removed.attachments.map(item=>item.id)).catch(()=>setNotice("Le message a été supprimé, mais certains fichiers locaux n’ont pas pu être nettoyés."));queueCloudAttachmentDeletion(current.id,removed.attachments.map(attachment=>attachment.id));}
  setThreads(items=>items.map(thread=>thread.id===current.id?{...thread,messages:thread.messages.filter(message=>message.id!==messageId),updated:Date.now()}:thread));
  setMessageMenuId(null);setVisibleMessageActionsId(null);
  setNotice("Message supprimé de cette conversation.");
 }
 function regenerateAnswer(messageId:string){
  if(!current||busy)return;
  if(pendingAttachments.length){setNotice("Retire les fichiers du brouillon avant de régénérer une réponse.");return;}
  const targetIndex=current.messages.findIndex(message=>message.id===messageId);
  if(targetIndex<0||current.messages[targetIndex].role!=="assistant")return;
  let userIndex=targetIndex-1;
  while(userIndex>=0&&current.messages[userIndex].role!=="user")userIndex--;
  if(userIndex<0)return;
  const history=current.messages.slice(0,userIndex+1);
  setThreads(items=>items.map(thread=>thread.id===current.id?{...thread,messages:history,updated:Date.now()}:thread));
  setNotice("Nouvelle réponse en cours à partir du dernier message utilisateur.");
  void send(history[history.length-1].content,{history});
 }
 useEffect(()=>{
  void clearGuestAttachments().catch(()=>{});
  try{
   sessionStorage.removeItem("zc.web.guest.attachment-owner");
   for(let index=localStorage.length-1;index>=0;index--){
    const key=localStorage.key(index);
    if(key?.startsWith("zc.web.presets:guest:"))localStorage.removeItem(key);
   }
  }catch{}
 },[]);
 useEffect(()=>{
  pendingCloudAttachmentDeletesRef.current.clear();
  if(!auth||auth.user.role==="guest")return;
  try{
   const raw=localStorage.getItem(attachmentDeleteQueueKey(auth));
   if(!raw)return;
   const saved=JSON.parse(raw);
   if(!saved||typeof saved!=="object"||Array.isArray(saved))return;
   for(const [threadId,values] of Object.entries(saved)){
    if(!/^[A-Za-z0-9_-]{1,64}$/.test(threadId)||!Array.isArray(values))continue;
    const ids=new Set(values.filter((value):value is string=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,64}$/.test(value)));
    if(ids.size)pendingCloudAttachmentDeletesRef.current.set(threadId,ids);
   }
   if(pendingCloudAttachmentDeletesRef.current.size)setSyncRetryTick(value=>value+1);
  }catch{setNotice("La file de suppressions Cloud précédente est illisible.");}
 },[auth?.user.id,auth?.user.email,auth?.user.role]);
 useEffect(()=>{const key=threadStorageKey(auth?.user);if(key){try{localStorage.setItem(key,JSON.stringify(threads));}catch{setNotice("Le stockage local est indisponible. Tes conversations ne seront pas conservées sur cet appareil.");}}},[threads,auth]);
 useEffect(()=>{
  setPresetStore(items=>({...items,[presetOwnerKey]:loadPromptPresets(presetOwnerKey)}));
 },[presetOwnerKey]);
 useEffect(()=>{
  try{
   for(const [key,items] of Object.entries(presetStore)){
    if(key.startsWith("zc.web.presets:guest"))continue;
    localStorage.setItem(key,JSON.stringify(items));
   }
  }catch{setNotice("Les presets n'ont pas pu être conservés sur cet appareil.");}
 },[presetStore]);
 useEffect(()=>{
  let cancelled=false;
  pushedConversationRef.current.clear();
  pushedAttachmentRef.current.clear();
  if(!auth||auth.user.role==="guest"){
   setCloudSyncReady(true);setCloudSyncStatus("local");
   return;
  }
  setCloudSyncReady(false);setCloudSyncStatus("loading");
  const session:Auth=auth;
  async function loadRemote(){
   try{
    let activeSession=session;
    const request=()=>fetch(activeSession.base_url+"/v1/conversations",{headers:{"Authorization":"Bearer "+activeSession.access_token,"Accept":"application/json"}});
    let response=await request();
    if(response.status===401){activeSession=await refreshToken(activeSession);response=await request();}
    const payload=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(apiError(payload));
    if(cancelled)return;
    const remoteRows=Array.isArray(payload)?payload:[];
    const remoteThreads:Thread[]=remoteRows.filter((item:any)=>item&&typeof item.id==="string"&&Array.isArray(item.messages)).map((item:any)=>({
     id:item.id,title:String(item.title||"Nouvelle conversation"),messages:item.messages.map((message:any)=>({
      ...message,
      attachments:Array.isArray(message.attachments)?message.attachments.map((attachment:any)=>({...attachment,status:"error",unavailable:true})):undefined
     })),
     updated:Date.parse(item.updated_at)||Date.now(),
     pinned:Boolean(item.pinned),archived:Boolean(item.archived),folder:typeof item.folder==="string"?item.folder:null,
     tags:Array.isArray(item.tags)?item.tags.filter((tag:any)=>typeof tag==="string"):[],
     version:Number(item.version)||1
    }));
    const localSnapshot=threadsRef.current;
    const remoteIds=new Set(remoteThreads.map(thread=>thread.id));
    const deletedRemotely=localSnapshot.filter(thread=>Boolean(thread.version)&&!remoteIds.has(thread.id));
    const versionConflicts:Record<string,number>={};
    const localById=new Map(localSnapshot.map(thread=>[thread.id,thread]));
    const merged=remoteThreads.map(remote=>{
     const current=localById.get(remote.id);
     if(!current)return remote;
     localById.delete(remote.id);
     const localVersion=Number(current.version)||0;
     const serverVersion=Number(remote.version)||1;
     if(localVersion!==serverVersion){
      versionConflicts[current.id]=serverVersion;
      return current;
     }
     if(current.updated>remote.updated)return {...current,version:serverVersion};
     return {...remote,messages:current.messages};
    });
    const conflictVersions:Record<string,number>={};
    for(const thread of deletedRemotely)conflictVersions[thread.id]=0;
    Object.assign(conflictVersions,versionConflicts);
    if(Object.keys(conflictVersions).length){
     setSyncConflicts(items=>({...items,...conflictVersions}));
     setCloudSyncStatus("conflict");
     setNotice(Object.keys(versionConflicts).length
      ?"Des conversations ont été modifiées sur un autre appareil. Ouvre l’état de synchronisation pour choisir la version à conserver."
      :"Une conversation locale a été supprimée du Cloud sur un autre appareil. Ta copie reste conservée : choisis de la restaurer ou de la supprimer ici.");
    }
    setThreads([...merged,...localById.values()].sort((a,b)=>b.updated-a.updated));
    setCloudSyncStatus(Object.keys(conflictVersions).length?"conflict":"synced");
   }catch(error){
    if(!cancelled){setCloudSyncStatus("offline");setNotice("Synchronisation indisponible. Tes conversations locales sont conservées.");}
   }finally{
    if(!cancelled)setCloudSyncReady(true);
   }
  }
  void loadRemote();
  return()=>{cancelled=true;};
 },[auth]);
 useEffect(()=>{
  if(!cloudSyncReady||!auth||auth.user.role==="guest")return;
  let cancelled=false;
  let retryTimer:number|undefined;
  const timer=window.setTimeout(async()=>{
   let hasConflict=Object.keys(syncConflicts).length>0;
   let hasSyncError=false;
   setCloudSyncStatus(hasConflict?"conflict":"syncing");
   let activeSession=auth;
   for(const thread of [...threads]){
    if(cancelled)break;
    if(syncConflicts[thread.id]!==undefined||deletedConversationRef.current.has(thread.id)||!thread.messages.length)continue;
    inFlightThreadSyncRef.current.add(thread.id);
    const digest=String(thread.updated)+":"+String(thread.version||0);
    if(pushedConversationRef.current.get(thread.id)!==digest){
     const syncTask=(async()=>{
      const body={title:thread.title,messages:thread.messages,folder:thread.folder||null,tags:thread.tags||[],pinned:Boolean(thread.pinned),archived:Boolean(thread.archived),version:thread.version||0};
      const request=()=>fetch(activeSession.base_url+"/v1/conversations/"+encodeURIComponent(thread.id),{
       method:"PUT",headers:{"Authorization":"Bearer "+activeSession.access_token,"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify(body)
      });
      let response=await request();
      if(response.status===401){activeSession=await refreshToken(activeSession);response=await request();}
      const data=await response.json().catch(()=>({}));
      if(response.status===409){
       hasConflict=true;setCloudSyncStatus("conflict");
       const detail=data?.detail;const remoteVersion=Number(detail?.server_version);const deletedOnServer=typeof detail==="string"&&detail.toLowerCase().includes("does not exist");
       setSyncConflicts(items=>({...items,[thread.id]:Number.isFinite(remoteVersion)?remoteVersion:deletedOnServer?0:(Number(thread.version)||1)}));
       setNotice("Cette conversation a été modifiée sur un autre appareil. Choisis quelle version conserver.");
       return;
      }
      if(!response.ok)throw new Error(apiError(data));
      const nextVersion=Number(data.version)||thread.version||1;
      const serverUpdated=Date.parse(data.updated_at)||thread.updated;
      pushedConversationRef.current.set(thread.id,String(serverUpdated)+":"+String(nextVersion));
      setThreads(items=>items.map(item=>item.id===thread.id&&item.updated===thread.updated?{...item,version:nextVersion,updated:serverUpdated}:item));
     })();
     inFlightConversationSyncRef.current.set(thread.id,syncTask);
     try{await syncTask;}
     catch{
      hasSyncError=true;
      pushedConversationRef.current.delete(thread.id);
      finishThreadSync(thread.id);
      continue;
     }finally{
      if(inFlightConversationSyncRef.current.get(thread.id)===syncTask)inFlightConversationSyncRef.current.delete(thread.id);
     }
    }

    for(const message of thread.messages){
     for(const attachment of message.attachments||[]){
      if(cancelled||attachment.unavailable)continue;
      const blob=await readAttachment(attachmentOwner(activeSession),attachment.id).catch(()=>null);
      if(!blob)continue;
      const attachmentKey=thread.id+":"+attachment.id;
      const attachmentDigest=blob.size+":"+blob.type;
      if(pushedAttachmentRef.current.get(attachmentKey)===attachmentDigest)continue;
      const kind=attachment.kind||(blob.type.startsWith("image/")?"image":attachment.extension.toLowerCase()==="pdf"?"pdf":"text");
      const uploadTask=(async()=>{
       const attachmentContent=await blobToBase64(blob);
       const upload=()=>fetch(activeSession.base_url+"/v1/conversations/"+encodeURIComponent(thread.id)+"/attachments/"+encodeURIComponent(attachment.id),{
        method:"PUT",
        headers:{"Authorization":"Bearer "+activeSession.access_token,"Content-Type":"application/json","Accept":"application/json"},
        body:JSON.stringify({name:attachment.name,mime_type:kind==="image"?"image/webp":"text/plain",kind,content_base64:attachmentContent})
       });
       let uploadResponse=await upload();
       if(uploadResponse.status===401){activeSession=await refreshToken(activeSession);uploadResponse=await upload();}
       if(!uploadResponse.ok)throw new Error("Attachment upload failed");
       pushedAttachmentRef.current.set(attachmentKey,attachmentDigest);
      })();
      inFlightAttachmentUploadsRef.current.set(attachmentKey,uploadTask);
      try{await uploadTask;}
      catch{
       hasSyncError=true;
       setNotice("La pièce jointe « "+attachment.name+" » n’a pas pu être envoyée au Cloud. ZeroCode réessaiera.");
      }finally{
       if(inFlightAttachmentUploadsRef.current.get(attachmentKey)===uploadTask)inFlightAttachmentUploadsRef.current.delete(attachmentKey);
      }
     }
    }
    finishThreadSync(thread.id);
   }
   if(!cancelled){
    if(hasConflict)setCloudSyncStatus("conflict");
    else if(hasSyncError){
     setCloudSyncStatus("offline");
     retryTimer=window.setTimeout(()=>setSyncRetryTick(value=>value+1),15000);
    }else setCloudSyncStatus("synced");
   }
  },700);
  return()=>{
   cancelled=true;
   window.clearTimeout(timer);
   if(retryTimer!==undefined)window.clearTimeout(retryTimer);
  };
 },[threads,auth,cloudSyncReady,syncRetryTick,syncConflicts]);

 useEffect(()=>{
  if(!auth||auth.user.role==="guest"||pendingCloudAttachmentDeletesRef.current.size===0)return;
  let cancelled=false;
  let retryTimer:number|undefined;
  const timer=window.setTimeout(async()=>{
   let session=auth;
   let failed=false;
   for(const [threadId,queuedIds] of Array.from(pendingCloudAttachmentDeletesRef.current.entries())){
    for(const attachmentId of Array.from(queuedIds)){
     if(cancelled)break;
     const key=threadId+":"+attachmentId;
     await waitForThreadSync(threadId);
     if(cancelled)break;
     const upload=inFlightAttachmentUploadsRef.current.get(key);
     if(upload)await upload.catch(()=>{});
     if(cancelled)break;
     try{
      await removeAttachments(attachmentOwner(session),[attachmentId]).catch(()=>{});
      const request=()=>fetch(session.base_url+"/v1/conversations/"+encodeURIComponent(threadId)+"/attachments/"+encodeURIComponent(attachmentId),{
       method:"DELETE",headers:{"Authorization":"Bearer "+session.access_token}
      });
      let response=await request();
      if(response.status===401){session=await refreshToken(session);response=await request();}
      if(!response.ok&&response.status!==404)throw new Error("Cloud attachment deletion failed");
      queuedIds.delete(attachmentId);
      pushedAttachmentRef.current.delete(key);
      if(!queuedIds.size)pendingCloudAttachmentDeletesRef.current.delete(threadId);
      persistPendingCloudAttachmentDeletes(session);
     }catch{
      failed=true;
     }
    }
   }
   if(!cancelled){
    if(failed){
     setCloudSyncStatus("offline");
     setNotice("Une suppression Cloud est en attente. ZeroCode réessaiera automatiquement.");
     retryTimer=window.setTimeout(()=>setSyncRetryTick(value=>value+1),15000);
    }else if(pendingCloudAttachmentDeletesRef.current.size===0){
     persistPendingCloudAttachmentDeletes(session);
     setCloudSyncStatus("synced");
    }
   }
  },350);
  return()=>{
   cancelled=true;
   window.clearTimeout(timer);
   if(retryTimer!==undefined)window.clearTimeout(retryTimer);
  };
 },[auth,syncRetryTick]);

 useEffect(()=>{
  if(workspace==="lupus"){endRef.current?.scrollIntoView({behavior:"smooth",block:"end"});return;}
  if(shouldStickToBottomRef.current){
   window.requestAnimationFrame(()=>{
    if(shouldStickToBottomRef.current)virtuosoRef.current?.autoscrollToBottom();
   });
  }
 },[current?.id,current?.messages,busy,lupusMessages,lupusBusy,workspace]);
 useEffect(()=>()=>{chatAbortRef.current?.abort();},[]);
 useEffect(()=>{
  if(!auth){setAvailableModels([]);setSelectedModel("auto");setModelConfigLoading(false);return;}
  setModelConfigLoading(true);
  const authenticatedSession:Auth=auth;
  let cancelled=false;
  async function loadClientConfig(){
   try{
    let session:Auth=authenticatedSession;
    const request=()=>fetch(session.base_url+"/v1/client/config",{headers:{"Authorization":"Bearer "+session.access_token,"Accept":"application/json"}});
    let response=await request();
    if(response.status===401){session=await refreshToken(session);response=await request();}
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(apiError(data));
    const models=Array.isArray(data.models)?data.models.filter((item:any)=>item&&typeof item.alias==="string").map((item:any)=>({alias:item.alias,provider:typeof item.provider==="string"?item.provider:"Fournisseur",context_window:typeof item.context_window==="number"?item.context_window:null,task_types:Array.isArray(item.task_types)?item.task_types:[],supports_tools:Boolean(item.supports_tools),supports_vision:Boolean(item.supports_vision)})): [];
    if(cancelled)return;
    setAvailableModels(models);
    setSelectedModel(current=>current==="auto"||models.some((model:ClientModel)=>model.alias===current)?current:"auto");
    setModelLoadError("");
    setModelConfigLoading(false);
   }catch(error){
    if(!cancelled){setModelLoadError(error instanceof Error?error.message:"Les modèles ne sont pas disponibles.");setModelConfigLoading(false);}
   }
  }
  void loadClientConfig();
  return()=>{cancelled=true;};
 },[auth]);
 useEffect(()=>{if(notice){const id=setTimeout(()=>setNotice(""),3600);return()=>clearTimeout(id);}},[notice]);
 useEffect(()=>()=>{if(messageLongPressTimerRef.current!==null)window.clearTimeout(messageLongPressTimerRef.current);},[]);
 useEffect(()=>{if(auth?.user.role==="guest"&&!auth.access_token)void continueAsGuest();},[]);
 useEffect(()=>{if(!authModalOpen)return;const previous=document.body.style.overflow;document.body.style.overflow="hidden";return()=>{document.body.style.overflow=previous;};},[authModalOpen]);
 useEffect(()=>{newThreadActionRef.current=newThread;});
 useEffect(()=>{
  const handleShortcuts=(event:globalThis.KeyboardEvent)=>{
   const modifier=event.metaKey||event.ctrlKey;
   if(modifier&&event.key.toLowerCase()==="k"){
    event.preventDefault();setWorkspace("chat");setSearchOpen(true);setMobileNav(true);
    window.setTimeout(()=>searchInputRef.current?.focus(),0);
   }else if(modifier&&event.shiftKey&&event.key.toLowerCase()==="o"){
    event.preventDefault();setWorkspace("chat");newThreadActionRef.current();
   }else if(modifier&&event.key==="/"){
    event.preventDefault();inputRef.current?.focus();
   }else if(event.key==="Escape"){
    setSearchOpen(false);setSearchQuery("");setModelMenuOpen(false);setExportMenuOpen(false);setPresetsOpen(false);setThreadMenuId(null);setMetadataThreadId(null);setSettingsOpen(false);setMessageMenuId(null);setVisibleMessageActionsId(null);
    setMobileNav(false);setHeaderMenuOpen(false);
    if(authModalOpenRef.current)closeAuthModal();
   }
  };
  window.addEventListener("keydown",handleShortcuts);
  return()=>window.removeEventListener("keydown",handleShortcuts);
 },[]);
 useEffect(()=>{
  const textarea=inputRef.current;if(!textarea)return;
  textarea.style.height="auto";
  textarea.style.height=Math.min(textarea.scrollHeight,180)+"px";
 },[draft,workspace]);

 function openAuthModal(createAccount=false){setRegister(createAccount);setAuthError("");authModalOpenRef.current=true;setAuthModalOpen(true);}
 function closeAuthModal(){authModalOpenRef.current=false;setAuthModalOpen(false);try{localStorage.setItem("zc.web.guest.signup-dismissed","1");}catch{}}
 async function continueAsGuest(){
  if(guestBusyRef.current)return;
  const currentSession=authRef.current;
  if(currentSession?.user.role==="guest"&&currentSession.access_token&&currentSession.refresh_token)return;
  guestBusyRef.current=true;setGuestBusy(true);setAuthError("");
  let lastError:unknown=null;
  try{
   for(let attempt=0;attempt<3;attempt++){
    const controller=new AbortController();
    const timeoutId=window.setTimeout(()=>controller.abort(),60000);
    try{
     // Wake the Render service before creating the guest session. Free instances
     // may need substantially longer than a normal API request to cold-start.
     try{
      await fetch(DEFAULT_API+"/",{method:"GET",headers:{"Accept":"application/json"},cache:"no-store",signal:controller.signal});
     }catch{
      // The authenticated request below remains the source of truth.
     }
     const response=await fetch(DEFAULT_API+"/v1/auth/guest",{
      method:"POST",headers:{"Accept":"application/json"},cache:"no-store",signal:controller.signal
     });
     const data=await response.json().catch(()=>({}));
     if(!response.ok)throw new Error(apiError(data));
     if(typeof data.access_token!=="string"||!data.access_token||typeof data.refresh_token!=="string"||!data.refresh_token){
      throw new Error("Le serveur n'a pas créé de session invitée valide.");
     }
     // Guest credentials stay in memory only; a refresh starts a new guest session.
     const guestSession:Auth={
      base_url:DEFAULT_API,access_token:data.access_token,refresh_token:data.refresh_token,
      user:data.user&&typeof data.user==="object"?{...data.user,role:"guest"}:{role:"guest"}
     };
     authRef.current=guestSession;setAuth(guestSession);
     setThreads([]);setActive(null);setDraft("");setNotice("Session invitée prête. Tu peux commencer à discuter.");
     return;
    }catch(error){
     lastError=error instanceof Error&&error.name==="AbortError"
      ?new Error("Le serveur met trop de temps à démarrer. Réessaie dans quelques instants.")
      :error instanceof TypeError
       ?new Error("Connexion au serveur impossible. Vérifie Internet puis réessaie.")
       :error;
     if(attempt<2)await new Promise<void>(resolve=>window.setTimeout(resolve,700*(attempt+1)));
    }finally{
     window.clearTimeout(timeoutId);
    }
   }
   throw lastError instanceof Error?lastError:new Error("Mode invité indisponible.");
  }catch(err){
   const message=err instanceof Error?err.message:"Mode invité indisponible.";
   setAuthError(message);setNotice("Session invitée indisponible : "+message);
  }finally{
   guestBusyRef.current=false;setGuestBusy(false);
  }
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
   sessionStorage.setItem("zc.web.auth",JSON.stringify(next));setThreads(loadThreadsFor(next.user));setActive(null);authRef.current=next;setAuth(next);setPassword("");closeAuthModal();
  }catch(err){setAuthError(err instanceof Error?err.message:"Connexion impossible.");}finally{setAuthBusy(false);}
 }
 function logout(){
  const activeAuth=authRef.current;
  if(activeAuth?.user.role==="guest"){
   const ids=threadsRef.current.flatMap(thread=>thread.messages.flatMap(message=>message.attachments||[]).map(item=>item.id));
   if(ids.length)void removeAttachments(attachmentOwner(activeAuth),ids).catch(()=>setNotice("Certains fichiers temporaires n’ont pas pu être nettoyés."));
  }
  authRef.current=null;discardPendingAttachments();chatAbortRef.current?.abort();chatAbortRef.current=null;lupusAbortRef.current?.abort();lupusAbortRef.current=null;approvalResolver.current?.("REFUSÉ : session fermée.");approvalResolver.current=null;setPendingWrite(null);setChatError("");setPendingAttachments([]);setEditingMessageId(null);setDraft("");lupusHistory.current=[];setLupusMessages([]);setWorkspaceHandle(null);setWorkspaceName("");sessionStorage.removeItem("zc.web.auth");const guestFallback:Auth={base_url:DEFAULT_API,access_token:"",refresh_token:"",user:{id:"guest",role:"guest"}};authRef.current=guestFallback;setAuth(guestFallback);setThreads([]);setActive(null);void continueAsGuest();
 }
 async function refreshToken(a:Auth):Promise<Auth>{
  const token=a.refresh_token;
  const existing=refreshPromisesRef.current.get(token);
  if(existing)return existing;
  const pending=(async()=>{
   const response=await fetch(a.base_url+"/v1/auth/refresh",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({refresh_token:token})});
   const data=await response.json().catch(()=>({}));
   if(!response.ok)throw new Error("Session expirée. Reconnecte-toi.");
   const next={...a,access_token:data.access_token,refresh_token:data.refresh_token,user:data.user||a.user};
   const activeSession=authRef.current;
   if(activeSession?.refresh_token===token){
    if(a.user.role!=="guest")sessionStorage.setItem("zc.web.auth",JSON.stringify(next));
    setAuth(next);
   }
   return next;
  })();
  refreshPromisesRef.current.set(token,pending);
  try{return await pending;}
  finally{if(refreshPromisesRef.current.get(token)===pending)refreshPromisesRef.current.delete(token);}
 }
 function newLupusMission(){if(lupusBusy||pendingWrite){setNotice("Termine la mission en cours avant d’en ouvrir une autre.");return;}const mission:LupusMission={id:makeId(),title:"Nouvelle mission",messages:[],updated:Date.now()};setLupusMissions(items=>[mission,...items].slice(0,100));setActiveLupusMissionId(mission.id);setLupusMessages([]);lupusHistory.current=[];setDraft("");setPendingWrite(null);setLupusStatus(workspaceHandle?"Projet prêt":"Aucun projet ouvert");setNotice("Nouvelle mission LUPUS.");}
 function openLupusMission(mission:LupusMission){if(lupusBusy||pendingWrite){setNotice("Termine la mission en cours avant de changer de mission.");return;}setActiveLupusMissionId(mission.id);setLupusMessages(mission.messages);lupusHistory.current=mission.messages.map(message=>({role:message.role,content:message.content}));setDraft("");setMobileNav(false);setNotice("Mission restaurée. Le contexte des anciens appels d’outils n’est pas rejoué.");}
 function deleteLupusMission(id:string){if(lupusBusy&&activeLupusMissionId===id){setNotice("Arrête la mission avant de la supprimer.");return;}const next=lupusMissions.filter(item=>item.id!==id);setLupusMissions(next);try{if(auth.user.role!=="guest")localStorage.setItem(lupusMissionStorageKey(auth.user),JSON.stringify(next));}catch{}if(activeLupusMissionId===id){const replacement=next[0]||null;setActiveLupusMissionId(replacement?.id||null);setLupusMessages(replacement?.messages||[]);lupusHistory.current=(replacement?.messages||[]).map(message=>({role:message.role,content:message.content}));}setNotice("Mission supprimée de cet appareil.");}
 function newThread(){discardPendingAttachments();const t:Thread={id:makeId(),title:"Nouvelle conversation",messages:[],updated:Date.now()};shouldStickToBottomRef.current=true;setIsAtBottom(true);setPendingAttachments([]);setEditingMessageId(null);setDraft("");setThreads(p=>[t,...p]);setActive(t.id);setMobileNav(false);setTimeout(()=>inputRef.current?.focus(),60);}
 function jumpToBottom(){shouldStickToBottomRef.current=true;setIsAtBottom(true);virtuosoRef.current?.autoscrollToBottom();}
 async function send(text=draft, options:{history?:Message[]}={}){
  const prompt=text.trim();if((!prompt&&!pendingAttachments.length)||busy||!auth?.access_token){if(auth&&!auth.access_token)setNotice("La session invitée est en cours de préparation. Réessaie dans un instant.");return;}
  const messageText=prompt||"Analyse les fichiers joints.";
  if(pendingAttachments.some(item=>item.status!=="ready")){setNotice("Attends que les pièces jointes soient prêtes ou retire celles en échec.");return;}
  let promptSignupAfterResponse=false;
  if(auth?.user.role==="guest"&&!options.history&&!editingMessageId){
   guestMessageCountRef.current+=1;
   try{localStorage.setItem("zc.web.guest.message-count",String(guestMessageCountRef.current));}catch{}
   try{promptSignupAfterResponse=guestMessageCountRef.current>=3&&localStorage.getItem("zc.web.guest.signup-dismissed")!=="1";}catch{promptSignupAfterResponse=guestMessageCountRef.current>=3;}
  }
  const historyHasImage=Boolean(current?.messages.some(message=>message.attachments?.some(item=>item.kind==="image")));
  const pendingHasImage=pendingAttachments.some(item=>item.kind==="image");
  const hasImages=historyHasImage||pendingHasImage;
  const selectedModelSupportsVision=availableModels.some(model=>model.alias===selectedModel&&model.supports_vision);
  const requestModel=hasImages&&selectedModel!=="auto"&&!selectedModelSupportsVision?"auto":selectedModel;
  if(requestModel!==selectedModel)setNotice("Le modèle choisi ne prend pas en charge les images. Le routage Auto est utilisé pour cette réponse.");
  let thread=current;if(!thread){thread={id:makeId(),title:messageText.slice(0,42),messages:[],updated:Date.now()};setThreads(p=>[thread!,...p]);setActive(thread.id);}
  const user:Message={role:"user",content:messageText,id:makeId(),attachments:pendingAttachments.length?[...pendingAttachments]:undefined};
  let history:Message[];
  if(options.history){history=options.history;}
  else if(editingMessageId){
   const editIndex=thread.messages.findIndex(message=>message.id===editingMessageId&&message.role==="user");
   if(editIndex>=0){
    const previousAttachments=thread.messages[editIndex].attachments||[];
    const retainedIds=new Set(pendingAttachments.map(item=>item.id));
    const removedIds=previousAttachments.filter(item=>!retainedIds.has(item.id)).map(item=>item.id);
    if(removedIds.length&&auth){void removeAttachments(attachmentOwner(auth),removedIds).catch(()=>setNotice("Le message a été modifié, mais certains anciens fichiers n’ont pas pu être nettoyés."));queueCloudAttachmentDeletion(thread.id,removedIds);}
    history=[...thread.messages.slice(0,editIndex),{...thread.messages[editIndex],content:messageText,attachments:pendingAttachments.length?[...pendingAttachments]:undefined}];
    setNotice("Prompt modifié. Les réponses suivantes ont été remplacées.");
   }else history=[...thread.messages,user];
   setEditingMessageId(null);
  }else history=[...thread.messages,user];
  const assistantId=makeId();const controller=new AbortController();chatAbortRef.current=controller;
  let answer="";let responseFinished=false;const requestStartedAt=performance.now();let reportedUsage:any=null;let requestTimedOut=false;let requestTimeout:number|undefined;
  const update=(value:string)=>setThreads(p=>p.map(t=>t.id===thread!.id?{...t,messages:[...history,{role:"assistant",content:value,id:assistantId}],updated:Date.now()}:t));
  setChatError("");shouldStickToBottomRef.current=true;setIsAtBottom(true);
  setThreads(p=>p.map(t=>t.id===thread!.id?{...t,title:t.messages.length?t.title:messageText.slice(0,42),messages:history,updated:Date.now()}:t));
  setDraft("");setPendingAttachments([]);setBusy(true);
  try{
   let session=auth;
   const outboundMessages=await Promise.all(history.map(async message=>{
    if(message.role!=="user"||!message.attachments?.length)return {role:message.role,content:message.content};
    const textBlocks:string[]=[message.content];
    const imageBlocks:Array<{type:"image_url";image_url:{url:string}}>=[];
    for(const attachment of message.attachments){
     const blob=await getAttachmentBlob(thread!.id,attachment);
     if(!blob)throw new Error("La pièce jointe « "+attachment.name+" » n'est plus disponible dans le Cloud. Reconnecte cet appareil source ou retire le fichier.");
     const kind=attachment.kind||(attachment.mimeType.startsWith("image/")?"image":attachment.extension.toLowerCase()==="pdf"?"pdf":"text");
     if(kind==="image"){
      imageBlocks.push({type:"image_url",image_url:{url:await imageBlobToDataUrl(blob)}});
     }else{
      textBlocks.push("[Pièce jointe "+(kind==="pdf"?"PDF":"texte")+" : "+attachment.name+"]\n"+await blob.text());
     }
    }
    const combinedText=textBlocks.filter(Boolean).join("\n\n");
    return {role:message.role,content:imageBlocks.length?[{type:"text",text:combinedText},...imageBlocks]:combinedText};
   }));
   const requestBody=JSON.stringify({model:requestModel,messages:outboundMessages,stream:true,stream_options:{include_usage:true},...(highThinking?{reasoning_effort:"high"}:{})});
   if(requestBody.length>110000)throw new Error("Cette conversation approche la limite de taille Cloud. Exporte-la puis démarre un nouveau fil ou retire des pièces jointes.");
   if(outboundMessages.length>100)throw new Error("Cette conversation contient trop de messages pour une seule requête. Démarre un nouveau fil.");
   const request=()=>fetch(session.base_url+"/v1/chat/completions",{method:"POST",headers:{"Authorization":"Bearer "+session.access_token,"Content-Type":"application/json","Accept":"text/event-stream"},body:requestBody,signal:controller.signal});
   requestTimeout=window.setTimeout(()=>{requestTimedOut=true;controller.abort();},120000);
   let response=await request();if(response.status===401){session=await refreshToken(session);response=await request();}
   if(!response.ok){
    const d=await response.json().catch(()=>({}));
    const retryAfter=response.headers.get("Retry-After");
    if(response.status===429)throw new Error("Limite de requêtes atteinte. "+(retryAfter&&Number(retryAfter)>0?"Réessaye dans "+retryAfter+" secondes.":"Réessaye dans quelques instants."));
    if(response.status===408||response.status===504)throw new Error("Le fournisseur a dépassé le délai de réponse. Réessaye.");
    if(response.status===413)throw new Error("La conversation ou les pièces jointes dépassent la taille acceptée par le serveur.");
    if(response.status===401||response.status===403)throw new Error("Session non autorisée. Reconnecte-toi.");
    if(response.status>=500)throw new Error("Le service IA est temporairement indisponible. Réessaye plus tard.");
    throw new Error(apiError(d));
   }
   if(!response.body)throw new Error("Le flux de réponse n'est pas disponible.");
   const reader=response.body.getReader();const decoder=new TextDecoder();let buffer="";
   const consumeLine=(line:string)=>{
    const normalized=line.replace(/\r$/,"");if(!normalized.startsWith("data:"))return;
    const raw=normalized.slice(5).trim();if(!raw||raw==="[DONE]")return;
    let event:any;try{event=JSON.parse(raw);}catch{throw new Error("Le flux reçu du serveur est invalide.");}
    if(event.zerocode?.type==="fallback"){
     const target=typeof event.zerocode.to==="string"?event.zerocode.to:"un autre modèle";
     setNotice("Bascule automatique vers "+target+" après un échec du premier modèle.");
    }
    if(event.error){
     const errorType=String(event.error.type||"");
     if(errorType==="upstream_stream_error")throw new Error("Le flux du fournisseur a été interrompu. Le texte déjà reçu est conservé ; relance ce tour pour continuer.");
     if(errorType==="upstream_routes_failed")throw new Error("Aucun fournisseur configuré n’a pu répondre. Réessaie dans quelques instants.");
     throw new Error(apiError(event.error));
    }
    if(event.usage&&typeof event.usage==="object")reportedUsage=event.usage;
    const delta=event.choices?.[0]?.delta?.content;
    if(typeof delta==="string"){answer+=delta;update(answer);}
   };
   while(true){
    const {value,done}=await reader.read();if(done)break;
    buffer+=decoder.decode(value,{stream:true});const lines=buffer.split(/\r?\n/);buffer=lines.pop()||"";
    for(const line of lines)consumeLine(line);
   }
   buffer+=decoder.decode();if(buffer.trim())consumeLine(buffer);
   if(controller.signal.aborted)return;
   responseFinished=Boolean(answer.trim());
   setLastChatMetrics({latencyMs:Math.round(performance.now()-requestStartedAt),promptTokens:typeof reportedUsage?.prompt_tokens==="number"?reportedUsage.prompt_tokens:undefined,completionTokens:typeof reportedUsage?.completion_tokens==="number"?reportedUsage.completion_tokens:undefined,totalTokens:typeof reportedUsage?.total_tokens==="number"?reportedUsage.total_tokens:undefined});
   if(!answer.trim())setChatError("Le fournisseur n'a renvoyé aucun texte. Tu peux réessayer.");
  }catch(err){
   const cancelled=!requestTimedOut&&(controller.signal.aborted||(err instanceof Error&&err.name==="AbortError"));
   if(requestTimedOut){if(answer.trim())update(answer);setChatError("La réponse a dépassé le délai de 2 minutes. Le texte déjà reçu est conservé.");}
   else if(cancelled){if(answer.trim())update(answer);}
   else setChatError(err instanceof Error?err.message:"La requête n’a pas pu aboutir.");
  }finally{
   if(requestTimeout!==undefined)window.clearTimeout(requestTimeout);
   if(chatAbortRef.current===controller)chatAbortRef.current=null;
   setBusy(false);inputRef.current?.focus();
   if(promptSignupAfterResponse&&responseFinished&&authRef.current?.user.role==="guest"){authModalOpenRef.current=true;setRegister(true);setAuthError("");setAuthModalOpen(true);}
  }
 }
 async function attachWorkspace(){
  if(lupusBusy||pendingWrite){setNotice("Termine ou refuse la modification en cours avant de changer de projet.");return;}
  const picker=(window as any).showDirectoryPicker;
  if(typeof picker!=="function"){setNotice("Ouvre ZeroCode dans Chrome ou Edge sur ordinateur pour connecter un dossier.");return;}
  try{
   const handle=await picker({mode:"readwrite"});
   const permission=await handle.requestPermission({mode:"readwrite"});
   if(permission!=="granted")throw new Error("Autorisation de lecture/écriture refusée.");
   setWorkspaceHandle(handle);setWorkspaceName(handle.name||"Projet");lupusHistory.current=[];setLupusMessages([]);setDraft("");setLupusStatus("Projet connecté");setNotice("Projet connecté. Nouvelle session LUPUS ouverte.");
  }catch(error){if(error instanceof Error&&error.name==="AbortError")return;setNotice(error instanceof Error?error.message:"Impossible d’ouvrir ce dossier.");}
 }
 async function approveWorkspaceWrite(){
  if(!pendingWrite||!workspaceHandle)return;
  try{await writeWorkspaceFile(workspaceHandle,pendingWrite.path,pendingWrite.content);approvalResolver.current?.("OK : fichier écrit après confirmation de l’utilisateur ("+pendingWrite.path+").");setLupusStatus("Fichier modifié · vérification en cours");}
  catch(error){approvalResolver.current?.("ERREUR: écriture impossible : "+(error instanceof Error?error.message:"erreur inconnue"));}
  finally{approvalResolver.current=null;setPendingWrite(null);}
 }
 function stopLupus(){
  lupusAbortRef.current?.abort();
  approvalResolver.current?.("REFUSÉ : mission arrêtée par l’utilisateur.");
  approvalResolver.current=null;
  setPendingWrite(null);
  setLupusStatus("Arrêt de la mission");
 }
 function rejectWorkspaceWrite(){
  approvalResolver.current?.("REFUSÉ : l’utilisateur n’a pas autorisé l’écriture de "+(pendingWrite?.path||"ce fichier")+".");
  approvalResolver.current=null;setPendingWrite(null);setLupusStatus("Modification refusée par l’utilisateur");
 }
 async function sendLupus(text=draft){
  const prompt=text.trim();if(!prompt||lupusBusy||!auth?.access_token)return;
  if(!activeLupusMissionId){const mission:LupusMission={id:makeId(),title:prompt.slice(0,64)||"Nouvelle mission",messages:[],updated:Date.now()};setLupusMissions(items=>[mission,...items].slice(0,100));setActiveLupusMissionId(mission.id);}
  const controller=new AbortController();lupusAbortRef.current=controller;
  const user:Message={role:"user",content:prompt,id:makeId()};
  const history=[...lupusHistory.current,{role:"user",content:prompt}];
  lupusHistory.current=history;setLupusMessages(p=>[...p,user]);setDraft("");setLupusBusy(true);setLupusStatus("Analyse de la mission");
  let missionTimedOut=false;let requestTimeout:number|undefined;
  try{
   let session=auth;let finished=false;let toolCount=0;
   for(let step=0;step<8&&!finished&&!controller.signal.aborted;step++){
    const request=()=>fetch(session.base_url+"/v1/chat/completions",{method:"POST",headers:{"Authorization":"Bearer "+session.access_token,"Content-Type":"application/json","Accept":"text/event-stream"},body:JSON.stringify({model:"auto",messages:[{role:"system",content:LUPUS_SYSTEM_PROMPT},...history],...(workspaceHandle?{tools:LUPUS_TOOLS,tool_choice:"auto"}:{}),stream:true,stream_options:{include_usage:true},...(highThinking?{reasoning_effort:"high"}:{})}),signal:controller.signal});
    requestTimeout=window.setTimeout(()=>{missionTimedOut=true;controller.abort();},120000);
    let response=await request();if(response.status===401){session=await refreshToken(session);response=await request();}
    if(!response.ok){const d=await response.json().catch(()=>({}));throw new Error(apiError(d));}
    if(!response.body)throw new Error("Le flux de réponse n’est pas disponible.");
    const reader=response.body.getReader();const decoder=new TextDecoder();let buffer="";let answer="";const toolParts:Record<number,{id:string;type:string;function:{name:string;arguments:string}}>={};const assistantId=makeId();
    const update=(content:string)=>setLupusMessages(p=>{const index=p.findIndex(m=>m.id===assistantId);if(index<0)return [...p,{role:"assistant",content,id:assistantId}];const next=[...p];next[index]={...next[index],content};return next;});
    const consumeLine=(line:string)=>{
     if(!line.startsWith("data:"))return;const raw=line.slice(5).trim();if(!raw||raw==="[DONE]")return;
     const event=JSON.parse(raw);if(event.error)throw new Error(apiError(event.error));
     const delta=event.choices?.[0]?.delta;if(typeof delta?.content==="string"){answer+=delta.content;update(answer);}
     for(const item of delta?.tool_calls||[]){const index=Number(item.index??0);const current=toolParts[index]||{id:"",type:"function",function:{name:"",arguments:""}};if(item.id)current.id=item.id;if(item.type)current.type=item.type;if(item.function?.name)current.function.name+=item.function.name;if(item.function?.arguments)current.function.arguments+=item.function.arguments;toolParts[index]=current;}
    };
    while(true){const {value,done}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});const lines=buffer.split(/\r?\n/);buffer=lines.pop()||"";for(const line of lines)consumeLine(line);}
    buffer+=decoder.decode();if(buffer.trim())consumeLine(buffer);
    if(requestTimeout!==undefined)window.clearTimeout(requestTimeout);requestTimeout=undefined;
    const toolCalls=Object.keys(toolParts).sort((a,b)=>Number(a)-Number(b)).map(key=>toolParts[Number(key)]).filter(call=>call.id&&call.function.name);
    if(toolCalls.length){
     update(answer);
     const traces:ToolTrace[]=toolCalls.map(call=>{
      let args:any={};try{args=JSON.parse(call.function.arguments||"{}");}catch{}
      return {id:call.id,name:call.function.name,status:call.function.name==="write_file"?"awaiting":"running",path:typeof args.path==="string"?args.path:undefined};
     });
     setLupusMessages(items=>items.map(message=>message.id===assistantId?{...message,toolTraces:traces}:message));
    }
    history.push({role:"assistant",content:answer,...(toolCalls.length?{tool_calls:toolCalls}:{})});lupusHistory.current=history;
    if(!toolCalls.length){finished=true;if(!answer.trim())update("Je n’ai reçu aucun contenu exploitable. Réessaie ou vérifie la configuration du modèle.");break;}
    for(const call of toolCalls){
     if(controller.signal.aborted)break;
     toolCount++;if(toolCount>20)throw new Error("Limite de sécurité atteinte : 20 appels d’outils maximum par mission.");
     let args:any;try{args=JSON.parse(call.function.arguments||"{}");}catch{args={};}
     const toolStartedAt=performance.now();
     const updateToolTrace=(patch:Partial<ToolTrace>)=>setLupusMessages(items=>items.map(message=>message.id===assistantId?{
      ...message,toolTraces:(message.toolTraces||[]).map(trace=>trace.id===call.id?{...trace,...patch}:trace)
     }:message));
     setLupusStatus("Outil · "+call.function.name);
     let result="";
     try{
      if(call.function.name==="write_file"){
       if(!workspaceHandle)throw new Error("Aucun dossier connecté. Ouvre d’abord un dossier de projet.");
       const path=String(args.path||"");const content=String(args.content??"");const segments=workspaceSegments(path);if(content.length>150000)throw new Error("Le fichier dépasse la limite de 150 Ko.");
       let previous:string|null=null;try{previous=await readWorkspaceFile(workspaceHandle,path);}catch{}
       result=await new Promise<string>(resolve=>{approvalResolver.current=resolve;setPendingWrite({path:segments.join("/"),content,previous});});
      }else if(call.function.name==="list_files"||call.function.name==="read_file"||call.function.name==="search_files"){
       setLupusStatus(call.function.name==="read_file"?"Lecture · "+String(args.path||""):call.function.name==="search_files"?"Recherche dans le projet":"Exploration du projet");
       result=await executeWorkspaceReadTool(workspaceHandle,call.function.name,args);
      }else result="ERREUR: Outil non autorisé.";
     }catch(error){result="ERREUR: "+(error instanceof Error?error.message:"opération impossible");}
     const traceStatus:ToolTraceStatus=result.startsWith("OK :")?"success":result.startsWith("REFUSÉ")?"denied":result.startsWith("ERREUR:")?"error":"success";
     updateToolTrace({
      status:traceStatus,
      durationMs:Math.round(performance.now()-toolStartedAt),
      preview:result.slice(0,1400),
      truncated:result.length>1400
     });
     history.push({role:"tool",tool_call_id:call.id,content:result});lupusHistory.current=history;
    }
    setLupusStatus("Analyse des résultats");
   }
   if(controller.signal.aborted){
    const message="Mission arrêtée. Les résultats déjà reçus sont conservés.";
    history.push({role:"assistant",content:message});lupusHistory.current=history;
    setLupusMessages(p=>[...p,{role:"assistant",content:message,id:makeId()}]);
   }else if(!finished){
    const message="J’ai atteint la limite d’étapes autorisée pour cette mission. Je m’arrête ici pour éviter une boucle sans fin.";
    history.push({role:"assistant",content:message});lupusHistory.current=history;setLupusMessages(p=>[...p,{role:"assistant",content:message,id:makeId()}]);
   }
  }catch(error){
   if(missionTimedOut){
    const message="**Délai dépassé :** le fournisseur n’a pas répondu en 2 minutes. Les résultats déjà reçus sont conservés.";
    lupusHistory.current.push({role:"assistant",content:message});setLupusMessages(p=>[...p,{role:"assistant",content:message,id:makeId()}]);
   }else if(controller.signal.aborted){
    const message="Mission arrêtée. Les résultats déjà reçus sont conservés.";
    lupusHistory.current.push({role:"assistant",content:message});setLupusMessages(p=>[...p,{role:"assistant",content:message,id:makeId()}]);
   }else{
    const message="**Erreur :** "+(error instanceof Error?error.message:"requête impossible");
    lupusHistory.current.push({role:"assistant",content:message});setLupusMessages(p=>[...p,{role:"assistant",content:message,id:makeId()}]);
   }
  }finally{
   if(requestTimeout!==undefined)window.clearTimeout(requestTimeout);
   if(lupusAbortRef.current===controller)lupusAbortRef.current=null;
   setLupusBusy(false);setLupusStatus(workspaceHandle?"Projet prêt":"Aucun projet ouvert");inputRef.current?.focus();
  }
 }
 function onKey(e:KeyboardEvent<HTMLTextAreaElement>){if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();void (workspace==="lupus"?sendLupus():send());}}
 /* Le chat est toujours accessible : l’authentification est proposée dans une modale. */

 return <div className="app-shell">
  {mobileNav&&<button className="scrim" aria-label="Fermer le menu" onClick={()=>setMobileNav(false)}/>}
  <aside className={"sidebar "+(mobileNav?"sidebar-open":"")} aria-label="Navigation principale">
   <div className="side-brand"><span className="brand-mark"><MessageSquare size={17}/></span><b>ZeroCode</b><span className="brand-edition">Studio</span><button className="icon-btn mobile-close" aria-label="Fermer la navigation" onClick={()=>setMobileNav(false)}><X size={18}/></button></div>
   <button className="new-chat" onClick={()=>{setWorkspace("chat");newThread();}}><SquarePen size={16}/> Nouvelle conversation <span>⌘ ⇧ O</span></button>
   <button className="search-chat" type="button" onClick={()=>{setWorkspace("chat");setSearchOpen(true);window.setTimeout(()=>searchInputRef.current?.focus(),0);}}><Search size={15}/> Rechercher <span>⌘ K</span></button>
   {searchOpen&&<div className="side-search"><Search size={14}/><input ref={searchInputRef} aria-label="Rechercher dans les conversations" value={searchQuery} onChange={event=>setSearchQuery(event.target.value)} placeholder="Rechercher un message…"/><button type="button" onClick={()=>{setSearchOpen(false);setSearchQuery("");}} aria-label="Fermer la recherche"><X size={14}/></button></div>}
   <div className="side-label">ESPACE DE TRAVAIL</div>
   <button className={"side-link "+(workspace==="chat"?"active":"")} onClick={()=>{setWorkspace("chat");setMobileNav(false);}}><MessageSquarePlus size={16}/> Chat <span className="nav-caption">Discussion</span></button>
   <button className={"side-link lupus-link "+(workspace==="lupus"?"active":"")} onClick={()=>{setWorkspace("lupus");setMobileNav(false);}}><span className="lupus-nav-icon"><Workflow size={16}/></span> LUPUS <span className="agent-live"><i/> AGENT</span></button>
   <div className="history-label">{workspace==="lupus"?<span>MISSIONS</span>:<button type="button" className="history-filter" onClick={()=>setShowArchived(value=>!value)}>{showArchived?"ARCHIVÉES":"CONVERSATIONS"}</button>}<button className="icon-btn history-add" onClick={()=>{if(workspace==="lupus"){newLupusMission();}else newThread();}} aria-label="Nouveau"><Plus size={14}/></button></div>
   {workspace==="chat"?<><details className="sidebar-options"><summary>Filtres & organisation <ChevronDown size={13}/></summary><div className="thread-filters"><select aria-label="Filtrer par dossier" value={folderFilter} onChange={event=>setFolderFilter(event.target.value)}><option value="">Tous les dossiers</option>{Array.from(new Set(threads.map(thread=>thread.folder).filter((folder):folder is string=>Boolean(folder)))).sort().map(folder=><option key={folder} value={folder}>{folder}</option>)}</select><input aria-label="Filtrer par tag" value={tagFilter} onChange={event=>setTagFilter(event.target.value)} placeholder="Filtrer par tag…"/></div></details><div className="thread-list">{!threads.some(thread=>Boolean(thread.archived)===showArchived)&&<div className="thread-history-empty"><MessageSquare size={18}/><b>{showArchived?"Aucune archive":"Aucune conversation pour le moment"}</b><span>{showArchived?"Les conversations archivées apparaîtront ici.":"Commence une discussion : elle apparaîtra ici."}</span>{!showArchived&&<button type="button" onClick={()=>{setWorkspace("chat");newThread();}}>Démarrer une conversation <ArrowRight size={13}/></button>}</div>}{threads.filter(thread=>Boolean(thread.archived)===showArchived).filter(thread=>!folderFilter||thread.folder===folderFilter).filter(thread=>!tagFilter||thread.tags?.some(tag=>tag.toLocaleLowerCase().includes(tagFilter.toLocaleLowerCase()))).filter(thread=>{const query=searchQuery.trim().toLocaleLowerCase();return !query||thread.title.toLocaleLowerCase().includes(query)||thread.folder?.toLocaleLowerCase().includes(query)||thread.tags?.some(tag=>tag.toLocaleLowerCase().includes(query))||thread.messages.some(message=>message.content.toLocaleLowerCase().includes(query)||message.attachments?.some(attachment=>attachment.name.toLocaleLowerCase().includes(query)));}).sort((a,b)=>Number(Boolean(b.pinned))-Number(Boolean(a.pinned))||b.updated-a.updated).map(t=><div key={t.id} className={"thread-row "+(active===t.id?"selected":"")}>
{renamingThreadId===t.id?<form className="thread-rename-form" onSubmit={event=>{event.preventDefault();saveThreadRename(t.id);}}><input autoFocus aria-label="Nouveau titre de la conversation" value={renameDraft} onChange={event=>setRenameDraft(event.target.value)} onKeyDown={event=>{if(event.key==="Escape"){setRenamingThreadId(null);setRenameDraft("");}}}/><button type="submit" aria-label="Enregistrer le titre"><Check size={13}/></button></form>:<button type="button" className={"thread-item "+(active===t.id?"selected":"")} onClick={()=>{discardPendingAttachments();shouldStickToBottomRef.current=true;setIsAtBottom(true);setPendingAttachments([]);setEditingMessageId(null);setDraft("");setActive(t.id);setMobileNav(false);setSearchOpen(false);setThreadMenuId(null);void restoreThreadAttachments(t);}}><MessageSquarePlus size={14}/><span className="thread-item-copy"><b>{t.title}</b>{(t.folder||(t.tags&&t.tags.length>0))&&<small>{[t.folder,...(t.tags||[])].filter(Boolean).join(" · ")}</small>}</span>{t.pinned&&<Pin size={11} className="thread-pinned"/>}</button>}
<button type="button" className="thread-menu-toggle" aria-label={"Actions pour "+t.title} aria-expanded={threadMenuId===t.id} onClick={()=>setThreadMenuId(value=>value===t.id?null:t.id)}><MoreHorizontal size={15}/></button>
{threadMenuId===t.id&&<div className="thread-menu" role="menu"><button type="button" role="menuitem" onClick={()=>startThreadRename(t)}><Pencil size={13}/> Renommer</button><button type="button" role="menuitem" onClick={()=>startThreadMetadata(t)}><FolderOpen size={13}/> Dossier & tags</button><button type="button" role="menuitem" onClick={()=>toggleThreadPin(t.id)}><Pin size={13}/> {t.pinned?"Désépingler":"Épingler"}</button><button type="button" role="menuitem" onClick={()=>toggleThreadArchive(t.id)}><Archive size={13}/> {t.archived?"Restaurer":"Archiver"}</button><button type="button" role="menuitem" className="thread-menu-danger" onClick={()=>deleteThread(t.id)}><Trash2 size={13}/> Supprimer</button></div>}{metadataThreadId===t.id&&<form className="thread-metadata-form" onSubmit={event=>{event.preventDefault();saveThreadMetadata(t.id);}}><label>Dossier<input value={folderDraft} maxLength={80} onChange={event=>setFolderDraft(event.target.value)} placeholder="Ex. Projets"/></label><label>Tags séparés par des virgules<input value={tagsDraft} onChange={event=>setTagsDraft(event.target.value)} placeholder="Laravel, Web, Python"/></label><div><button type="submit">Enregistrer</button><button type="button" onClick={()=>setMetadataThreadId(null)}>Annuler</button></div></form>}
</div>)}{searchQuery.trim()&&!threads.some(thread=>Boolean(thread.archived)===showArchived&&(thread.title.toLocaleLowerCase().includes(searchQuery.trim().toLocaleLowerCase())||thread.messages.some(message=>message.content.toLocaleLowerCase().includes(searchQuery.trim().toLocaleLowerCase())||message.attachments?.some(attachment=>attachment.name.toLocaleLowerCase().includes(searchQuery.trim().toLocaleLowerCase())))))&&<div className="search-empty">Aucun résultat.</div>}</div></>:<div className="agent-history">{lupusMissions.length===0?<div className="agent-history-empty"><Activity size={17}/><span>Prêt pour une mission</span><small>{isGuest?"Les missions invitées restent temporaires.":"Tes missions apparaîtront ici et seront conservées sur cet appareil."}</small></div>:lupusMissions.map(mission=><div className={"agent-mission-row "+(activeLupusMissionId===mission.id?"selected":"")} key={mission.id}><button type="button" className="agent-mission-open" onClick={()=>openLupusMission(mission)} title={mission.title}><Workflow size={14}/><span><b>{mission.title}</b><small>{new Date(mission.updated).toLocaleDateString("fr-FR")}</small></span></button><button type="button" className="agent-mission-delete" onClick={()=>deleteLupusMission(mission.id)} aria-label={"Supprimer "+mission.title} title="Supprimer la mission"><Trash2 size={13}/></button></div>)}</div>}
   <div className="sidebar-bottom"><div className="cloud-status"><span className="status-dot"/><span>ZeroCode Cloud</span><button type="button" className={"status-pill cloud-sync-"+cloudSyncStatus} onClick={()=>setSyncConflictPanelOpen(value=>!value)} aria-expanded={syncConflictPanelOpen} title="État de synchronisation">{isGuest?"LOCAL":cloudSyncStatus==="synced"?"SYNC":cloudSyncStatus==="syncing"?"SYNC…":cloudSyncStatus==="loading"?"CHARGEMENT":cloudSyncStatus==="conflict"?"CONFLIT":cloudSyncStatus==="offline"?"HORS LIGNE":"LOCAL"}{Object.keys(syncConflicts).length>0?" · "+Object.keys(syncConflicts).length:""}</button>{syncConflictPanelOpen&&Object.keys(syncConflicts).length>0&&<div className="sync-conflict-panel">{Object.keys(syncConflicts).map(id=>{const thread=threads.find(item=>item.id===id);return <div className="sync-conflict-item" key={id}><b>{thread?.title||"Conversation"}</b><small>Une version plus récente existe dans le Cloud.</small><div><button type="button" onClick={()=>void reloadConflictFromCloud(id)}>Charger le Cloud</button><button type="button" onClick={()=>keepLocalConflictVersion(id)}>Garder ma version</button></div></div>;})}</div>}</div><button className="profile" onClick={()=>setSettingsOpen(true)}><div className="avatar">{(auth.user.email||"Z").slice(0,1).toUpperCase()}</div><div><b>{isGuest?"Mode invité":guestSessionPending?"Connexion invitée…":auth.user.email||"Mon compte"}</b><small>{isGuest?(hasGuestSession?"Session temporaire":"Session à ouvrir"):"Compte ZeroCode"}</small></div><Settings2 size={16}/></button></div>
  </aside>
  <main className="main-area">
   <header className="topbar"><div className="top-left"><button className="icon-btn menu-toggle" aria-label="Ouvrir la navigation" aria-expanded={mobileNav} onClick={()=>setMobileNav(true)}><Menu size={21}/></button><span className="breadcrumb">ZeroCode</span><span className="crumb-sep">/</span><span className="crumb-current">{workspace==="lupus"?"LUPUS Agent":current?.title||"Chat"}</span></div><div className="top-actions">{guestSessionPending&&<button type="button" className="guest-retry-link" disabled={guestBusy} onClick={()=>void continueAsGuest()}>{guestBusy?"Ouverture…":"Réessayer"}</button>}{isGuest&&<button type="button" className="login-link" onClick={()=>openAuthModal(false)}>Se connecter</button>}<InstallAppMenu/>{hasGuestSession&&<div className="guest-chip"><span/> INVITÉ · SESSION TEMPORAIRE</div>}{workspace==="chat"&&current&&current.messages.length>0&&<div className="export-picker"><button type="button" className="icon-btn" aria-label="Exporter la conversation" title="Exporter la conversation" aria-expanded={exportMenuOpen} onClick={()=>setExportMenuOpen(value=>!value)}><Download size={16}/></button>{exportMenuOpen&&<div className="export-menu" role="menu"><button type="button" role="menuitem" onClick={()=>exportConversation("markdown")}>Exporter en Markdown</button><button type="button" role="menuitem" onClick={()=>exportConversation("json")}>Exporter en JSON</button></div>}</div>}<div className="model-picker"><button type="button" className="model-chip" aria-haspopup="menu" aria-expanded={modelMenuOpen} onClick={()=>setModelMenuOpen(value=>!value)}><span className="model-brand">ZeroCode</span><span className="model-indicator"/> {"Modèle : "+(selectedModel==="auto"?"Auto":selectedModel)} <ChevronDown size={13}/></button>{modelMenuOpen&&<div className="model-menu" role="menu"><button type="button" role="menuitem" className={selectedModel==="auto"?"selected":""} onClick={()=>{setSelectedModel("auto");setModelMenuOpen(false);}}>Auto <small>Routage automatique</small></button>{availableModels.map(model=><button type="button" role="menuitem" key={model.alias} className={selectedModel===model.alias?"selected":""} onClick={()=>{setSelectedModel(model.alias);setModelMenuOpen(false);}}>{model.alias}<small>{[model.provider,model.context_window?formatTokenCount(model.context_window)+" tokens de contexte":"Contexte non renseigné",model.supports_tools?"Outils":null,model.supports_vision?"Vision":null].filter(Boolean).join(" · ")}</small></button>)}{modelLoadError&&<p role="status">Liste indisponible. Auto reste utilisable.</p>}{!availableModels.length&&!modelLoadError&&<p role="status">{modelConfigLoading?"Chargement des modèles…":"Aucun modèle publié. Auto reste disponible."}</p>}</div>}</div><button type="button" className={"thinking-mode-chip"+(highThinking?" active":"")} aria-pressed={highThinking} title={highThinking?"Désactiver la réflexion approfondie":"Activer la réflexion approfondie"} onClick={()=>{const next=!highThinking;setHighThinking(next);try{localStorage.setItem("zc.web.thinking",next?"high":"standard");}catch{}}}><Brain size={14}/><span>{highThinking?"High":"Standard"}</span></button>{lastChatMetrics&&<span className="chat-metrics" title="Mesures de la dernière réponse">{lastChatMetrics.latencyMs} ms{lastChatMetrics.promptTokens!==undefined?" · "+lastChatMetrics.promptTokens+" tokens d’entrée":""}{lastChatMetrics.completionTokens!==undefined?" · "+lastChatMetrics.completionTokens+" tokens de sortie":""}</span>}<button className="icon-btn header-help-action" aria-label="Aide" onClick={()=>setNotice("ZeroCode Studio · Agent IA polyvalent")}><CircleHelp size={17}/></button><button className="icon-btn header-settings-action" aria-label="Menu et paramètres" onClick={()=>setSettingsOpen(true)}><MoreHorizontal size={22}/></button><div className="header-overflow"><button type="button" className="icon-btn header-overflow-trigger" aria-label="Plus d’actions" aria-haspopup="menu" aria-expanded={headerMenuOpen} onClick={()=>setHeaderMenuOpen(value=>!value)}><MoreVertical size={22}/></button>{headerMenuOpen&&<div className="header-overflow-menu" role="menu">{lastChatMetrics&&<div className="header-menu-meta"><Activity size={14}/><span>Dernière réponse : {lastChatMetrics.latencyMs} ms · {lastChatMetrics.totalTokens!==undefined?formatTokenCount(lastChatMetrics.totalTokens)+" tokens":"métriques disponibles"}</span></div>}{workspace==="chat"&&current&&current.messages.length>0&&<><button type="button" role="menuitem" onClick={()=>{exportConversation("markdown");setHeaderMenuOpen(false);}}><Download size={16}/> Exporter en Markdown</button><button type="button" role="menuitem" onClick={()=>{exportConversation("json");setHeaderMenuOpen(false);}}><FileText size={16}/> Exporter en JSON</button></>}{isGuest&&<button type="button" role="menuitem" onClick={()=>{openAuthModal(false);setHeaderMenuOpen(false);}}><ShieldCheck size={16}/> Se connecter</button>}<button type="button" role="menuitem" onClick={()=>{setNotice("ZeroCode Studio · Agent IA polyvalent");setHeaderMenuOpen(false);}}><CircleHelp size={16}/> Aide</button><div className="header-overflow-install"><InstallAppMenu/></div><button type="button" role="menuitem" onClick={()=>{setSettingsOpen(true);setHeaderMenuOpen(false);}}><Settings2 size={16}/> Paramètres</button></div>}</div></div></header>
   {isGuest&&<div className="guest-session-banner" role="status"><span className="guest-session-icon"><ShieldCheck size={17}/></span><div className="guest-session-copy"><b>Session invitée · temporaire</b><span>Les conversations invitées ne sont pas enregistrées et disparaissent au rechargement.</span></div><button type="button" onClick={()=>openAuthModal(false)}>Créer un compte ou se connecter <ArrowRight size={14}/></button></div>}
   {workspace==="chat"?<>
    <section className="chat-stage" aria-label="Conversation">{!current||visibleMessages.length===0?<div className="welcome welcome-chat welcome-particle-mode"><ParticleWordmark/><div className="welcome-eyebrow"><span className="welcome-status-dot"/> TON ESPACE DE CRÉATION <span className="welcome-divider"/> ZeroCode Chat</div><h1>On commence par quoi ?</h1><p>Une idée, une question, un projet. Écris simplement ce que tu veux faire.</p><div className="quick-actions-list quick-actions-inline" aria-label="Suggestions pour commencer">{starter.map(({icon:Icon,title,prompt,description})=><button type="button" key={title} onClick={()=>void send(prompt)}><span className="quick-action-icon"><Icon size={17}/></span><span className="quick-action-copy"><b>{title}</b><small>{description}</small></span><ArrowRight className="quick-action-arrow" size={15}/></button>)}</div><div className="welcome-foot"><button type="button" className="lupus-cta" onClick={()=>setWorkspace("lupus")}>Besoin de passer à l’action ? Ouvrir LUPUS <ArrowRight size={16}/></button></div></div>:<div className="conversation-virtual"><Virtuoso<Message,ChatListContext>
  key={current.id}
  ref={virtuosoRef}
  style={{height:"100%"}}
  data={visibleMessages}
  computeItemKey={(_,message)=>message.id}
  initialTopMostItemIndex={{index:Math.max(0,visibleMessages.length-1),align:"end"}}
  alignToBottom
  atBottomThreshold={100}
  atBottomStateChange={atBottom=>{shouldStickToBottomRef.current=atBottom;setIsAtBottom(atBottom);}}
  followOutput={atBottom=>atBottom?"auto":false}
  increaseViewportBy={{top:500,bottom:700}}
  context={{busy,highThinking}}
  components={chatVirtuosoComponents}
  itemContent={(_,m)=>{
   const actionsVisible=visibleMessageActionsId===m.id||messageMenuId===m.id;
   const isLatestResponse=m.role==="assistant"&&m.id===current.messages[current.messages.length-1]?.id;
   return <div className="virtual-item"><article
    className={"message "+m.role+(actionsVisible?" message-actions-visible":"")}
    onTouchStart={()=>{
     if(messageLongPressTimerRef.current!==null)window.clearTimeout(messageLongPressTimerRef.current);
     longPressTriggeredRef.current=false;
     messageLongPressTimerRef.current=window.setTimeout(()=>{longPressTriggeredRef.current=true;setVisibleMessageActionsId(m.id);},480);
    }}
    onTouchEnd={()=>{if(messageLongPressTimerRef.current!==null)window.clearTimeout(messageLongPressTimerRef.current);messageLongPressTimerRef.current=null;}}
    onTouchCancel={()=>{if(messageLongPressTimerRef.current!==null)window.clearTimeout(messageLongPressTimerRef.current);messageLongPressTimerRef.current=null;}}
    onTouchMove={()=>{if(messageLongPressTimerRef.current!==null)window.clearTimeout(messageLongPressTimerRef.current);messageLongPressTimerRef.current=null;}}
    onContextMenu={event=>{event.preventDefault();setVisibleMessageActionsId(m.id);}}
    onClick={event=>{
     if(event.target instanceof Element&&event.target.closest(".message-actions"))return;
     if(longPressTriggeredRef.current){longPressTriggeredRef.current=false;return;}
     if(window.matchMedia("(hover: none)").matches)setVisibleMessageActionsId(value=>value===m.id?null:m.id);
     setMessageMenuId(null);
    }}
   >
    <div className="message-avatar">{m.role==="assistant"?<MessageSquare size={15}/>:<span>{(auth.user.email||"U").slice(0,1).toUpperCase()}</span>}</div>
    <div className="message-stack">
     <div className="message-body">
     <div className="message-name">{m.role==="assistant"?"ZeroCode":"Toi"}</div>
     <div className="message-content">{m.attachments&&m.attachments.length>0&&<AttachmentCards items={m.attachments}/>}<MarkdownRenderer content={m.content}/></div>
     </div>
     <div className="message-actions" aria-label="Actions du message">
      <button type="button" onClick={event=>{event.stopPropagation();void copyMessage(m.content);}} aria-label="Copier le message" title="Copier"><Clipboard size={17}/></button>
      {m.role==="user"&&<button type="button" disabled={busy} onClick={event=>{event.stopPropagation();beginEdit(m);}} aria-label="Modifier le message" title="Modifier"><Pencil size={17}/></button>}
      {isLatestResponse&&<button type="button" disabled={busy} onClick={event=>{event.stopPropagation();regenerateAnswer(m.id);}} aria-label="Régénérer la dernière réponse" title="Régénérer"><RefreshCw size={17}/></button>}
      <div className="message-actions-more">
       <button type="button" aria-label="Plus d’actions" aria-haspopup="menu" aria-expanded={messageMenuId===m.id} title="Plus d’actions" onClick={event=>{event.stopPropagation();setMessageMenuId(value=>value===m.id?null:m.id);setVisibleMessageActionsId(m.id);}}><MoreVertical size={18}/></button>
       {messageMenuId===m.id&&<div className="message-actions-menu" role="menu" aria-label="Menu du message">
        <button type="button" role="menuitem" disabled={busy} onClick={event=>{event.stopPropagation();setMessageMenuId(null);deleteMessage(m.id);}}><Trash2 size={16}/> Supprimer</button>
        <button type="button" role="menuitem" onClick={event=>{event.stopPropagation();setMessageMenuId(null);setVisibleMessageActionsId(null);}}><X size={16}/> Annuler</button>
       </div>}
      </div>
     </div>
    </div>
   </article></div>;
  }}
 />{!isAtBottom&&<button type="button" className="scroll-bottom" onClick={jumpToBottom}><ArrowDown size={14}/> Revenir en bas</button>}</div>}{chatError&&<div className="chat-error" role="alert"><div><b>Impossible de terminer la réponse</b><p>{chatError}</p></div><button type="button" onClick={()=>setChatError("")} aria-label="Fermer le message d’erreur"><X size={15}/></button></div>}</section>
    <div className="composer-wrap"><div className="composer">{editingMessageId&&<div className="edit-mode"><span>Modification du message</span><button type="button" onClick={()=>{discardPendingAttachments();setEditingMessageId(null);setDraft("");setPendingAttachments([]);}}>Annuler</button></div>}<input ref={attachmentInputRef} className="attachment-input" type="file" multiple accept=".txt,.md,.mdx,.csv,.json,.js,.jsx,.ts,.tsx,.py,.html,.css,.scss,.sql,.sh,.yaml,.yml,.toml,.xml,.log,.ini,.pdf,image/jpeg,image/png,image/webp" onChange={event=>{void ingestAttachments(event.currentTarget.files);event.currentTarget.value="";}}/><textarea ref={inputRef} aria-label="Message à envoyer" value={draft} onChange={e=>{setDraft(e.target.value);const el=e.currentTarget;el.style.height="auto";el.style.height=Math.min(el.scrollHeight,160)+"px";}} onFocus={e=>{const el=e.currentTarget;el.style.height="auto";el.style.height=Math.min(el.scrollHeight,160)+"px";}} onKeyDown={onKey} placeholder="Écris ce que tu as en tête…" rows={1}/><AttachmentCards items={pendingAttachments} onRemove={removePendingAttachment}/><div className="composer-bottom">{presetsOpen&&<div className="preset-panel"><div className="preset-panel-head"><b>Prompts enregistrés</b><button type="button" onClick={()=>setPresetsOpen(false)} aria-label="Fermer les presets"><X size={14}/></button></div>{promptPresets.length===0&&<p className="preset-empty">Aucun preset enregistré.</p>}{promptPresets.map(preset=><div className="preset-row" key={preset.id}><button type="button" className="preset-use" onClick={()=>{setDraft(preset.prompt);setPresetsOpen(false);inputRef.current?.focus();}}><b>{preset.title}</b><small>{preset.prompt}</small></button><button type="button" className="preset-delete" aria-label={"Supprimer "+preset.title} onClick={()=>updatePromptPresets(items=>items.filter(item=>item.id!==preset.id))}><Trash2 size={13}/></button></div>)}<form className="preset-save-form" onSubmit={event=>{event.preventDefault();const title=presetNameDraft.trim();if(!title||!draft.trim())return;if(promptPresets.length>=30){setNotice("Tu peux conserver jusqu’à 30 presets.");return;}updatePromptPresets(items=>[...items,{id:makeId(),title:title.slice(0,48),prompt:draft.trim().slice(0,12000)}]);setPresetNameDraft("");setNotice("Prompt enregistré dans tes presets.");}}><input value={presetNameDraft} maxLength={48} onChange={event=>setPresetNameDraft(event.target.value)} placeholder="Nom du preset…"/><button type="submit" disabled={!presetNameDraft.trim()||!draft.trim()}>Enregistrer le prompt actuel</button></form></div>}<div className="composer-tools"><button type="button" className="composer-tools-trigger" aria-label="Outils du message" aria-haspopup="menu" aria-expanded={composerMenuOpen} onClick={()=>setComposerMenuOpen(value=>!value)}><Plus size={21}/></button>{composerMenuOpen&&<div className="composer-tools-menu" role="menu"><button type="button" role="menuitem" onClick={()=>{setPresetsOpen(value=>!value);setComposerMenuOpen(false);}}><BookOpen size={16}/> Presets</button><button type="button" role="menuitem" disabled={busy||(((current?.messages||[]).filter(message=>message.id!==editingMessageId).flatMap(message=>message.attachments||[]).length+pendingAttachments.length)>=MAX_ATTACHMENT_COUNT)} onClick={()=>{setComposerMenuOpen(false);attachmentInputRef.current?.click();}}><Paperclip size={16}/> Joindre un fichier</button></div>}</div><div className="composer-hint"><span><Command size={12}/> Entrée</span> pour envoyer <i>·</i> Maj + Entrée pour une nouvelle ligne</div>{busy?<button className="send-btn stop-btn" type="button" onClick={()=>{chatAbortRef.current?.abort();setNotice("Génération arrêtée. Le texte reçu est conservé.");}} aria-label="Arrêter la réponse" title="Arrêter la réponse"><Square size={14}/></button>:<button className="send-btn" disabled={!draft.trim()&&!pendingAttachments.length} onClick={()=>void send()} aria-label="Envoyer"><ArrowUp size={18}/></button>}</div></div><div className="composer-note"><ShieldCheck size={12}/> ZeroCode Chat · Prêt quand tu l’es.</div></div>
   </>:<>
    <section className="agent-stage">
     <div className="agent-layout"><div className="agent-main">
      {lupusMessages.length===0?<div className="agent-welcome"><div className="lupus-emblem"><div className="lupus-emblem-core"><Workflow size={27}/></div><span className="emblem-orbit orbit-a"/><span className="emblem-orbit orbit-b"/><span className="emblem-spark spark-a"/><span className="emblem-spark spark-b"/></div><div className="agent-kicker"><span/> LUPUS · ESPACE AGENT</div><button className="workspace-connect" disabled={lupusBusy||!!pendingWrite} onClick={()=>void attachWorkspace()}><FolderOpen size={16}/>{workspaceName?"Projet connecté · "+workspaceName:"Ouvrir un dossier de projet"}<ArrowRight size={14}/></button><h1>Découvre <em>LUPUS.</em></h1><p className="agent-lead">Un objectif. Une stratégie. Un agent qui garde le cap.</p><p className="agent-description">LUPUS explore le dossier que tu connectes, recherche dans le code et prépare des modifications de fichiers soumises à ton accord.</p><details className="quick-actions lupus-quick-actions"><summary>Actions rapides <ChevronDown size={14}/></summary><div className="quick-actions-list"><button onClick={()=>void sendLupus("Analyse mon projet et identifie les problèmes prioritaires.")}><Code2 size={15}/><span>Auditer un projet</span><ArrowRight size={13}/></button><button onClick={()=>void sendLupus("Aide-moi à planifier et découper cette fonctionnalité en étapes vérifiables.")}><Workflow size={15}/><span>Préparer une mission</span><ArrowRight size={13}/></button><button onClick={()=>void sendLupus("Élabore un plan de correction priorisé pour les problèmes que je vais te décrire.")}><ShieldCheck size={15}/><span>Résoudre un problème</span><ArrowRight size={13}/></button></div></details></div>:<div className="agent-conversation">{lupusMessages.map(m=><article className={"message "+m.role} key={m.id}><div className={"message-avatar "+(m.role==="assistant"?"lupus-avatar":"")}>{m.role==="assistant"?<Workflow size={15}/>:<span>{(auth.user.email||"U").slice(0,1).toUpperCase()}</span>}</div><div className="message-body"><div className="message-name">{m.role==="assistant"?"LUPUS":"Toi"}</div><div className="message-content"><MarkdownRenderer content={m.content}/></div>{m.toolTraces&&m.toolTraces.length>0&&<div className="tool-trace-list">{m.toolTraces.map(trace=><section className={"tool-trace tool-"+trace.status} key={trace.id}>
<div className="tool-trace-head"><span className="tool-trace-icon">{trace.name==="list_files"?<FolderOpen size={14}/>:trace.name==="read_file"?<FileText size={14}/>:trace.name==="search_files"?<Search size={14}/>:<Pencil size={14}/>}</span><div className="tool-trace-title"><b>{trace.name}</b>{trace.path&&<small>{trace.path}</small>}</div><span className="tool-trace-status">{trace.status==="running"?"En cours":trace.status==="awaiting"?"En attente d’accord":trace.status==="success"?"Terminé":trace.status==="denied"?"Refusé":"Échec"}</span>{trace.durationMs!==undefined&&<time>{trace.durationMs} ms</time>}</div>{trace.preview&&<details className="tool-trace-output"><summary>Voir le résultat</summary><pre>{trace.preview}{trace.truncated?"\n… Résultat tronqué dans l’interface.":""}</pre></details>}</section>)}</div>}</div></article>)}{lupusBusy&&<div className="thinking lupus-thinking"><span/><span/><span/> LUPUS prépare sa réponse…</div>}<div ref={endRef}/></div>}
      </div><aside className="agent-rail"><details className="agent-info-dropdown" open><summary><Workflow size={14}/> Projet & méthode <ChevronDown size={14}/></summary><div className="agent-info-content"><div className="rail-card rail-status"><div className="rail-heading">AGENT STATUS <span className="rail-live"><i/> {lupusBusy?"WORKING":"READY"}</span></div><div className="rail-agent"><div className="rail-lupus-icon"><Workflow size={19}/></div><div><b>LUPUS</b><small>ZeroCode Agent</small></div></div><div className="rail-divider"/><div className="rail-meta"><span>Projet</span><b>{workspaceName||"Non connecté"}</b></div><div className="rail-meta"><span>État</span><b>{lupusStatus}</b></div><button className="workspace-connect rail-connect" disabled={lupusBusy||!!pendingWrite} onClick={()=>void attachWorkspace()}><FolderOpen size={14}/>{workspaceName?"Changer de projet":"Ouvrir un projet"}</button></div><div className="rail-card"><div className="rail-heading">SA MÉTHODE DE TRAVAIL</div><div className="rail-step"><span>01</span><div><b>Comprendre</b><small>Cerner l'objectif et le contexte.</small></div></div><div className="rail-step"><span>02</span><div><b>Structurer</b><small>Définir une approche claire.</small></div></div><div className="rail-step"><span>03</span><div><b>Vérifier</b><small>Distinguer le fait du supposé.</small></div></div></div><div className="rail-note"><ShieldCheck size={14}/><p>Lecture et recherche dans le dossier choisi. Chaque écriture attend ton accord. Aucun terminal ni accès aux secrets.</p></div></div></details></aside>
     </div>
    </section>
    {pendingWrite&&<div className="write-approval"><div className="write-approval-head"><div><b>Autoriser la modification ?</b><span>{pendingWrite.path} · {pendingWrite.previous===null?"Nouveau fichier":"Remplacement du fichier existant"}</span></div><span className="write-approval-size">{pendingWrite.content.length.toLocaleString()} caractères</span></div><pre>{pendingWrite.content.slice(0,1800)}{pendingWrite.content.length>1800?"\n… aperçu tronqué":""}</pre><div className="write-approval-actions"><button className="write-reject" onClick={rejectWorkspaceWrite}><XCircle size={14}/> Refuser</button><button className="write-approve" onClick={()=>void approveWorkspaceWrite()}><Check size={14}/> Appliquer le fichier</button></div></div>}<div className="composer-wrap agent-composer-wrap"><div className="composer agent-composer"><textarea ref={inputRef} aria-label="Mission pour LUPUS" value={draft} onChange={e=>{setDraft(e.target.value);const el=e.currentTarget;el.style.height="auto";el.style.height=Math.min(el.scrollHeight,160)+"px";}} onFocus={e=>{const el=e.currentTarget;el.style.height="auto";el.style.height=Math.min(el.scrollHeight,160)+"px";}} onKeyDown={onKey} placeholder="Confie une mission à LUPUS…" rows={1}/>{presetsOpen&&<div className="preset-panel"><div className="preset-panel-head"><b>Presets LUPUS</b><button type="button" onClick={()=>setPresetsOpen(false)} aria-label="Fermer les presets"><X size={14}/></button></div>{promptPresets.length===0&&<p className="preset-empty">Aucun preset enregistré dans LUPUS.</p>}{promptPresets.map(preset=><div className="preset-row" key={preset.id}><button type="button" className="preset-use" onClick={()=>{setDraft(preset.prompt);setPresetsOpen(false);inputRef.current?.focus();}}><b>{preset.title}</b><small>{preset.prompt}</small></button><button type="button" className="preset-delete" aria-label={"Supprimer "+preset.title} onClick={()=>updatePromptPresets(items=>items.filter(item=>item.id!==preset.id))}><Trash2 size={13}/></button></div>)}<form className="preset-save-form" onSubmit={event=>{event.preventDefault();const title=presetNameDraft.trim();if(!title||!draft.trim())return;if(promptPresets.length>=30){setNotice("Tu peux conserver jusqu’à 30 presets par espace.");return;}updatePromptPresets(items=>[...items,{id:makeId(),title:title.slice(0,48),prompt:draft.trim().slice(0,12000)}]);setPresetNameDraft("");setNotice("Prompt enregistré dans les presets LUPUS.");}}><input value={presetNameDraft} maxLength={48} onChange={event=>setPresetNameDraft(event.target.value)} placeholder="Nom du preset…"/><button type="submit" disabled={!presetNameDraft.trim()||!draft.trim()}>Enregistrer le prompt actuel</button></form></div>}<div className="composer-bottom"><button type="button" className="preset-toggle" aria-expanded={presetsOpen} onClick={()=>setPresetsOpen(value=>!value)}><BookOpen size={15}/> Presets LUPUS</button><div className="composer-hint"><span><Command size={12}/> Entrée</span> pour lancer une mission <i>·</i> Maj + Entrée pour une nouvelle ligne</div>{lupusBusy?<button className="send-btn stop-btn lupus-send" type="button" onClick={stopLupus} aria-label="Arrêter la mission" title="Arrêter la mission"><Square size={14}/></button>:<button className="send-btn lupus-send" disabled={!draft.trim()} onClick={()=>void sendLupus()} aria-label="Lancer la mission"><ArrowUp size={18}/></button>}</div></div><div className="composer-note"><Activity size={12}/> LUPUS · Analyse et planifie avec transparence.</div></div>
   </>}
  </main>
  {authModalOpen&&isGuest&&<div className="signup-modal-backdrop" role="presentation" onClick={closeAuthModal}><section className="signup-modal" role="dialog" aria-modal="true" aria-labelledby="signup-modal-title" onClick={event=>event.stopPropagation()}><button type="button" className="signup-modal-close" aria-label="Fermer" onClick={closeAuthModal}><X size={18}/></button><div className="signup-modal-heading"><h2 id="signup-modal-title">{register?"Crée ton compte":"Ravi de te revoir"}</h2><p>{register?"Crée un compte pour retrouver tes conversations et continuer sur tes appareils.":"Connecte-toi pour retrouver ton espace ZeroCode."}</p></div><form className="auth-form signup-modal-form" onSubmit={authenticate}><label>E-mail<input type="email" value={email} onChange={event=>setEmail(event.target.value)} placeholder="toi@exemple.com" autoComplete="email" autoFocus required/></label><label>Mot de passe<input type="password" value={password} onChange={event=>setPassword(event.target.value)} placeholder={register?"12 caractères minimum":"Ton mot de passe"} autoComplete={register?"new-password":"current-password"} minLength={register?12:1} required/></label>{authError&&<div className="error" role="alert">{authError}</div>}<button className="primary auth-submit signup-submit" disabled={authBusy}>{authBusy?(register?"Création…":"Connexion…"):register?"Créer un compte":"Se connecter"}</button></form><div className="signup-modal-links">{register?<button type="button" onClick={()=>{setRegister(false);setAuthError("");}}>J’ai déjà un compte</button>:<button type="button" onClick={()=>{setRegister(true);setAuthError("");}}>Créer un compte</button>}<button type="button" onClick={closeAuthModal}>Continuer sans compte</button></div></section></div>}
  {settingsOpen&&<div className="modal-backdrop" onClick={()=>setSettingsOpen(false)}><section className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" onClick={e=>e.stopPropagation()}><div className="modal-head"><div><span>COMPTE & SESSION</span><h2 id="settings-title">Paramètres</h2></div><button className="icon-btn" aria-label="Fermer les paramètres" onClick={()=>setSettingsOpen(false)}><X size={18}/></button></div><div className="account-row"><div className="avatar large">{(auth.user.email||"Z").slice(0,1).toUpperCase()}</div><div><b>{isGuest?"Mode invité":auth.user.email}</b><small>{isGuest?"Aucune conversation sauvegardée":"Compte connecté"}</small></div></div><button className="logout-btn" onClick={()=>isGuest?openAuthModal(false):logout()}>{isGuest?"Se connecter / créer un compte":"Se déconnecter"}</button><p className="modal-foot">{isGuest?"Les messages restent uniquement dans la mémoire de cet onglet. Ils disparaissent à son actualisation ou à sa fermeture.":"Cette session est indépendante de Desktop et du terminal. Elle reste active dans cet onglet."}</p></section></div>}
  {notice&&<div className="toast" role="status" aria-live="polite">{notice}</div>}
 </div>;
}